#!/usr/bin/env node
// Agent Tracker - receives Claude Code hook events via stdin JSON
// and POSTs agent state updates to the Agents HQ dashboard.
//
// Works for both main sessions (no agent_id) and subagents.
// Main sessions use session_id as identity and "lead" as type.

// Skip tracking entirely for internal Claude Code invocations (e.g. the
// dashboard's own `claude -p` summarizer) so they don't appear as agents.
if (process.env.AGENTS_HQ_NO_TRACK) process.exit(0);

const http = require('http');
const fs = require('fs');
const readline = require('readline');

const DASHBOARD_URL = process.env.AGENTS_HQ_URL || 'http://localhost:3141';
const HOOK_EVENT = process.argv[2] || '';

function parseTranscriptTools(transcriptPath) {
  return new Promise((resolve) => {
    const tools = [];
    if (!transcriptPath) return resolve(tools);
    // Expand ~ to home dir
    const resolved = transcriptPath.replace(/^~/, process.env.HOME || '');
    let stream;
    try {
      stream = fs.createReadStream(resolved, { encoding: 'utf8' });
    } catch {
      return resolve(tools);
    }
    stream.on('error', () => resolve(tools));
    const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
    rl.on('line', (line) => {
      try {
        const obj = JSON.parse(line);
        if (obj.type !== 'assistant') return;
        const content = (obj.message && obj.message.content) || [];
        for (const block of content) {
          if (block.type !== 'tool_use') continue;
          const detail = extractToolDetail(block.name, block.input || {});
          tools.push({
            tool: block.name,
            timestamp: obj.timestamp || null,
            detail
          });
        }
      } catch {}
    });
    rl.on('close', () => resolve(tools));
  });
}

// Tool inputs (MCP tools especially) can hold anything; summaries need text.
function asText(v) {
  if (v === undefined || v === null) return '';
  return typeof v === 'string' ? v : JSON.stringify(v);
}

function extractToolDetail(toolName, toolInput) {
  if (!toolName) return { summary: '', meta: {} };

  switch (toolName) {
    case 'SendMessage': {
      const recipient = asText(toolInput.to || toolInput.recipient || toolInput.target_agent_id);
      const msgType = toolInput.type || 'message';
      const content = asText(toolInput.message || toolInput.content).substring(0, 300);
      const summary = asText(toolInput.summary) || content.substring(0, 80);
      return {
        summary: `${msgType} -> ${recipient}: ${summary}`.substring(0, 120),
        meta: { recipient, msgType, content, summary }
      };
    }
    case 'TaskCreate': {
      const subject = asText(toolInput.subject).substring(0, 100);
      const desc = asText(toolInput.description).substring(0, 200);
      return {
        summary: `Create: ${subject}`.substring(0, 120),
        meta: { subject, description: desc }
      };
    }
    case 'TaskUpdate': {
      const taskId = toolInput.taskId || '';
      const status = toolInput.status || '';
      return {
        summary: `Update task ${taskId}${status ? ': ' + status : ''}`.substring(0, 120),
        meta: { taskId, status }
      };
    }
    case 'Read': {
      const fp = asText(toolInput.file_path);
      return { summary: fp.substring(0, 120), meta: { file_path: fp } };
    }
    case 'Write': {
      const fp = asText(toolInput.file_path);
      return { summary: `Write ${fp}`.substring(0, 120), meta: { file_path: fp } };
    }
    case 'Edit': {
      const fp = asText(toolInput.file_path);
      return { summary: `Edit ${fp}`.substring(0, 120), meta: { file_path: fp } };
    }
    case 'Bash': {
      const cmd = asText(toolInput.command).substring(0, 120);
      return { summary: cmd, meta: { command: cmd } };
    }
    case 'Grep': {
      const pattern = toolInput.pattern || '';
      const gPath = toolInput.path || '.';
      return {
        summary: `grep "${pattern}" ${gPath}`.substring(0, 120),
        meta: { pattern, path: gPath }
      };
    }
    case 'Glob': {
      const pattern = toolInput.pattern || '';
      return { summary: `glob ${pattern}`.substring(0, 120), meta: { pattern } };
    }
    case 'WebSearch': {
      const query = toolInput.query || '';
      return { summary: `Search: ${query}`.substring(0, 120), meta: { query } };
    }
    case 'WebFetch': {
      const url = toolInput.url || '';
      return { summary: `Fetch: ${url}`.substring(0, 120), meta: { url } };
    }
    case 'Agent':
    case 'Task': {
      const desc = toolInput.description || toolInput.prompt || '';
      return { summary: `Subagent: ${desc}`.substring(0, 120), meta: { description: desc } };
    }
    default: {
      const fallback = asText(
        toolInput.command ||
        toolInput.pattern ||
        toolInput.file_path ||
        toolInput.query ||
        toolInput.prompt ||
        toolInput.description
      ).substring(0, 120);
      return { summary: fallback, meta: {} };
    }
  }
}

let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => input += chunk);
process.stdin.on('end', () => {
  let data;
  try {
    data = JSON.parse(input);
  } catch {
    process.exit(0);
  }

  const isSubagent = !!data.agent_id;
  const agentType = data.agent_type || (isSubagent ? null : 'lead');
  const agentId = data.agent_id || data.session_id || '';
  const cwd = data.cwd || process.cwd();
  const sessionId = data.session_id || '';
  const toolName = data.tool_name || '';
  const toolInput = data.tool_input || {};
  const lastMsg = (data.last_assistant_message || '').substring(0, 200);
  // Fuller copy of the final assistant turn, used for text-to-speech playback.
  const finishedMessage = (data.last_assistant_message || '').substring(0, 4000);
  const transcriptPath = data.agent_transcript_path || '';
  const notificationMessage = (data.message || '').substring(0, 300);

  if (!agentId) process.exit(0);

  // Voice-bridge origin marker: a turn spawned by the dashboard's injector runs
  // with AGENTS_HQ_VOICE_TURN=1 in its env (mirrors the AGENTS_HQ_NO_TRACK
  // pattern above). This is the reliable injected-vs-terminal discriminator the
  // TUI-stale badge consumes.
  const voiceTurn = process.env.AGENTS_HQ_VOICE_TURN === '1';

  const safeId = encodeURIComponent(agentId);

  function sendBody(body) {
    // Attach the voice-origin marker (voice-injected turns only).
    if (voiceTurn) body.voiceTurn = true;
    const url = new URL(`/api/agent/${safeId}/status`, DASHBOARD_URL);
    const payload = JSON.stringify(body);
    const req = http.request(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload)
      }
    });
    let exited = false;
    function safeExit() {
      if (exited) return;
      exited = true;
      process.exit(0);
    }
    req.on('error', () => safeExit());
    req.write(payload);
    req.end(() => safeExit());
    setTimeout(() => safeExit(), 8000);
  }

  let body;

  switch (HOOK_EVENT) {
    case 'SubagentStart':
      body = {
        status: 'active',
        currentTask: 'Starting up',
        currentTool: null,
        agentId,
        cwd,
        sessionId,
        parentAgentId: data.parent_agent_id || sessionId || '',
        hookEvent: 'SubagentStart'
      };
      if (agentType) body.agentType = agentType;
      sendBody(body);
      break;

    case 'SubagentStop':
      // Parse transcript for tool history before sending offline
      parseTranscriptTools(transcriptPath).then((tools) => {
        body = {
          status: 'offline',
          currentTask: null,
          currentTool: null,
          lastMessage: lastMsg,
          cwd,
          sessionId,
          hookEvent: 'SubagentStop'
        };
        if (agentType) body.agentType = agentType;
        if (tools.length > 0) body.transcriptTools = tools;
        sendBody(body);
      });
      break;

    case 'PreToolUse': {
      const detail = extractToolDetail(toolName, toolInput);
      body = {
        status: 'active',
        currentTool: toolName,
        currentTask: detail.summary || undefined,
        toolDetail: detail,
        toolUseId: data.tool_use_id,
        hookEvent: 'PreToolUse',
        cwd,
        sessionId
      };
      if (agentType) body.agentType = agentType;
      sendBody(body);
      break;
    }

    case 'PostToolUse':
    case 'PostToolUseFailure':   // a failed tool is just as finished
      body = {
        status: 'active',
        currentTool: null,
        toolName,
        toolUseId: data.tool_use_id,
        durationMs: data.duration_ms,   // excludes time spent waiting for permission
        hookEvent: 'PostToolUse',
        cwd,
        sessionId
      };
      if (agentType) body.agentType = agentType;
      sendBody(body);
      break;

    case 'Notification':
      body = {
        awaitingUser: true,
        awaitingMessage: notificationMessage,
        hookEvent: 'Notification',
        cwd,
        sessionId
      };
      if (agentType) body.agentType = agentType;
      sendBody(body);
      break;

    case 'UserPromptSubmit':
      body = {
        status: 'active',   // shows the session at once, even for replies that use no tools
        currentTool: null,
        awaitingUser: false,
        hookEvent: 'UserPromptSubmit',
        cwd,
        sessionId
      };
      if (agentType) body.agentType = agentType;
      sendBody(body);
      break;

    case 'Stop':
      body = {
        hookEvent: 'Stop',
        currentTool: null,
        finishedMessage,
        cwd,
        sessionId
      };
      if (agentType) body.agentType = agentType;
      sendBody(body);
      break;

    default:
      process.exit(0);
  }
});
