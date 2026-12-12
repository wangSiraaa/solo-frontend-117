// App shell: renders the cold-start island guide, then lazily pulls in the
// heavy time-slot board core only when the user asks to enter it. Keeping the
// board in a separate dynamic-import chunk is what keeps the first load light.

import { fetchIslandSummary } from './lib/api.js';
import {
  TERMINAL_COLORS,
  TERMINAL_LABELS,
  terminalColor,
} from './shared/viewmodel.js';

const els = {
  guide: document.getElementById('guide'),
  board: document.getElementById('board'),
  sections: document.getElementById('guide-sections'),
  loading: document.getElementById('guide-loading'),
  error: document.getElementById('guide-error'),
  btnEnter: document.getElementById('btn-enter'),
  btnToggle: document.getElementById('btn-toggle'),
  genBadge: document.getElementById('gen-badge'),
  footNote: document.getElementById('foot-note'),
};

const state = {
  summary: null,
  board: null, // lazily imported module controller
  entered: false,
  loadingBoard: false,
};

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function beltStatus(belt) {
  if (!belt) return { cls: 'danger', text: '皮带未知' };
  if (belt.maintenance) return { cls: 'danger', text: `${belt.id} 检修` };
  return { cls: 'ok', text: `${belt.id} 畅通` };
}

function agentStatus(island) {
  if (island.agentsBase <= 0) return { cls: 'danger', text: '人手用尽' };
  return { cls: 'ok', text: `${island.agentsBase} 人当班` };
}

function statusChip(cls, text) {
  const chip = el('span', `chip chip-${cls}`);
  const dot = el('span', 'chip-dot');
  chip.append(dot, document.createTextNode(text));
  return chip;
}

function buildIslandCard(island, beltById) {
  const card = el('button', 'island-card');
  card.type = 'button';
  card.style.setProperty('--terminal-color', terminalColor(island.terminal));
  card.dataset.islandId = island.id;

  const top = el('div', 'island-card-top');
  top.append(el('span', 'island-name', island.name), el('span', 'island-code', island.terminal));

  const meta = el('div', 'island-meta');
  const belt = beltById.get(island.beltId);
  const bs = beltStatus(belt);
  const as = agentStatus(island);
  const rows = [
    ['柜台', island.countersLabel],
    ['行李皮带', `${island.beltId}`],
    ['开放航班', `${island.flightCount} 班`],
    ['当班值机员', `${island.agentsBase} 人`],
  ];
  for (const [k, v] of rows) {
    const row = el('div', 'island-meta-row');
    row.append(el('span', 'k', k), el('span', null, v));
    meta.append(row);
  }

  const foot = el('div', 'island-card-foot');
  const chips = el('div', null);
  chips.style.display = 'flex';
  chips.style.gap = '6px';
  chips.style.flexWrap = 'wrap';
  chips.append(statusChip(bs.cls, bs.text), statusChip(as.cls, as.text));
  foot.append(chips, el('span', 'muted', '查看时段 →'));

  card.append(top, meta, foot);
  card.addEventListener('click', () => {
    state.board?.focusIsland(island.id);
    enterBoard();
  });
  return card;
}

function renderGuide(summary) {
  els.sections.replaceChildren();
  const beltById = new Map(summary.belts.map((b) => [b.id, b]));
  const byTerminal = new Map();
  for (const island of summary.islands) {
    if (!byTerminal.has(island.terminal)) byTerminal.set(island.terminal, []);
    byTerminal.get(island.terminal).push(island);
  }

  for (const [terminal, islands] of byTerminal) {
    const section = el('section', 'guide-terminal');
    const head = el('h2', 'guide-terminal-head');
    const dot = el('span', 'dot');
    dot.style.background = TERMINAL_COLORS[terminal] || '#38bdf8';
    head.append(dot, document.createTextNode(TERMINAL_LABELS[terminal] || terminal));
    head.append(el('span', 'muted', ` · ${islands.length} 座值机岛`));
    const grid = el('div', 'guide-grid');
    for (const island of islands) grid.append(buildIslandCard(island, beltById));
    section.append(head, grid);
    els.sections.append(section);
  }

  els.loading.hidden = true;
  els.btnEnter.hidden = false;
  els.btnToggle.hidden = false;
  const totalFlights = summary.totals?.flights ?? '—';
  els.footNote.textContent = `${summary.totals?.islands ?? islands0(summary)} 座值机岛 · ${totalFlights} 架次航班 · 种子 ${summary.seed}`;
  updateGenBadge(summary.generation);
}

function islands0(summary) {
  return summary.islands.length;
}

function updateGenBadge(generation) {
  if (generation != null) els.genBadge.textContent = `排班代次 G${generation}`;
}

async function enterBoard() {
  if (state.loadingBoard) return;
  els.btnEnter.disabled = true;
  const original = els.btnEnter.innerHTML;
  els.btnEnter.innerHTML = '<span class="spinner"></span> 载入看板…';

  try {
    if (!state.board) {
      state.loadingBoard = true;
      // Dynamic import: the board core is fetched only on first entry.
      const mod = await import('./board/board.js');
      state.loadingBoard = false;
      state.board = mod.createBoard({
        onGeneration: updateGenBadge,
        onExit: exitBoard,
      });
      await state.board.mount(els.board, { summary: state.summary });
    }
    state.entered = true;
    els.guide.hidden = true;
    els.board.hidden = false;
    els.btnToggle.textContent = '返回导览';
    await state.board.activate();
  } catch (err) {
    state.loadingBoard = false;
    toast(`看板载入失败：${err.message}`, 'danger');
    els.btnEnter.disabled = false;
    els.btnEnter.innerHTML = original;
    return;
  }
  els.btnEnter.disabled = false;
  els.btnEnter.innerHTML = original;
}

function exitBoard() {
  state.entered = false;
  els.board.hidden = true;
  els.guide.hidden = false;
  els.btnToggle.textContent = '进入时段看板';
  state.board?.deactivate();
}

function toggleView() {
  if (state.entered) exitBoard();
  else enterBoard();
}

function toast(message, kind = '') {
  let host = document.querySelector('.toast-host');
  if (!host) {
    host = el('div', 'toast-host');
    document.body.append(host);
  }
  const t = el('div', `toast ${kind}`.trim(), message);
  host.append(t);
  setTimeout(() => {
    t.style.opacity = '0';
    t.style.transition = 'opacity 0.2s';
    setTimeout(() => t.remove(), 220);
  }, 3200);
}

// Re-light the badge when a new generation is published elsewhere.
async function refreshGuideBadge() {
  try {
    const summary = await fetchIslandSummary();
    state.summary = summary;
    updateGenBadge(summary.generation);
  } catch { /* ignore */ }
}

async function boot() {
  els.btnEnter.addEventListener('click', enterBoard);
  els.btnToggle.addEventListener('click', toggleView);
  try {
    const summary = await fetchIslandSummary();
    state.summary = summary;
    renderGuide(summary);
  } catch (err) {
    els.loading.hidden = true;
    els.error.hidden = false;
    els.error.textContent = `值机岛导览加载失败：${err.message}。请确认后端已启动。`;
  }
}

// Expose a tiny hook so the board can ask the shell to refresh the badge and
// so tests can drive navigation without clicking.
window.__hub = {
  enterBoard,
  exitBoard,
  get state() {
    return state;
  },
  refreshGuideBadge,
  toast,
};

boot();
