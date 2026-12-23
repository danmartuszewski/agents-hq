// ============================================================
// State
// ============================================================
let agentRegistry = [];   // flat array from server: { agentId, agentType, project, cwd, sessionId, color, abbreviation }
let agentStates = {};      // { agentId: stateObj }
let currentLayout = localStorage.getItem('agents-hq-layout') || 'isometric';
let agentLogs = {};       // { agentId: [{ time, oldStatus, newStatus, tool, task }] }
let agentToolCounts = {}; // { agentId: { toolName: count } }
let selectedAgentId = null;
let keyboardSelectedAgentId = null;
let cachedProjectMap = null;
let cachedProjectLayout = null;

// Phase 2: Communication & timeline state
let agentMessages = [];           // inter-agent messages
let agentToolTimeline = {};       // { agentId: [{ time, tool }] } for sparklines
let agentToolDurations = {};      // { agentId: { toolName: [ms] } }
let messageAnimations = [];       // { fromId, toId, startTime, duration }

// Phase 6: QoL state
let searchFilter = '';
let collapsedProjects = new Set();
let notifySound = localStorage.getItem('agents-hq-notify-sound') !== 'off'; // default on
let notificationsPermission = Notification.permission;

// Notify flags (multi-select). Migrates old 'agents-hq-notify-level' if present.
const notifyFlags = (() => {
  const fillDefaults = (f) => ({ attention: true, crashes: true, status: false, finished: false, ...(f || {}) });
  const stored = localStorage.getItem('agents-hq-notify-flags');
  if (stored) { try { return fillDefaults(JSON.parse(stored)); } catch {} }
  const legacy = localStorage.getItem('agents-hq-notify-level');
  if (legacy === 'off')       return fillDefaults({ attention: false, crashes: false, status: false });
  if (legacy === 'attention') return fillDefaults({ attention: true,  crashes: false, status: false });
  if (legacy === 'status')    return fillDefaults({ attention: true,  crashes: true,  status: true  });
  return fillDefaults();
})();
function saveNotifyFlags() {
  localStorage.setItem('agents-hq-notify-flags', JSON.stringify(notifyFlags));
}

// Claude Code emits these Notification messages today (Nov 2025):
//   permission ask : "Claude needs your permission to use <Tool>"
//   question ask   : "Claude is asking a question"
//   60s idle wait  : "Claude is waiting for your input"
// Idle waits after a Stop are routed through the finished-turn path, so any
// Notification that reaches the attention path is a real mid-task ask.

// HTML-escape for any payload that might originate from Claude Code's hook
// data (awaitingMessage, currentTask, etc.). All Notification messages flow
// through this before reaching innerHTML.
function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
// ---- Safe Markdown -> HTML renderer for the FORMATTED OUTPUT panel. ----
// Deterministic, dependency-free, no LLM. The one security invariant: every
// character of the source is HTML-escaped BEFORE any markup is emitted, so raw
// HTML in an agent's output (e.g. `<script>`) can never reach innerHTML as live
// markup — it renders as visible text. Only the small, fixed set of tags this
// function itself produces is ever inserted. Links are limited to http(s).
function mdInline(escaped) {
  // Operates on already-escaped text. Split into code / non-code segments on
  // backtick spans and format only the non-code parts, so markdown markers
  // inside a code span stay literal. No sentinel characters needed.
  return escaped.split(/(`[^`]+`)/g).map(function (seg) {
    if (seg.length >= 2 && seg[0] === "`" && seg[seg.length - 1] === "`") {
      return '<code>' + seg.slice(1, -1) + '</code>';
    }
    var t = seg;
    t = t.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, function (_m, label, url) {
      return /^https?:\/\//i.test(url)
        ? '<a href="' + url + '" target="_blank" rel="noopener noreferrer">' + label + '</a>'
        : label;
    });
    t = t.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    t = t.replace(/__([^_]+)__/g, '<strong>$1</strong>');
    t = t.replace(/\*([^*\s][^*]*)\*/g, '<em>$1</em>');
    t = t.replace(/(^|[^A-Za-z0-9_])_([^_]+)_(?=[^A-Za-z0-9_]|$)/g, '$1<em>$2</em>');
    return t;
  }).join('');
}
function renderMarkdown(src) {
  const lines = String(src == null ? '' : src).replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  let listType = null;   // 'ul' | 'ol' | null
  const closeList = () => { if (listType) { out.push(`</${listType}>`); listType = null; } };
  const isSpecial = (l) => /^\s*(```|#{1,6}\s|[-*+]\s|\d+[.)]\s|>\s?|([-*_])\2{2,}\s*$)/.test(l);
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];

    const fence = line.match(/^\s*```/);
    if (fence) {
      closeList();
      const body = [];
      i++;
      while (i < lines.length && !/^\s*```/.test(lines[i])) { body.push(lines[i]); i++; }
      i++;   // consume closing fence
      out.push(`<pre class="md-pre"><code>${esc(body.join('\n'))}</code></pre>`);
      continue;
    }

    if (/^\s*([-*_])\1{2,}\s*$/.test(line)) { closeList(); out.push('<hr class="md-hr">'); i++; continue; }

    const h = line.match(/^\s*(#{1,6})\s+(.*)$/);
    if (h) { closeList(); const lvl = h[1].length; out.push(`<h${lvl} class="md-h">${mdInline(esc(h[2].trim()))}</h${lvl}>`); i++; continue; }

    // GFM table: header row of pipes followed by a |---|---| separator.
    if (line.includes('|') && i + 1 < lines.length &&
        /^\s*\|?[\s:|-]*-[\s:|-]*\|?\s*$/.test(lines[i + 1]) && lines[i + 1].includes('-')) {
      closeList();
      const cells = (row) => row.replace(/^\s*\|/, '').replace(/\|\s*$/, '').split('|').map(c => c.trim());
      const head = cells(line);
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].includes('|') && lines[i].trim() !== '') { rows.push(cells(lines[i])); i++; }
      let tbl = '<table class="md-table"><thead><tr>' +
        head.map(c => `<th>${mdInline(esc(c))}</th>`).join('') + '</tr></thead><tbody>';
      tbl += rows.map(r => '<tr>' + head.map((_, ci) => `<td>${mdInline(esc(r[ci] || ''))}</td>`).join('') + '</tr>').join('');
      tbl += '</tbody></table>';
      out.push(`<div class="md-table-wrap">${tbl}</div>`);
      continue;
    }

    if (/^\s*>\s?/.test(line)) {
      closeList();
      const body = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) { body.push(lines[i].replace(/^\s*>\s?/, '')); i++; }
      out.push(`<blockquote class="md-quote">${mdInline(esc(body.join(' ')))}</blockquote>`);
      continue;
    }

    const ul = line.match(/^\s*[-*+]\s+(.*)$/);
    if (ul) {
      if (listType !== 'ul') { closeList(); out.push('<ul class="md-list">'); listType = 'ul'; }
      out.push(`<li>${mdInline(esc(ul[1]))}</li>`); i++; continue;
    }
    const ol = line.match(/^\s*\d+[.)]\s+(.*)$/);
    if (ol) {
      if (listType !== 'ol') { closeList(); out.push('<ol class="md-list">'); listType = 'ol'; }
      out.push(`<li>${mdInline(esc(ol[1]))}</li>`); i++; continue;
    }

    if (/^\s*$/.test(line)) { closeList(); i++; continue; }

    // Paragraph: gather consecutive plain lines.
    closeList();
    const para = [];
    while (i < lines.length && lines[i].trim() !== '' && !isSpecial(lines[i])) { para.push(lines[i]); i++; }
    out.push(`<p class="md-p">${mdInline(esc(para.join(' ')))}</p>`);
  }
  closeList();
  return out.join('\n');
}

function getAwaitingKind(state) {
  if (!state) return null;
  // Trust the server's classification: when an idle-wait Notification arrives
  // after a Stop hook, the server tags awaitingKind='finished' so we don't
  // flash the red ATTN dot for a turn Claude already completed.
  if (state.awaitingUser) return state.awaitingKind || 'attention';
  const agentId = state.agentId;
  if (agentId && isInAttentionGrace(agentId)) {
    return attentionGrace[agentId].kind || 'attention';
  }
  return null;
}
function isAwaitingAttention(state) {
  if (!state) return false;
  return getAwaitingKind(state) === 'attention';
}

// Attention lifecycle (two-stage model):
//   Server is source of truth: writes awaitingUser=true on Notification hook,
//   clears it on PreToolUse / PostToolUse / UserPromptSubmit.
//   Client adds a 12s grace window on top so the red dot stays visible even
//   if the next tool call lands a few hundred ms after Notification.
//   - Triggering (sound + log entry) uses RAW awaitingUser (see WS handler).
//   - Visibility (red dot, ATTN badge, stats chip) uses isAwaitingAttention(),
//     which honors grace.
const ATTENTION_GRACE_MS = 12000;
const attentionGrace = {}; // agentId -> { until, message }
function isInAttentionGrace(agentId) {
  const g = attentionGrace[agentId];
  return !!(g && g.until > Date.now());
}
function clearAttentionGrace(agentId) {
  delete attentionGrace[agentId];
}

// ============================================================
// Project Map & Layout helpers
// ============================================================
function buildProjectMap() {
  // { projectName: { cwd, types: { typeName: { color, abbreviation, instances: [agentId, ...] } } } }
  const map = {};
  for (const agent of agentRegistry) {
    if (!map[agent.project]) {
      map[agent.project] = { cwd: agent.cwd, types: {} };
    }
    if (!map[agent.project].types[agent.agentType]) {
      map[agent.project].types[agent.agentType] = {
        color: agent.color,
        abbreviation: agent.abbreviation,
        instances: []
      };
    }
    map[agent.project].types[agent.agentType].instances.push(agent.agentId);
    // Keep cwd up to date
    if (agent.cwd) map[agent.project].cwd = agent.cwd;
  }
  cachedProjectMap = map;
  return map;
}

function getDisplayName(agent) {
  const pm = cachedProjectMap || buildProjectMap();
  const typeInfo = pm[agent.project]?.types?.[agent.agentType];
  if (typeInfo && typeInfo.instances.length > 1) {
    const idx = typeInfo.instances.indexOf(agent.agentId) + 1;
    return `@${agent.agentType} #${idx}`;
  }
  return `@${agent.agentType}`;
}

function getAgentById(agentId) {
  return agentRegistry.find(a => a.agentId === agentId);
}

function invalidateLayout() {
  cachedProjectMap = null;
  cachedProjectLayout = null;
}

function computeProjectLayout() {
  if (cachedProjectLayout) return cachedProjectLayout;
  const pm = buildProjectMap();
  const projects = Object.keys(pm);
  const GRID = 14; // fixed grid size
  if (projects.length === 0) return (cachedProjectLayout = { zones: {}, gridCols: GRID, gridRows: GRID });

  // Arrange projects in a grid of zones that fits within the fixed 14x14 floor
  const projCols = Math.ceil(Math.sqrt(projects.length));
  const projRows = Math.ceil(projects.length / projCols);

  // Divide the available space evenly among project zones
  const usable = GRID - 2; // 1-tile margin on each side
  const cellW = usable / projCols;
  const cellH = usable / projRows;

  const zones = {};

  projects.forEach((projName, pi) => {
    const pCol = pi % projCols;
    const pRow = Math.floor(pi / projCols);
    const originCol = 1 + pCol * cellW;
    const originRow = 1 + pRow * cellH;

    const types = Object.keys(pm[projName].types);
    const maxInstances = Math.max(...types.map(t => pm[projName].types[t].instances.length));

    // Use all available zone space — no artificial cap
    const colSpacing = (cellW - 1) / Math.max(1, maxInstances);
    const rowSpacing = (cellH - 1) / Math.max(1, types.length);

    const zone = { types, originCol, originRow, agents: {} };

    types.forEach((typeName, ti) => {
      const typeInfo = pm[projName].types[typeName];
      typeInfo.instances.forEach((agentId, ii) => {
        zone.agents[agentId] = {
          col: originCol + 0.5 + ii * colSpacing,
          row: originRow + 0.5 + ti * rowSpacing
        };
      });
    });

    zones[projName] = zone;
  });

  cachedProjectLayout = { zones, gridCols: GRID, gridRows: GRID };
  return cachedProjectLayout;
}

// ============================================================
// Project Stats
// ============================================================
function computeProjectStats(projectName) {
  const agents = agentRegistry.filter(a => a.project === projectName);
  const agentIds = agents.map(a => a.agentId);
  let totalToolCalls = 0, activeCount = 0, idleCount = 0, offlineCount = 0, crashCount = 0;
  const sessionDurations = [];
  const toolAgg = {};

  for (const id of agentIds) {
    const state = agentStates[id] || { status: 'offline' };
    if (state.status === 'active') activeCount++;
    else if (state.status === 'idle') idleCount++;
    else offlineCount++;

    const tc = agentToolCounts[id] || (state.toolCounts || {});
    for (const [tool, count] of Object.entries(tc)) {
      toolAgg[tool] = (toolAgg[tool] || 0) + count;
      totalToolCalls += count;
    }

    if (state.sessionStart) {
      sessionDurations.push(Date.now() - new Date(state.sessionStart).getTime());
    }

    const logs = agentLogs[id] || [];
    for (const log of logs) {
      if (log.oldStatus === 'active' && log.newStatus === 'offline' && !log.ended) crashCount++;
    }
  }

  const topTools = Object.entries(toolAgg).sort((a, b) => b[1] - a[1]).slice(0, 5);
  const avgSessionMs = sessionDurations.length > 0
    ? sessionDurations.reduce((a, b) => a + b, 0) / sessionDurations.length : 0;

  return { totalAgents: agentIds.length, activeCount, idleCount, offlineCount, totalToolCalls, topTools, avgSessionMs, crashCount };
}

function formatDuration(ms) {
  if (ms < 60000) return `${Math.round(ms / 1000)}s`;
  if (ms < 3600000) return `${Math.round(ms / 60000)}m`;
  return `${(ms / 3600000).toFixed(1)}h`;
}

function renderProjectStatsHtml(projName) {
  const stats = computeProjectStats(projName);
  const parts = [];
  if (stats.activeCount > 0) parts.push(`<span class="pstat-active">${stats.activeCount}A</span>`);
  if (stats.idleCount > 0) parts.push(`<span class="pstat-idle">${stats.idleCount}I</span>`);
  if (stats.offlineCount > 0) parts.push(`<span class="pstat-offline">${stats.offlineCount}O</span>`);
  parts.push(`<span class="pstat-tools">${stats.totalToolCalls} tools</span>`);
  if (stats.avgSessionMs > 0) parts.push(`<span class="pstat-session">avg ${formatDuration(stats.avgSessionMs)}</span>`);
  if (stats.crashCount > 0) parts.push(`<span class="pstat-crash">${stats.crashCount} crash${stats.crashCount !== 1 ? 'es' : ''}</span>`);

  let html = `<span class="project-stats-row">${parts.join('<span class="pstat-sep">|</span>')}</span>`;

  if (stats.topTools.length > 0) {
    const maxCount = stats.topTools[0][1];
    const bars = stats.topTools.map(([name, count]) =>
      `<span class="pstat-tool-item"><span class="pstat-tool-name">${esc(shortToolName(name))}</span><span class="pstat-tool-bar"><span class="pstat-tool-fill" style="width:${(count / maxCount) * 100}%"></span></span><span class="pstat-tool-count">${count}</span></span>`
    ).join('');
    html += `<span class="project-tools-row">${bars}</span>`;
  }

  return html;
}

// ============================================================
// Search/Filter helpers (Phase 6)
// ============================================================
function matchesSearch(agent, state) {
  if (!searchFilter) return true;
  const q = searchFilter.toLowerCase();
  return (
    agent.agentId.toLowerCase().includes(q) ||
    agent.agentType.toLowerCase().includes(q) ||
    agent.project.toLowerCase().includes(q) ||
    (state && state.currentTask && state.currentTask.toLowerCase().includes(q))
  );
}

function getFilteredAgents() {
  return agentRegistry.filter(a => matchesSearch(a, agentStates[a.agentId]));
}

function sortAgents(agents) {
  const statusOrder = { active: 0, idle: 1, offline: 2 };
  return [...agents].sort((a, b) => {
    const sa = agentStates[a.agentId] || { status: 'offline' };
    const sb = agentStates[b.agentId] || { status: 'offline' };
    return (statusOrder[sa.status] ?? 2) - (statusOrder[sb.status] ?? 2)
      || a.agentType.localeCompare(b.agentType);
  });
}

// ============================================================
// Theme Switcher
// ============================================================
let currentTheme = localStorage.getItem('agents-hq-theme') || 'neon';

function applyTheme(name, skipRender) {
  currentTheme = name;
  document.body.setAttribute('data-theme', name);
  localStorage.setItem('agents-hq-theme', name);

  // Update dropdown active state
  document.querySelectorAll('.theme-option').forEach(opt => {
    opt.classList.toggle('active', opt.dataset.theme === name);
  });

  // Re-render canvas-based views (they read colors from CSS vars)
  if (!skipRender) {
    renderCurrentLayout();
    if (selectedAgentId) renderAgentDetail();
    refreshAiFrame();   // rebuild an open AI-formatted iframe with the new theme vars
  }
}

document.getElementById('theme-btn').addEventListener('click', (e) => {
  e.stopPropagation();
  document.getElementById('theme-dropdown').classList.toggle('open');
  document.getElementById('cleanup-dropdown').classList.remove('open');
  document.getElementById('notify-dropdown')?.classList.remove('open');
  document.getElementById('layout-dropdown').classList.remove('open');
});

document.addEventListener('click', () => {
  document.getElementById('theme-dropdown').classList.remove('open');
  document.getElementById('cleanup-dropdown').classList.remove('open');
  document.getElementById('notify-dropdown')?.classList.remove('open');
  document.getElementById('layout-dropdown').classList.remove('open');
  document.getElementById('tts-queue-panel')?.classList.remove('open');
});

document.querySelectorAll('.theme-option').forEach(opt => {
  opt.addEventListener('click', (e) => {
    e.stopPropagation();
    applyTheme(opt.dataset.theme);
    document.getElementById('theme-dropdown').classList.remove('open');
  });
});

// Apply saved theme on load (skip render - canvas not ready yet)
applyTheme(currentTheme, true);

// ============================================================
// Cleanup Switcher
// ============================================================
document.getElementById('cleanup-btn').addEventListener('click', (e) => {
  e.stopPropagation();
  document.getElementById('cleanup-dropdown').classList.toggle('open');
  document.getElementById('theme-dropdown').classList.remove('open');
  document.getElementById('notify-dropdown')?.classList.remove('open');
  document.getElementById('layout-dropdown').classList.remove('open');
});

const CLEANUP_ACTIONS = {
  'offline-agents': { url: '/api/cleanup/offline-agents', done: 'Offline agents removed' },
  'offline-projects': { url: '/api/cleanup/offline-projects', done: 'Inactive projects removed' },
  'reset-all': { url: '/api/reset', done: 'Everything removed', confirm: 'Click again to remove everything' }
};

document.querySelectorAll('.cleanup-option[data-action]').forEach(opt => {
  const action = CLEANUP_ACTIONS[opt.dataset.action];
  const label = opt.textContent;
  let armedTimer = null;
  const disarm = () => {
    clearTimeout(armedTimer);
    armedTimer = null;
    opt.textContent = label;
  };
  opt.addEventListener('click', async (e) => {
    e.stopPropagation();
    if (action.confirm && !armedTimer) {
      opt.textContent = action.confirm;
      armedTimer = setTimeout(disarm, 4000);
      return;
    }
    disarm();
    document.getElementById('cleanup-dropdown').classList.remove('open');
    try {
      const res = await fetch(action.url, { method: 'POST' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      voiceToast(action.done);
    } catch (err) {
      voiceToast(`Cleanup failed: ${err.message}`);
    }
  });
});

// ============================================================
// Auto-Clean
// ============================================================
let autoCleanInterval = parseInt(localStorage.getItem('agents-hq-autoclean')) || 0;
let autoCleanTimer = null;

function updateAutoCleanUI() {
  const btn = document.getElementById('cleanup-btn');
  document.querySelectorAll('.auto-clean-option').forEach(opt => {
    const val = parseInt(opt.dataset.interval);
    opt.classList.toggle('selected', val === autoCleanInterval);
  });
  if (autoCleanInterval > 0) {
    btn.classList.add('autoclean-active');
    const label = autoCleanInterval < 3600000
      ? `${autoCleanInterval / 60000}M`
      : `${autoCleanInterval / 3600000}H`;
    btn.textContent = `CLEAN · ${label}`;
  } else {
    btn.classList.remove('autoclean-active');
    btn.textContent = 'CLEAN';
  }
}

function startAutoClean() {
  if (autoCleanTimer) clearInterval(autoCleanTimer);
  autoCleanTimer = null;
  if (autoCleanInterval <= 0) return;
  autoCleanTimer = setInterval(async () => {
    try {
      const res = await fetch(`/api/cleanup/offline-agents?olderThan=${autoCleanInterval}`, { method: 'POST' });
      const data = await res.json();
      if (data.removed > 0) {
        appendAutoCleanLog(data.removed);
      }
    } catch {}
  }, 60000); // check every 60s
}

function appendAutoCleanLog(count) {
  const now = new Date();
  const time = now.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const logEl = document.getElementById('activity-log');
  const entry = document.createElement('div');
  entry.className = 'log-entry log-autoclean';
  entry.innerHTML = `<span class="time">${time}</span> <span class="marker">[AUTO]</span> Cleaned ${count} offline agent${count !== 1 ? 's' : ''}`;
  logEl.prepend(entry);
}

document.querySelectorAll('.auto-clean-option').forEach(opt => {
  opt.addEventListener('click', (e) => {
    e.stopPropagation();
    autoCleanInterval = parseInt(opt.dataset.interval);
    localStorage.setItem('agents-hq-autoclean', autoCleanInterval);
    updateAutoCleanUI();
    startAutoClean();
    document.getElementById('cleanup-dropdown').classList.remove('open');
  });
});

updateAutoCleanUI();
startAutoClean();

// ============================================================
// Search / Sort / Mute controls (Phase 6)
// ============================================================
document.getElementById('agent-search').addEventListener('input', (e) => {
  searchFilter = e.target.value;
  renderCurrentLayout();
});


// ============================================================
// Notify Switcher
// ============================================================
function updateNotifyUI() {
  document.querySelectorAll('.notify-check-option').forEach(opt => {
    const on = !!notifyFlags[opt.dataset.flag];
    const mark = opt.querySelector('.check-mark');
    if (mark) mark.innerHTML = on ? SVG_CHECK_ON : SVG_CHECK_OFF;
    opt.classList.toggle('selected', on);
  });
  document.querySelectorAll('.notify-sound-option').forEach(opt => {
    opt.classList.toggle('selected', opt.dataset.sound === (notifySound ? 'on' : 'off'));
  });
}

// Masked OpenAI key status + session usage meter (refreshed when settings open).
async function refreshKeyStatus() {
  const keyStatus = document.getElementById('tts-key-status');
  if (!keyStatus) return;
  try {
    const r = await fetch('/api/config/keys').then(res => res.json());
    const o = r.openai || {};
    keyStatus.textContent = o.set
      ? `Key set · ${o.hint}${o.source === 'env' ? ' (from env)' : ''}`
      : 'No key — using free local voice';
    keyStatus.classList.toggle('set', !!o.set);
    const usageEl = document.getElementById('tts-usage');
    const chars = (r.usage && r.usage.openaiChars) || 0;
    if (usageEl) usageEl.textContent = chars
      ? `OpenAI this session: ${chars.toLocaleString()} chars (≈ $${(chars / 1e6 * 15).toFixed(3)}, approx)`
      : '';
  } catch {}
}

// The dialog currently on top, if any.
function openDialog() {
  return ['output-modal', 'shortcuts-overlay', 'settings-modal']
    .map(id => document.getElementById(id))
    .find(el => el && el.classList.contains('open')) || null;
}

// Keep Tab inside the open dialog.
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Tab') return;
  const dialog = openDialog();
  if (!dialog) return;
  const items = [...dialog.querySelectorAll('button, a[href], input, select, iframe, [tabindex="0"]')]
    .filter(el => !el.disabled && el.offsetParent !== null);
  if (items.length === 0) { e.preventDefault(); return; }
  const first = items[0], last = items[items.length - 1];
  if (!dialog.contains(document.activeElement)) { e.preventDefault(); first.focus(); }
  else if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
  else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
});

// The menu entries and settings toggles are plain divs: make them reachable and
// operable from the keyboard, and expose their state to assistive tech.
(function initOptionAccessibility() {
  const sync = (el) => {
    if (el.getAttribute('role') !== 'button') {
      el.setAttribute('aria-checked', String(el.classList.contains('selected') || el.classList.contains('active')));
    }
  };
  const observer = new MutationObserver(list => list.forEach(m => sync(m.target)));
  document.querySelectorAll('.cleanup-option, .layout-option, .theme-option, .settings-btn').forEach(el => {
    el.tabIndex = 0;
    el.setAttribute('role',
      el.querySelector('.check-mark') ? 'checkbox'
      : el.matches('.layout-option, .theme-option, .auto-clean-option, .notify-sound-option') ? 'radio'
      : 'button');
    sync(el);
    observer.observe(el, { attributes: true, attributeFilter: ['class'] });
    el.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      e.preventDefault();
      e.stopPropagation();
      el.click();
    });
  });
})();

let settingsTrigger = null;
function openSettings() {
  const m = document.getElementById('settings-modal');
  if (!m) return;
  ['theme-dropdown', 'cleanup-dropdown', 'layout-dropdown'].forEach(id => document.getElementById(id)?.classList.remove('open'));
  settingsTrigger = document.activeElement;
  m.classList.add('open');
  document.getElementById('settings-close')?.focus();
  if (typeof populateVoiceSelect === 'function') populateVoiceSelect();
  if (typeof renderTtsProjects === 'function') renderTtsProjects();
  refreshKeyStatus();
}
function closeSettings() {
  document.getElementById('settings-modal')?.classList.remove('open');
  if (settingsTrigger && settingsTrigger.isConnected) settingsTrigger.focus();
  settingsTrigger = null;
}

document.getElementById('notify-btn').addEventListener('click', (e) => {
  e.stopPropagation();
  openSettings();
});

// Line-art speaker icons (shapes, currentColor) to match the terminal UI.
const SVG_SPEAKER_ON =
  '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
  + '<path d="M4 9H7l5-4v14l-5-4H4z" fill="currentColor" stroke="none"/>'
  + '<path d="M16 9a4 4 0 0 1 0 6"/><path d="M18.5 6.5a8 8 0 0 1 0 11"/></svg>';
const SVG_SPEAKER_OFF =
  '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
  + '<path d="M4 9H7l5-4v14l-5-4H4z" fill="currentColor" stroke="none"/>'
  + '<path d="M16 9l5 6M21 9l-5 6"/></svg>';
// Same header speaker drawing, sized for inline use (log marker + queue indicator).
const SVG_SPEAKER_SM =
  '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-2px" aria-hidden="true">'
  + '<path d="M4 9H7l5-4v14l-5-4H4z" fill="currentColor" stroke="none"/>'
  + '<path d="M16 9a4 4 0 0 1 0 6"/><path d="M18.5 6.5a8 8 0 0 1 0 11"/></svg>';
// Matching pause glyph (two bars) for the paused queue indicator.
const SVG_PAUSE_SM =
  '<svg viewBox="0 0 24 24" width="13" height="13" fill="currentColor" stroke="none" style="vertical-align:-2px" aria-hidden="true">'
  + '<rect x="6" y="5" width="4" height="14" rx="1"/><rect x="14" y="5" width="4" height="14" rx="1"/></svg>';
// Shared line-art icon set — one consistent style for every icon in the UI
// (replaces the realistic emoji: bell, warning, play, checkboxes, etc.).
const _sa = 'viewBox="0 0 24 24" width="13" height="13" style="vertical-align:-2px" aria-hidden="true"';
const _stroke = 'fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"';
const SVG_PLAY_SM = `<svg ${_sa} fill="currentColor" stroke="none"><path d="M8 6l10 6-10 6z"/></svg>`;
const SVG_BELL_SM = `<svg ${_sa} ${_stroke}><path d="M18 8a6 6 0 1 0-12 0c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M10.3 21a1.9 1.9 0 0 0 3.4 0"/></svg>`;
const SVG_WARN_SM = `<svg ${_sa} ${_stroke}><path d="M12 3.5l9 16h-18z"/><path d="M12 10v4"/><path d="M12 17.2h.01"/></svg>`;
const SVG_CHECK_OFF = `<svg ${_sa} ${_stroke}><rect x="4" y="4" width="16" height="16" rx="3"/></svg>`;
const SVG_CHECK_ON = `<svg ${_sa} ${_stroke}><rect x="4" y="4" width="16" height="16" rx="3"/><path d="M8 12.5l2.5 2.5 5-6"/></svg>`;

// Mute voice (do-not-disturb): header button + 'm' shortcut
function updateMuteUI() {
  const b = document.getElementById('tts-mute-btn');
  if (!b) return;
  b.innerHTML = ttsMuted ? SVG_SPEAKER_OFF : SVG_SPEAKER_ON;
  b.classList.toggle('muted', ttsMuted);
  b.title = ttsMuted ? 'Voice muted — click to unmute (m)' : 'Mute voice (m)';
}
function toggleMute() {
  ttsMuted = !ttsMuted;
  localStorage.setItem('agents-hq-tts-muted', ttsMuted ? 'on' : 'off');
  if (ttsMuted) stopAllSpeech();      // silence anything already queued/playing
  updateMuteUI();
  if (typeof updateUnlockHint === 'function') updateUnlockHint();
}
document.getElementById('tts-mute-btn')?.addEventListener('click', (e) => { e.stopPropagation(); toggleMute(); });
// NB: updateMuteUI() is called from the init block at the end of the file —
// `ttsMuted` is declared later (let), so calling it here would hit the TDZ.
document.getElementById('settings-close')?.addEventListener('click', (e) => { e.stopPropagation(); closeSettings(); });
// Click the backdrop (not the panel) to close
document.getElementById('settings-modal')?.addEventListener('click', (e) => {
  if (e.target.id === 'settings-modal') closeSettings();
});

// ---- Output popup wiring ----
document.getElementById('agent-output-expand')?.addEventListener('click', (e) => { e.stopPropagation(); openOutputPopup(); });
document.getElementById('agent-detail-output')?.addEventListener('click', () => { if (outputTextFor(selectedAgentId)) openOutputPopup(); });
document.getElementById('output-modal-close')?.addEventListener('click', (e) => { e.stopPropagation(); closeOutputPopup(); });
document.getElementById('output-modal-copy')?.addEventListener('click', (e) => { e.stopPropagation(); copyOutputToClipboard(); });
document.getElementById('output-modal-enhance')?.addEventListener('click', (e) => { e.stopPropagation(); enhanceOutput(); });
document.getElementById('output-modal-listen')?.addEventListener('click', (e) => { e.stopPropagation(); listenToOutput(); });
document.getElementById('output-modal-history')?.addEventListener('click', (e) => { e.stopPropagation(); toggleHistoryMenu(); });
document.getElementById('output-history-menu')?.addEventListener('click', (e) => {
  e.stopPropagation();
  // The play icon replays the audio; clicking anywhere else on the row shows
  // the message inline in the popup body.
  const play = e.target.closest('.output-history-play');
  if (play) {
    fetch('/api/speak/replay', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ historyId: play.dataset.playId })
    }).catch(() => {});
    closeHistoryMenu();
    return;
  }
  const row = e.target.closest('.output-history-item');
  if (row) viewHistoryEntry(row.dataset.id);
});
document.getElementById('output-modal')?.addEventListener('click', (e) => {
  if (historyMenuOpen) closeHistoryMenu();
  if (e.target.id === 'output-modal') closeOutputPopup();
});

document.querySelectorAll('.notify-check-option').forEach(opt => {
  opt.addEventListener('click', (e) => {
    e.stopPropagation();
    const flag = opt.dataset.flag;
    notifyFlags[flag] = !notifyFlags[flag];
    saveNotifyFlags();
    updateNotifyUI();
    // keep dropdown open so user can toggle multiple
  });
});

document.querySelectorAll('.notify-sound-option').forEach(opt => {
  opt.addEventListener('click', (e) => {
    e.stopPropagation();
    notifySound = opt.dataset.sound === 'on';
    localStorage.setItem('agents-hq-notify-sound', notifySound ? 'on' : 'off');
    updateNotifyUI();
  });
});

updateNotifyUI();

// Request notification permission on first load
if (Notification.permission === 'default') {
  Notification.requestPermission().then(p => { notificationsPermission = p; });
}

// ============================================================
// DOM refs
// ============================================================
const activityLogEl = document.getElementById('activity-log');
const teamStatsEl = document.getElementById('team-stats');

// Click the "NEEDS ATTENTION" chip to jump to the next awaiting agent
teamStatsEl.addEventListener('click', (e) => {
  const chip = e.target.closest('#stat-attention-chip');
  if (!chip) return;
  e.stopPropagation();
  const awaiting = Object.entries(agentStates).filter(([, s]) => isAwaitingAttention(s));
  if (awaiting.length === 0) return;
  awaiting.sort((a, b) => new Date(a[1].awaitingSince || 0) - new Date(b[1].awaitingSince || 0));
  const nextId = awaiting[0][0];
  if (typeof openAgentDetail === 'function') openAgentDetail(nextId);
});

// ============================================================
// Sidebar resize
// ============================================================
(function initSidebarResize() {
  const handle = document.getElementById('sidebar-resize-handle');
  const sidebar = document.getElementById('sidebar');
  if (!handle || !sidebar) return;

  // Restore saved width
  const saved = localStorage.getItem('agents-hq-sidebar-width');
  if (saved) sidebar.style.width = saved + 'px';

  let dragging = false;

  handle.addEventListener('mousedown', (e) => {
    e.preventDefault();
    dragging = true;
    handle.classList.add('dragging');
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
  });

  window.addEventListener('mousemove', (e) => {
    if (!dragging) return;
    const mainRect = document.getElementById('main').getBoundingClientRect();
    const newWidth = mainRect.right - e.clientX;
    const clamped = Math.max(200, Math.min(700, newWidth));
    sidebar.style.width = clamped + 'px';
  });

  window.addEventListener('mouseup', () => {
    if (!dragging) return;
    dragging = false;
    handle.classList.remove('dragging');
    document.body.style.cursor = '';
    document.body.style.userSelect = '';
    localStorage.setItem('agents-hq-sidebar-width', parseInt(sidebar.style.width));
    renderCurrentLayout();
  });
})();

// ============================================================
// Activity log (sidebar) show/hide toggle
// ============================================================
function setSidebarHidden(hidden, skipRender) {
  const btn = document.getElementById('sidebar-toggle-btn');
  const main = document.getElementById('main');
  if (!main) return;
  main.classList.toggle('sidebar-hidden', hidden);
  if (btn) {
    btn.classList.toggle('collapsed', hidden);
    btn.setAttribute('aria-pressed', String(hidden));
    btn.title = (hidden ? 'Show' : 'Hide') + ' activity log (l)';
  }
  localStorage.setItem('agents-hq-sidebar-hidden', hidden ? 'on' : 'off');
  if (!skipRender) renderCurrentLayout();
}

function toggleSidebar() {
  const main = document.getElementById('main');
  if (main) setSidebarHidden(!main.classList.contains('sidebar-hidden'));
}

(function initSidebarToggle() {
  const btn = document.getElementById('sidebar-toggle-btn');
  if (btn) btn.addEventListener('click', toggleSidebar);
  // Restore saved state (layout renders later via switchLayout)
  setSidebarHidden(localStorage.getItem('agents-hq-sidebar-hidden') === 'on', true);
})();

// ============================================================
// Clickable agent names in activity log
// ============================================================
activityLogEl.addEventListener('click', (e) => {
  const ref = e.target.closest('.agent-ref');
  if (ref && ref.dataset.agentId) { openAgentDetail(ref.dataset.agentId); return; }
  const replay = e.target.closest('[data-replay-id]');
  if (replay) replaySpoken(replay.dataset.replayId);
});

// ============================================================
// Layout Switcher
// ============================================================
document.getElementById('layout-btn').addEventListener('click', (e) => {
  e.stopPropagation();
  document.getElementById('layout-dropdown').classList.toggle('open');
  document.getElementById('theme-dropdown').classList.remove('open');
  document.getElementById('cleanup-dropdown').classList.remove('open');
  document.getElementById('notify-dropdown')?.classList.remove('open');
});

document.querySelectorAll('.layout-option').forEach(opt => {
  opt.addEventListener('click', (e) => {
    e.stopPropagation();
    switchLayout(opt.dataset.layout);
    document.getElementById('layout-dropdown').classList.remove('open');
  });
});

function switchLayout(name) {
  currentLayout = name;
  localStorage.setItem('agents-hq-layout', name);

  // Update options + button label
  let activeLabel = name.toUpperCase();
  document.querySelectorAll('.layout-option').forEach(b => {
    const isActive = b.dataset.layout === name;
    b.classList.toggle('active', isActive);
    if (isActive) activeLabel = b.textContent.trim();
  });
  const currentEl = document.getElementById('layout-current');
  if (currentEl) currentEl.textContent = activeLabel;

  // Toggle view containers
  document.querySelectorAll('.view-container').forEach(v => v.classList.remove('active'));
  const view = document.getElementById(`view-${name}`);
  if (view) view.classList.add('active');

  renderCurrentLayout();
}

function renderCurrentLayout() {
  switch (currentLayout) {
    case 'isometric': renderIsometric(); break;
    case 'list': renderList(); break;
    case 'cards': renderCards(); break;
    case 'graph': renderGraph(); break;
    case 'tree': renderTree(); break;
    case 'timeline': renderTimeline(); break;
  }
}

// ============================================================
// Empty State
// ============================================================
const EMPTY_HINT = 'Start a Claude Code session with the hooks installed (see INSTALL.md)';
function drawEmptyState(ctx, W, H, tv) {
  ctx.fillStyle = tv.textDim;
  ctx.font = '14px "JetBrains Mono", monospace';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText('Waiting for agents...', W / 2, H / 2 - 10);
  ctx.font = '11px "JetBrains Mono", monospace';
  ctx.fillText(EMPTY_HINT, W / 2, H / 2 + 14);
}

// ============================================================
// HQ View — Full 3D Canvas Renderer
// ============================================================
const isoCanvas = document.getElementById('iso-grid');
const isoCtx = isoCanvas.getContext('2d');

// 3D scene parameters
const TILE_SIZE = 55;
const SPHERE_RADIUS = 20;
const CAMERA_DIST = 900;
const BASE_TILT = 35;

// Interactive transform state
const isoTransform = { rotX: 0, rotY: 0, scale: 1, panX: 0, panY: 0 };
const isoResetBtn = document.getElementById('iso-reset');

// Projected agent positions for hit-testing
let projectedAgents = [];

// Particles (screen-space, drawn on top)
const particles = [];
for (let i = 0; i < 25; i++) {
  particles.push({
    x: Math.random(), y: Math.random(),
    speed: 0.0002 + Math.random() * 0.0005,
    size: 1 + Math.random() * 2,
    alpha: 0.1 + Math.random() * 0.3,
    phase: Math.random() * Math.PI * 2
  });
}

function getThemeVars() {
  const s = getComputedStyle(document.body);
  return {
    tileR: parseInt(s.getPropertyValue('--grid-tile-r')) || 18,
    tileG: parseInt(s.getPropertyValue('--grid-tile-g')) || 58,
    tileB: parseInt(s.getPropertyValue('--grid-tile-b')) || 28,
    lineColor: s.getPropertyValue('--grid-line-color').trim(),
    glowInner: s.getPropertyValue('--grid-glow-inner').trim(),
    glowMid: s.getPropertyValue('--grid-glow-mid').trim(),
    particle: s.getPropertyValue('--particle-color').trim(),
    clusterBg: s.getPropertyValue('--graph-cluster-bg').trim(),
    deptLabel: s.getPropertyValue('--graph-dept-label').trim(),
    graphLine: s.getPropertyValue('--graph-line').trim(),
    graphLineCross: s.getPropertyValue('--graph-line-cross').trim(),
    graphNameActive: s.getPropertyValue('--graph-name-active').trim(),
    graphNameDim: s.getPropertyValue('--graph-name-dim').trim(),
    textMuted: s.getPropertyValue('--text-muted').trim(),
    textDim: s.getPropertyValue('--text-dim').trim(),
    accent: s.getPropertyValue('--accent').trim(),
  };
}

// ---- 3D Math ----
function rotateY3D(x, y, z, deg) {
  const r = deg * Math.PI / 180;
  const cos = Math.cos(r), sin = Math.sin(r);
  return { x: x * cos + z * sin, y, z: -x * sin + z * cos };
}

function rotateX3D(x, y, z, deg) {
  const r = deg * Math.PI / 180;
  const cos = Math.cos(r), sin = Math.sin(r);
  return { x, y: y * cos - z * sin, z: y * sin + z * cos };
}

function transform3D(x, y, z) {
  const totalRotX = BASE_TILT + isoTransform.rotX;
  let p = rotateY3D(x, y, z, isoTransform.rotY);
  p = rotateX3D(p.x, p.y, p.z, totalRotX);
  return p;
}

function project(x, y, z, cx, cy) {
  const scale = CAMERA_DIST / (CAMERA_DIST + z) * isoTransform.scale;
  return { sx: cx + x * scale, sy: cy + y * scale, scale, z };
}

// ---- Sphere Drawing (Phase 4: dynamic glow) ----
function drawSphere(ctx, sx, sy, r, color, abbrev, status, agentId) {
  const opacity = status === 'offline' ? 0.5 : status === 'idle' ? 0.7 : 1.0;

  // Phase 4: activity-based glow
  if (status === 'active') {
    const recentCount = getRecentToolCount(agentId, 30000);
    const glowIntensity = Math.min(0.4, 0.15 + recentCount * 0.025);
    const glowRadius = r * (1.5 + Math.min(0.5, recentCount * 0.05));

    const glow = ctx.createRadialGradient(sx, sy, r * 0.8, sx, sy, glowRadius);
    glow.addColorStop(0, color.replace(')', `, ${glowIntensity})`).replace('rgb(', 'rgba('));
    glow.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = glow;
    ctx.beginPath();
    ctx.arc(sx, sy, glowRadius, 0, Math.PI * 2);
    ctx.fill();
  }

  // Shadow on floor
  ctx.fillStyle = 'rgba(0,0,0,0.25)';
  ctx.beginPath();
  ctx.ellipse(sx + r * 0.15, sy + r * 0.9, r * 0.7, r * 0.2, 0, 0, Math.PI * 2);
  ctx.fill();

  ctx.save();
  ctx.globalAlpha = opacity;

  // Main sphere body with 3D shading
  const hlx = sx - r * 0.3, hly = sy - r * 0.3;
  const grad = ctx.createRadialGradient(hlx, hly, r * 0.05, sx, sy, r);
  grad.addColorStop(0, 'rgba(255,255,255,0.85)');
  grad.addColorStop(0.25, color);
  grad.addColorStop(0.75, darkenColor(color, 0.5));
  grad.addColorStop(1, darkenColor(color, 0.25));
  ctx.fillStyle = grad;
  ctx.beginPath();
  ctx.arc(sx, sy, r, 0, Math.PI * 2);
  ctx.fill();

  // Rim light
  const rim = ctx.createRadialGradient(sx, sy - r * 0.1, r * 0.75, sx, sy, r);
  rim.addColorStop(0, 'rgba(255,255,255,0)');
  rim.addColorStop(0.9, 'rgba(255,255,255,0)');
  rim.addColorStop(1, 'rgba(255,255,255,0.08)');
  ctx.fillStyle = rim;
  ctx.beginPath();
  ctx.arc(sx, sy, r, 0, Math.PI * 2);
  ctx.fill();

  // Abbreviation text
  ctx.fillStyle = '#fff';
  ctx.font = `bold ${Math.round(r * 0.7)}px 'JetBrains Mono', monospace`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(abbrev, sx, sy + 1);

  ctx.restore();

  if (agentId && agentId === keyboardSelectedAgentId) {
    ctx.save();
    ctx.strokeStyle = getThemeVars().accent;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(sx, sy, r + 4, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();
  }

  // Attention red dot (top-right) — agent is waiting on user input mid-task.
  const aState = agentId ? agentStates[agentId] : null;
  if (isAwaitingAttention(aState)) {
    const color = '#ff3b30';
    const dotR = Math.max(3, r * 0.36);
    const dx = sx + r * 0.72;
    const dy = sy - r * 0.72;
    const pulse = 0.7 + 0.3 * Math.sin(Date.now() / 250);
    ctx.save();
    ctx.shadowColor = color;
    ctx.shadowBlur = dotR * 2.4 * pulse;
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.arc(dx, dy, dotR, 0, Math.PI * 2);
    ctx.fill();
    ctx.shadowBlur = 0;
    ctx.lineWidth = Math.max(1, dotR * 0.3);
    ctx.strokeStyle = '#070a12';
    ctx.stroke();
    ctx.restore();
  }
}

function darkenColor(color, factor) {
  const m = color.match(/^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i);
  if (m) {
    const r = Math.round(parseInt(m[1], 16) * factor);
    const g = Math.round(parseInt(m[2], 16) * factor);
    const b = Math.round(parseInt(m[3], 16) * factor);
    return `rgb(${r},${g},${b})`;
  }
  return color;
}

// ---- Phase 4: Activity rate helpers ----
function getRecentToolCount(agentId, windowMs) {
  const timeline = agentToolTimeline[agentId];
  if (!timeline || timeline.length === 0) return 0;
  const cutoff = Date.now() - windowMs;
  let count = 0;
  for (let i = timeline.length - 1; i >= 0; i--) {
    if (timeline[i].time >= cutoff) count++;
    else break;
  }
  return count;
}

function getPulsePeriod(agentId) {
  const count = getRecentToolCount(agentId, 30000);
  if (count > 10) return 500;
  if (count > 5) return 1000;
  if (count > 0) return 1500;
  return 2500;
}

// ---- Dynamic project-based layout ----
function agentToWorld(agent) {
  const layout = computeProjectLayout();
  const zone = layout.zones[agent.project];
  if (!zone || !zone.agents[agent.agentId]) {
    // Fallback: center of grid
    return { x: 0, y: 0, z: 0 };
  }
  const pos = zone.agents[agent.agentId];
  const wx = (pos.col - layout.gridCols / 2) * TILE_SIZE;
  const wz = (pos.row - layout.gridRows / 2) * TILE_SIZE;
  return { x: wx, y: 0, z: wz };
}

// ---- Main 3D Scene Draw ----
function draw3DScene() {
  const ctx = isoCtx;
  const W = isoCanvas.width, H = isoCanvas.height;
  ctx.clearRect(0, 0, W, H);
  const tv = getThemeVars();
  const cx = W * 0.5 + isoTransform.panX, cy = H * 0.44 + isoTransform.panY;

  if (agentRegistry.length === 0) {
    drawEmptyState(ctx, W, H, tv);
    // Still draw particles
    drawParticles(ctx, W, H, tv);
    return;
  }

  const layout = computeProjectLayout();
  const GRID_COLS = layout.gridCols;
  const GRID_ROWS = layout.gridRows;

  // Background glow
  const bgGlow = ctx.createRadialGradient(cx, cy, 0, cx, cy, Math.max(W, H) * 0.55);
  bgGlow.addColorStop(0, tv.glowInner);
  bgGlow.addColorStop(0.5, tv.glowMid);
  bgGlow.addColorStop(1, 'rgba(0, 0, 0, 0)');
  ctx.fillStyle = bgGlow;
  ctx.fillRect(0, 0, W, H);

  // Collect all drawables for depth sorting
  const drawables = [];
  const halfGrid = (GRID_COLS - 1) / 2;
  const maxDist = Math.sqrt(2) * halfGrid;

  // Floor tiles
  for (let r = 0; r < GRID_ROWS; r++) {
    for (let c = 0; c < GRID_COLS; c++) {
      const wx = (c - GRID_COLS / 2) * TILE_SIZE;
      const wz = (r - GRID_ROWS / 2) * TILE_SIZE;
      const hs = TILE_SIZE * 0.48;

      const corners3D = [
        { x: wx, y: 0, z: wz - hs },
        { x: wx + hs, y: 0, z: wz },
        { x: wx, y: 0, z: wz + hs },
        { x: wx - hs, y: 0, z: wz }
      ];

      const projected = corners3D.map(p => {
        const t = transform3D(p.x, p.y, p.z);
        return project(t.x, t.y, t.z, cx, cy);
      });

      const centerT = transform3D(wx, 0, wz);
      const depth = centerT.z;

      const dc = Math.sqrt((c - halfGrid) ** 2 + (r - halfGrid) ** 2);
      const brightness = Math.max(0, 1 - dc / maxDist);
      const alpha = 0.12 + brightness * 0.30;
      const shade = (r + c) % 2 === 0 ? 1 : 0.75;

      drawables.push({
        type: 'tile', depth, draw: () => {
          ctx.beginPath();
          ctx.moveTo(projected[0].sx, projected[0].sy);
          for (let i = 1; i < 4; i++) ctx.lineTo(projected[i].sx, projected[i].sy);
          ctx.closePath();
          ctx.fillStyle = `rgba(${Math.round(tv.tileR * shade)}, ${Math.round(tv.tileG * shade)}, ${Math.round(tv.tileB * shade)}, ${alpha})`;
          ctx.fill();
          ctx.strokeStyle = tv.lineColor.replace(/[\d.]+\)$/, `${alpha * 0.5})`);
          ctx.lineWidth = 0.5;
          ctx.stroke();
        }
      });
    }
  }

  // Agent spheres
  const newProjected = [];
  for (const agent of agentRegistry) {
    const state = agentStates[agent.agentId] || { status: 'offline' };
    const wp = agentToWorld(agent);
    const sphereY = -SPHERE_RADIUS;
    const t = transform3D(wp.x, sphereY, wp.z);
    const p = project(t.x, t.y, t.z, cx, cy);
    const r = SPHERE_RADIUS * p.scale;

    newProjected.push({ id: agent.agentId, sx: p.sx, sy: p.sy, r });

    // Phase 6: dim non-matching agents in isometric view
    const matches = matchesSearch(agent, state);
    const displayName = getDisplayName(agent);
    drawables.push({
      type: 'agent', depth: t.z, draw: () => {
        ctx.save();
        if (!matches && searchFilter) ctx.globalAlpha = 0.2;
        drawSphere(ctx, p.sx, p.sy, r, agent.color, agent.abbreviation, state.status, agent.agentId);
        ctx.fillStyle = state.status === 'offline' ? tv.textDim : tv.textMuted;
        ctx.font = `${Math.round(r * 0.45)}px 'JetBrains Mono', monospace`;
        ctx.textAlign = 'center';
        ctx.fillText(displayName, p.sx, p.sy + r + Math.round(r * 0.55));
        ctx.restore();
      }
    });
  }
  projectedAgents = newProjected;

  // Project labels on the floor
  const pm = cachedProjectMap || buildProjectMap();
  for (const [projName, projData] of Object.entries(layout.zones)) {
    const wx = (projData.originCol - GRID_COLS / 2) * TILE_SIZE - TILE_SIZE * 0.5;
    const wz = (projData.originRow - GRID_ROWS / 2) * TILE_SIZE;
    const t = transform3D(wx, -5, wz);
    const p = project(t.x, t.y, t.z, cx, cy);

    // Project label (large)
    drawables.push({
      type: 'label', depth: t.z, draw: () => {
        ctx.fillStyle = tv.accent;
        ctx.font = `bold ${Math.max(10, Math.round(13 * p.scale))}px 'JetBrains Mono', monospace`;
        ctx.textAlign = 'left';
        const truncated = projName.length > 20 ? projName.substring(0, 18) + '..' : projName;
        ctx.fillText(truncated.toUpperCase(), p.sx, p.sy);
      }
    });
  }

  // Sort back-to-front
  drawables.sort((a, b) => b.depth - a.depth);
  for (const d of drawables) d.draw();

  // Particles
  drawParticles(ctx, W, H, tv);

  // Phase 5: Mini-map
  drawMinimap(ctx, W, H, layout, cx, cy);
}

let particlesDrawnAt = 0;
function drawParticles(ctx, W, H, tv) {
  const now = Date.now();
  // Speeds are per 60fps frame; scale so the drift doesn't depend on frame rate.
  const frames = Math.min(6, (now - particlesDrawnAt) / (1000 / 60));
  particlesDrawnAt = now;
  for (const p of particles) {
    const flicker = 0.5 + 0.5 * Math.sin(now * 0.001 + p.phase);
    ctx.fillStyle = `rgba(${tv.particle}, ${p.alpha * flicker})`;
    ctx.beginPath();
    ctx.arc(p.x * W, p.y * H, p.size * flicker, 0, Math.PI * 2);
    ctx.fill();
    p.y -= p.speed * frames;
    if (p.y < -0.05) { p.y = 1.05; p.x = Math.random(); }
  }
}

// ============================================================
// Phase 5: Mini-map
// ============================================================
function drawMinimap(ctx, W, H, layout, cx, cy) {
  const isZoomed = isoTransform.scale > 1.3;
  const isPanned = Math.abs(isoTransform.panX) > 30 || Math.abs(isoTransform.panY) > 30;
  if (!isZoomed && !isPanned) return;
  if (agentRegistry.length === 0) return;

  const mmW = 150, mmH = 100;
  const mmX = 16, mmY = H - mmH - 16;

  // Background
  ctx.save();
  ctx.globalAlpha = 0.7;
  ctx.fillStyle = 'rgba(0,0,0,0.6)';
  ctx.strokeStyle = 'rgba(255,255,255,0.15)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.roundRect(mmX, mmY, mmW, mmH, 4);
  ctx.fill();
  ctx.stroke();
  ctx.globalAlpha = 1;

  // Compute scale to fit all agents in minimap
  const GRID_COLS = layout.gridCols;
  const GRID_ROWS = layout.gridRows;
  const mapScale = Math.min((mmW - 20) / (GRID_COLS * TILE_SIZE), (mmH - 20) / (GRID_ROWS * TILE_SIZE));
  const mapCx = mmX + mmW / 2;
  const mapCy = mmY + mmH / 2;

  // Draw agent dots
  for (const agent of agentRegistry) {
    const state = agentStates[agent.agentId] || { status: 'offline' };
    const wp = agentToWorld(agent);
    const dx = wp.x * mapScale + mapCx;
    const dy = wp.z * mapScale + mapCy;

    let dotColor;
    if (state.status === 'active') dotColor = agent.color;
    else if (state.status === 'idle') dotColor = '#f5a623';
    else dotColor = '#555';

    ctx.fillStyle = dotColor;
    ctx.beginPath();
    ctx.arc(dx, dy, 3, 0, Math.PI * 2);
    ctx.fill();
  }

  // Viewport rectangle
  const vpHalfW = (W / 2) / isoTransform.scale * mapScale;
  const vpHalfH = (H / 2) / isoTransform.scale * mapScale;
  const vpCx = mapCx - isoTransform.panX / isoTransform.scale * mapScale;
  const vpCy = mapCy - isoTransform.panY / isoTransform.scale * mapScale;

  ctx.strokeStyle = 'rgba(255,255,255,0.4)';
  ctx.lineWidth = 1;
  ctx.strokeRect(vpCx - vpHalfW, vpCy - vpHalfH, vpHalfW * 2, vpHalfH * 2);

  ctx.restore();
}

// ---- Frame pacing ----
// The canvas views only pulse and drift while nobody touches them, which 20fps
// covers. Dragging, zooming, keys and message animations get the full rate.
const AMBIENT_FRAME_MS = 50;
let lastFrameAt = 0;
let fullRateUntil = 0;
['pointerdown', 'pointermove', 'wheel', 'touchmove', 'keydown'].forEach(type => {
  window.addEventListener(type, () => { fullRateUntil = performance.now() + 600; }, { passive: true });
});

function frameDue(now) {
  const fullRate = now < fullRateUntil || (currentLayout === 'graph' && messageAnimations.length > 0);
  if (!fullRate && now - lastFrameAt < AMBIENT_FRAME_MS - 4) return false;
  lastFrameAt = now;
  return true;
}

// ---- Public API for layout system ----
function renderIsometric() {
  lastFrameAt = 0;   // resizing clears the canvas
  isoCanvas.width = isoCanvas.parentElement.clientWidth;
  isoCanvas.height = isoCanvas.parentElement.clientHeight;
}

function updateIsometric() {
  // No-op: draw3DScene runs every frame and reads agentStates directly
}

function animateIso(now) {
  if (currentLayout === 'isometric' && frameDue(now)) draw3DScene();
  requestAnimationFrame(animateIso);
}

// ---- HQ View Interaction Handlers (3D orbit) ----
(function initIsoInteraction() {
  const view = document.getElementById('view-isometric');
  let dragMode = null;
  let dragStartX = 0, dragStartY = 0;
  let startRotX = 0, startRotY = 0;
  let startPanX = 0, startPanY = 0;
  let lastPinchDist = 0;

  function syncResetBtn() {
    const isDefault = isoTransform.rotX === 0 && isoTransform.rotY === 0
      && isoTransform.scale === 1 && isoTransform.panX === 0 && isoTransform.panY === 0;
    isoResetBtn.classList.toggle('visible', !isDefault);
  }

  view.addEventListener('mousedown', (e) => {
    if (e.target.closest('.iso-reset-btn')) return;
    const isPan = e.button === 1 || (e.button === 0 && e.altKey);
    if (!isPan) {
      const rect = isoCanvas.getBoundingClientRect();
      const mx = e.clientX - rect.left, my = e.clientY - rect.top;
      for (const a of projectedAgents) {
        if (Math.hypot(mx - a.sx, my - a.sy) <= a.r) return;
      }
    }
    dragMode = isPan ? 'pan' : 'rotate';
    dragStartX = e.clientX;
    dragStartY = e.clientY;
    if (dragMode === 'pan') {
      startPanX = isoTransform.panX;
      startPanY = isoTransform.panY;
    } else {
      startRotX = isoTransform.rotX;
      startRotY = isoTransform.rotY;
    }
    view.classList.add('dragging');
    e.preventDefault();
  });

  window.addEventListener('mousemove', (e) => {
    if (!dragMode) {
      const rect = isoCanvas.getBoundingClientRect();
      const mx = e.clientX - rect.left, my = e.clientY - rect.top;
      let overAgent = false;
      for (const a of projectedAgents) {
        if (Math.hypot(mx - a.sx, my - a.sy) <= a.r) { overAgent = true; break; }
      }
      if (view.contains(e.target)) {
        isoCanvas.style.cursor = overAgent ? 'pointer' : e.altKey ? 'move' : 'grab';
      }
      return;
    }
    const dx = e.clientX - dragStartX;
    const dy = e.clientY - dragStartY;
    if (dragMode === 'pan') {
      isoTransform.panX = startPanX + dx;
      isoTransform.panY = startPanY + dy;
    } else {
      isoTransform.rotY = startRotY - dx * 0.3;
      isoTransform.rotX = Math.max(-40, Math.min(40, startRotX + dy * 0.3));
    }
    syncResetBtn();
  });

  window.addEventListener('mouseup', () => {
    if (dragMode) {
      dragMode = null;
      view.classList.remove('dragging');
    }
  });

  isoCanvas.addEventListener('click', (e) => {
    const rect = isoCanvas.getBoundingClientRect();
    const mx = e.clientX - rect.left, my = e.clientY - rect.top;
    const sorted = [...projectedAgents].sort((a, b) => b.r - a.r);
    for (const a of sorted) {
      if (Math.hypot(mx - a.sx, my - a.sy) <= a.r) {
        openAgentDetail(a.id);
        return;
      }
    }
  });

  view.addEventListener('contextmenu', (e) => e.preventDefault());
  view.addEventListener('auxclick', (e) => e.preventDefault());

  view.addEventListener('wheel', (e) => {
    e.preventDefault();
    const delta = e.deltaY > 0 ? 0.93 : 1.07;
    isoTransform.scale = Math.max(0.4, Math.min(2.5, isoTransform.scale * delta));
    syncResetBtn();
  }, { passive: false });

  // Touch support
  view.addEventListener('touchstart', (e) => {
    if (e.target.closest('.iso-reset-btn')) return;
    if (e.touches.length === 1) {
      dragMode = 'rotate';
      dragStartX = e.touches[0].clientX;
      dragStartY = e.touches[0].clientY;
      startRotX = isoTransform.rotX;
      startRotY = isoTransform.rotY;
    } else if (e.touches.length === 2) {
      dragMode = null;
      lastPinchDist = Math.hypot(
        e.touches[1].clientX - e.touches[0].clientX,
        e.touches[1].clientY - e.touches[0].clientY
      );
    }
  }, { passive: true });

  view.addEventListener('touchmove', (e) => {
    if (e.touches.length === 1 && dragMode === 'rotate') {
      const dx = e.touches[0].clientX - dragStartX;
      const dy = e.touches[0].clientY - dragStartY;
      isoTransform.rotY = startRotY - dx * 0.3;
      isoTransform.rotX = Math.max(-40, Math.min(40, startRotX + dy * 0.3));
      syncResetBtn();
    } else if (e.touches.length === 2) {
      const dist = Math.hypot(
        e.touches[1].clientX - e.touches[0].clientX,
        e.touches[1].clientY - e.touches[0].clientY
      );
      if (lastPinchDist > 0) {
        isoTransform.scale = Math.max(0.4, Math.min(2.5, isoTransform.scale * (dist / lastPinchDist)));
        syncResetBtn();
      }
      lastPinchDist = dist;
    }
    e.preventDefault();
  }, { passive: false });

  view.addEventListener('touchend', () => { dragMode = null; lastPinchDist = 0; });

  isoResetBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    const start = { ...isoTransform };
    const duration = 400;
    const t0 = performance.now();
    function animateReset(now) {
      const t = Math.min(1, (now - t0) / duration);
      if (t >= 1) {
        isoTransform.rotX = 0;
        isoTransform.rotY = 0;
        isoTransform.scale = 1;
        isoTransform.panX = 0;
        isoTransform.panY = 0;
      } else {
        const ease = t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
        isoTransform.rotX = start.rotX * (1 - ease);
        isoTransform.rotY = start.rotY * (1 - ease);
        isoTransform.scale = start.scale + (1 - start.scale) * ease;
        isoTransform.panX = start.panX * (1 - ease);
        isoTransform.panY = start.panY * (1 - ease);
        requestAnimationFrame(animateReset);
      }
      syncResetBtn();
    }
    requestAnimationFrame(animateReset);
  });
})();

// ============================================================
// List View (Phase 6: search, sort, collapse)
// ============================================================
function renderList() {
  const body = document.getElementById('list-body');
  body.innerHTML = '';

  const filtered = getFilteredAgents();
  if (filtered.length === 0 && agentRegistry.length === 0) {
    body.innerHTML = `<div class="list-empty-state">Waiting for agents...<br><small>${EMPTY_HINT}</small></div>`;
    return;
  }
  if (filtered.length === 0) {
    body.innerHTML = '<div class="list-empty-state">No matching agents</div>';
    return;
  }

  const pm = buildProjectMap();
  const projects = Object.keys(pm).sort();

  for (const projName of projects) {
    const projectAgents = sortAgents(
      filtered.filter(a => a.project === projName)
    );
    if (projectAgents.length === 0) continue;

    // Project header row
    const header = document.createElement('div');
    header.className = 'list-project-header';
    const isCollapsed = collapsedProjects.has(projName);
    const truncated = projName.length > 30 ? projName.substring(0, 28) + '..' : projName;
    const arrow = isCollapsed ? '\u25b6' : '\u25bc';
    header.innerHTML = `<span class="collapse-arrow">${arrow}</span> ${esc(truncated.toUpperCase())} <span class="project-agent-count">(${projectAgents.length})</span>${isCollapsed ? '' : '<br>' + renderProjectStatsHtml(projName)}`;
    header.title = projName;
    header.style.cursor = 'pointer';
    header.addEventListener('click', () => {
      if (collapsedProjects.has(projName)) collapsedProjects.delete(projName);
      else collapsedProjects.add(projName);
      renderList();
    });
    body.appendChild(header);

    if (isCollapsed) continue;

    for (const agent of projectAgents) {
      const state = agentStates[agent.agentId] || { status: 'offline' };
      const row = document.createElement('div');
      row.id = `list-agent-${agent.agentId}`;
      fillListRow(row, agent, state);
      attachAgentClick(row, agent.agentId);
      body.appendChild(row);
    }
  }
  applyTtsAgentMarkers();
  applyKeyboardSelection();
}

function fillListRow(row, agent, state) {
  const attn = isAwaitingAttention(state);
  row.className = `list-row ${state.status}${attn ? ' awaiting-user' : ''}`;

  const timeSince = state.lastActivity ? getTimeSince(state.lastActivity) : '\u2014';
  const taskText = state.currentTask ? esc(state.currentTask) : '\u2014';
  const toolHtml = state.currentTool ? `<span class="tool-badge" title="${esc(state.currentTool)}">${esc(shortToolName(state.currentTool))}</span>` : '\u2014';
  const displayName = esc(getDisplayName(agent));
  const attnBadge = attn
    ? `<span class="attn-badge" title="${esc(state.awaitingMessage || 'Waiting on user input')}">${SVG_WARN_SM} ATTN</span>`
    : '';

  row.innerHTML = `
    <span class="list-col col-status"><span class="status-dot"></span><span class="status-text">${state.status}</span>${attnBadge}</span>
    <span class="list-col col-agent"><span class="agent-abbr" style="background:${esc(agent.color)}">${esc(agent.abbreviation)}</span>${displayName}</span>
    <span class="list-col col-type">${esc(agent.agentType)}</span>
    <span class="list-col col-task"><span class="task-text" title="${taskText}">${taskText}</span></span>
    <span class="list-col col-tool">${toolHtml}</span>
    <span class="list-col col-time"><span class="time-text">${timeSince}</span></span>
  `;
}

function updateList(agentId) {
  const row = document.getElementById(`list-agent-${agentId}`);
  if (!row) { renderList(); return; }
  const agent = getAgentById(agentId);
  if (!agent) return;
  const state = agentStates[agentId] || { status: 'offline' };
  fillListRow(row, agent, state);
  applyKeyboardSelection();
  row.classList.add('list-row-flash');
  setTimeout(() => row.classList.remove('list-row-flash'), 1000);
}

// ============================================================
// Cards View (Phase 6: search, sort, collapse)
// ============================================================
function renderCards() {
  const container = document.getElementById('cards-container');
  container.innerHTML = '';

  const filtered = getFilteredAgents();
  if (filtered.length === 0 && agentRegistry.length === 0) {
    container.innerHTML = `<div class="cards-empty-state">Waiting for agents...<br><small>${EMPTY_HINT}</small></div>`;
    return;
  }
  if (filtered.length === 0) {
    container.innerHTML = '<div class="cards-empty-state">No matching agents</div>';
    return;
  }

  const pm = buildProjectMap();
  const projects = Object.keys(pm).sort();

  for (const projName of projects) {
    const projectAgents = sortAgents(
      filtered.filter(a => a.project === projName)
    );
    if (projectAgents.length === 0) continue;

    // Project section header
    const header = document.createElement('div');
    header.className = 'cards-project-header';
    const isCollapsed = collapsedProjects.has(projName);
    const truncated = projName.length > 30 ? projName.substring(0, 28) + '..' : projName;
    const arrow = isCollapsed ? '\u25b6' : '\u25bc';
    header.innerHTML = `<span class="collapse-arrow">${arrow}</span> ${esc(truncated.toUpperCase())} <span class="project-agent-count">(${projectAgents.length})</span>${isCollapsed ? '' : '<br>' + renderProjectStatsHtml(projName)}`;
    header.title = projName;
    header.style.cursor = 'pointer';
    header.addEventListener('click', () => {
      if (collapsedProjects.has(projName)) collapsedProjects.delete(projName);
      else collapsedProjects.add(projName);
      renderCards();
    });
    container.appendChild(header);

    if (isCollapsed) continue;

    for (const agent of projectAgents) {
      const state = agentStates[agent.agentId] || { status: 'offline' };
      const card = createCard(agent, state);
      container.appendChild(card);
    }
  }
  applyTtsAgentMarkers();
  applyKeyboardSelection();
}

function createCard(agent, state) {
  const attn = isAwaitingAttention(state);
  const card = document.createElement('div');
  card.className = `agent-card ${state.status}${attn ? ' awaiting-user' : ''}`;
  card.id = `card-agent-${agent.agentId}`;
  card.style.setProperty('--agent-color', agent.color);

  const timeSince = state.lastActivity ? getTimeSince(state.lastActivity) : '\u2014';
  const taskText = state.currentTask ? esc(state.currentTask) : 'No active task';
  const toolHtml = state.currentTool ? `<span class="card-tool" title="${esc(state.currentTool)}">${esc(shortToolName(state.currentTool))}</span>` : '';
  const statusLabel = state.status.toUpperCase();
  const displayName = esc(getDisplayName(agent));
  const attnBanner = attn
    ? `<div class="card-attn-banner" title="${esc(state.awaitingMessage || '')}">${SVG_WARN_SM} NEEDS YOUR INPUT${state.awaitingMessage ? ` \u00b7 ${esc(state.awaitingMessage)}` : ''}</div>`
    : '';

  card.innerHTML = `
    <div class="card-header">
      <div class="card-orb">${esc(agent.abbreviation)}</div>
      <div class="card-info">
        <div class="card-name">${displayName}</div>
        <div class="card-dept">${esc(agent.agentType)}</div>
      </div>
      <span class="card-status-badge">${statusLabel}</span>
    </div>
    ${attnBanner}
    <div class="card-task">${taskText}</div>
    <div class="card-footer">
      <div>${toolHtml}</div>
      <span class="card-time">${timeSince}</span>
    </div>
  `;
  attachAgentClick(card, agent.agentId);
  return card;
}

function updateCards(agentId) {
  const agent = getAgentById(agentId);
  if (!agent) return;
  const state = agentStates[agentId] || { status: 'offline' };
  const old = document.getElementById(`card-agent-${agentId}`);
  const card = createCard(agent, state);
  if (old) { old.replaceWith(card); applyKeyboardSelection(); }
  else renderCards();
}

// ============================================================
// Tree View
// ============================================================
let collapsedTreeNodes = new Set();

function buildAgentTree() {
  const nodeMap = {};
  const roots = [];
  const orphans = [];

  for (const agent of agentRegistry) {
    nodeMap[agent.agentId] = { agent, state: agentStates[agent.agentId] || { status: 'offline' }, children: [] };
  }

  for (const agent of agentRegistry) {
    const node = nodeMap[agent.agentId];
    const state = node.state;
    const parentId = state.parentAgentId;
    const sessionId = state.sessionId || agent.sessionId;
    const isLead = agent.agentId === sessionId || agent.agentType === 'lead';

    if (parentId && parentId !== agent.agentId && nodeMap[parentId]) {
      nodeMap[parentId].children.push(node);
    } else if (!isLead && sessionId && sessionId !== agent.agentId && nodeMap[sessionId] && nodeMap[sessionId].agent.project === agent.project) {
      nodeMap[sessionId].children.push(node);
    } else if (isLead) {
      roots.push(node);
    } else {
      orphans.push(node);
    }
  }

  // Sort children by status then type
  const statusOrder = { active: 0, idle: 1, offline: 2 };
  const sortNodes = (nodes) => nodes.sort((a, b) => {
    const sa = statusOrder[a.state.status] ?? 2;
    const sb = statusOrder[b.state.status] ?? 2;
    return sa - sb || a.agent.agentType.localeCompare(b.agent.agentType);
  });

  sortNodes(roots);
  sortNodes(orphans);
  const sortAll = (node) => { sortNodes(node.children); node.children.forEach(sortAll); };
  roots.forEach(sortAll);

  return { roots, orphans };
}

function renderTreeNode(node, depth, container) {
  const { agent, state, children } = node;
  const hasChildren = children.length > 0;
  const isCollapsed = collapsedTreeNodes.has(agent.agentId);
  const displayName = esc(getDisplayName(agent));
  const timeSince = state.lastActivity ? getTimeSince(state.lastActivity) : '\u2014';
  const toolHtml = state.currentTool ? `<span class="tool-badge" title="${esc(state.currentTool)}">${esc(shortToolName(state.currentTool))}</span>` : '';

  const attn = isAwaitingAttention(state);
  const row = document.createElement('div');
  row.className = `tree-node ${state.status}${attn ? ' awaiting-user' : ''}`;
  row.id = `tree-agent-${agent.agentId}`;
  row.style.paddingLeft = `${16 + depth * 20}px`;

  const toggleArrow = hasChildren ? (isCollapsed ? '\u25b6' : '\u25bc') : '';
  const childCount = hasChildren ? `<span class="tree-children-count">(${children.length})</span>` : '';
  const attnBadge = attn
    ? `<span class="attn-badge" title="${esc(state.awaitingMessage || 'Waiting on user input')}">${SVG_WARN_SM} ATTN</span>`
    : '';

  row.innerHTML = `
    <span class="tree-toggle">${toggleArrow}</span>
    <span class="status-dot"></span>
    <span class="agent-abbr" style="background:${esc(agent.color)}">${esc(agent.abbreviation)}</span>
    <span class="tree-agent-name">${displayName}</span>
    ${childCount}
    <span class="tree-agent-type">${esc(agent.agentType)}</span>
    ${attnBadge}
    ${toolHtml}
    <span class="time-text">${timeSince}</span>
  `;

  if (hasChildren) {
    row.querySelector('.tree-toggle').addEventListener('click', (e) => {
      e.stopPropagation();
      if (collapsedTreeNodes.has(agent.agentId)) collapsedTreeNodes.delete(agent.agentId);
      else collapsedTreeNodes.add(agent.agentId);
      renderTree();
    });
  }

  attachAgentClick(row, agent.agentId);
  container.appendChild(row);

  if (hasChildren && !isCollapsed) {
    for (const child of children) {
      renderTreeNode(child, depth + 1, container);
    }
  }
}

function renderTree() {
  const container = document.getElementById('tree-container');
  container.innerHTML = '';

  const filtered = getFilteredAgents();
  if (filtered.length === 0 && agentRegistry.length === 0) {
    container.innerHTML = `<div class="tree-empty-state">Waiting for agents...<br><small>${EMPTY_HINT}</small></div>`;
    return;
  }
  if (filtered.length === 0) {
    container.innerHTML = '<div class="tree-empty-state">No matching agents</div>';
    return;
  }

  const tree = buildAgentTree();
  const pm = buildProjectMap();
  const projects = Object.keys(pm).sort();

  // While searching, keep the matches plus the parents that lead to them.
  const filteredIds = new Set(filtered.map(a => a.agentId));
  const prune = (nodes) => nodes.filter(n => {
    n.children = prune(n.children);
    return filteredIds.has(n.agent.agentId) || n.children.length > 0;
  });
  const roots = prune(tree.roots);
  const orphans = prune(tree.orphans);

  for (const projName of projects) {
    const projRoots = roots.filter(n => n.agent.project === projName);
    if (projRoots.length === 0) continue;

    const header = document.createElement('div');
    header.className = 'tree-project-header';
    const isCollapsed = collapsedProjects.has(projName);
    const truncated = projName.length > 30 ? projName.substring(0, 28) + '..' : projName;
    const arrow = isCollapsed ? '\u25b6' : '\u25bc';
    const agentCount = agentRegistry.filter(a => a.project === projName).length;
    header.innerHTML = `<span class="collapse-arrow">${arrow}</span> ${esc(truncated.toUpperCase())} <span class="project-agent-count">(${agentCount})</span>`;
    header.addEventListener('click', () => {
      if (collapsedProjects.has(projName)) collapsedProjects.delete(projName);
      else collapsedProjects.add(projName);
      renderTree();
    });
    container.appendChild(header);

    if (isCollapsed) continue;

    for (const root of projRoots) {
      renderTreeNode(root, 0, container);
    }
  }

  if (orphans.length > 0) {
    const header = document.createElement('div');
    header.className = 'tree-orphan-header';
    header.textContent = `ORPHANED AGENTS (${orphans.length})`;
    container.appendChild(header);
    for (const orphan of orphans) {
      renderTreeNode(orphan, 0, container);
    }
  }
  applyKeyboardSelection();
}

function updateTree(agentId) {
  renderTree();
}

// ============================================================
// Timeline View (Gantt)
// ============================================================
const tlCanvas = document.getElementById('timeline-canvas');
const tlCtx = tlCanvas.getContext('2d');
const tlResetBtn = document.getElementById('timeline-reset');
const tlTransform = { panX: 0, panY: 0, scaleX: 1 };

function buildTimelineSpans() {
  const spans = {};
  for (const agent of agentRegistry) {
    const id = agent.agentId;
    const state = agentStates[id] || { status: 'offline' };
    const logs = state.eventLog || [];
    const agentSpans = [];

    if (logs.length === 0) {
      if (state.sessionStart) {
        agentSpans.push({ start: new Date(state.sessionStart).getTime(), end: null, status: state.status });
      } else if (state.lastActivity) {
        agentSpans.push({ start: new Date(state.lastActivity).getTime(), end: new Date(state.lastActivity).getTime() + 1000, status: 'offline' });
      }
    } else {
      let currentSpan = null;
      for (const log of logs) {
        const time = new Date(log.time).getTime();
        if (!currentSpan) {
          currentSpan = { start: time, end: null, status: log.newStatus || 'active' };
        } else if (log.newStatus && log.newStatus !== currentSpan.status) {
          currentSpan.end = time;
          agentSpans.push(currentSpan);
          currentSpan = { start: time, end: null, status: log.newStatus };
        }
      }
      if (currentSpan) {
        if (state.status === 'offline' && !currentSpan.end) {
          currentSpan.end = state.lastActivity ? new Date(state.lastActivity).getTime() : Date.now();
        }
        agentSpans.push(currentSpan);
      }
    }

    spans[id] = agentSpans;
  }
  return spans;
}

function drawTimeline() {
  const ctx = tlCtx;
  const W = tlCanvas.width, H = tlCanvas.height;
  ctx.clearRect(0, 0, W, H);
  const tv = getThemeVars();

  if (agentRegistry.length === 0) {
    drawEmptyState(ctx, W, H, tv);
    return;
  }

  const LABEL_W = 160;
  const HEADER_H = 36;
  const ROW_H = 32;
  const PROJECT_H = 28;

  const spans = buildTimelineSpans();

  // Compute time range
  let minTime = Infinity, maxTime = -Infinity;
  for (const agentSpans of Object.values(spans)) {
    for (const s of agentSpans) {
      if (s.start < minTime) minTime = s.start;
      const end = s.end || Date.now();
      if (end > maxTime) maxTime = end;
    }
  }
  if (minTime === Infinity) { minTime = Date.now() - 60000; maxTime = Date.now(); }
  const timeRange = Math.max(1000, maxTime - minTime);

  // Time-to-X conversion
  const chartW = W - LABEL_W;
  const timeToX = (t) => LABEL_W + ((t - minTime) / timeRange) * chartW * tlTransform.scaleX + tlTransform.panX;

  // Build rows grouped by project
  const pm = buildProjectMap();
  const projects = Object.keys(pm).sort();
  const rows = [];

  for (const projName of projects) {
    const isCollapsed = collapsedProjects.has(projName);
    rows.push({ type: 'project', name: projName, collapsed: isCollapsed });
    if (isCollapsed) continue;

    const projectAgents = sortAgents(agentRegistry.filter(a => a.project === projName));
    for (const agent of projectAgents) {
      rows.push({ type: 'agent', agent, spans: spans[agent.agentId] || [] });
    }
  }

  // Background
  ctx.fillStyle = tv.glowInner.replace(/[\d.]+\)$/, '0.03)');
  ctx.fillRect(0, 0, W, H);

  // Draw header
  ctx.fillStyle = 'rgba(0,0,0,0.3)';
  ctx.fillRect(0, 0, W, HEADER_H);
  ctx.strokeStyle = tv.lineColor;
  ctx.lineWidth = 0.5;
  ctx.beginPath();
  ctx.moveTo(0, HEADER_H);
  ctx.lineTo(W, HEADER_H);
  ctx.stroke();

  // Time axis labels
  const visibleStartTime = minTime - (tlTransform.panX / (chartW * tlTransform.scaleX)) * timeRange;
  const visibleDuration = timeRange / tlTransform.scaleX;

  let tickInterval;
  if (visibleDuration < 120000) tickInterval = 10000;        // 10s
  else if (visibleDuration < 600000) tickInterval = 60000;   // 1m
  else if (visibleDuration < 3600000) tickInterval = 300000; // 5m
  else if (visibleDuration < 14400000) tickInterval = 1800000; // 30m
  else tickInterval = 3600000; // 1h

  const firstTick = Math.ceil(minTime / tickInterval) * tickInterval;
  ctx.fillStyle = tv.textDim;
  ctx.font = '9px "JetBrains Mono", monospace';
  ctx.textAlign = 'center';

  for (let t = firstTick; t <= maxTime; t += tickInterval) {
    const x = timeToX(t);
    if (x < LABEL_W || x > W) continue;

    ctx.fillStyle = tv.textDim;
    const d = new Date(t);
    let label;
    if (tickInterval >= 3600000) label = d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
    else if (tickInterval >= 60000) label = d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
    else label = d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    ctx.fillText(label, x, 14);

    // Grid line
    ctx.strokeStyle = tv.lineColor.replace(/[\d.]+\)$/, '0.15)');
    ctx.beginPath();
    ctx.moveTo(x, HEADER_H);
    ctx.lineTo(x, H);
    ctx.stroke();
  }

  // Now line
  const nowX = timeToX(Date.now());
  if (nowX >= LABEL_W && nowX <= W) {
    ctx.strokeStyle = tv.accent;
    ctx.lineWidth = 1;
    ctx.setLineDash([4, 4]);
    ctx.beginPath();
    ctx.moveTo(nowX, 0);
    ctx.lineTo(nowX, H);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = tv.accent;
    ctx.font = 'bold 8px "JetBrains Mono", monospace';
    ctx.textAlign = 'center';
    ctx.fillText('NOW', nowX, HEADER_H - 4);
  }

  // Draw rows
  let y = HEADER_H + tlTransform.panY;

  // Status colors from CSS
  const statusColors = {
    active: getComputedStyle(document.body).getPropertyValue('--status-active').trim(),
    idle: getComputedStyle(document.body).getPropertyValue('--status-idle').trim(),
    offline: getComputedStyle(document.body).getPropertyValue('--status-offline').trim()
  };

  for (const row of rows) {
    if (y > H) break;

    if (row.type === 'project') {
      if (y + PROJECT_H > HEADER_H) {
        ctx.fillStyle = 'rgba(0,0,0,0.2)';
        ctx.fillRect(0, y, W, PROJECT_H);
        ctx.fillStyle = tv.accent;
        ctx.font = 'bold 10px "JetBrains Mono", monospace';
        ctx.textAlign = 'left';
        const arrow = row.collapsed ? '\u25b6' : '\u25bc';
        const truncated = row.name.length > 20 ? row.name.substring(0, 18) + '..' : row.name;
        ctx.fillText(`${arrow} ${truncated.toUpperCase()}`, 12, y + 18);
      }
      y += PROJECT_H;
      continue;
    }

    if (y + ROW_H < HEADER_H) { y += ROW_H; continue; }

    const agent = row.agent;
    const state = agentStates[agent.agentId] || { status: 'offline' };
    const displayName = getDisplayName(agent);

    // Row background (alternating)
    ctx.fillStyle = 'rgba(0,0,0,0.05)';
    ctx.fillRect(0, y, W, ROW_H);

    // Label area background
    ctx.fillStyle = 'rgba(0,0,0,0.15)';
    ctx.fillRect(0, y, LABEL_W, ROW_H);

    // Status dot
    const dotColor = statusColors[state.status] || statusColors.offline;
    ctx.fillStyle = dotColor;
    ctx.beginPath();
    ctx.arc(16, y + ROW_H / 2, 3, 0, Math.PI * 2);
    ctx.fill();

    // Agent abbreviation badge
    ctx.fillStyle = agent.color;
    const badgeX = 28, badgeY = y + ROW_H / 2 - 8;
    ctx.beginPath();
    ctx.roundRect(badgeX, badgeY, 30, 16, 2);
    ctx.fill();

    // Attention red dot on badge (top-right corner)
    if (isAwaitingAttention(state)) {
      const color = '#ff3b30';
      const pulse = 0.6 + 0.4 * Math.sin(Date.now() / 250);
      ctx.save();
      ctx.shadowColor = color;
      ctx.shadowBlur = 7 * pulse;
      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.arc(badgeX + 30, badgeY, 4.5, 0, Math.PI * 2);
      ctx.fill();
      ctx.shadowBlur = 0;
      ctx.lineWidth = 1;
      ctx.strokeStyle = '#070a12';
      ctx.stroke();
      ctx.restore();
    }
    ctx.fillStyle = '#fff';
    ctx.font = 'bold 8px "JetBrains Mono", monospace';
    ctx.textAlign = 'center';
    ctx.fillText(agent.abbreviation, badgeX + 15, y + ROW_H / 2 + 3);

    // Agent name
    ctx.fillStyle = state.status === 'offline' ? tv.textDim : tv.textMuted;
    ctx.font = '10px "JetBrains Mono", monospace';
    ctx.textAlign = 'left';
    ctx.fillText(displayName, 64, y + ROW_H / 2 + 3);

    // Separator
    ctx.strokeStyle = tv.lineColor.replace(/[\d.]+\)$/, '0.1)');
    ctx.lineWidth = 0.5;
    ctx.beginPath();
    ctx.moveTo(LABEL_W, y);
    ctx.lineTo(LABEL_W, y + ROW_H);
    ctx.stroke();

    // Draw spans
    for (const span of row.spans) {
      const x1 = Math.max(LABEL_W, timeToX(span.start));
      const x2 = timeToX(span.end || Date.now());
      if (x2 < LABEL_W || x1 > W) continue;

      const barH = 14;
      const barY = y + (ROW_H - barH) / 2;
      const color = statusColors[span.status] || statusColors.offline;
      const alpha = span.status === 'active' ? 0.7 : span.status === 'idle' ? 0.4 : 0.15;

      ctx.fillStyle = color;
      ctx.globalAlpha = alpha;
      ctx.beginPath();
      ctx.roundRect(x1, barY, Math.max(2, x2 - x1), barH, 2);
      ctx.fill();
      ctx.globalAlpha = 1;

      // Pulsing edge for open spans
      if (!span.end && span.status === 'active') {
        const pulse = 0.3 + 0.7 * (0.5 + 0.5 * Math.sin(Date.now() / 500));
        ctx.fillStyle = color;
        ctx.globalAlpha = pulse;
        ctx.fillRect(x2 - 3, barY, 3, barH);
        ctx.globalAlpha = 1;
      }
    }

    // Row border
    ctx.strokeStyle = tv.lineColor.replace(/[\d.]+\)$/, '0.08)');
    ctx.beginPath();
    ctx.moveTo(0, y + ROW_H);
    ctx.lineTo(W, y + ROW_H);
    ctx.stroke();

    y += ROW_H;
  }
}

function renderTimeline() {
  lastFrameAt = 0;   // resizing clears the canvas
  tlCanvas.width = tlCanvas.parentElement.clientWidth;
  tlCanvas.height = tlCanvas.parentElement.clientHeight;
}

function animateTimeline(now) {
  if (currentLayout === 'timeline' && frameDue(now)) drawTimeline();
  requestAnimationFrame(animateTimeline);
}

// Timeline interaction
(function initTimelineInteraction() {
  const view = document.getElementById('view-timeline');
  let dragging = false;
  let dragStartX = 0, dragStartY = 0;
  let startPanX = 0, startPanY = 0;

  function syncResetBtn() {
    const isDefault = tlTransform.panX === 0 && tlTransform.panY === 0 && tlTransform.scaleX === 1;
    tlResetBtn.classList.toggle('visible', !isDefault);
  }

  view.addEventListener('mousedown', (e) => {
    if (e.target.closest('.iso-reset-btn')) return;
    dragging = true;
    dragStartX = e.clientX;
    dragStartY = e.clientY;
    startPanX = tlTransform.panX;
    startPanY = tlTransform.panY;
    view.classList.add('dragging');
    e.preventDefault();
  });

  window.addEventListener('mousemove', (e) => {
    if (!dragging) return;
    tlTransform.panX = startPanX + (e.clientX - dragStartX);
    tlTransform.panY = startPanY + (e.clientY - dragStartY);
    syncResetBtn();
  });

  window.addEventListener('mouseup', () => {
    if (dragging) { dragging = false; view.classList.remove('dragging'); }
  });

  view.addEventListener('wheel', (e) => {
    e.preventDefault();
    const delta = e.deltaY > 0 ? 0.9 : 1.1;
    const oldScale = tlTransform.scaleX;
    tlTransform.scaleX = Math.max(0.5, Math.min(20, oldScale * delta));
    // Zoom toward cursor
    const rect = tlCanvas.getBoundingClientRect();
    const mx = e.clientX - rect.left - 160; // offset by label width
    tlTransform.panX = mx - (mx - tlTransform.panX) * (tlTransform.scaleX / oldScale);
    syncResetBtn();
  }, { passive: false });

  tlResetBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    const start = { ...tlTransform };
    const duration = 400;
    const t0 = performance.now();
    function animateReset(now) {
      const t = Math.min(1, (now - t0) / duration);
      if (t >= 1) {
        tlTransform.panX = 0; tlTransform.panY = 0; tlTransform.scaleX = 1;
      } else {
        const ease = t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
        tlTransform.panX = start.panX * (1 - ease);
        tlTransform.panY = start.panY * (1 - ease);
        tlTransform.scaleX = start.scaleX + (1 - start.scaleX) * ease;
        requestAnimationFrame(animateReset);
      }
      syncResetBtn();
    }
    requestAnimationFrame(animateReset);
  });

  // Click on label area to open agent detail
  tlCanvas.addEventListener('click', (e) => {
    const rect = tlCanvas.getBoundingClientRect();
    const mx = e.clientX - rect.left;
    const my = e.clientY - rect.top;

    if (mx > 160) return; // Only handle label column clicks

    const HEADER_H = 36, ROW_H = 32, PROJECT_H = 28;
    const pm = buildProjectMap();
    const projects = Object.keys(pm).sort();
    let y = HEADER_H + tlTransform.panY;

    for (const projName of projects) {
      const isCollapsed = collapsedProjects.has(projName);

      if (my >= y && my < y + PROJECT_H) {
        // Clicked on project header - toggle collapse
        if (collapsedProjects.has(projName)) collapsedProjects.delete(projName);
        else collapsedProjects.add(projName);
        return;
      }
      y += PROJECT_H;
      if (isCollapsed) continue;

      const projectAgents = sortAgents(agentRegistry.filter(a => a.project === projName));
      for (const agent of projectAgents) {
        if (my >= y && my < y + ROW_H) {
          openAgentDetail(agent.agentId);
          return;
        }
        y += ROW_H;
      }
    }
  });
})();

// ============================================================
// Graph View (Phase 2: message animations, Phase 4: dynamic pulses)
// ============================================================
const graphCanvas = document.getElementById('graph-canvas');
const graphCtx = graphCanvas.getContext('2d');
const graphResetBtn = document.getElementById('graph-reset');
let graphNodes = [];
let projectedGraphNodes = [];

const GRAPH_BASE_TILT = 15;
const GRAPH_CAM_DIST = 1100;
const graphTransform = { rotX: 0, rotY: 0, scale: 1, panX: 0, panY: 0 };

function graphTransform3D(x, y, z) {
  const totalRotX = GRAPH_BASE_TILT + graphTransform.rotX;
  let p = rotateY3D(x, y, z, graphTransform.rotY);
  p = rotateX3D(p.x, p.y, p.z, totalRotX);
  return p;
}

function graphProject(x, y, z, cx, cy) {
  const scale = GRAPH_CAM_DIST / (GRAPH_CAM_DIST + z) * graphTransform.scale;
  return { sx: cx + x * scale, sy: cy + y * scale, scale, z };
}

function initGraphNodes() {
  // Two-level clustering: projects as outer ring, types as inner clusters
  const pm = buildProjectMap();
  const projects = Object.keys(pm);
  graphNodes = [];

  if (projects.length === 0) return;

  const cx = graphCanvas.width / 2;
  const cy = graphCanvas.height / 2;

  // Count total agents to scale the layout
  let totalAgents = 0;
  for (const proj of projects) {
    for (const t of Object.values(pm[proj].types)) totalAgents += t.instances.length;
  }

  // Scale project radius with agent count so large swarms get more room
  const baseRadius = Math.min(cx, cy) * 0.55;
  const projectRadius = baseRadius + Math.max(0, totalAgents - 10) * 4;

  const NODE_RADIUS = 26;
  // Minimum spacing: enough that two nodes (radius 26 each) + labels don't overlap
  const MIN_NODE_GAP = NODE_RADIUS * 2.5; // ~65px between centers

  projects.forEach((projName, pi) => {
    const projAngle = (pi / projects.length) * Math.PI * 2 - Math.PI / 2;
    const projX = Math.cos(projAngle) * projectRadius;
    const projZ = Math.sin(projAngle) * projectRadius;

    const types = Object.keys(pm[projName].types);
    // Scale type spread with the number of types and their sizes
    const maxInstInProject = Math.max(...types.map(t => pm[projName].types[t].instances.length));
    const typeSpread = 50 + types.length * 20 + maxInstInProject * 8;

    types.forEach((typeName, ti) => {
      const typeAngle = (ti / types.length) * Math.PI * 2 + 0.3;
      const typeX = projX + Math.cos(typeAngle) * typeSpread;
      const typeZ = projZ + Math.sin(typeAngle) * typeSpread;

      const instances = pm[projName].types[typeName].instances;
      const count = instances.length;

      // For ring layout: ensure circumference provides enough gap
      // circumference = 2*PI*r, each node needs MIN_NODE_GAP of arc
      const minRingRadius = (count * MIN_NODE_GAP) / (2 * Math.PI);
      const instSpread = count <= 1 ? 0 : Math.max(35, minRingRadius);

      instances.forEach((agentId, ii) => {
        const instAngle = (ii / count) * Math.PI * 2;
        const agent = getAgentById(agentId);
        if (!agent) return;

        graphNodes.push({
          id: agentId,
          project: projName,
          agentType: typeName,
          color: agent.color,
          abbreviation: agent.abbreviation,
          name: getDisplayName(agent),
          wx: typeX + Math.cos(instAngle) * instSpread,
          wz: typeZ + Math.sin(instAngle) * instSpread,
          radius: NODE_RADIUS
        });
      });
    });
  });
}

// Phase 2: Message count between agents for line thickness
function getMessageCount(fromId, toId) {
  let count = 0;
  for (const msg of agentMessages) {
    if ((msg.fromId === fromId && msg.toId === toId) ||
        (msg.fromId === toId && msg.toId === fromId)) {
      count++;
    }
  }
  return count;
}

function queueMessageAnimation(fromId, toId) {
  messageAnimations.push({
    fromId,
    toId,
    startTime: Date.now(),
    duration: 1500
  });
}

function drawGraph() {
  const ctx = graphCtx;
  const tv = getThemeVars();
  const W = graphCanvas.width, H = graphCanvas.height;
  ctx.clearRect(0, 0, W, H);

  if (graphNodes.length === 0) {
    drawEmptyState(ctx, W, H, tv);
    return;
  }

  const cx = W / 2 + graphTransform.panX;
  const cy = H / 2 + graphTransform.panY;

  // Group nodes by project
  const projGroups = {};
  const projected = [];
  for (const node of graphNodes) {
    // Phase 6: skip filtered-out nodes from graph (dim them)
    const state = agentStates[node.id] || { status: 'offline' };
    const agent = getAgentById(node.id);
    const matches = agent ? matchesSearch(agent, state) : true;

    const t = graphTransform3D(node.wx, 0, node.wz);
    const p = graphProject(t.x, t.y, t.z, cx, cy);
    const r = node.radius * p.scale;
    const proj = { ...node, sx: p.sx, sy: p.sy, r, depth: t.z, matches };
    projected.push(proj);
    if (!projGroups[node.project]) projGroups[node.project] = [];
    projGroups[node.project].push(proj);
  }
  projectedGraphNodes = projected;

  const drawables = [];

  // Project cluster glows and labels
  for (const [projName, nodes] of Object.entries(projGroups)) {
    let avgSx = 0, avgSy = 0, avgDepth = 0, avgScale = 0;
    let topSy = Infinity;
    for (const n of nodes) {
      avgSx += n.sx; avgSy += n.sy; avgDepth += n.depth; avgScale += n.r / n.radius;
      if (n.sy - n.r < topSy) topSy = n.sy - n.r;
    }
    avgSx /= nodes.length; avgSy /= nodes.length;
    avgDepth /= nodes.length; avgScale /= nodes.length;
    const glowR = 140 * avgScale;

    drawables.push({
      depth: avgDepth + 100,
      draw: () => {
        const glow = ctx.createRadialGradient(avgSx, avgSy, 0, avgSx, avgSy, glowR);
        glow.addColorStop(0, tv.clusterBg);
        glow.addColorStop(1, tv.clusterBg.replace(/[\d.]+\)$/, '0)'));
        ctx.fillStyle = glow;
        ctx.beginPath();
        ctx.arc(avgSx, avgSy, glowR, 0, Math.PI * 2);
        ctx.fill();

        // Project label above topmost node
        ctx.fillStyle = tv.accent;
        ctx.font = `bold ${Math.max(9, Math.round(12 * avgScale))}px "JetBrains Mono", monospace`;
        ctx.textAlign = 'center';
        const truncated = projName.length > 20 ? projName.substring(0, 18) + '..' : projName;
        ctx.fillText(truncated.toUpperCase(), avgSx, topSy - 14 * avgScale);
      }
    });

    // Intra-project connections (within same type)
    const typeGroups = {};
    for (const n of nodes) {
      if (!typeGroups[n.agentType]) typeGroups[n.agentType] = [];
      typeGroups[n.agentType].push(n);
    }

    for (const typeNodes of Object.values(typeGroups)) {
      for (let i = 0; i < typeNodes.length; i++) {
        for (let j = i + 1; j < typeNodes.length; j++) {
          const lineDepth = Math.max(typeNodes[i].depth, typeNodes[j].depth);
          // Phase 2: line width based on message count
          const msgCount = getMessageCount(typeNodes[i].id, typeNodes[j].id);
          const lineW = Math.min(4, 1.5 + msgCount * 0.3);
          const lineAlpha = Math.min(1, 0.45 + msgCount * 0.05);
          drawables.push({
            depth: lineDepth + 50,
            draw: () => {
              ctx.beginPath();
              ctx.moveTo(typeNodes[i].sx, typeNodes[i].sy);
              ctx.lineTo(typeNodes[j].sx, typeNodes[j].sy);
              ctx.strokeStyle = tv.graphLine.replace(/[\d.]+\)$/, `${lineAlpha})`);
              ctx.lineWidth = lineW;
              ctx.stroke();
            }
          });
        }
      }
    }
  }

  // Cross-project connections
  const projKeys = Object.keys(projGroups);
  for (let i = 0; i < projKeys.length; i++) {
    for (let j = i + 1; j < projKeys.length; j++) {
      const a = projGroups[projKeys[i]];
      const b = projGroups[projKeys[j]];
      let minDist = Infinity, bestA, bestB;
      for (const na of a) {
        for (const nb of b) {
          const d = Math.hypot(na.sx - nb.sx, na.sy - nb.sy);
          if (d < minDist) { minDist = d; bestA = na; bestB = nb; }
        }
      }
      if (bestA && bestB) {
        const lineDepth = Math.max(bestA.depth, bestB.depth);
        const msgCount = getMessageCount(bestA.id, bestB.id);
        const lineW = Math.min(3, 1 + msgCount * 0.3);
        drawables.push({
          depth: lineDepth + 50,
          draw: () => {
            ctx.beginPath();
            ctx.moveTo(bestA.sx, bestA.sy);
            ctx.lineTo(bestB.sx, bestB.sy);
            ctx.strokeStyle = tv.graphLineCross;
            ctx.lineWidth = lineW;
            ctx.setLineDash([4, 8]);
            ctx.stroke();
            ctx.setLineDash([]);
          }
        });
      }
    }
  }

  // Agent spheres with Phase 4 dynamic pulse
  const now = Date.now();
  for (const node of projected) {
    const state = agentStates[node.id] || { status: 'offline' };
    const status = state.status;
    const isActive = status === 'active';

    drawables.push({
      depth: node.depth,
      draw: () => {
        ctx.save();
        if (!node.matches && searchFilter) ctx.globalAlpha = 0.2;

        if (isActive) {
          const period = getPulsePeriod(node.id);
          const pulse = ((now % period) / period);
          ctx.beginPath();
          ctx.arc(node.sx, node.sy, node.r + pulse * 15 * (node.r / node.radius), 0, Math.PI * 2);
          ctx.strokeStyle = node.color + Math.round((1 - pulse) * 60).toString(16).padStart(2, '0');
          ctx.lineWidth = 2;
          ctx.stroke();
        }

        drawSphere(ctx, node.sx, node.sy, node.r, node.color, node.abbreviation, status, node.id);

        ctx.fillStyle = isActive ? tv.graphNameActive : tv.graphNameDim;
        ctx.font = `${Math.max(8, Math.round(10 * (node.r / node.radius)))}px "JetBrains Mono", monospace`;
        ctx.textAlign = 'center';
        ctx.fillText(node.name, node.sx, node.sy + node.r + 14 * (node.r / node.radius));
        ctx.restore();
      }
    });
  }

  // Phase 2: Message animations (traveling dots)
  const activeAnims = [];
  for (const anim of messageAnimations) {
    const elapsed = now - anim.startTime;
    if (elapsed > anim.duration) continue;
    activeAnims.push(anim);

    const progress = elapsed / anim.duration;
    const fromNode = projected.find(n => n.id === anim.fromId);
    const toNode = projected.find(n => n.id === anim.toId);
    if (!fromNode || !toNode) continue;

    const dx = toNode.sx - fromNode.sx;
    const dy = toNode.sy - fromNode.sy;
    const dotX = fromNode.sx + dx * progress;
    const dotY = fromNode.sy + dy * progress;

    drawables.push({
      depth: -1000, // draw on top
      draw: () => {
        ctx.fillStyle = tv.accent;
        ctx.beginPath();
        ctx.arc(dotX, dotY, 4, 0, Math.PI * 2);
        ctx.fill();
        // Trail
        ctx.globalAlpha = 0.3;
        ctx.beginPath();
        ctx.arc(dotX - dx * 0.03, dotY - dy * 0.03, 3, 0, Math.PI * 2);
        ctx.fill();
        ctx.globalAlpha = 1;
      }
    });
  }
  messageAnimations = activeAnims;

  drawables.sort((a, b) => b.depth - a.depth);
  for (const d of drawables) d.draw();
}

function renderGraph() {
  lastFrameAt = 0;   // resizing clears the canvas
  graphCanvas.width = graphCanvas.parentElement.clientWidth;
  graphCanvas.height = graphCanvas.parentElement.clientHeight;
  initGraphNodes();
}

function animateGraph(now) {
  if (currentLayout === 'graph' && frameDue(now)) drawGraph();
  requestAnimationFrame(animateGraph);
}

// ---- Graph View Interaction Handlers ----
(function initGraphInteraction() {
  const view = document.getElementById('view-graph');
  let dragMode = null;
  let dragStartX = 0, dragStartY = 0;
  let startRotX = 0, startRotY = 0;
  let startPanX = 0, startPanY = 0;
  let lastPinchDist = 0;

  function syncResetBtn() {
    const isDefault = graphTransform.rotX === 0 && graphTransform.rotY === 0
      && graphTransform.scale === 1 && graphTransform.panX === 0 && graphTransform.panY === 0;
    graphResetBtn.classList.toggle('visible', !isDefault);
  }

  view.addEventListener('mousedown', (e) => {
    if (e.target.closest('.iso-reset-btn')) return;
    const isPan = e.button === 1 || (e.button === 0 && e.altKey);
    if (!isPan) {
      const rect = graphCanvas.getBoundingClientRect();
      const mx = e.clientX - rect.left, my = e.clientY - rect.top;
      for (const a of projectedGraphNodes) {
        if (Math.hypot(mx - a.sx, my - a.sy) <= a.r) return;
      }
    }
    dragMode = isPan ? 'pan' : 'rotate';
    dragStartX = e.clientX;
    dragStartY = e.clientY;
    if (dragMode === 'pan') {
      startPanX = graphTransform.panX;
      startPanY = graphTransform.panY;
    } else {
      startRotX = graphTransform.rotX;
      startRotY = graphTransform.rotY;
    }
    view.classList.add('dragging');
    e.preventDefault();
  });

  window.addEventListener('mousemove', (e) => {
    if (!dragMode) {
      const rect = graphCanvas.getBoundingClientRect();
      const mx = e.clientX - rect.left, my = e.clientY - rect.top;
      let overAgent = false;
      for (const a of projectedGraphNodes) {
        if (Math.hypot(mx - a.sx, my - a.sy) <= a.r) { overAgent = true; break; }
      }
      if (view.contains(e.target)) {
        graphCanvas.style.cursor = overAgent ? 'pointer' : e.altKey ? 'move' : 'grab';
      }
      return;
    }
    const dx = e.clientX - dragStartX;
    const dy = e.clientY - dragStartY;
    if (dragMode === 'pan') {
      graphTransform.panX = startPanX + dx;
      graphTransform.panY = startPanY + dy;
    } else {
      graphTransform.rotY = startRotY - dx * 0.3;
      graphTransform.rotX = Math.max(-40, Math.min(40, startRotX + dy * 0.3));
    }
    syncResetBtn();
  });

  window.addEventListener('mouseup', () => {
    if (dragMode) {
      dragMode = null;
      view.classList.remove('dragging');
    }
  });

  graphCanvas.addEventListener('click', (e) => {
    const rect = graphCanvas.getBoundingClientRect();
    const mx = e.clientX - rect.left, my = e.clientY - rect.top;
    const sorted = [...projectedGraphNodes].sort((a, b) => b.r - a.r);
    for (const a of sorted) {
      if (Math.hypot(mx - a.sx, my - a.sy) <= a.r) {
        openAgentDetail(a.id);
        return;
      }
    }
  });

  view.addEventListener('contextmenu', (e) => e.preventDefault());
  view.addEventListener('auxclick', (e) => e.preventDefault());

  view.addEventListener('wheel', (e) => {
    e.preventDefault();
    const delta = e.deltaY > 0 ? 0.93 : 1.07;
    graphTransform.scale = Math.max(0.4, Math.min(2.5, graphTransform.scale * delta));
    syncResetBtn();
  }, { passive: false });

  view.addEventListener('touchstart', (e) => {
    if (e.target.closest('.iso-reset-btn')) return;
    if (e.touches.length === 1) {
      dragMode = 'rotate';
      dragStartX = e.touches[0].clientX;
      dragStartY = e.touches[0].clientY;
      startRotX = graphTransform.rotX;
      startRotY = graphTransform.rotY;
    } else if (e.touches.length === 2) {
      dragMode = null;
      lastPinchDist = Math.hypot(
        e.touches[1].clientX - e.touches[0].clientX,
        e.touches[1].clientY - e.touches[0].clientY
      );
    }
  }, { passive: true });

  view.addEventListener('touchmove', (e) => {
    if (e.touches.length === 1 && dragMode === 'rotate') {
      const dx = e.touches[0].clientX - dragStartX;
      const dy = e.touches[0].clientY - dragStartY;
      graphTransform.rotY = startRotY - dx * 0.3;
      graphTransform.rotX = Math.max(-40, Math.min(40, startRotX + dy * 0.3));
      syncResetBtn();
    } else if (e.touches.length === 2) {
      const dist = Math.hypot(
        e.touches[1].clientX - e.touches[0].clientX,
        e.touches[1].clientY - e.touches[0].clientY
      );
      if (lastPinchDist > 0) {
        graphTransform.scale = Math.max(0.4, Math.min(2.5, graphTransform.scale * (dist / lastPinchDist)));
        syncResetBtn();
      }
      lastPinchDist = dist;
    }
    e.preventDefault();
  }, { passive: false });

  view.addEventListener('touchend', () => { dragMode = null; lastPinchDist = 0; });

  graphResetBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    const start = { ...graphTransform };
    const duration = 400;
    const t0 = performance.now();
    function animateReset(now) {
      const t = Math.min(1, (now - t0) / duration);
      if (t >= 1) {
        graphTransform.rotX = 0;
        graphTransform.rotY = 0;
        graphTransform.scale = 1;
        graphTransform.panX = 0;
        graphTransform.panY = 0;
      } else {
        const ease = t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
        graphTransform.rotX = start.rotX * (1 - ease);
        graphTransform.rotY = start.rotY * (1 - ease);
        graphTransform.scale = start.scale + (1 - start.scale) * ease;
        graphTransform.panX = start.panX * (1 - ease);
        graphTransform.panY = start.panY * (1 - ease);
        requestAnimationFrame(animateReset);
      }
      syncResetBtn();
    }
    requestAnimationFrame(animateReset);
  });
})();

// ============================================================
// Agent Detail Panel (Phase 3: sparklines, uptime, avg durations)
// ============================================================
document.getElementById('agent-detail-back').addEventListener('click', closeAgentDetail);

function openAgentDetail(agentId) {
  selectedAgentId = agentId;
  document.getElementById('sidebar-global').classList.remove('active');
  document.getElementById('sidebar-agent').classList.add('active');
  renderAgentDetail();
}

function closeAgentDetail() {
  closeOutputPopup();   // the popup must never outlive its agent context
  selectedAgentId = null;
  document.getElementById('sidebar-agent').classList.remove('active');
  document.getElementById('sidebar-global').classList.add('active');
}

// After the registry is replaced: refresh the open panel, or close it if its
// agent is gone. An open output popup is left alone (closing it would cancel a
// dictation); the panel then closes together with the popup.
function syncAgentDetail() {
  if (!selectedAgentId) return;
  if (getAgentById(selectedAgentId)) renderAgentDetail();
  else if (!outputPopupOpen()) closeAgentDetail();
}

function renderAgentDetail() {
  if (!selectedAgentId) return;
  const agent = getAgentById(selectedAgentId);
  if (!agent) return;
  const state = agentStates[selectedAgentId] || { status: 'offline' };
  const logs = agentLogs[selectedAgentId] || [];
  const tools = agentToolCounts[selectedAgentId] || {};
  const durations = agentToolDurations[selectedAgentId] || {};
  const displayName = getDisplayName(agent);
  const displayNameEsc = esc(displayName);

  // Title
  document.getElementById('agent-detail-title').textContent = displayName.toUpperCase();

  // Header
  const isActive = state.status === 'active';
  document.getElementById('agent-detail-header').innerHTML = `
    <div class="detail-orb ${isActive ? 'glow' : ''}" style="--c: ${esc(agent.color)}">${esc(agent.abbreviation)}</div>
    <div class="detail-agent-info">
      <div class="detail-agent-name">${displayNameEsc}</div>
      <div class="detail-agent-dept">${esc(agent.project)}</div>
      <div class="detail-agent-cwd">${esc(agent.cwd || '')}</div>
    </div>
    <span class="detail-status-badge ${state.status}">${state.status.toUpperCase()}</span>
  `;

  // Status section with Phase 3 uptime
  const timeSince = state.lastActivity ? getTimeSince(state.lastActivity) : '\u2014';
  const uptime = state.sessionStart ? getTimeSince(state.sessionStart).replace(' ago', '') : '\u2014';
  const taskText = state.currentTask || 'None';
  const eventCount = logs.length;

  // Richer task display from toolDetail
  let richTask = taskText;
  if (state.toolDetail && state.toolDetail.summary) {
    richTask = state.toolDetail.summary;
  }

  const attnSection = isAwaitingAttention(state)
    ? `<div class="detail-attn-banner">
         <div class="detail-attn-title">${SVG_WARN_SM} AWAITING USER INPUT</div>
         <div class="detail-attn-msg">${esc(state.awaitingMessage || 'Claude is waiting on you.')}</div>
         ${state.awaitingSince ? `<div class="detail-attn-since">since ${getTimeSince(state.awaitingSince)}</div>` : ''}
         <button class="attn-dismiss" data-agent-id="${esc(selectedAgentId)}">Dismiss</button>
       </div>`
    : '';
  let speakSection = '';
  if (ttsState.current && ttsState.current.agentId === selectedAgentId) {
    speakSection = `<div class="detail-speak-banner">${SVG_SPEAKER_SM} Speaking now${ttsState.paused ? ' (paused)' : ''}</div>`;
  } else if ((ttsState.queue || []).some(i => i.agentId === selectedAgentId)) {
    speakSection = `<div class="detail-speak-banner queued">${SVG_SPEAKER_SM} Queued for speech</div>`;
  }
  // Voice-stale badge: a voice-injected turn landed that this session's still-open
  // TUI never saw. Escalated = the human then typed into that stale TUI.
  let voiceStaleSection = '';
  if (state.voiceStale) {
    voiceStaleSection = `<div class="detail-attn-banner voice-stale${state.voiceStaleEscalated ? ' escalated' : ''}">
         <div class="detail-attn-title">${SVG_WARN_SM} ${state.voiceStaleEscalated ? 'TERMINAL DIVERGED FROM VOICE' : 'VOICE TURNS INJECTED'}</div>
         <div class="detail-attn-msg">${state.voiceStaleEscalated
           ? 'This session was typed into after voice turns were injected — the terminal may not have seen them. Reopen it (<code>claude --resume</code>) to sync.'
           : 'Voice messages were injected here; the open terminal window does not show them until reopened.'}</div>
         <button class="voice-stale-dismiss" data-agent-id="${esc(selectedAgentId)}">Dismiss</button>
       </div>`;
  }
  document.getElementById('agent-detail-status').innerHTML = `
    ${attnSection}
    ${voiceStaleSection}
    ${speakSection}
    <div class="detail-status-grid">
      <div class="detail-stat">
        <div class="detail-stat-label">LAST ACTIVE</div>
        <div class="detail-stat-value">${timeSince}</div>
      </div>
      <div class="detail-stat">
        <div class="detail-stat-label">UPTIME</div>
        <div class="detail-stat-value">${uptime}</div>
      </div>
      <div class="detail-stat">
        <div class="detail-stat-label">EVENTS</div>
        <div class="detail-stat-value">${eventCount}</div>
      </div>
      <div class="detail-stat">
        <div class="detail-stat-label">TOOLS USED</div>
        <div class="detail-stat-value">${Object.keys(tools).length}</div>
      </div>
    </div>
    <div class="detail-stat" style="margin-top: 8px">
      <div class="detail-stat-label">CURRENT TASK</div>
      <div class="detail-stat-value task">${esc(richTask)}</div>
    </div>
    <div class="detail-sparkline-wrap" style="margin-top: 8px">
      <div class="detail-stat-label">ACTIVITY (5 MIN)</div>
      <canvas id="sparkline-canvas" width="280" height="40"></canvas>
    </div>
  `;

  // Draw sparkline
  requestAnimationFrame(() => {
    const canvas = document.getElementById('sparkline-canvas');
    if (canvas) drawSparkline(canvas, selectedAgentId, 5 * 60 * 1000);
  });

  // Tool usage bars with Phase 3 avg durations
  const toolEntries = Object.entries(tools).sort((a, b) => b[1] - a[1]);
  const maxCount = toolEntries.length > 0 ? toolEntries[0][1] : 1;
  if (toolEntries.length === 0) {
    document.getElementById('agent-detail-tools').innerHTML = '<div class="detail-no-logs">No tools used yet</div>';
  } else {
    document.getElementById('agent-detail-tools').innerHTML = toolEntries.map(([name, count]) => {
      const durs = durations[name] || [];
      const avgMs = durs.length > 0 ? Math.round(durs.reduce((s, v) => s + v, 0) / durs.length) : null;
      const avgLabel = `<span class="detail-tool-avg">${avgMs !== null ? 'avg ' + avgMs + 'ms' : ''}</span>`;
      return `
        <div class="detail-tool-bar">
          <span class="detail-tool-name" title="${esc(name)}">${esc(shortToolName(name))}</span>
          <div class="detail-tool-track"><div class="detail-tool-fill" style="width: ${(count / maxCount) * 100}%"></div></div>
          <span class="detail-tool-count">${count}</span>
          ${avgLabel}
        </div>
      `;
    }).join('');
  }

  // Formatted output (deterministic markdown render of the finished turn)
  renderAgentDetailOutput();

  // Event log
  renderAgentDetailLog();
}

// The finished output for an agent: live message, else the client-side cache.
function outputTextFor(agentId) {
  if (!agentId) return '';
  const state = agentStates[agentId] || {};
  const cached = finishedOutputs[agentId];
  return state.finishedMessage || (cached && cached.text) || '';
}

function renderAgentDetailOutput() {
  const section = document.getElementById('agent-detail-output-section');
  const box = document.getElementById('agent-detail-output');
  if (!section || !box) return;
  if (!formatFlags.show) { section.style.display = 'none'; return; }
  section.style.display = '';
  const text = selectedAgentId ? outputTextFor(selectedAgentId) : '';
  const expandBtn = document.getElementById('agent-output-expand');
  if (expandBtn) expandBtn.style.display = text ? '' : 'none';
  if (!text) {
    box.innerHTML = '<div class="detail-no-logs">No finished output yet.</div>';
    return;
  }
  box.innerHTML = renderMarkdown(text);
}

// ---- Output popup: a full-screen reading surface for the finished output. ----
// Reuses the .modal-overlay component. Content is snapshotted on open so a live
// WebSocket re-render can't reset the reader's scroll position or selection.
let outputPopupSnapshot = '';        // raw markdown currently displayed
let outputPopupTrigger = null;       // element to restore focus to on close
let outputPopupAgentId = null;       // the agent whose output is shown (voice-reply target)
let outputPopupHistoryView = null;   // history entry being viewed inline, or null = latest output

// Render markdown text into the popup body, optionally with a banner above it
// (used by both the latest output and the past-message viewer).
function renderPopupText(text, bannerHtml) {
  const MAX = 200000;   // length guard: a pathologically large message would jank the main thread
  const shown = text.length > MAX ? text.slice(0, MAX) : text;
  const truncNote = text.length > MAX ? '<div class="detail-no-logs">Output truncated for display.</div>' : '';
  const bodyEl = document.getElementById('output-modal-body');
  if (!bodyEl) return;
  bodyEl.style.display = ''; bodyEl.style.flexDirection = ''; bodyEl.style.overflow = '';
  bodyEl.innerHTML = `${bannerHtml || ''}<div class="detail-output">${renderMarkdown(shown)}${truncNote}</div>`;
  bodyEl.scrollTop = 0;
}
function outputPopupOpen() {
  return document.getElementById('output-modal')?.classList.contains('open');
}
function openOutputPopup() {
  const modal = document.getElementById('output-modal');
  if (!modal || outputPopupOpen()) return;
  if (!selectedAgentId) return;
  const text = outputTextFor(selectedAgentId);
  if (!text) return;

  const agent = getAgentById(selectedAgentId);
  const state = agentStates[selectedAgentId] || {};
  const name = agent ? getDisplayName(agent) : selectedAgentId;
  const since = state.finishedSince || (finishedOutputs[selectedAgentId] || {}).since;
  const parts = [];
  if (agent && agent.project) parts.push(esc(agent.project));
  if (state.status) parts.push(`<span class="output-modal-status ${esc(state.status)}">${esc(state.status)}</span>`);
  if (since) { const d = new Date(since); parts.push(`finished ${String(d.getHours()).padStart(2,'0')}:${String(d.getMinutes()).padStart(2,'0')}`); }

  document.getElementById('output-modal-title').textContent = name.toUpperCase();
  document.getElementById('output-modal-sub').innerHTML = parts.join(' · ');

  outputPopupSnapshot = text;
  outputPopupHistoryView = null;
  renderPopupText(text);

  // Reset the AI-formatted view; show the opt-in Enhance button only when enabled.
  aiViewActive = false; currentAiHtml = '';
  const enhBtn = document.getElementById('output-modal-enhance');
  if (enhBtn) { enhBtn.style.display = formatFlags.ai ? '' : 'none'; setEnhanceBtn('Enhance', false); }

  // Voice reply mic: dictate an answer straight to THIS session (frozen target).
  outputPopupAgentId = selectedAgentId;
  updatePopupMicState();
  closeHistoryMenu();

  outputPopupTrigger = (document.activeElement && document.activeElement.isConnected) ? document.activeElement : null;
  modal.classList.add('open');
  updateListenBtnState();   // after .open — its guard is a no-op while the modal is closed
  document.getElementById('output-modal-body').scrollTop = 0;
  const closeBtn = document.getElementById('output-modal-close');
  if (closeBtn) closeBtn.focus();
}
function closeOutputPopup() {
  const modal = document.getElementById('output-modal');
  if (!modal || !modal.classList.contains('open')) return;
  // Cancel an in-progress voice reply that targeted this popup's session.
  if ((voiceRecording || voiceStarting) && !voiceWindowMode && voiceFrozenAgentId && voiceFrozenAgentId === outputPopupAgentId) {
    cancelVoiceRecording();
  }
  closeHistoryMenu();
  outputPopupAgentId = null;
  outputPopupHistoryView = null;
  modal.classList.remove('open');
  if (selectedAgentId && !getAgentById(selectedAgentId)) closeAgentDetail();
  const t = outputPopupTrigger;
  outputPopupTrigger = null;
  if (t && t.isConnected) t.focus();
  else document.getElementById('notify-btn')?.focus();
}
function copyOutputToClipboard() {
  const btn = document.getElementById('output-modal-copy');
  const setCopyLabel = (t) => {
    if (!btn) return;
    const lbl = btn.querySelector('.output-modal-copy-label');
    if (lbl) lbl.textContent = t; else btn.textContent = t;   // keep the icon
  };
  const done = () => { setCopyLabel('Copied'); setTimeout(() => setCopyLabel('Copy'), 1200); };
  // Synchronous fallback for when the async Clipboard API is unavailable or
  // rejects (e.g. the tab isn't focused).
  const fallback = () => {
    try {
      const ta = document.createElement('textarea');
      ta.value = outputPopupSnapshot;
      ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(ta);
      if (ok) done();
    } catch {}
  };
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(outputPopupSnapshot).then(done).catch(fallback);
  } else {
    fallback();
  }
}

// ---- Listen: hear this output in its prepared speech form. The server keeps a
// spoken history (final summary text + rendered-audio cache key), so replaying
// what was already spoken costs nothing; outputs never spoken yet go through
// the normal summarize→render path once and join the history.
function listenTargetState() {
  const id = outputPopupAgentId;
  if (!id) return 'idle';
  // Voice-system lines (confirmations / errors) for this agent don't count:
  // "Stop" must never skip a protected confirmation, and a queued confirmation
  // must not dead-block the Listen click.
  const ours = (i) => i && i.agentId === id && !i.voiceSystem;
  if (ours(ttsState.current)) return 'playing';
  if ((ttsState.queue || []).some(ours)) return 'queued';
  return 'idle';
}
function updateListenBtnState() {
  const btn = document.getElementById('output-modal-listen');
  if (!btn || !outputPopupOpen()) return;
  const lbl = btn.querySelector('.output-modal-listen-label');
  const st = listenTargetState();
  btn.classList.toggle('listening', st === 'playing');
  if (lbl) lbl.textContent = st === 'playing' ? 'Stop' : st === 'queued' ? 'Queued…' : 'Listen';
}
let listenRequestInFlight = false;
async function listenToOutput() {
  const agentId = outputPopupAgentId;
  if (!agentId || listenRequestInFlight) return;
  const st = listenTargetState();
  if (st === 'playing') { skipCurrentSpeech(); return; }   // Listen acts as Stop while playing
  if (st === 'queued') return;
  // Viewing a past message inline → Listen plays exactly THAT entry.
  if (outputPopupHistoryView) {
    fetch('/api/speak/replay', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ historyId: outputPopupHistoryView.id })
    }).catch(() => {});
    return;
  }
  listenRequestInFlight = true;
  let replayed = false;
  try {
    // rawText lets the server verify the newest history entry was spoken from
    // THIS output — a muted/stopped/dropped turn has no entry while an older
    // one does, and replaying that would be silently wrong.
    const r = await fetch('/api/speak/replay', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId, rawText: outputPopupSnapshot.slice(0, 6000) })
    });
    const j = await r.json();
    replayed = !!(j && j.ok);
  } catch {}
  if (!replayed) {
    // This output was never spoken — prepare it now. 'listen' kind: jumps the
    // queue, protected from drops, no auto reply-window; force overrides mute.
    const agent = getAgentById(agentId);
    enqueueSpeech(agentId, agent ? getDisplayName(agent) : '', outputPopupSnapshot, 'listen', true);
  }
  listenRequestInFlight = false;
  updateListenBtnState();
}

// ---- Past spoken messages dropdown (server-side history, replay on click) ----
let historyMenuOpen = false;
function closeHistoryMenu() {
  const menu = document.getElementById('output-history-menu');
  if (menu) menu.style.display = 'none';
  document.getElementById('output-modal-history')?.setAttribute('aria-expanded', 'false');
  historyMenuOpen = false;
}
async function toggleHistoryMenu() {
  const menu = document.getElementById('output-history-menu');
  if (!menu || !outputPopupAgentId) return;
  if (historyMenuOpen) { closeHistoryMenu(); return; }
  const forAgent = outputPopupAgentId;   // guard against a stale response after reopen
  const head = '<div class="output-history-head">Past spoken messages — click to replay</div>';
  menu.innerHTML = head + '<div class="output-history-empty">Loading…</div>';
  menu.style.display = '';
  historyMenuOpen = true;
  document.getElementById('output-modal-history')?.setAttribute('aria-expanded', 'true');
  let entries = [];
  try {
    const r = await fetch(`/api/speak/history?agentId=${encodeURIComponent(forAgent)}&limit=15`);
    const j = await r.json();
    entries = (j && Array.isArray(j.entries)) ? j.entries : [];
  } catch {}
  if (!historyMenuOpen || outputPopupAgentId !== forAgent) return;   // closed or reopened for another agent
  if (!entries.length) {
    menu.innerHTML = head + '<div class="output-history-empty">Nothing spoken for this session yet.</div>';
    return;
  }
  const now = new Date();
  menu.innerHTML = head + entries.map(e => {
    const d = new Date(e.at);
    const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
    const t = d.toDateString() === now.toDateString()
      ? hm
      : `${d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })} ${hm}`;
    return `<button type="button" class="output-history-item" data-id="${esc(e.id)}" role="menuitem" title="View this message">` +
      `<span class="output-history-time">${esc(t)}</span>` +
      `<span class="output-history-preview">${esc(e.preview || '')}</span>` +
      `<span class="output-history-play" data-play-id="${esc(e.id)}" title="Play again" role="button">` +
      `<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="6 4 20 12 6 20 6 4" fill="currentColor" stroke="none"/></svg></span></button>`;
  }).join('');
}

// ---- Inline past-message viewer: swap the popup body to a history entry ----
function historyBannerHtml(entry) {
  const d = new Date(entry.at);
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  const when = d.toDateString() === new Date().toDateString()
    ? hm : `${d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })} ${hm}`;
  const summaryNote = !entry.rawText ? ' <span class="output-history-banner-note">(spoken summary — full text not recorded)</span>' : '';
  return `<div class="output-history-banner">` +
    `<span class="output-history-banner-label">Past message · spoken ${esc(when)}${summaryNote}</span>` +
    `<button type="button" id="output-history-back" class="output-history-back">◂ Back to latest</button></div>`;
}

async function viewHistoryEntry(id) {
  const forAgent = outputPopupAgentId;
  let entry = null;
  try {
    const r = await fetch(`/api/speak/history/entry?id=${encodeURIComponent(id)}`);
    const j = await r.json();
    if (j && j.ok) entry = j.entry;
  } catch {}
  if (!entry || !outputPopupOpen() || outputPopupAgentId !== forAgent) return;
  closeHistoryMenu();
  outputPopupHistoryView = entry;
  aiViewActive = false; currentAiHtml = '';
  const text = entry.rawText || entry.speakText || '';
  outputPopupSnapshot = text;   // Copy / Listen now act on what's displayed
  renderPopupText(text, historyBannerHtml(entry));
  // Enhance reformats the LIVE output — hide it while a past message is shown.
  const enhBtn = document.getElementById('output-modal-enhance');
  if (enhBtn) enhBtn.style.display = 'none';
  document.getElementById('output-history-back')?.addEventListener('click', (e) => {
    e.stopPropagation(); restoreLatestOutputView();
  });
  updateListenBtnState();
}

function restoreLatestOutputView() {
  outputPopupHistoryView = null;
  const text = outputPopupAgentId ? (outputTextFor(outputPopupAgentId) || '') : '';
  outputPopupSnapshot = text;
  renderPopupText(text);
  const enhBtn = document.getElementById('output-modal-enhance');
  if (enhBtn) { enhBtn.style.display = formatFlags.ai ? '' : 'none'; setEnhanceBtn('Enhance', false); }
  updateListenBtnState();
}

// ---- Optional AI-formatted view (opt-in, on-demand) ----
// The server returns a themed HTML fragment; we render it inside a sandboxed,
// opaque-origin iframe (no allow-same-origin, no scripts) with a strict CSP, so
// model-generated HTML can never reach the dashboard DOM, cookies, or /api.
// `var` (not `let`) so applyTheme() — which runs at load, before this line —
// can reference these without a temporal-dead-zone error.
var aiViewActive = false;
var currentAiHtml = '';
const aiCacheByText = new Map();   // snapshot text -> model HTML (avoid re-calling)
const AI_IFRAME_VARS = [
  '--bg', '--bg-panel', '--bg-card', '--bg-stat', '--bg-input', '--border', '--border-faint',
  '--accent', '--accent-dim', '--text', '--text-bright', '--text-content', '--text-muted',
  '--status-active', '--status-idle', '--status-attention', '--scrollbar-thumb'
];
function aiThemeBlock() {
  const cs = getComputedStyle(document.body);
  return AI_IFRAME_VARS.map(v => { const val = cs.getPropertyValue(v).trim(); return val ? `${v}:${val};` : ''; }).join('');
}
function buildAiSrcdoc(modelHtml) {
  return `<!doctype html><html><head>`
    + `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; base-uri 'none'; form-action 'none'">`
    + `<style>`
    + `:root{${aiThemeBlock()}}`
    + `html,body{margin:0}`
    + `body{background:transparent;color:var(--text-content,#cfe);font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:15px;line-height:1.7;padding:2px 4px 24px;word-wrap:break-word;overflow-wrap:anywhere}`
    + `h1,h2,h3,h4{color:var(--text-bright);line-height:1.3;margin:22px 0 10px}h1{font-size:22px}h2{font-size:19px}h3{font-size:16px}h4{font-size:14px}`
    + `p{margin:0 0 14px}a{color:var(--accent)}strong{color:var(--text-bright)}`
    + `code{background:var(--bg-stat);border:1px solid var(--border-faint);border-radius:3px;padding:0 4px;font-size:13px}`
    + `pre{background:var(--bg-input,#111);border:1px solid var(--border-faint);border-radius:6px;padding:14px 16px;overflow-x:auto;margin:0 0 14px}pre code{background:none;border:0;padding:0;white-space:pre}`
    + `ul,ol{margin:0 0 14px;padding-left:26px}li{margin:3px 0}`
    + `blockquote{margin:0 0 14px;padding:4px 16px;border-left:3px solid var(--accent-dim);color:var(--text-muted)}`
    + `hr{border:0;border-top:1px solid var(--border-faint);margin:16px 0}`
    + `table{border-collapse:collapse;width:100%;margin:0 0 14px;font-size:13px}th,td{border:1px solid var(--border-faint);padding:7px 12px;text-align:left}th{color:var(--text-bright);background:var(--bg-stat)}tr:nth-child(even) td{background:var(--bg-stat)}`
    + `details{margin:0 0 14px;border:1px solid var(--border-faint);border-radius:6px;padding:8px 12px}summary{cursor:pointer;color:var(--text-bright)}`
    + `::-webkit-scrollbar{width:10px;height:10px}::-webkit-scrollbar-thumb{background:var(--scrollbar-thumb);border-radius:6px;border:3px solid transparent;background-clip:padding-box}::-webkit-scrollbar-track{background:transparent}`
    + `</style></head><body>${modelHtml}</body></html>`;
}
function setEnhanceBtn(label, disabled) {
  const b = document.getElementById('output-modal-enhance');
  if (!b) return;
  const lbl = b.querySelector('.output-modal-enhance-label');
  if (lbl) lbl.textContent = label;   // keep the icon, swap only the label
  else b.textContent = label;
  b.disabled = !!disabled;
}
function renderAiView(modelHtml) {
  const body = document.getElementById('output-modal-body');
  if (!body) return;
  currentAiHtml = modelHtml;
  aiViewActive = true;
  body.style.display = 'flex';
  body.style.flexDirection = 'column';
  body.style.overflow = 'hidden';
  body.innerHTML = '';
  const badge = document.createElement('div');
  badge.className = 'output-ai-badge';
  badge.textContent = '✨ AI-formatted';
  const frame = document.createElement('iframe');
  frame.className = 'output-ai-frame';
  frame.setAttribute('sandbox', '');   // opaque origin, no scripts, no same-origin
  frame.setAttribute('title', 'AI-formatted output');
  frame.srcdoc = buildAiSrcdoc(modelHtml);
  body.appendChild(badge);
  body.appendChild(frame);
  setEnhanceBtn('Show original', false);
}
function renderOriginalView() {
  const body = document.getElementById('output-modal-body');
  if (!body) return;
  aiViewActive = false;
  body.style.display = '';
  body.style.flexDirection = '';
  body.style.overflow = '';
  body.innerHTML = `<div class="detail-output">${renderMarkdown(outputPopupSnapshot)}</div>`;
  setEnhanceBtn('Enhance', false);
}
function refreshAiFrame() {
  if (!aiViewActive || !outputPopupOpen()) return;
  const f = document.querySelector('.output-ai-frame');
  if (f && currentAiHtml) f.srcdoc = buildAiSrcdoc(currentAiHtml);
}
function showEnhanceError(code) {
  const body = document.getElementById('output-modal-body');
  if (!body) return;
  const msg = code === 'no-ai-backend'
    ? 'AI formatting needs the Claude CLI or an API key.'
    : 'Could not format this output. Showing the original.';
  const note = document.createElement('div');
  note.className = 'output-ai-error';
  note.textContent = msg;
  body.insertBefore(note, body.firstChild);
  setTimeout(() => { note.remove(); }, 4000);
}
async function enhanceOutput() {
  if (aiViewActive) { renderOriginalView(); return; }   // toggle back to original
  const text = outputPopupSnapshot;
  if (!text) return;
  const cached = aiCacheByText.get(text);
  if (cached) { renderAiView(cached); return; }
  setEnhanceBtn('…', true);
  let data = null;
  try {
    data = await fetch('/api/htmlify', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: text.slice(0, 6000) })
    }).then(r => r.json());
  } catch { data = null; }
  if (data && data.ok && data.html) {
    aiCacheByText.set(text, data.html);
    renderAiView(data.html);
  } else {
    setEnhanceBtn('Enhance', false);
    showEnhanceError(data && data.error);
  }
}

let agentLogFilter = '';
function renderAgentDetailLog() {
  const logEl = document.getElementById('agent-detail-log');
  if (!logEl || !selectedAgentId) return;
  const inp = document.getElementById('agent-log-filter');
  if (inp && inp.value !== agentLogFilter) inp.value = agentLogFilter;
  syncLogFilterClearVisibility();
  const logs = agentLogs[selectedAgentId] || [];
  const q = agentLogFilter.trim().toLowerCase();
  const filtered = q
    ? logs.filter(log => {
        const hay = `${log.timeStr || ''} ${log.oldStatus || ''} ${log.newStatus || ''} ${log.tool || ''} ${log.task || ''}`.toLowerCase();
        return hay.includes(q);
      })
    : logs;
  if (logs.length === 0) {
    logEl.innerHTML = '<div class="detail-no-logs">No events recorded yet</div>';
    return;
  }
  if (filtered.length === 0) {
    logEl.innerHTML = `<div class="detail-no-logs">No events match "${esc(agentLogFilter)}"</div>`;
    return;
  }
  logEl.innerHTML = filtered.slice(0, 30).map(log => {
    let html = `<div class="detail-log-entry"><span class="dl-time">${esc(log.timeStr)}</span>`;
    html += `<span class="dl-status">${esc(log.oldStatus)} > ${esc(log.newStatus)}</span>`;
    if (log.tool) html += ` <span class="dl-tool">${esc(log.tool)}</span>`;
    if (log.task) html += `<br><span class="dl-task">${esc(log.task)}</span>`;
    html += '</div>';
    return html;
  }).join('');
}

function syncLogFilterClearVisibility() {
  const wrap = document.querySelector('.detail-log-filter-wrap');
  if (!wrap) return;
  wrap.classList.toggle('has-text', agentLogFilter.length > 0);
}

document.addEventListener('input', (e) => {
  if (e.target && e.target.id === 'agent-log-filter') {
    agentLogFilter = e.target.value;
    syncLogFilterClearVisibility();
    renderAgentDetailLog();
  }
});

document.addEventListener('click', (e) => {
  if (e.target && e.target.id === 'agent-log-filter-clear') {
    const inp = document.getElementById('agent-log-filter');
    if (inp) {
      inp.value = '';
      inp.focus();
    }
    agentLogFilter = '';
    syncLogFilterClearVisibility();
    renderAgentDetailLog();
  }
});

// Phase 3: Sparkline drawing
function drawSparkline(canvas, agentId, windowMs) {
  const ctx = canvas.getContext('2d');
  const W = canvas.width, H = canvas.height;
  ctx.clearRect(0, 0, W, H);

  const timeline = agentToolTimeline[agentId] || [];
  if (timeline.length === 0) return;

  const now = Date.now();
  const cutoff = now - windowMs;
  const BUCKETS = 30;
  const bucketMs = windowMs / BUCKETS;
  const counts = new Array(BUCKETS).fill(0);

  for (const entry of timeline) {
    if (entry.time < cutoff) continue;
    const bucket = Math.min(BUCKETS - 1, Math.floor((entry.time - cutoff) / bucketMs));
    counts[bucket]++;
  }

  const maxCount = Math.max(1, ...counts);
  const tv = getThemeVars();
  const barW = (W - 4) / BUCKETS;

  // Parse accent color once (handles both hex and rgb formats)
  const accentRgb = parseColorToRgb(tv.accent);

  for (let i = 0; i < BUCKETS; i++) {
    const h = (counts[i] / maxCount) * (H - 4);
    const alpha = 0.3 + (counts[i] / maxCount) * 0.7;
    ctx.fillStyle = `rgba(${accentRgb},${alpha})`;
    ctx.fillRect(2 + i * barW, H - 2 - h, barW - 1, h);
  }
}

// The server keeps each agent's event log and tool counts; mirror them so the
// panel, stats and sparklines are right even when fast updates were merged.
// Returns false for agents without a log (states written by report-status.sh).
function loadAgentHistory(agentId, state) {
  if (state.toolCounts) agentToolCounts[agentId] = { ...state.toolCounts };
  if (!state.eventLog || state.eventLog.length === 0) return false;
  const events = state.eventLog.filter(e => e.newStatus);   // 'attention' entries carry no status
  agentLogs[agentId] = events.slice(-100).reverse().map(e => ({
    timeStr: e.time ? new Date(e.time).toLocaleTimeString() : '',
    oldStatus: e.oldStatus || 'offline',
    newStatus: e.newStatus,
    tool: e.tool || null,
    task: e.task || null,
    ended: !!e.ended
  }));
  const cutoff = Date.now() - 10 * 60 * 1000;   // sparklines show the last few minutes
  agentToolTimeline[agentId] = events
    .filter(e => e.tool)
    .map(e => ({ time: new Date(e.time).getTime(), tool: e.tool }))
    .filter(e => e.time >= cutoff)
    .sort((a, b) => a.time - b.time);
  return true;
}

function recordAgentEvent(agentId, oldStatus, newStatus, tool, task) {
  if (!agentLogs[agentId]) agentLogs[agentId] = [];
  const timeStr = new Date().toLocaleTimeString();
  agentLogs[agentId].unshift({ timeStr, oldStatus, newStatus, tool, task });
  if (agentLogs[agentId].length > 100) agentLogs[agentId].length = 100;

  if (tool) {
    if (!agentToolCounts[agentId]) agentToolCounts[agentId] = {};
    agentToolCounts[agentId][tool] = (agentToolCounts[agentId][tool] || 0) + 1;

    // Record timeline entry for sparklines
    if (!agentToolTimeline[agentId]) agentToolTimeline[agentId] = [];
    agentToolTimeline[agentId].push({ time: Date.now(), tool });
    // Keep only last 10 minutes
    const cutoff = Date.now() - 10 * 60 * 1000;
    while (agentToolTimeline[agentId].length > 0 && agentToolTimeline[agentId][0].time < cutoff) {
      agentToolTimeline[agentId].shift();
    }
  }
}

function attachAgentClick(el, agentId) {
  el.addEventListener('click', (e) => {
    e.stopPropagation();
    openAgentDetail(agentId);
  });
}

// ============================================================
// Shared utilities
// ============================================================
function shortToolName(name) {
  if (!name) return '';
  // mcp__claude-in-chrome__computer -> chrome:computer
  // mcp__some-server__do_thing -> some-server:do_thing
  if (name.startsWith('mcp__')) {
    const parts = name.slice(5).split('__');
    if (parts.length >= 2) {
      // Shorten known long server prefixes
      let server = parts[0].replace(/^claude-in-/, '');
      return server + ':' + parts.slice(1).join('__');
    }
    return parts[0];
  }
  return name;
}

function parseColorToRgb(color) {
  color = color.trim();
  // Hex: #rrggbb
  const hex = color.match(/^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i);
  if (hex) return `${parseInt(hex[1], 16)},${parseInt(hex[2], 16)},${parseInt(hex[3], 16)}`;
  // rgb(r, g, b) or rgba(r, g, b, a)
  const rgb = color.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/);
  if (rgb) return `${rgb[1]},${rgb[2]},${rgb[3]}`;
  return '255,255,255'; // fallback
}

function getTimeSince(isoDate) {
  const t = new Date(isoDate).getTime();
  if (!Number.isFinite(t)) return '—';
  const diff = Math.max(0, Date.now() - t);
  const sec = Math.floor(diff / 1000);
  if (sec < 60) return `${sec}s ago`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ago`;
  return `${Math.floor(min / 60)}h ago`;
}

function addLogEntry(agentId, oldStatus, newStatus, tool) {
  const timeStr = new Date().toLocaleTimeString();
  const agent = getAgentById(agentId);
  const agentName = agent ? getDisplayName(agent) : `@${agentId}`;

  let text = `<span class="time">${timeStr}</span> <span class="marker">[*]</span> <span class="agent-ref" data-agent-id="${esc(agentId)}">${esc(agentName)}</span> <span class="transition">${esc(String(oldStatus).toUpperCase())} > ${esc(String(newStatus).toUpperCase())}</span>`;
  if (tool) text += ` <span class="tool-name" title="${esc(tool)}">${esc(shortToolName(tool))}</span>`;

  const entry = document.createElement('div');
  entry.className = 'log-entry';
  entry.innerHTML = text;
  activityLogEl.insertBefore(entry, activityLogEl.firstChild);
  while (activityLogEl.children.length > 50) activityLogEl.removeChild(activityLogEl.lastChild);
}

// Phase 2: Message log entry
function addMessageLogEntry(msg) {
  const timeStr = new Date().toLocaleTimeString();
  const fromAgent = getAgentById(msg.fromId);
  const fromName = fromAgent ? getDisplayName(fromAgent) : `@${msg.fromId}`;
  const toName = msg.toId || 'all';

  const icon = msg.type === 'broadcast' ? '[>>]' : '[->]';
  const preview = (msg.summary || msg.content || '').substring(0, 60);

  const entry = document.createElement('div');
  entry.className = 'log-entry log-message';
  entry.innerHTML = `<span class="time">${timeStr}</span> <span class="msg-marker">${icon}</span> <span class="agent-ref" data-agent-id="${esc(msg.fromId)}">${esc(fromName)}</span> <span class="msg-arrow">\u2192</span> <span class="msg-recipient">${esc(toName)}</span> <span class="msg-preview">${esc(preview)}</span>`;
  activityLogEl.insertBefore(entry, activityLogEl.firstChild);
  while (activityLogEl.children.length > 50) activityLogEl.removeChild(activityLogEl.lastChild);
}

// Phase 6: Agent notifications
function playNotifyBeep(freq = 440) {
  if (!notifySound) return;
  try {
    const audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    const osc = audioCtx.createOscillator();
    const gain = audioCtx.createGain();
    osc.connect(gain);
    gain.connect(audioCtx.destination);
    osc.frequency.value = freq;
    gain.gain.value = 0.1;
    osc.start();
    gain.gain.exponentialRampToValueAtTime(0.001, audioCtx.currentTime + 0.3);
    osc.stop(audioCtx.currentTime + 0.3);
  } catch (e) { /* ignore audio errors */ }
}

function sendDesktopNotification(title, body, tag) {
  if (Notification.permission === 'granted') {
    new Notification(title, { body, tag });
  }
}

// Always leave a 🔔 (or custom) trail in the activity log so a sound is never "ghost".
// A replayId makes the entry clickable to re-speak it.
function logNotification(agentId, agentName, reason, detail, marker = '🔔', replayId = null) {
  if (!activityLogEl) return;
  const el = document.createElement('div');
  el.className = 'log-entry log-bell' + (replayId ? ' log-replayable' : '');
  if (replayId) { el.dataset.replayId = replayId; el.title = 'Click to replay'; }
  const t = new Date().toLocaleTimeString();
  const detailHtml = detail ? ` <span class="transition">${esc(detail)}</span>` : '';
  const safeName = esc(agentName || (agentId ? `@${agentId}` : ''));
  const nameHtml = agentId
    ? `<span class="agent-ref" data-agent-id="${esc(agentId)}">${safeName}</span>`
    : `<span class="transition">${safeName}</span>`;
  const markerInner = marker === '🔊' ? SVG_SPEAKER_SM
    : marker === '🔔' ? SVG_BELL_SM
    : marker === '⚠' ? SVG_WARN_SM
    : esc(marker);
  el.innerHTML = `<span class="time">${t}</span> <span class="marker">[${markerInner}]</span> ${nameHtml} <span class="transition">${esc(reason)}</span>${detailHtml}`;
  activityLogEl.insertBefore(el, activityLogEl.firstChild);
  while (activityLogEl.children.length > 50) activityLogEl.removeChild(activityLogEl.lastChild);
}

function notifyAgentEvent(agentId, agentName, oldStatus, newStatus) {
  const lastEvent = (agentLogs[agentId] || [])[0];
  const endedNormally = !!lastEvent && lastEvent.newStatus === 'offline' && lastEvent.ended;
  const isCrash = oldStatus === 'active' && newStatus === 'offline' && !endedNormally;
  if (isCrash) {
    if (!notifyFlags.crashes && !notifyFlags.status) return;
  } else {
    if (!notifyFlags.status) return;
  }

  if (isCrash) {
    playNotifyBeep(440);
    sendDesktopNotification('Agent Offline', `${agentName} went offline unexpectedly`, `offline-${agentId}`);
    logNotification(agentId, agentName, 'crashed', `active → offline`);
  } else if (newStatus === 'offline') {
    playNotifyBeep(330);
    sendDesktopNotification('Agent Offline', `${agentName} is now offline`, `offline-${agentId}`);
    logNotification(agentId, agentName, 'went offline', `${oldStatus} → offline`);
  } else if (newStatus === 'active' && oldStatus !== 'active') {
    sendDesktopNotification('Agent Active', `${agentName} is now active`, `active-${agentId}`);
    logNotification(agentId, agentName, 'became active', `${oldStatus} → active`);
  } else if (newStatus === 'idle') {
    sendDesktopNotification('Agent Idle', `${agentName} is now idle`, `idle-${agentId}`);
    // no beep — log only if sound mode would have fired, skipped here for noise
  }
}

function notifyAttentionRequired(agentId, agentName, message, kind) {
  // 'attention' = mid-task ask (red dot, beep, 12s grace).
  // 'finished'  = Stop-hook fired; audio + desktop notify only when
  // notifyFlags.finished is on. No on-screen artifact.
  const isFinished = kind === 'finished';
  if (isFinished) {
    logNotification(agentId, agentName, 'finished turn', message);
    if (notifyFlags.finished) {
      playNotifyBeep(520);
      sendDesktopNotification(
        `${agentName} finished`,
        message || 'Claude finished and is waiting',
        `finished-${agentId}`
      );
    }
    return;
  }
  if (!notifyFlags.attention) return;
  playNotifyBeep(880);
  setTimeout(() => playNotifyBeep(660), 180);
  sendDesktopNotification(
    `${agentName} needs attention`,
    message || 'Claude is waiting on user input',
    `attention-${agentId}`
  );
  attentionGrace[agentId] = { until: Date.now() + ATTENTION_GRACE_MS, message: message || '', kind: 'attention' };
  logNotification(agentId, agentName, 'needs attention', message);
  setTimeout(() => {
    if (attentionGrace[agentId] && attentionGrace[agentId].until <= Date.now()) {
      delete attentionGrace[agentId];
      if (typeof updateView === 'function') updateView(agentId);
      if (typeof updateStats === 'function') updateStats();
    }
  }, ATTENTION_GRACE_MS + 50);
}

// ============================================================
// Voice / TTS output (Phase 1) — speak agent responses, queued
// one at a time across concurrent agents.
//
// Uses the server's macOS `say` command (POST /api/speak) instead of the
// browser SpeechSynthesis API. SpeechSynthesis only plays while the dashboard
// tab is the focused foreground window, which is useless for ambient listening
// while you work in your terminal. Server-side `say` plays through the system
// regardless of focus, needs no API key, and uses the same system voices.
// ============================================================
let ttsFlags = (() => {
  const def = { responses: false, attention: false, summarize: true, pauseMedia: false };
  const stored = localStorage.getItem('agents-hq-tts-flags');
  if (stored) { try { return { ...def, ...JSON.parse(stored) }; } catch {} }
  return def;
})();
let ttsVoiceName = localStorage.getItem('agents-hq-tts-voice') || '';
let ttsRate = parseFloat(localStorage.getItem('agents-hq-tts-rate')) || 1;
let ttsMuted = localStorage.getItem('agents-hq-tts-muted') === 'on';   // global do-not-disturb
let ttsVolume = (() => { const v = parseFloat(localStorage.getItem('agents-hq-tts-volume')); return isNaN(v) ? 1 : v; })();
// Per-project settings, keyed by project name and persisted — they survive a
// project leaving the board on inactivity and returning later.
let mutedProjects = new Set((() => {
  try { return JSON.parse(localStorage.getItem('agents-hq-tts-muted-projects')) || []; } catch { return []; }
})());
let projectVoiceMap = (() => {
  try { return JSON.parse(localStorage.getItem('agents-hq-project-voices')) || {}; } catch { return {}; }
})();
let ttsAllVoices = [];   // [{name, lang}] fetched from /api/voices

// ---- Formatted output (deterministic markdown render of the finished turn) ----
// Off by default; toggled from Settings. Purely presentational, no LLM, no
// server call — it renders the `finishedMessage` the server already broadcasts.
let formatFlags = (() => {
  const def = { show: false, ai: false };
  const stored = localStorage.getItem('agents-hq-format-flags');
  if (stored) { try { return { ...def, ...JSON.parse(stored) }; } catch {} }
  return def;
})();
function saveFormatFlags() { localStorage.setItem('agents-hq-format-flags', JSON.stringify(formatFlags)); }
// The server clears `finishedMessage` when an agent starts its next turn, so we
// cache the last finished output per agent to keep it readable after the fact.
const finishedOutputs = {};   // agentId -> { text, since }

function saveTtsFlags() { localStorage.setItem('agents-hq-tts-flags', JSON.stringify(ttsFlags)); }
function saveMutedProjects() { localStorage.setItem('agents-hq-tts-muted-projects', JSON.stringify([...mutedProjects])); }
function saveProjectVoices() { localStorage.setItem('agents-hq-project-voices', JSON.stringify(projectVoiceMap)); }
// A project uses its explicitly-assigned voice if set, otherwise the global voice.
function voiceForProject(project) {
  return (project && projectVoiceMap[project]) ? projectVoiceMap[project] : ttsVoiceName;
}

// Playback state mirrored from the server via the 'tts' WebSocket message.
let ttsState = { speaking: false, paused: false, queued: 0, current: null, queue: [] };
const spokenFinishKeys = new Set();   // dedup: agentId|finishedSince already spoken

// `say` takes words-per-minute; map our 0.75–2× multiplier onto a sane WPM.
const TTS_BASE_WPM = 180;

// Turn an assistant message into something pleasant to listen to: drop code
// blocks, markdown noise and long paths, collapse whitespace, cap length.
function prepareForSpeech(text) {
  if (!text) return '';
  let t = String(text);
  t = t.replace(/```[\s\S]*?```/g, ' (code block omitted) ');
  t = t.replace(/`([^`]+)`/g, '$1');
  t = t.replace(/!\[[^\]]*\]\([^)]*\)/g, ' ');           // images
  t = t.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1');          // links -> text
  t = t.replace(/^\s*[#>\-*+]+\s*/gm, '');                // heading/bullet markers
  t = t.replace(/[*_]{1,3}([^*_]+)[*_]{1,3}/g, '$1');     // bold/italic
  t = t.replace(/\/(?:[^\s/]+\/)+([^\s/]+)/g, '$1');      // long paths -> basename
  t = t.replace(/\s+/g, ' ').trim();
  const MAX = 4000;
  if (t.length > MAX) {
    let cut = t.slice(0, MAX);
    // Prefer to end on a sentence boundary; otherwise a word boundary. No
    // spoken "truncated" suffix — it just ends cleanly.
    const sentenceEnd = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('! '), cut.lastIndexOf('? '));
    cut = sentenceEnd > MAX * 0.5 ? cut.slice(0, sentenceEnd + 1) : cut.replace(/\s+\S*$/, '');
    t = cut.trim();
  }
  return t;
}

// Recently spoken lines, so any 🔊 entry in the activity log can be replayed.
const spokenHistory = new Map();   // replayId -> { agentId, name, text, kind }
let spokenSeq = 0;

// Hand the utterance to the server, which owns the playback queue (one `say`
// process at a time) so concurrent agents are heard sequentially.
// `force` (replay / preview) bypasses the mute toggles.
function enqueueSpeech(agentId, name, text, kind, force) {
  if (!force && ttsMuted) return;                      // global mute / do-not-disturb
  const speech = prepareForSpeech(text);
  if (!speech) return;
  // Lead with the project name (with a pause) so when several projects run at
  // once you immediately know which one is talking, then the agent name.
  const info = getAgentById(agentId);
  const project = info && info.project && info.project !== 'unknown' ? info.project : '';
  if (!force && project && mutedProjects.has(project)) return;   // this project is muted
  const spoken = (name || '').replace(/^@/, '');   // "@researcher" -> "researcher"
  let lead = '';
  if (project && spoken) lead = `${project}. ${spoken} says: `;
  else if (project) lead = `${project}: `;
  else if (spoken) lead = `${spoken} says: `;
  const label = [project, spoken].filter(Boolean).join(' · ') || 'Agents HQ';
  const voice = voiceForProject(project);
  const body = {
    text: `${lead}${speech}`,                   // verbatim fallback
    rawText: String(text || ''),                // raw message, for the listenable summary
    lead,
    summarize: (kind === 'response' || kind === 'listen') && !!ttsFlags.summarize,
    pauseOtherMedia: !!ttsFlags.pauseMedia,
    voice,
    rate: Math.round(TTS_BASE_WPM * ttsRate),
    label,
    preview: speech.slice(0, 140),
    agentId: agentId || '',
    priority: kind === 'attention',  // attention asks jump the queue
    listen: kind === 'listen'        // click-initiated Listen: priority + drop-protected, no auto reply-window
  };
  fetch('/api/speak', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  }).catch(() => {});
  // Record for replay (skip previews) and tag the log entry with the replay id.
  let replayId = null;
  if (kind !== 'preview') {
    replayId = `r${++spokenSeq}`;
    spokenHistory.set(replayId, { agentId, name, text, kind });
    if (spokenHistory.size > 40) spokenHistory.delete(spokenHistory.keys().next().value);
    logNotification(agentId, name, kind === 'attention' ? 'queued (attention)' : 'queued for speech', null, '🔊', replayId);
  }
}

function replaySpoken(replayId) {
  const h = spokenHistory.get(replayId);
  if (h) enqueueSpeech(h.agentId, h.name, h.text, h.kind, true);
}

function skipCurrentSpeech() { fetch('/api/speak/skip', { method: 'POST' }).catch(() => {}); }
function stopAllSpeech() { fetch('/api/speak/stop', { method: 'POST' }).catch(() => {}); }
function pauseSpeech() { fetch('/api/speak/pause', { method: 'POST' }).catch(() => {}); }
function resumeSpeech() { fetch('/api/speak/resume', { method: 'POST' }).catch(() => {}); }
function togglePauseSpeech() {
  if (ttsState.paused) resumeSpeech();
  else if (ttsState.speaking) pauseSpeech();
}
function removeFromQueue(id) {
  fetch('/api/speak/remove', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id })
  }).catch(() => {});
}

function updateTtsIndicator() {
  const sw = document.getElementById('tts-switcher');
  const el = document.getElementById('tts-indicator');
  if (!sw || !el) return;
  const pending = ttsState.queued + (ttsState.current ? 1 : 0);
  if (pending > 0) {
    sw.style.display = '';
    el.classList.toggle('speaking', ttsState.speaking && !ttsState.paused);
    el.classList.toggle('paused', ttsState.paused);
    el.innerHTML = `${ttsState.paused ? SVG_PAUSE_SM : SVG_SPEAKER_SM} ${pending}`;
  } else {
    sw.style.display = 'none';
    el.classList.remove('speaking', 'paused');
    const panel = document.getElementById('tts-queue-panel');
    if (panel) panel.classList.remove('open');
  }
}

// Render the visible voice queue: what's speaking now + what's lined up.
function renderTtsQueue() {
  const panel = document.getElementById('tts-queue-panel');
  if (!panel) return;
  const cur = ttsState.current;
  const q = ttsState.queue || [];
  let html = `<div class="tts-q-title">VOICE QUEUE${ttsState.paused ? ' <span class="tts-q-prio">— PAUSED</span>' : ''}</div>`;
  if (cur) {
    html += `<div class="tts-q-current${cur.agentId ? ' tts-q-link' : ''}" data-agent-id="${esc(cur.agentId || '')}">`
          + `<span class="tts-q-dot"></span><div class="tts-q-body">`
          + `<div class="tts-q-label">${esc(cur.label || 'speaking')}${cur.priority ? ` <span class="tts-q-prio">${SVG_WARN_SM}</span>` : ''}</div>`
          + `<div class="tts-q-preview">${esc(cur.preview || '')}</div></div></div>`;
  }
  if (q.length) {
    html += '<div class="tts-q-list">' + q.map((it, i) =>
      `<div class="tts-q-item${it.agentId ? ' tts-q-link' : ''}" data-agent-id="${esc(it.agentId || '')}"><span class="tts-q-num">${i + 1}</span>`
      + `<div class="tts-q-body"><div class="tts-q-label">${esc(it.label || '')}${it.priority ? ` <span class="tts-q-prio">${SVG_WARN_SM}</span>` : ''}</div>`
      + `<div class="tts-q-preview">${esc(it.preview || '')}</div></div>`
      + `<button class="tts-q-remove" data-id="${it.id}" title="Remove from queue">✕</button></div>`
    ).join('') + '</div>';
  }
  if (!cur && !q.length) html += '<div class="tts-q-empty">Nothing queued</div>';
  html += '<div class="tts-q-actions">'
        + `<button id="tts-pause" class="tts-q-btn">${ttsState.paused ? SVG_PLAY_SM + ' Resume' : SVG_PAUSE_SM + ' Pause'}</button>`
        + '<button id="tts-skip" class="tts-q-btn">Skip</button>'
        + '<button id="tts-stop" class="tts-q-btn danger">Stop all</button></div>';
  panel.innerHTML = html;
}

// Mark which agents are speaking / queued in the list & cards views so the
// "who's talking" state is visible on the agents themselves, not just the panel.
function applyTtsAgentMarkers() {
  const speaking = ttsState.current && ttsState.current.agentId ? ttsState.current.agentId : null;
  const queued = new Set((ttsState.queue || []).map(i => i.agentId).filter(Boolean));
  document.querySelectorAll('.tts-speaking, .tts-queued')
    .forEach(el => el.classList.remove('tts-speaking', 'tts-queued'));
  const mark = (id, cls) => ['list-agent-', 'card-agent-'].forEach(p => {
    const el = document.getElementById(p + id);
    if (el) el.classList.add(cls);
  });
  queued.forEach(id => { if (id !== speaking) mark(id, 'tts-queued'); });
  if (speaking) mark(speaking, 'tts-speaking');
}

// Speak the agent's final turn. Deduped so a single Stop is never spoken twice
// (state files are re-broadcast on later events that keep finishedTurn set).
function maybeSpeakResponse(agentId, name, agent) {
  if (!ttsFlags.responses || !agent.finishedMessage) return;
  const key = `${agentId}|${agent.finishedSince || ''}`;
  if (spokenFinishKeys.has(key)) return;
  spokenFinishKeys.add(key);
  if (spokenFinishKeys.size > 500) spokenFinishKeys.clear();
  enqueueSpeech(agentId, name, agent.finishedMessage, 'response');
}

// ---- Voice / TTS dropdown wiring ----
function updateTtsUI() {
  document.querySelectorAll('.tts-check-option').forEach(opt => {
    const on = !!ttsFlags[opt.dataset.tts];
    const mark = opt.querySelector('.check-mark');
    if (mark) mark.innerHTML = on ? SVG_CHECK_ON : SVG_CHECK_OFF;
    opt.classList.toggle('selected', on);
  });
  const rateSel = document.getElementById('tts-rate');
  if (rateSel) rateSel.value = String(ttsRate);
}

function updateFormatUI() {
  document.querySelectorAll('.format-check-option').forEach(opt => {
    const on = !!formatFlags[opt.dataset.format];
    const mark = opt.querySelector('.check-mark');
    if (mark) mark.innerHTML = on ? SVG_CHECK_ON : SVG_CHECK_OFF;
    opt.classList.toggle('selected', on);
  });
}

async function populateVoiceSelect() {
  const sel = document.getElementById('tts-voice');
  let voices = [];
  try { voices = await fetch('/api/voices').then(r => r.json()); } catch {}
  ttsAllVoices = Array.isArray(voices) ? voices : [];
  if (sel) {
    if (!ttsAllVoices.length) {
      sel.innerHTML = '<option value="">(system default)</option>';
    } else {
      sel.innerHTML = '<option value="">(system default)</option>' +
        ttsAllVoices.map(v => `<option value="${esc(v.name)}">${esc(v.name)} (${esc(v.lang)})</option>`).join('');
      sel.value = ttsVoiceName;
    }
  }
  renderTtsProjects();   // per-project voice dropdowns depend on the loaded voice list
}

// Per-project rows: mute toggle + an explicit voice dropdown each.
function renderTtsProjects() {
  const box = document.getElementById('tts-projects');
  if (!box) return;
  const projects = [...new Set(agentRegistry.map(a => a.project).filter(p => p && p !== 'unknown'))].sort();
  if (!projects.length) { box.innerHTML = '<div class="settings-empty">No active projects.</div>'; return; }
  const voiceOptions = (selected) => '<option value="">default voice</option>' +
    ttsAllVoices.map(v => `<option value="${esc(v.name)}"${v.name === selected ? ' selected' : ''}>${esc(v.name)}</option>`).join('');
  box.innerHTML = projects.map(p => {
    const muted = mutedProjects.has(p);
    const pv = projectVoiceMap[p] || '';
    return `<div class="proj-row">`
      + `<span class="proj-mute check-mark" data-mute="${esc(p)}" title="${muted ? 'Muted — click to speak' : 'Speaking — click to mute'}">${muted ? SVG_CHECK_OFF : SVG_CHECK_ON}</span>`
      + `<span class="proj-name" title="${esc(p)}">${esc(p)}</span>`
      + `<select class="proj-voice" data-voice="${esc(p)}">${voiceOptions(pv)}</select>`
      + `</div>`;
  }).join('');
}

(function initTtsControls() {
  populateVoiceSelect();

  document.querySelectorAll('.tts-check-option').forEach(opt => {
    opt.addEventListener('click', (e) => {
      e.stopPropagation();
      const flag = opt.dataset.tts;
      ttsFlags[flag] = !ttsFlags[flag];
      saveTtsFlags();
      updateTtsUI();
      updateUnlockHint();
    });
  });

  document.querySelectorAll('.format-check-option').forEach(opt => {
    opt.addEventListener('click', (e) => {
      e.stopPropagation();
      const flag = opt.dataset.format;
      formatFlags[flag] = !formatFlags[flag];
      saveFormatFlags();
      updateFormatUI();
      if (selectedAgentId) renderAgentDetailOutput();
    });
  });

  const voiceSel = document.getElementById('tts-voice');
  if (voiceSel) {
    voiceSel.addEventListener('change', (e) => {
      e.stopPropagation();
      ttsVoiceName = voiceSel.value;
      localStorage.setItem('agents-hq-tts-voice', ttsVoiceName);
      enqueueSpeech('', 'Agents HQ', 'This is the selected voice.', 'preview', true);   // preview
    });
    voiceSel.addEventListener('click', (e) => e.stopPropagation());
  }

  const rateSel = document.getElementById('tts-rate');
  if (rateSel) {
    rateSel.addEventListener('change', (e) => {
      e.stopPropagation();
      ttsRate = parseFloat(rateSel.value) || 1;
      localStorage.setItem('agents-hq-tts-rate', String(ttsRate));
    });
    rateSel.addEventListener('click', (e) => e.stopPropagation());
  }

  const volSlider = document.getElementById('tts-volume');
  if (volSlider) {
    volSlider.value = String(ttsVolume);
    volSlider.addEventListener('input', (e) => {
      e.stopPropagation();
      ttsVolume = parseFloat(volSlider.value);
      localStorage.setItem('agents-hq-tts-volume', String(ttsVolume));
      const a = document.getElementById('tts-audio'); if (a) a.volume = ttsVolume;
    });
    volSlider.addEventListener('click', (e) => e.stopPropagation());
  }

  const projectsBox = document.getElementById('tts-projects');
  if (projectsBox) {
    // Toggle mute for a project
    projectsBox.addEventListener('click', (e) => {
      const m = e.target.closest('[data-mute]');
      if (!m) return;
      e.stopPropagation();
      const p = m.getAttribute('data-mute');
      if (mutedProjects.has(p)) mutedProjects.delete(p); else mutedProjects.add(p);
      saveMutedProjects();
      renderTtsProjects();
    });
    // Assign an explicit voice to a project
    projectsBox.addEventListener('change', (e) => {
      const s = e.target.closest('[data-voice]');
      if (!s) return;
      const p = s.getAttribute('data-voice');
      if (s.value) projectVoiceMap[p] = s.value; else delete projectVoiceMap[p];
      saveProjectVoices();
    });
  }

  const testBtn = document.getElementById('tts-test');
  if (testBtn) testBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    enqueueSpeech('', 'Agents HQ', 'Voice output is working. This is a test of the text to speech queue.', 'response');
  });

  // OpenAI key management — stored server-side, never echoed back here.
  const keyInput = document.getElementById('tts-openai-key');
  const keyStatus = document.getElementById('tts-key-status');
  const keySave = document.getElementById('tts-key-save');
  if (keyInput) keyInput.addEventListener('click', (e) => e.stopPropagation());
  if (keySave) keySave.addEventListener('click', async (e) => {
    e.stopPropagation();
    const val = keyInput ? keyInput.value : '';
    try {
      const res = await fetch('/api/config/keys', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ openai: val })
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
    } catch (err) {
      // Keep the field as typed so the user can retry.
      if (keyStatus) { keyStatus.textContent = `Not saved: ${err.message}`; keyStatus.classList.remove('set'); }
      return;
    }
    if (keyInput) keyInput.value = '';          // never keep the secret in the field
    if (keyStatus) { keyStatus.textContent = val.trim() ? 'Saved ✓' : 'Key removed'; keyStatus.classList.add('saved'); }
    populateVoiceSelect();                       // engine may have switched to OpenAI → refresh voices
    setTimeout(() => { if (keyStatus) keyStatus.classList.remove('saved'); refreshKeyStatus(); }, 1300);
  });
  refreshKeyStatus();

  const indicator = document.getElementById('tts-indicator');
  const panel = document.getElementById('tts-queue-panel');
  if (indicator && panel) {
    indicator.addEventListener('click', (e) => {
      e.stopPropagation();
      const opening = !panel.classList.contains('open');
      ['notify-dropdown', 'cleanup-dropdown', 'layout-dropdown', 'theme-dropdown']
        .forEach(id => document.getElementById(id)?.classList.remove('open'));
      panel.classList.toggle('open', opening);
      if (opening) renderTtsQueue();
    });
    // Delegated controls (panel re-renders on every queue update).
    panel.addEventListener('click', (e) => {
      e.stopPropagation();
      const t = e.target;
      if (t.id === 'tts-pause') { togglePauseSpeech(); return; }
      if (t.id === 'tts-skip') { skipCurrentSpeech(); return; }
      if (t.id === 'tts-stop') { stopAllSpeech(); return; }
      if (t.classList.contains('tts-q-remove')) { removeFromQueue(Number(t.dataset.id)); return; }
      // Click a queue row to jump to that agent.
      const row = t.closest('.tts-q-link');
      if (row && row.dataset.agentId && typeof openAgentDetail === 'function') {
        openAgentDetail(row.dataset.agentId);
        panel.classList.remove('open');
      }
    });
  }
  renderTtsProjects();
  updateTtsUI();
  updateFormatUI();
})();

// ============================================================
// Browser audio playback + Media Session (hardware media keys)
// The server renders each line to an audio file; this tab plays it through a
// hidden <audio> element and exposes a Media Session so macOS hardware keys /
// Now Playing control it. Only one tab plays (leader election) to avoid echo.
// ============================================================
const TTS_TAB_ID = Math.random().toString(36).slice(2) + '.' + Math.floor(performance.now());
const ttsPeers = new Map();   // tabId -> lastHeartbeat
let ttsBus = null;
let audioUnlocked = false;
let ttsLoadedId = null;       // id whose audio is loaded in the element
let ttsLastDoneId = null;     // id we last reported finished (awaiting server advance)

// First-run hint: browsers block autoplay until the user interacts, so show a
// nudge when speech is enabled but audio hasn't been unlocked yet.
function updateUnlockHint() {
  const el = document.getElementById('tts-unlock-hint');
  if (!el) return;
  const wantSpeech = !ttsMuted && !!(ttsFlags.responses || ttsFlags.attention);
  el.classList.toggle('show', wantSpeech && !audioUnlocked);
}

function isAudioOwner() {
  const ids = [TTS_TAB_ID, ...ttsPeers.keys()].sort();
  return ids[0] === TTS_TAB_ID;
}

function setMediaSessionMeta(cur) {
  if (!('mediaSession' in navigator) || !window.MediaMetadata) return;
  try {
    navigator.mediaSession.metadata = new MediaMetadata({
      title: cur.label || 'Agent response',
      artist: 'Agents HQ',
      album: cur.preview || ''
    });
  } catch {}
}

function syncAudioPlayback() {
  const audio = document.getElementById('tts-audio');
  if (!audio) return;
  const cur = ttsState.current;

  // Only the elected owner tab produces audio.
  if (!isAudioOwner()) { if (!audio.paused) audio.pause(); return; }

  audio.volume = ttsVolume;

  if (cur && cur.audioUrl) {
    if (cur.id !== ttsLoadedId && cur.id !== ttsLastDoneId) {
      ttsLoadedId = cur.id;
      audio.src = cur.audioUrl;
      setMediaSessionMeta(cur);
      if (audioUnlocked) audio.play().catch(() => {});
    }
    if ('mediaSession' in navigator) {
      try { navigator.mediaSession.playbackState = ttsState.paused ? 'paused' : 'playing'; } catch {}
    }
    if (cur.id === ttsLoadedId) {
      if (ttsState.paused) { if (!audio.paused) audio.pause(); }
      else if (audioUnlocked && audio.paused) audio.play().catch(() => {});
    }
  } else if (cur) {
    // Current item exists but its audio isn't ready yet (server is summarizing /
    // rendering) — wait, don't tear down.
  } else {
    if (ttsLoadedId !== null) {
      ttsLoadedId = null;
      try { audio.pause(); audio.removeAttribute('src'); audio.load(); } catch {}
    }
    if ('mediaSession' in navigator) { try { navigator.mediaSession.playbackState = 'none'; } catch {} }
  }
}

(function initTtsAudio() {
  const audio = document.getElementById('tts-audio');
  if (!audio) return;

  const reportDone = () => {
    const id = ttsLoadedId;
    if (id == null) return;
    ttsLastDoneId = id;
    fetch('/api/speak/done', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id })
    }).catch(() => {});
  };
  audio.addEventListener('ended', () => { reportDone(); });
  audio.addEventListener('error', () => { if (ttsLoadedId != null) { reportDone(); } });

  // Hardware media keys / Now Playing widget / AirPods
  if ('mediaSession' in navigator) {
    const set = (a, h) => { try { navigator.mediaSession.setActionHandler(a, h); } catch {} };
    set('play', () => resumeSpeech());
    set('pause', () => pauseSpeech());
    set('stop', () => stopAllSpeech());
    set('nexttrack', () => skipCurrentSpeech());
  }

  // Browsers block autoplay until the user has interacted with the page.
  const unlock = () => { if (!audioUnlocked) { audioUnlocked = true; syncAudioPlayback(); updateUnlockHint(); } };
  ['pointerdown', 'mousedown', 'click', 'keydown', 'touchstart'].forEach(
    ev => document.addEventListener(ev, unlock, { once: true, capture: true })
  );

  // Cross-tab leader election: only the lowest tab id plays.
  try { ttsBus = new BroadcastChannel('agents-hq-tts'); } catch {}
  if (ttsBus) {
    ttsBus.onmessage = (e) => {
      const d = e.data || {};
      if (d.t === 'hb' && d.id) ttsPeers.set(d.id, Date.now());
      else if (d.t === 'bye' && d.id) ttsPeers.delete(d.id);
    };
    window.addEventListener('beforeunload', () => { try { ttsBus.postMessage({ t: 'bye', id: TTS_TAB_ID }); } catch {} });
    setInterval(() => {
      try { ttsBus.postMessage({ t: 'hb', id: TTS_TAB_ID }); } catch {}
      const now = Date.now();
      for (const [id, t] of ttsPeers) if (now - t > 3500) ttsPeers.delete(id);
      syncAudioPlayback();
    }, 1500);
  }
})();

// ============================================================
// Voice input (Phase 1) — click-to-talk loop.
//
// Mic button → on-demand getUserMedia → MediaRecorder → raw-body upload to
// POST /api/voice/utterance. The server transcribes, routes, and injects into
// the session that just spoke; the reply comes back through the existing TTS
// pipeline. Earcons are played via WebAudio (unlocked by the click gesture).
// AirPods stem-gesture arming is Phase 2; this is the mouse-driven MVP.
// ============================================================
let voiceConfig = { enabled: false, wakePhrase: 'HQ' };
let voiceRuntime = { injecting: [], pending: [] };
// Per-user comfort prefs (localStorage, not the server switch). Auto-send is a
// hands-free convenience some people want and others don't — default OFF, so the
// baseline is deterministic click-to-send.
let voiceAutoSend = localStorage.getItem('agents-hq-voice-autosend') === 'on';   // default OFF
let voiceSilenceSec = (() => { const v = parseFloat(localStorage.getItem('agents-hq-voice-silence-sec')); return isNaN(v) ? 5 : v; })();
// Reply-window ("answer after each reply") — hands-free conversational turn: when
// a reply finishes playing, the mic auto-opens for a bounded window; if you speak
// it routes back to that same session. No trigger word. Per-user, default OFF.
let voiceAutoReply = localStorage.getItem('agents-hq-voice-autoreply') === 'on';   // default OFF
// Quick mic pause ("someone walked in"): one header button / `v` suspends ALL
// voice capture — cancels an open mic, keeps reply windows from opening — while
// leaving spoken OUTPUT untouched. Persisted so it survives a reload.
let voicePaused = localStorage.getItem('agents-hq-voice-paused') === 'on';
// Default 6s: every unanswered window holds the whole TTS queue for its full
// duration, so with several busy sessions a long window makes listening sluggish.
let voiceReplyWindowSec = (() => { const v = parseFloat(localStorage.getItem('agents-hq-voice-reply-window-sec')); return isNaN(v) ? 6 : v; })();
const VOICE_MAX_RECORD_MS = 60000;
const VOICE_REPLY_ENDPOINT_MS = 2000;   // conversational trailing-silence for the reply window
function saveVoicePrefs() {
  localStorage.setItem('agents-hq-voice-autosend', voiceAutoSend ? 'on' : 'off');
  localStorage.setItem('agents-hq-voice-silence-sec', String(voiceSilenceSec));
  localStorage.setItem('agents-hq-voice-autoreply', voiceAutoReply ? 'on' : 'off');
  localStorage.setItem('agents-hq-voice-reply-window-sec', String(voiceReplyWindowSec));
}
let voiceRecorder = null, voiceChunks = [], voiceStream = null, voiceRecStart = 0;
let voiceRecording = false;
let voiceStarting = false;       // getUserMedia in flight (guards double-start races)
let voiceTranscribing = false;   // capture closed, STT round-trip in flight
// Reply-window session state
let voiceFrozenAgentId = null;   // route this dictation back to this agent
let voiceWindowMode = false;     // onset-bounded (auto-listen) vs manual mic
let voiceWindowMs = 0;           // how long to wait for speech onset before closing
let voiceHeldTts = false;        // we asked the server to hold TTS while listening
const VOICE_MIN_MS = 400;   // shorter than this = accidental press, discarded

// --- Client VAD (endpointing): auto-stop after trailing silence -------------
// WebAudio energy analysis on the mic stream. We calibrate an ambient floor for
// the first ~300 ms, wait for speech onset, then auto-send once the level stays
// quiet for `voiceSilenceSec`. Manual click-to-send stays as the override.
// Gated by the `voiceAutoSend` pref (default off) — plain click-to-send otherwise.
let voiceVadTimer = null, voiceVadSource = null, voiceVadAnalyser = null;
let voiceSpeechSeen = false, voiceLastLoudAt = 0, voiceVadFloor = 0, voiceVadCalibN = 0;

function startVad() {
  // Two modes:
  //  - reply window (voiceWindowMode): always runs; bounds speech ONSET only — if
  //    nothing is said within the window it closes with no send; once you start
  //    talking it records to natural end (endpoint on ~2 s silence).
  //  - manual mic auto-send (voiceAutoSend pref): endpoints on `voiceSilenceSec`.
  if (!voiceWindowMode && !voiceAutoSend) return;
  const silenceMs = voiceWindowMode ? VOICE_REPLY_ENDPOINT_MS : Math.max(1000, (voiceSilenceSec || 5) * 1000);
  const onsetDeadline = voiceWindowMode ? (voiceRecStart + Math.max(3000, voiceWindowMs)) : Infinity;
  try {
    if (!voiceAudioCtx) voiceAudioCtx = new (window.AudioContext || window.webkitAudioContext)();
    if (voiceAudioCtx.state === 'suspended') voiceAudioCtx.resume();
    voiceVadSource = voiceAudioCtx.createMediaStreamSource(voiceStream);
    voiceVadAnalyser = voiceAudioCtx.createAnalyser();
    voiceVadAnalyser.fftSize = 1024;
    voiceVadSource.connect(voiceVadAnalyser);   // read-only tap; NOT connected to output
    voiceSpeechSeen = false; voiceLastLoudAt = 0; voiceVadFloor = 0; voiceVadCalibN = 0;
    const buf = new Float32Array(voiceVadAnalyser.fftSize);
    const maxMs = VOICE_MAX_RECORD_MS;
    voiceVadTimer = setInterval(() => {
      if (!voiceRecording || !voiceVadAnalyser) return;
      voiceVadAnalyser.getFloatTimeDomainData(buf);
      let sum = 0; for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
      const rms = Math.sqrt(sum / buf.length);
      const now = performance.now();
      const elapsed = now - voiceRecStart;
      if (elapsed < 300) { voiceVadFloor += rms; voiceVadCalibN++; return; }   // calibrate ambient
      const ambient = voiceVadCalibN ? voiceVadFloor / voiceVadCalibN : 0.005;
      const threshold = Math.max(ambient * 2.5, 0.012);
      if (rms > threshold) {
        if (!voiceSpeechSeen) { voiceSpeechSeen = true; setMicButtonState(); }   // refresh labels on speech onset
        voiceLastLoudAt = now;
      }
      // Reply window: no speech by the onset deadline → close, send nothing.
      if (!voiceSpeechSeen && now > onsetDeadline) {
        stopVad();
        cancelVoiceRecording(true);                // silent close (soft cue)
        return;
      }
      if (elapsed > maxMs) {                       // hard cap
        stopVad();
        if (voiceSpeechSeen) stopVoiceRecording(); else cancelVoiceRecording(true);
        return;
      }
      if (voiceSpeechSeen && (now - voiceLastLoudAt) > silenceMs) {  // trailing-silence endpoint
        stopVad();
        stopVoiceRecording();                      // → onstop → finish → send
      }
    }, 60);
  } catch {}
}

function stopVad() {
  if (voiceVadTimer) { clearInterval(voiceVadTimer); voiceVadTimer = null; }
  try { if (voiceVadSource) voiceVadSource.disconnect(); } catch {}
  voiceVadSource = null; voiceVadAnalyser = null;
}

// --- WebAudio earcons (short tones; no dependency on the #tts-audio element) ---
let voiceAudioCtx = null;
function voiceEarcon(kind) {
  try {
    if (!voiceAudioCtx) voiceAudioCtx = new (window.AudioContext || window.webkitAudioContext)();
    if (voiceAudioCtx.state === 'suspended') voiceAudioCtx.resume();
    const ctx = voiceAudioCtx;
    const now = ctx.currentTime;
    const tones = {
      listening: [[660, 0], [880, 0.09]],
      captured:  [[740, 0]],                          // mic closed, transcribing
      sent:      [[880, 0], [1100, 0.07], [1320, 0.14]],  // rising triad — clearly distinct from 'listening'
      cancelled: [[520, 0], [380, 0.1]],
      tooShort:  [[400, 0]],
      error:     [[300, 0], [220, 0.12]]
    }[kind] || [[660, 0]];
    for (const [freq, t] of tones) {
      const osc = ctx.createOscillator(), gain = ctx.createGain();
      osc.frequency.value = freq; osc.type = 'sine';
      gain.gain.setValueAtTime(0.0001, now + t);
      gain.gain.exponentialRampToValueAtTime(0.18, now + t + 0.012);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + t + 0.14);
      osc.connect(gain); gain.connect(ctx.destination);
      osc.start(now + t); osc.stop(now + t + 0.16);
    }
  } catch {}
}

function setMicButtonState() {
  const btn = document.getElementById('voice-mic-btn');
  if (btn) {
    btn.style.display = voiceConfig.enabled ? '' : 'none';
    btn.classList.toggle('recording', voiceRecording);
    btn.classList.toggle('transcribing', !voiceRecording && voiceTranscribing);
    btn.title = voiceRecording
      ? (voiceWindowMode ? 'Listening for your answer — speak, or click to cancel'
         : voiceAutoSend ? `Recording — auto-sends after ${voiceSilenceSec}s silence, or click to send now`
         : 'Recording — click to send')
      : voiceTranscribing ? 'Transcribing…'
      : 'Voice input — click to dictate';
  }
  setVoicePauseBtnState();
  updatePopupMicState();
}

// ---- Quick mic pause: one press stops all listening (someone walked in) -----
const SVG_VOICE_LISTEN = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="2" width="6" height="11" rx="3"/><path d="M6 11a6 6 0 0 0 12 0"/><line x1="12" y1="17" x2="12" y2="21"/></svg>';
// Identical glyph to the header dictate mic (filled capsule + stand + base bar),
// plus the slash — same family, clearly the "off" variant of the same control.
const SVG_VOICE_LISTEN_OFF = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="2" width="6" height="11" rx="3" fill="currentColor" stroke="none"/><path d="M6 11a6 6 0 0 0 12 0"/><line x1="12" y1="17" x2="12" y2="21"/><line x1="8.5" y1="21" x2="15.5" y2="21"/><line x1="3" y1="3" x2="21" y2="21"/></svg>';
function setVoicePauseBtnState() {
  const b = document.getElementById('voice-pause-btn');
  if (!b) return;
  b.style.display = voiceConfig.enabled ? '' : 'none';
  b.classList.toggle('paused', voicePaused);
  // Always the crossed-out mic: the button IS the "mic off" toggle, so its icon
  // never changes — only its color does (blue = available, red = engaged).
  // Swapping between two mic glyphs also made it read as a second dictate button.
  b.innerHTML = SVG_VOICE_LISTEN_OFF;
  b.title = voicePaused
    ? 'Voice input paused — nothing is listening. Click to resume (v)'
    : 'Pause voice input (v)';
}
function toggleVoicePause() {
  if (!voiceConfig.enabled) return;
  voicePaused = !voicePaused;
  localStorage.setItem('agents-hq-voice-paused', voicePaused ? 'on' : 'off');
  // Panic semantics: anything currently being captured is discarded unsent —
  // including a manual dictation — so one press guarantees silence to the model.
  if (voicePaused && (voiceRecording || voiceStarting)) cancelVoiceRecording();
  registerAutoReply();   // disarm/rearm the server's instant TTS hold
  setMicButtonState();
  voiceToast(voicePaused ? 'Voice input paused — mic stays off' : 'Voice input resumed');
}
// Keep other open tabs consistent: pausing here pauses everywhere (the leader
// tab owns the mic, but the toggle may be clicked in any tab).
window.addEventListener('storage', (e) => {
  if (e.key !== 'agents-hq-voice-paused') return;
  const paused = e.newValue === 'on';
  if (paused === voicePaused) return;
  voicePaused = paused;
  if (voicePaused && (voiceRecording || voiceStarting)) cancelVoiceRecording();
  registerAutoReply();
  setMicButtonState();
});

// The output-popup mic reflects recording only when THIS agent is the target.
function updatePopupMicState() {
  const mic = document.getElementById('output-modal-mic');
  if (!mic) return;
  mic.style.display = voiceConfig.enabled ? '' : 'none';
  const activeForThis = voiceRecording && voiceFrozenAgentId && voiceFrozenAgentId === outputPopupAgentId;
  mic.classList.toggle('recording', activeForThis);
  const label = mic.querySelector('.output-modal-mic-label');
  if (label) label.textContent = activeForThis ? (voiceSpeechSeen || !voiceAutoSend ? 'Send' : 'Listening…') : 'Reply';
  mic.title = activeForThis ? 'Click to send your dictated reply' : 'Dictate a reply to this session';
}

// Dictate a reply routed to exactly the agent whose output is open (frozen).
function toggleReplyToAgent(agentId) {
  if (!voiceConfig.enabled || !agentId) return;
  if (voiceRecording) {
    // Recording already in progress: if it's this popup's dictation, send it;
    // if some other capture is running, ignore (one mic at a time).
    if (voiceFrozenAgentId === agentId && !voiceWindowMode) stopVoiceRecording();
    return;
  }
  startVoiceRecording({ frozen: agentId });   // manual: click again (or auto-send) to send
}

// Each start gets a generation number; cancel bumps it. Every async step (the
// barge-in hold, the mic-permission prompt, the recorder's own events) checks
// its generation, so a cancelled capture can never prompt, record, or upload.
let voiceGen = 0;
function voiceStartStale(gen) { return gen !== voiceGen || !voiceConfig.enabled; }

async function startVoiceRecording(opts = {}) {
  if (voiceRecording || voiceStarting) return;
  const gen = ++voiceGen;
  voiceStarting = true;
  voiceFrozenAgentId = opts.frozen || null;
  voiceWindowMode = !!opts.windowMode;
  voiceWindowMs = opts.windowMs || 0;
  // Barge-in: a mic press while a reply is speaking pauses + skips it — you
  // shouldn't have to sit through a long summary to answer. Hold FIRST (awaited)
  // so the skip's queue-advance can't start the next item into the open mic.
  if (ttsState.speaking && !ttsState.paused && !opts.windowMode) {
    const a = document.getElementById('tts-audio');
    if (a && !a.paused) { try { a.pause(); } catch {} }   // instant local silence
    if (!voiceHeldTts) {
      voiceHeldTts = true;
      try {
        await fetch('/api/voice/hold', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ hold: true }) });
      } catch {}
    }
    skipCurrentSpeech();   // the interrupted item is skipped, not resumed mid-sentence
  }
  // Cancelled while the hold request was in flight — don't open a permission prompt.
  if (voiceStartStale(gen)) { if (gen === voiceGen) cancelVoiceRecording(true); return; }
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch (e) {
    if (gen !== voiceGen) return;   // a newer start/cancel owns the state now
    voiceEarcon('error');
    if (!voiceWindowMode) voiceToast('Mic access denied');
    releaseVoiceHold();
    voiceStarting = false;
    voiceFrozenAgentId = null; voiceWindowMode = false;
    return;
  }
  // Cancelled (pause / voice switched off) while the permission prompt was open:
  // stop THIS call's stream — never the global one a newer start may own.
  if (voiceStartStale(gen)) {
    try { stream.getTracks().forEach(t => t.stop()); } catch {}
    if (gen === voiceGen) cancelVoiceRecording(true);
    return;
  }
  voiceStream = stream;
  voiceChunks = [];
  const mime = MediaRecorder.isTypeSupported('audio/webm') ? 'audio/webm'
    : (MediaRecorder.isTypeSupported('audio/mp4') ? 'audio/mp4' : '');
  try {
    voiceRecorder = mime ? new MediaRecorder(voiceStream, { mimeType: mime })
                         : new MediaRecorder(voiceStream);
  } catch { voiceRecorder = new MediaRecorder(voiceStream); }
  voiceRecorder.ondataavailable = (e) => { if (gen === voiceGen && e.data && e.data.size) voiceChunks.push(e.data); };
  voiceRecorder.onstart = () => {
    if (voiceStartStale(gen)) return;
    voiceRecording = true;
    voiceStarting = false;
    voiceRecStart = performance.now();
    // Hold TTS for the whole recording (any mode) so nothing plays into the mic.
    if (!voiceHeldTts && voiceConfig.enabled) {
      voiceHeldTts = true;
      fetch('/api/voice/hold', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ hold: true }) }).catch(() => {});
    }
    voiceEarcon('listening');   // strictly after onstart so no first-word clip
    startVad();                 // auto-endpoint on trailing silence
    setMicButtonState();
  };
  voiceRecorder.onstop = () => { if (gen === voiceGen) finishVoiceRecording(); };
  voiceRecorder.start();
}

function releaseVoiceStream() {
  if (voiceStream) { try { voiceStream.getTracks().forEach(t => t.stop()); } catch {} voiceStream = null; }
}

function stopVoiceRecording() {
  if (!voiceRecorder || voiceRecorder.state === 'inactive') return;
  try { voiceRecorder.stop(); } catch {}
}

// Release the server-side TTS hold (idempotent) so the queue resumes.
function releaseVoiceHold() {
  if (!voiceHeldTts) return;
  voiceHeldTts = false;
  fetch('/api/voice/hold', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ hold: false })
  }).catch(() => {});
}

function cancelVoiceRecording(soft) {
  stopVad();
  // Invalidate the capture BEFORE stop(): stop() still delivers the buffered clip
  // via ondataavailable and then fires onstop, which would otherwise upload it.
  voiceGen++;
  voiceChunks = [];
  if (voiceRecorder) {
    voiceRecorder.ondataavailable = null;
    voiceRecorder.onstop = null;
    if (voiceRecorder.state !== 'inactive') { try { voiceRecorder.stop(); } catch {} }
  }
  voiceRecording = false;
  voiceStarting = false;
  releaseVoiceStream();
  releaseVoiceHold();
  // soft = a reply-window that closed with nothing said — that's normal behavior,
  // so it closes SILENTLY (beeping at every deliberate non-answer punishes the
  // default). The audible 'cancelled' cue is for explicit user cancels only.
  if (!soft) voiceEarcon('cancelled');
  voiceFrozenAgentId = null; voiceWindowMode = false;
  setMicButtonState();
}

async function finishVoiceRecording() {
  const dur = performance.now() - voiceRecStart;
  const frozen = voiceFrozenAgentId;
  const wasWindow = voiceWindowMode;
  voiceRecording = false;
  voiceStarting = false;
  stopVad();
  releaseVoiceStream();
  releaseVoiceHold();                       // mic is closed → TTS can resume
  voiceFrozenAgentId = null; voiceWindowMode = false;
  const chunks = voiceChunks; voiceChunks = [];
  // Last line of defence: never upload once voice input is off or paused.
  if (!voiceConfig.enabled || voicePaused) { setMicButtonState(); return; }
  if (dur < VOICE_MIN_MS || !chunks.length) { setMicButtonState(); if (!wasWindow) voiceEarcon('tooShort'); return; }
  const blob = new Blob(chunks, { type: (voiceRecorder && voiceRecorder.mimeType) || 'audio/webm' });
  if (!blob.size) { setMicButtonState(); if (!wasWindow) voiceEarcon('tooShort'); return; }
  // Mic is closed and the clip is good — say so IMMEDIATELY. Without this cue
  // the user sits in silence through the whole STT round-trip not knowing if
  // the mic is still open (and words spoken now are silently lost).
  voiceEarcon('captured');
  voiceTranscribing = true;
  setMicButtonState();
  try {
    const url = '/api/voice/utterance' + (frozen ? ('?frozen=' + encodeURIComponent(frozen)) : '');
    const resp = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': blob.type || 'audio/webm' },
      body: blob
    });
    const j = await resp.json();
    handleVoiceResult(j);
  } catch (e) {
    voiceEarcon('error');
    voiceToast('Voice upload failed');
  } finally {
    voiceTranscribing = false;
    setMicButtonState();
  }
}

// Reply window: a reply just finished playing → open the mic for a hands-free
// answer that routes back to that same session. No trigger word. Leader tab only.
function openReplyWindow(agentId) {
  if (!voiceAutoReply || !voiceConfig.enabled) return;
  if (voiceRecording || voiceStarting) return;      // already listening / starting
  if (typeof isAudioOwner === 'function' && !isAudioOwner()) return;   // only the TTS-leader tab
  if (voicePaused) {
    // Mic is paused — don't open the window. The server may have set its instant
    // hold before our disarm landed (pause-mid-summary race); release it promptly
    // rather than waiting for the safety timer, since no mic will use it.
    fetch('/api/voice/hold', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ hold: false })
    }).catch(() => {});
    return;
  }
  voiceHeldTts = true;                              // hold TTS while the mic is open
  fetch('/api/voice/hold', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ hold: true })
  }).catch(() => {});
  const info = (typeof getAgentById === 'function') ? getAgentById(agentId) : null;
  const proj = (info && info.project) ? info.project : 'that session';
  voiceToast(`Listening — answer ${proj}, or stay silent`);
  startVoiceRecording({ frozen: agentId, windowMode: true, windowMs: Math.max(3000, (voiceReplyWindowSec || 10) * 1000) });
}

function handleVoiceResult(j) {
  if (!j) return;
  if (j.action === 'sent') { voiceEarcon('sent'); voiceToast(`→ ${j.target}: ${j.transcript}`); }
  else if (j.action === 'queued') { voiceEarcon('sent'); voiceToast(`Queued for ${j.target}: ${j.transcript}`); }
  else if (j.action === 'discarded') {
    voiceEarcon(j.reason === 'no-target' || j.reason === 'ambiguous' ? 'error' : 'tooShort');
    voiceToast(j.reason === 'no-target' ? 'No target session'
      : j.reason === 'ambiguous' ? 'Ambiguous — say the project name'
      : "Didn't catch that");
  } else if (j.action === 'error') {
    voiceEarcon('error');
    voiceToast(j.error === 'dialog-blocked' ? `${j.target} needs a permission`
      : j.error === 'no-openai-key' ? 'Voice input needs an OpenAI key — add it under Settings → Voice engine'
      : `Voice error: ${j.error}`);
  }
}

// Lightweight transient toast for voice routing feedback.
let voiceToastTimer = null;
function voiceToast(text) {
  let el = document.getElementById('voice-toast');
  if (!el) {
    el = document.createElement('div');
    el.id = 'voice-toast';
    el.setAttribute('role', 'status');
    document.body.appendChild(el);
  }
  el.textContent = text;
  el.classList.add('show');
  if (voiceToastTimer) clearTimeout(voiceToastTimer);
  voiceToastTimer = setTimeout(() => el.classList.remove('show'), 4200);
}

function toggleVoiceRecording() {
  if (!voiceConfig.enabled) return;
  if (voiceRecording) {
    // During an auto-listen window, a click before you've said anything cancels
    // it; once you've started speaking (or in manual mode) it sends.
    if (voiceWindowMode && !voiceSpeechSeen) { stopVad(); cancelVoiceRecording(); }
    else stopVoiceRecording();
  } else {
    startVoiceRecording();
  }
}

// Tell the server whether "answer after each reply" is armed, so it can hold the
// TTS queue synchronously the moment a reply finishes (avoids the race where the
// next message starts playing before the client's hold request lands).
let voiceAutoReplyRegistered = false;   // matches the server's boot state
function registerAutoReply() {
  const armed = !!(voiceConfig.enabled && voiceAutoReply && !voicePaused);
  if (armed === voiceAutoReplyRegistered) return;   // no change
  voiceAutoReplyRegistered = armed;
  fetch('/api/voice/autoreply', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ armed })
  }).catch(() => { voiceAutoReplyRegistered = !armed; });   // retry next change on failure
}

// Reflect server-pushed voice runtime state (injecting / pending).
function applyVoiceState(msg) {
  if (typeof msg.enabled === 'boolean') voiceConfig.enabled = msg.enabled;
  if (msg.wakePhrase) voiceConfig.wakePhrase = msg.wakePhrase;
  if (typeof msg.confirmSpoken === 'boolean') voiceConfig.confirmSpoken = msg.confirmSpoken;
  voiceRuntime.injecting = Array.isArray(msg.injecting) ? msg.injecting : [];
  voiceRuntime.pending = Array.isArray(msg.pending) ? msg.pending : [];
  // Voice was switched off (here or in another tab) — close any open mic now.
  if (!voiceConfig.enabled && (voiceRecording || voiceStarting)) cancelVoiceRecording(true);
  registerAutoReply();
  setMicButtonState();
  updateVoiceSettingsUI();
}

async function fetchVoiceConfig() {
  try {
    const r = await fetch('/api/voice/config');
    voiceConfig = { ...voiceConfig, ...(await r.json()) };
  } catch {}
  setMicButtonState();
  updateVoiceSettingsUI();
}

function updateVoiceSettingsUI() {
  const badge = document.getElementById('voice-input-badge');
  if (badge) { badge.textContent = voiceConfig.enabled ? 'on' : 'off'; badge.classList.toggle('on', voiceConfig.enabled); }
  const opt = document.getElementById('voice-enable-option');
  if (opt) {
    const mark = opt.querySelector('.check-mark');
    if (mark) mark.innerHTML = voiceConfig.enabled ? SVG_CHECK_ON : SVG_CHECK_OFF;
    opt.classList.toggle('selected', voiceConfig.enabled);
  }
  // Auto-send (client comfort pref)
  const asOpt = document.getElementById('voice-autosend-option');
  if (asOpt) {
    const mark = asOpt.querySelector('.check-mark');
    if (mark) mark.innerHTML = voiceAutoSend ? SVG_CHECK_ON : SVG_CHECK_OFF;
    asOpt.classList.toggle('selected', voiceAutoSend);
    asOpt.style.display = voiceConfig.enabled ? '' : 'none';   // only relevant when voice is on
  }
  const secSel = document.getElementById('voice-silence-sec');
  if (secSel) secSel.value = String(voiceSilenceSec);
  const secRow = document.getElementById('voice-silence-row');
  if (secRow) secRow.style.display = (voiceConfig.enabled && voiceAutoSend) ? '' : 'none';
  // Answer-after-reply (client comfort pref)
  const arOpt = document.getElementById('voice-autoreply-option');
  if (arOpt) {
    const mark = arOpt.querySelector('.check-mark');
    if (mark) mark.innerHTML = voiceAutoReply ? SVG_CHECK_ON : SVG_CHECK_OFF;
    arOpt.classList.toggle('selected', voiceAutoReply);
    arOpt.style.display = voiceConfig.enabled ? '' : 'none';
  }
  const rwSel = document.getElementById('voice-reply-window-sec');
  if (rwSel) rwSel.value = String(voiceReplyWindowSec);
  const rwRow = document.getElementById('voice-reply-window-row');
  if (rwRow) rwRow.style.display = (voiceConfig.enabled && voiceAutoReply) ? '' : 'none';
  // Spoken confirmation (server setting)
  const cfOpt = document.getElementById('voice-confirm-option');
  if (cfOpt) {
    const mark = cfOpt.querySelector('.check-mark');
    if (mark) mark.innerHTML = voiceConfig.confirmSpoken ? SVG_CHECK_ON : SVG_CHECK_OFF;
    cfOpt.classList.toggle('selected', !!voiceConfig.confirmSpoken);
    cfOpt.style.display = voiceConfig.enabled ? '' : 'none';
  }
  registerAutoReply();   // keep the server's armed flag in sync with the pref
  const status = document.getElementById('voice-input-status');
  if (status) {
    const inj = voiceRuntime.injecting.length, pend = voiceRuntime.pending.length;
    status.textContent = voiceConfig.enabled
      ? `Wake phrase "${voiceConfig.wakePhrase}". ${inj} injecting, ${pend} queued.`
      : 'Disabled — all voice endpoints reject.';
  }
}

async function setVoiceEnabled(on) {
  const prev = voiceConfig.enabled;
  voiceConfig.enabled = !!on;          // optimistic — reflect the click immediately
  if (!on && (voiceRecording || voiceStarting)) cancelVoiceRecording(true);   // close the mic locally, don't wait for the WS echo
  setMicButtonState();
  updateVoiceSettingsUI();
  try {
    const r = await fetch('/api/voice/config', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: !!on })
    });
    if (!r.ok) throw new Error('http ' + r.status);
    const j = await r.json();
    if (j && j.settings) voiceConfig = { ...voiceConfig, ...j.settings };
  } catch {
    voiceConfig.enabled = prev;        // revert — the change didn't stick
    if (!prev && (voiceRecording || voiceStarting)) cancelVoiceRecording(true);
    voiceToast('Voice endpoints unavailable — restart the dashboard server to load the update.');
  }
  setMicButtonState();
  updateVoiceSettingsUI();
}

function dismissVoiceStale(agentId) {
  fetch(`/api/agent/${encodeURIComponent(agentId)}/voice-stale-dismiss`, { method: 'POST' }).catch(() => {});
}
function dismissAttention(agentId) {
  clearAttentionGrace(agentId);
  fetch(`/api/agent/${encodeURIComponent(agentId)}/attention-dismiss`, { method: 'POST' })
    .then(r => r.json())
    .then(r => { if (!r.ok) throw new Error(); })
    .catch(() => voiceToast('Could not dismiss the alert'));
}
// Event delegation for the dismiss buttons inside the detail panel.
document.addEventListener('click', (e) => {
  const btn = e.target.closest && e.target.closest('.voice-stale-dismiss');
  if (btn) { e.stopPropagation(); dismissVoiceStale(btn.dataset.agentId); }
  const attn = e.target.closest && e.target.closest('.attn-dismiss');
  if (attn) { e.stopPropagation(); dismissAttention(attn.dataset.agentId); }
});

document.getElementById('voice-mic-btn')?.addEventListener('click', (e) => { e.stopPropagation(); toggleVoiceRecording(); });
document.getElementById('voice-pause-btn')?.addEventListener('click', (e) => { e.stopPropagation(); toggleVoicePause(); });
document.getElementById('voice-enable-option')?.addEventListener('click', (e) => {
  e.stopPropagation();
  setVoiceEnabled(!voiceConfig.enabled);
});
document.getElementById('voice-autosend-option')?.addEventListener('click', (e) => {
  e.stopPropagation();
  voiceAutoSend = !voiceAutoSend;
  saveVoicePrefs();
  setMicButtonState();
  updateVoiceSettingsUI();
});
document.getElementById('voice-silence-sec')?.addEventListener('change', (e) => {
  const v = parseFloat(e.target.value);
  if (!isNaN(v)) { voiceSilenceSec = v; saveVoicePrefs(); setMicButtonState(); }
});
document.getElementById('voice-autoreply-option')?.addEventListener('click', (e) => {
  e.stopPropagation();
  voiceAutoReply = !voiceAutoReply;
  saveVoicePrefs();
  updateVoiceSettingsUI();
});
document.getElementById('voice-reply-window-sec')?.addEventListener('change', (e) => {
  const v = parseFloat(e.target.value);
  if (!isNaN(v)) { voiceReplyWindowSec = v; saveVoicePrefs(); }
});
document.getElementById('voice-confirm-option')?.addEventListener('click', async (e) => {
  e.stopPropagation();
  const next = !voiceConfig.confirmSpoken;
  voiceConfig.confirmSpoken = next;   // optimistic
  updateVoiceSettingsUI();
  try {
    const r = await fetch('/api/voice/config', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ confirmSpoken: next })
    });
    if (!r.ok) throw new Error('http ' + r.status);
    const j = await r.json();
    if (j && j.settings) voiceConfig = { ...voiceConfig, ...j.settings };
  } catch {
    voiceConfig.confirmSpoken = !next;   // revert
    voiceToast('Could not save — restart the dashboard server to load the update.');
  }
  updateVoiceSettingsUI();
});
document.getElementById('output-modal-mic')?.addEventListener('click', (e) => {
  e.stopPropagation();
  toggleReplyToAgent(outputPopupAgentId);
});
fetchVoiceConfig();

function updateStats() {
  let active = 0, idle = 0, offline = 0, awaiting = 0;
  const allIds = new Set([...agentRegistry.map(a => a.agentId), ...Object.keys(agentStates)]);
  for (const id of allIds) {
    const state = agentStates[id];
    if (!state || state.status === 'offline') offline++;
    else if (state.status === 'active') active++;
    else if (state.status === 'idle') idle++;
    if (isAwaitingAttention(state)) awaiting++;
  }
  const total = allIds.size;
  const awaitingChip = awaiting > 0
    ? `<span class="stat-attention" id="stat-attention-chip" title="${awaiting} agent${awaiting > 1 ? 's' : ''} waiting on user input — click to jump">${SVG_WARN_SM} ${awaiting} ATTN</span> | `
    : '';
  teamStatsEl.innerHTML = `[ ${awaitingChip}<span class="stat-active">${active} ACTIVE</span> | <span class="stat-idle">${idle} IDLE</span> | ${offline} OFFLINE | ${total} TOTAL ]`;
  setAttentionIndicators(awaiting);
}

// Tab title + favicon dot when agents need attention
const BASE_TITLE = 'Agents HQ - Live';
let _faviconBase = null;
let _faviconAlert = null;
let _faviconLink = document.querySelector('link[rel="icon"]');

(function preloadFaviconVariants() {
  const img = new Image();
  img.onload = () => {
    const draw = (withDot) => {
      const c = document.createElement('canvas');
      c.width = 64; c.height = 64;
      const ctx = c.getContext('2d');
      ctx.drawImage(img, 0, 0, 64, 64);
      if (withDot) {
        // Red dot, top-right
        ctx.beginPath();
        ctx.arc(48, 16, 14, 0, Math.PI * 2);
        ctx.fillStyle = '#ff3b30';
        ctx.fill();
        ctx.lineWidth = 3;
        ctx.strokeStyle = '#070a12';
        ctx.stroke();
      }
      return c.toDataURL('image/png');
    };
    _faviconBase = draw(false);
    _faviconAlert = draw(true);
    // Re-evaluate now that the variants exist
    try { updateStats(); } catch {}
  };
  img.onerror = () => console.warn('[favicon] failed to load favicon.svg');
  img.src = 'favicon.svg';
})();

function setAttentionIndicators(count) {
  // Tab title
  document.title = count > 0 ? `(${count}) ${BASE_TITLE}` : BASE_TITLE;
  // Favicon swap (skip until variants loaded)
  if (!_faviconLink || !_faviconAlert) return;
  const target = count > 0 ? _faviconAlert : (_faviconBase || 'favicon.svg');
  if (_faviconLink.getAttribute('href') !== target) {
    _faviconLink.setAttribute('type', 'image/png');
    _faviconLink.setAttribute('href', target);
  }
}

function updateView(agentId) {
  switch (currentLayout) {
    case 'isometric': updateIsometric(agentId); break;
    case 'list': updateList(agentId); break;
    case 'cards': updateCards(agentId); break;
    case 'graph': break; // Graph redraws every frame
    case 'tree': updateTree(agentId); break;
    case 'timeline': break; // Timeline redraws every frame
  }
}

// Update time-since values in list/cards/tree every 5s
setInterval(() => {
  if (currentLayout === 'list') renderList();
  if (currentLayout === 'cards') renderCards();
  if (currentLayout === 'tree') renderTree();
}, 5000);

// ============================================================
// WebSocket
// ============================================================
let connLostTimer = null;
let reconnectDelay = 250;
function setConnectionLost(lost) {
  clearTimeout(connLostTimer);
  connLostTimer = null;
  const el = document.getElementById('conn-status');
  if (!el) return;
  if (!lost) { el.textContent = ''; return; }
  // Short grace period so a quick server restart doesn't flash a warning.
  connLostTimer = setTimeout(() => { el.textContent = 'DISCONNECTED - RETRYING'; }, 1000);
}

function connect() {
  const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const ws = new WebSocket(`${protocol}//${location.host}`);

  ws.onopen = () => {
    setConnectionLost(false);
    reconnectDelay = 250;
    // The server disarms auto-reply when its last tab disconnects (and on
    // restart) — forget what we told it so registerAutoReply() re-sends.
    voiceAutoReplyRegistered = false;
    registerAutoReply();
  };

  ws.onmessage = (event) => {
    const msg = JSON.parse(event.data);

    if (msg.type === 'init') {
      agentRegistry = msg.config;
      agentStates = msg.states;
      // Drop grace entries for agents that no longer exist
      for (const id of Object.keys(attentionGrace)) {
        if (!agentStates[id] || !agentStates[id].awaitingUser) clearAttentionGrace(id);
      }

      // Restore persisted per-agent event logs and tool counts
      agentLogs = {};
      agentToolCounts = {};
      agentToolTimeline = {};
      for (const [id, state] of Object.entries(agentStates)) {
        loadAgentHistory(id, state);
      }

      // Restore persisted global activity log
      activityLogEl.innerHTML = '';
      if (msg.activityLog && msg.activityLog.length > 0) {
        const recent = msg.activityLog.slice(-50);
        for (const entry of recent) {
          if (entry.type === 'transcript') {
            const agentInfo = getAgentById(entry.agentId);
            const name = agentInfo ? getDisplayName(agentInfo) : (entry.agentId || '').substring(0, 8);
            const el = document.createElement('div');
            el.className = 'log-entry';
            el.innerHTML = `<span class="time">${new Date(entry.time).toLocaleTimeString()}</span> <span class="marker">[T]</span> <span class="agent-ref" data-agent-id="${esc(entry.agentId)}">${esc(name)}</span> <span class="transition">${esc(entry.toolCount)} tools from transcript</span>`;
            activityLogEl.appendChild(el);
          } else if (entry.type === 'attention') {
            const agentInfo = getAgentById(entry.agentId);
            const name = agentInfo ? getDisplayName(agentInfo) : `@${(entry.agentId || '').substring(0, 8)}`;
            const el = document.createElement('div');
            el.className = 'log-entry log-attention';
            const msg = esc(entry.message || 'waiting on user');
            el.innerHTML = `<span class="time">${new Date(entry.time).toLocaleTimeString()}</span> <span class="marker">[${SVG_WARN_SM}]</span> <span class="agent-ref" data-agent-id="${esc(entry.agentId)}">${esc(name)}</span> <span class="transition">${msg}</span>`;
            activityLogEl.appendChild(el);
          } else {
            const agentInfo = getAgentById(entry.agentId);
            const name = agentInfo ? getDisplayName(agentInfo) : `@${(entry.agentId || '').substring(0, 8)}`;
            const el = document.createElement('div');
            el.className = 'log-entry';
            let text = `<span class="time">${new Date(entry.time).toLocaleTimeString()}</span> <span class="marker">[*]</span> <span class="agent-ref" data-agent-id="${esc(entry.agentId)}">${esc(name)}</span> <span class="transition">${esc((entry.oldStatus || '').toUpperCase())} > ${esc((entry.newStatus || '').toUpperCase())}</span>`;
            if (entry.tool) text += ` <span class="tool-name" title="${esc(entry.tool)}">${esc(shortToolName(entry.tool))}</span>`;
            el.innerHTML = text;
            activityLogEl.appendChild(el);
          }
        }
        // Reverse so newest is first
        const children = Array.from(activityLogEl.children);
        activityLogEl.innerHTML = '';
        children.reverse().forEach(c => activityLogEl.appendChild(c));
      }

      invalidateLayout();
      renderCurrentLayout();
      updateStats();
      syncAgentDetail();
    }

    if (msg.type === 'config_update') {
      agentRegistry = msg.config;
      invalidateLayout();
      renderCurrentLayout();
      updateStats();
      syncAgentDetail();
      renderTtsProjects();
    }

    // Phase 2: Message history on connect
    if (msg.type === 'message_history') {
      agentMessages = msg.messages || [];
    }

    // Phase 2: Inter-agent message
    if (msg.type === 'agent_message') {
      agentMessages.push(msg.message);
      if (agentMessages.length > 200) agentMessages.shift();
      addMessageLogEntry(msg.message);
      queueMessageAnimation(msg.message.fromId, msg.message.toId);
    }

    // Retroactive subagent tool history from transcript parsing
    if (msg.type === 'subagent_tools') {
      const agentId = msg.agentId;
      const tools = msg.tools || [];   // counts and events arrive with the state update

      // Add a summary log entry to global activity log
      const agentInfo = getAgentById(agentId);
      const name = agentInfo ? getDisplayName(agentInfo) : agentId.substring(0, 8);
      const timeStr = new Date().toLocaleTimeString();
      const entry = document.createElement('div');
      entry.className = 'log-entry';
      entry.innerHTML = `<span class="time">${timeStr}</span> <span class="marker">[T]</span> <span class="agent-ref" data-agent-id="${esc(agentId)}">${esc(name)}</span> <span class="transition">${tools.length} tools from transcript</span>`;
      activityLogEl.insertBefore(entry, activityLogEl.firstChild);
      while (activityLogEl.children.length > 50) activityLogEl.removeChild(activityLogEl.lastChild);
    }

    if (msg.type === 'tts') {
      ttsState = {
        speaking: !!msg.speaking,
        paused: !!msg.paused,
        queued: msg.queued || 0,
        current: msg.current || null,
        queue: Array.isArray(msg.queue) ? msg.queue : []
      };
      updateTtsIndicator();
      renderTtsQueue();
      applyTtsAgentMarkers();
      syncAudioPlayback();
      updateListenBtnState();                     // output popup Listen/Stop label
      if (selectedAgentId) renderAgentDetail();   // refresh "speaking now" line
      return;
    }

    if (msg.type === 'voice') {
      if (typeof applyVoiceState === 'function') applyVoiceState(msg);
      return;
    }

    if (msg.type === 'voiceReplyDone') {
      // A reply just finished playing — open the hands-free answer window.
      if (typeof openReplyWindow === 'function' && msg.agentId) openReplyWindow(msg.agentId);
      return;
    }

    if (msg.type === 'update') {
      const agent = msg.agent;
      // Support both new (agentId) and old (id) field names
      const agentId = agent.agentId || agent.id;
      if (!agentId) return; // skip malformed updates

      // Normalize into new schema
      agent.agentId = agentId;

      // If this agent isn't in registry yet, add a temporary entry
      if (!agentRegistry.find(a => a.agentId === agentId)) {
        const agentType = agent.agentType || 'unknown';
        agentRegistry.push({
          agentId,
          agentType,
          project: agent.project || 'unknown',
          cwd: agent.cwd || '',
          sessionId: agent.sessionId || '',
          color: TYPE_COLORS[(agentRegistry.length) % TYPE_COLORS.length],
          abbreviation: agentType.substring(0, 3).toUpperCase()
        });
        invalidateLayout();
        renderCurrentLayout();
      }

      const oldState = agentStates[agentId] || { status: 'offline' };
      const oldStatus = oldState.status || 'offline';

      // Voice-stale escalation just fired: the human typed into a TUI that never
      // saw the injected voice turns. Surface it loudly (not a silent clear).
      if (agent.voiceStaleEscalated && !oldState.voiceStaleEscalated) {
        const proj = (getAgentById(agentId) || {}).project || 'a session';
        if (typeof voiceToast === 'function') voiceToast(`⚠ ${proj}'s terminal replied without seeing your voice messages`);
      }

      const hasHistory = loadAgentHistory(agentId, agent);
      if (oldStatus !== agent.status || oldState.currentTool !== agent.currentTool) {
        addLogEntry(agentId, oldStatus, agent.status, agent.currentTool);
        if (!hasHistory) recordAgentEvent(agentId, oldStatus, agent.status, agent.currentTool, agent.currentTask);
      }

      // Record tool duration
      if (agent.lastToolDuration && agent.lastCompletedTool) {
        if (!agentToolDurations[agentId]) agentToolDurations[agentId] = {};
        const toolName = agent.lastCompletedTool;
        if (!agentToolDurations[agentId][toolName]) agentToolDurations[agentId][toolName] = [];
        agentToolDurations[agentId][toolName].push(agent.lastToolDuration);
        // Keep only last 50 per tool
        if (agentToolDurations[agentId][toolName].length > 50) {
          agentToolDurations[agentId][toolName].shift();
        }
      }

      // Phase 6: Agent status notification
      if (oldStatus !== agent.status) {
        const agentInfo = getAgentById(agentId);
        const name = agentInfo ? getDisplayName(agentInfo) : `@${agentId}`;
        notifyAgentEvent(agentId, name, oldStatus, agent.status);
      }

      // Finished-turn transition (Stop hook): audio + desktop notify only,
      // gated on notifyFlags.finished. No on-screen visual.
      const finishedWas = !!(oldState && oldState.finishedTurn);
      const finishedIs  = !!agent.finishedTurn;
      if (!finishedWas && finishedIs) {
        const agentInfo = getAgentById(agentId);
        const name = agentInfo ? getDisplayName(agentInfo) : `@${agentId}`;
        notifyAttentionRequired(agentId, name, agent.awaitingMessage || '', 'finished');
        maybeSpeakResponse(agentId, name, agent);
      }

      // Attention required transition (Notification hook).
      // Skip when finishedTurn is already set — that's an idle wait after a
      // completed turn, not a mid-task ask. Use raw awaitingUser so back-to-back
      // Notifications inside a grace window still trigger a fresh beep.
      const rawWas = !!(oldState && oldState.awaitingUser);
      const rawIs  = !!agent.awaitingUser;
      if (!rawWas && rawIs && !agent.finishedTurn) {
        const agentInfo = getAgentById(agentId);
        const name = agentInfo ? getDisplayName(agentInfo) : `@${agentId}`;
        notifyAttentionRequired(agentId, name, agent.awaitingMessage, 'attention');
        if (ttsFlags.attention) {
          enqueueSpeech(agentId, name, agent.awaitingMessage || 'needs your attention', 'attention');
        }
      }

      // Cache the finished output so the formatted panel survives the server
      // clearing finishedMessage on the agent's next turn.
      if (agent.finishedMessage) {
        finishedOutputs[agentId] = { text: agent.finishedMessage, since: agent.finishedSince || Date.now() };
      }

      agentStates[agentId] = agent;
      updateView(agentId);
      updateStats();
      if (selectedAgentId === agentId) renderAgentDetail();
    }
  };

  ws.onclose = () => {
    if (!connLostTimer) setConnectionLost(true);
    setTimeout(connect, reconnectDelay);
    reconnectDelay = Math.min(2000, reconnectDelay * 2);
  };
}

// Fallback color palette for client-side temporary entries
const TYPE_COLORS = [
  '#f5a623', '#4a90d9', '#50e3c2', '#7b68ee', '#ff6b6b',
  '#4cd964', '#b8b8b8', '#e6a8d7', '#ff9f43', '#00d2d3',
  '#6c5ce7', '#fd79a8', '#00cec9', '#e17055', '#74b9ff'
];

// ============================================================
// Keyboard Shortcuts
// ============================================================
// Agents in the order the current view shows them.
const ROW_SELECTORS = { list: '.list-row', cards: '.agent-card', tree: '.tree-node' };

function getNavigableAgentIds() {
  const selector = ROW_SELECTORS[currentLayout];
  if (selector) {
    return [...document.querySelectorAll(`#view-${currentLayout} ${selector}`)]
      .map(el => el.id.replace(/^(list|card|tree)-agent-/, ''));
  }
  // Canvas views: grouped by project, like the timeline rows.
  const agents = sortAgents(getFilteredAgents());
  return Object.keys(buildProjectMap()).sort()
    .flatMap(p => agents.filter(a => a.project === p))
    .map(a => a.agentId);
}

function applyKeyboardSelection(scroll) {
  const selector = ROW_SELECTORS[currentLayout];
  if (!selector) return;   // canvas views draw their own ring
  document.querySelectorAll('.keyboard-selected').forEach(el => el.classList.remove('keyboard-selected'));
  if (!keyboardSelectedAgentId) return;
  const prefix = currentLayout === 'cards' ? 'card' : currentLayout;
  const el = document.getElementById(`${prefix}-agent-${keyboardSelectedAgentId}`);
  if (!el) return;
  el.classList.add('keyboard-selected');
  if (scroll) el.scrollIntoView({ block: 'nearest' });
}

function moveKeyboardSelection(step) {
  const ids = getNavigableAgentIds();
  if (ids.length === 0) { keyboardSelectedAgentId = null; return; }
  const at = ids.indexOf(keyboardSelectedAgentId);
  const next = at === -1 ? (step > 0 ? 0 : ids.length - 1) : (at + step + ids.length) % ids.length;
  keyboardSelectedAgentId = ids[next];
  applyKeyboardSelection(true);
}

function toggleShortcutsOverlay() {
  document.getElementById('shortcuts-overlay').classList.toggle('open');
}

document.getElementById('shortcuts-overlay').addEventListener('click', (e) => {
  if (e.target.id === 'shortcuts-overlay') toggleShortcutsOverlay();
});

function cycleTheme() {
  const themes = [...document.querySelectorAll('.theme-option[data-theme]')].map(el => el.dataset.theme);
  const idx = themes.indexOf(currentTheme);
  const next = themes[(idx + 1) % themes.length];
  applyTheme(next);
}

document.addEventListener('keydown', (e) => {
  const isInput = ['INPUT', 'TEXTAREA', 'SELECT'].includes(e.target.tagName);
  const overlayOpen = document.getElementById('shortcuts-overlay').classList.contains('open');

  if (e.key === 'Escape') {
    // An active dictation is the most urgent thing on screen — Escape aborts it
    // without sending (false starts shouldn't cost a full wrong turn).
    if (voiceRecording || voiceStarting) { cancelVoiceRecording(); return; }
    if (outputPopupOpen()) { closeOutputPopup(); return; }   // topmost reading surface first
    if (overlayOpen) { toggleShortcutsOverlay(); return; }
    if (document.getElementById('settings-modal')?.classList.contains('open')) { closeSettings(); return; }
    if (isInput) {
      // Clear only the field that has focus, through its own input handler.
      if (e.target.id === 'agent-search' || e.target.id === 'agent-log-filter') {
        e.target.value = '';
        e.target.dispatchEvent(new Event('input', { bubbles: true }));
      }
      e.target.blur();
      return;
    }
    if (selectedAgentId) { closeAgentDetail(); return; }
    document.getElementById('theme-dropdown').classList.remove('open');
    document.getElementById('cleanup-dropdown').classList.remove('open');
    document.getElementById('notify-dropdown')?.classList.remove('open');
    document.getElementById('layout-dropdown').classList.remove('open');
    return;
  }

  if (overlayOpen) {
    if (e.key === '?') toggleShortcutsOverlay();
    return;
  }

  if (isInput) return;
  if (e.metaKey || e.ctrlKey || e.altKey) return;   // leave browser/OS shortcuts alone
  // Behind a dialog only the voice controls stay live.
  if (openDialog() && !['m', 'p', 'v'].includes(e.key)) return;

  if (e.key === '1') { switchLayout('isometric'); return; }
  if (e.key === '2') { switchLayout('list'); return; }
  if (e.key === '3') { switchLayout('cards'); return; }
  if (e.key === '4') { switchLayout('graph'); return; }
  if (e.key === '5') { switchLayout('tree'); return; }
  if (e.key === '6') { switchLayout('timeline'); return; }
  if (e.key === '/') { e.preventDefault(); document.getElementById('agent-search').focus(); return; }
  if (e.key === '?') { toggleShortcutsOverlay(); return; }
  if (e.key === 't') { cycleTheme(); return; }
  if (e.key === 'p') { togglePauseSpeech(); return; }
  if (e.key === 'm') { toggleMute(); return; }
  if (e.key === 'v') { toggleVoicePause(); return; }
  if (e.key === 'l') { toggleSidebar(); return; }
  if (e.key === 'o') { if (selectedAgentId && formatFlags.show) openOutputPopup(); return; }
  if (e.key === 'r') {
    if (currentLayout === 'isometric') isoResetBtn.click();
    else if (currentLayout === 'graph') graphResetBtn.click();
    return;
  }
  if (e.key === 'j' || e.key === 'ArrowDown') {
    e.preventDefault();
    moveKeyboardSelection(1);
    return;
  }
  if (e.key === 'k' || e.key === 'ArrowUp') {
    e.preventDefault();
    moveKeyboardSelection(-1);
    return;
  }
  if (e.key === 'Enter') {
    if (e.target.closest?.('button, a, [role]')) return;   // the focused control handles Enter itself
    if (keyboardSelectedAgentId && getNavigableAgentIds().includes(keyboardSelectedAgentId)) {
      openAgentDetail(keyboardSelectedAgentId);
    }
    return;
  }
});

// ============================================================
// Init
// ============================================================
// Fires for window resizes and when the header wraps or the sidebar changes.
new ResizeObserver(() => {
  if (!ROW_SELECTORS[currentLayout]) renderCurrentLayout();
}).observe(document.getElementById('grid-area'));

switchLayout(currentLayout);
requestAnimationFrame(animateIso);
requestAnimationFrame(animateGraph);
requestAnimationFrame(animateTimeline);
connect();
updateMuteUI();
updateUnlockHint();
