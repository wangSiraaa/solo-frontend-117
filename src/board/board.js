// Time-slot board core. This module is dynamic-imported on first entry, so the
// cold-start bundle stays small. It renders every island as an auto-wrapping
// grid cell; each island's overlapping open windows are separated into vertical
// swim-lanes via interval colouring (computed once from data, not geometry).
// Bars are positioned with percentage left/width, so a viewport change is a pure
// CSS relayout: no per-resize read-measure-write loop, no forced reflow storm.

import { buildIslandLayout } from '../../shared/placement.js';
import { fetchSchedule, fetchState, fetchRecords, postReassign, publishNewGeneration } from '../lib/api.js';
import {
  colorForFlight,
  barColors,
  terminalColor,
  TERMINAL_LABELS,
  formatWindow,
} from '../shared/viewmodel.js';

const DISPLAY_START = 120; // 02:00
const DISPLAY_END = 1440; // 24:00
const DISPLAY_SPAN = DISPLAY_END - DISPLAY_START;

function pct(minute) {
  const m = Math.min(DISPLAY_END, Math.max(DISPLAY_START, minute));
  return ((m - DISPLAY_START) / DISPLAY_SPAN) * 100;
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function fmtMinute(m) {
  const v = ((Math.round(m) % 1440) + 1440) % 1440;
  return `${String(Math.floor(v / 60)).padStart(2, '0')}:${String(v % 60).padStart(2, '0')}`;
}

function makeToast() {
  let host = document.querySelector('.toast-host');
  if (!host) {
    host = el('div', 'toast-host');
    document.body.append(host);
  }
  return (message, kind = '') => {
    const t = el('div', `toast ${kind}`.trim(), message);
    host.append(t);
    setTimeout(() => {
      t.style.transition = 'opacity 0.2s';
      t.style.opacity = '0';
      setTimeout(() => t.remove(), 220);
    }, 3400);
  };
}

export function createBoard({ onGeneration, onExit } = {}) {
  const toast = makeToast();

  const ctrl = {
    container: null,
    dom: null,
    summary: null,
    schedule: null,
    layout: null,
    state: null,
    agentRemaining: new Map(),
    generation: null,
    active: false,
    mounted: false,
    pendingFocus: null,
    density: 'comfortable',
    islandsById: new Map(),
    flightsById: new Map(),
    unwind: [],
  };

  // ---------------------------------------------------------------- skeleton
  function buildSkeleton() {
    const root = ctrl.container;
    root.classList.add('board');
    root.replaceChildren();

    // Sidebar
    const side = el('aside', 'side');
    const sideScroll = el('div', 'side-scroll');

    const genBlock = el('div', 'side-block');
    genBlock.append(el('h3', null, '排班代次'));
    const genLine = el('div', 'side-note');
    genLine.id = 'board-gen-line';
    genLine.textContent = '正在载入…';
    genBlock.append(genLine);

    const ctrlBlock = el('div', 'side-block');
    ctrlBlock.append(el('h3', null, '运行操作'));
    const controls = el('div', 'side-controls');

    const btnPublish = el('button', 'btn btn-primary', '发布新排班代次');
    btnPublish.type = 'button';
    btnPublish.addEventListener('click', onPublishGeneration);

    const btnRecords = el('button', 'btn', '查看调柜单台账');
    btnRecords.type = 'button';
    btnRecords.addEventListener('click', onOpenAllRecords);

    const btnExit = el('button', 'btn btn-ghost', '返回值机岛导览');
    btnExit.type = 'button';
    btnExit.addEventListener('click', () => onExit?.());

    controls.append(btnPublish, btnRecords, btnExit);
    ctrlBlock.append(controls, el('p', 'side-note', '换版后旧代次底表不可再读；已批出的调柜单永久只读锁存。'));

    const legendBlock = el('div', 'side-block');
    legendBlock.append(el('h3', null, '图例'));
    const legend = el('div', 'legend');
    const s1 = el('span', 'legend-swatch');
    s1.style.background = '#5eead4';
    const g1 = el('div', 'legend-row');
    g1.append(s1, document.createTextNode('航班开放时段色条'));
    const l1 = el('span', 'legend-line');
    const g2 = el('div', 'legend-row');
    g2.append(l1, document.createTextNode('整点时间刻度'));
    const s3 = el('span', 'legend-swatch');
    s3.style.background = '#fca5a5';
    const g3 = el('div', 'legend-row');
    g3.append(s3, document.createTextNode('上下错开 = 泳道分组，杜绝压盖'));
    const info = el('div', 'side-note', '窄屏自动单列换行；色条按数据泳道定位，与视口宽度无关，不会叠压。');
    legend.append(g1, g2, g3, info);
    legendBlock.append(legend);

    const quickBlock = el('div', 'side-block');
    quickBlock.append(el('h3', null, '快捷跳转'));
    const quick = el('div', 'side-note', '长廊自左向右、由上至下顺序排布，视口越宽同屏所见值机岛越多。');
    quickBlock.append(quick);

    sideScroll.append(genBlock, ctrlBlock, legendBlock, quickBlock);
    side.append(sideScroll);

    // Board area
    const area = el('div', 'board-area');
    const toolbar = el('div', 'board-toolbar');
    const h2 = el('h2', null, '全天值机时段排布');
    const spacer = el('div', 'spacer');

    const statIslands = el('span', 'toolbar-stat');
    statIslands.id = 'stat-islands';
    const statFlights = el('span', 'toolbar-stat');
    statFlights.id = 'stat-flights';
    const statLanes = el('span', 'toolbar-stat');
    statLanes.id = 'stat-lanes';

    const density = el('div', 'seg-toggle');
    density.setAttribute('role', 'group');
    density.setAttribute('aria-label', '信息密度');
    const bComfort = el('button', null, '舒适');
    bComfort.type = 'button';
    bComfort.className = 'is-on';
    bComfort.addEventListener('click', () => setDensity('comfortable', bComfort, bCompact));
    const bCompact = el('button', null, '紧凑');
    bCompact.type = 'button';
    bCompact.addEventListener('click', () => setDensity('compact', bCompact, bComfort));
    density.append(bComfort, bCompact);

    toolbar.append(h2, spacer, statIslands, statFlights, statLanes, density);

    const scroll = el('div', 'islands-scroll');
    const grid = el('div', 'islands-grid');
    grid.id = 'islands-grid';
    scroll.append(grid);

    area.append(toolbar, scroll);
    root.append(side, area);
    root.classList.add('is-ready');

    ctrl.dom = {
      side,
      grid,
      scroll,
      genLine,
      statIslands,
      statFlights,
      statLanes,
      density,
      root,
    };

    // Delegated activation for flight bars (single listener, hundreds of bars).
    const onClick = (e) => {
      const bar = e.target.closest('.flight-bar');
      if (!bar) return;
      const flight = ctrl.flightsById.get(bar.dataset.flightId);
      if (flight) openReassignModal(flight);
    };
    scroll.addEventListener('click', onClick);
    ctrl.unwind.push(() => scroll.removeEventListener('click', onClick));
  }

  function setDensity(mode, onBtn, offBtn) {
    ctrl.density = mode;
    onBtn.classList.add('is-on');
    offBtn.classList.remove('is-on');
    applyDensity();
  }

  function applyDensity() {
    if (!ctrl.dom) return;
    const min = ctrl.density === 'compact' ? 268 : 340;
    ctrl.dom.grid.style.setProperty('--island-min', `${min}px`);
  }

  // ---------------------------------------------------------------- rendering
  function renderAll() {
    const { schedule, layout } = ctrl;
    ctrl.islandsById = new Map(schedule.islands.map((i) => [i.id, i]));
    ctrl.flightsById = new Map(schedule.flights.map((f) => [f.id, f]));
    const beltById = new Map(schedule.belts.map((b) => [b.id, b]));

    const frag = document.createDocumentFragment();
    for (const entry of layout) {
      frag.append(renderTrack(entry, beltById));
    }
    ctrl.dom.grid.replaceChildren(frag);

    // Stats
    let maxLane = 0;
    for (const e of layout) maxLane = Math.max(maxLane, e.laneCount);
    ctrl.dom.statIslands.textContent = `值机岛 ${schedule.islands.length}`;
    ctrl.dom.statFlights.textContent = `航班 ${schedule.flights.length}`;
    ctrl.dom.statLanes.textContent = `最密泳道 ${maxLane}`;
    ctrl.dom.genLine.textContent = `代次 G${schedule.generation} · 种子 ${schedule.seed}`;

    applyDensity();
  }

  function renderTrack({ island, flights, laneCount }, beltById) {
    const card = el('article', 'track-card');
    card.dataset.islandId = island.id;
    card.id = `island-${island.id}`;
    card.style.setProperty('--terminal-color', terminalColor(island.terminal));

    const belt = beltById.get(island.beltId);
    const head = el('div', 'track-head');
    const title = el('div', 'track-title');
    title.append(
      el('span', 'ti-code', island.code),
      el('span', 'ti-name', `${island.name} · ${island.countersLabel} 柜台`),
    );
    const right = el('div', 'track-head-right');
    right.append(statusPill(belt, island));
    head.append(title, right);

    // time axis ticks
    const axis = el('div', 'track-axis');
    const footnote = el('div', 'sr-only', `时间轴 02:00 至 24:00`);
    for (let m = DISPLAY_START; m <= DISPLAY_END; m += 240) {
      const tick = el('div', 'axis-tick', fmtMinute(m));
      tick.style.left = `${pct(m)}%`;
      axis.append(tick);
    }
    axis.append(footnote);

    // lane field — lane count is data-derived; heights/spacing come from CSS
    // (--lane-h / --lane-gap defaults + media queries), never per-resize JS.
    const lanes = el('div', 'track-lanes');
    lanes.style.setProperty('--lanes', String(laneCount));

    const gridLines = el('div', 'track-gridlines');
    for (let m = DISPLAY_START; m <= DISPLAY_END; m += 120) {
      const line = el('div', 'gridline');
      if (m % 240 === 0) line.classList.add('major');
      line.style.left = `${pct(m)}%`;
      gridLines.append(line);
    }
    lanes.append(gridLines);

    for (const f of flights) {
      lanes.append(renderBar(f));
    }

    card.append(head, axis, lanes);
    return card;
  }

  function statusPill(belt, island) {
    const pill = el('span', 'chip');
    if (belt && belt.maintenance) {
      pill.classList.add('chip-danger');
      pill.textContent = `${belt.id} 检修`;
    } else if (island.agentsBase <= 0) {
      pill.classList.add('chip-danger');
      pill.textContent = '人手用尽';
    } else {
      pill.classList.add('chip-ok');
      pill.textContent = `皮带畅通`;
    }
    return pill;
  }

  function renderBar(f) {
    const left = pct(f.openStart);
    const right = pct(f.openEnd);
    const widthPct = Math.max(0.15, right - left);
    const bar = document.createElement('button');
    bar.type = 'button';
    bar.className = 'flight-bar';
    bar.dataset.flightId = f.id;
    bar.dataset.lane = String(f.lane);
    bar.style.left = `${left}%`;
    bar.style.width = `${widthPct}%`;
    bar.style.setProperty('--lane', String(f.lane));
    const tint = barColors(colorForFlight(f));
    bar.style.background = tint.fill;
    bar.style.borderColor = tint.border;
    if (widthPct < 6.5) bar.classList.add('is-narrow');
    if (widthPct < 3.2) bar.classList.add('is-tiny');

    const num = el('span', 'fb-num', f.flightNumber);
    const meta = el('span', 'fb-meta', f.counterSegment);
    bar.append(num, meta);

    bar.title = `${f.flightNumber} ${f.airline}\n${f.destination}\n开放 ${formatWindow(f.openStart, f.openEnd)} · 柜台 ${f.counterSegment}`;
    bar.setAttribute(
      'aria-label',
      `${f.flightNumber} ${f.airline} 往 ${f.destination}，开放 ${formatWindow(f.openStart, f.openEnd)}，柜台 ${f.counterSegment}，点选改派`,
    );
    return bar;
  }

  // ---------------------------------------------------------------- data load
  async function loadState() {
    try {
      ctrl.state = await fetchState();
      ctrl.agentRemaining = new Map(ctrl.state.agentPools.map((p) => [p.islandId, p.agentsRemaining]));
      return ctrl.state;
    } catch {
      return null;
    }
  }

  async function loadSchedule() {
    const schedule = await fetchSchedule();
    ctrl.generation = schedule.generation;
    ctrl.schedule = schedule;
    ctrl.layout = buildIslandLayout(schedule);
    return schedule;
  }

  async function activate() {
    if (!ctrl.mounted) return;
    ctrl.active = true;
    // Fetch state first to know the current generation; refetch schedule only
    // when it actually changed (or on first activation).
    const st = await loadState();
    const gen = st?.generation ?? null;
    if (!ctrl.schedule || gen == null || gen !== ctrl.generation) {
      await loadSchedule();
    }
    renderAll();
    onGeneration?.(ctrl.generation);
    if (ctrl.pendingFocus) {
      const id = ctrl.pendingFocus;
      ctrl.pendingFocus = null;
      focusIsland(id);
    }
  }

  function deactivate() {
    ctrl.active = false;
    closeModal();
  }

  // ---------------------------------------------------------------- actions
  function focusIsland(islandId) {
    if (!ctrl.schedule) {
      ctrl.pendingFocus = islandId;
      return;
    }
    const card = ctrl.dom.grid.querySelector(`[data-island-id="${islandId}"]`);
    if (!card) return;
    for (const c of ctrl.dom.grid.querySelectorAll('.track-card.is-highlight')) {
      c.classList.remove('is-highlight');
    }
    card.classList.add('is-highlight');
    card.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    setTimeout(() => card.classList.remove('is-highlight'), 1600);
  }

  async function onPublishGeneration() {
    try {
      const info = await publishNewGeneration();
      await loadState();
      await loadSchedule();
      renderAll();
      onGeneration?.(ctrl.generation);
      toast(`已发布排班代次 G${info.generation}（${info.flightCount} 班）`, 'ok');
    } catch (err) {
      toast(`换版失败：${err.message}`, 'danger');
    }
  }

  // ---------------------------------------------------------------- modal
  let modalCleanup = null;
  function closeModal() {
    if (modalCleanup) {
      modalCleanup();
      modalCleanup = null;
    }
  }

  function mountModal(titleText, subtitle, bodyNode, footNode) {
    closeModal();
    const root = document.getElementById('modal-root');
    const backdrop = el('div', 'modal-backdrop');
    backdrop.setAttribute('role', 'presentation');
    const modal = el('div', 'modal');
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    modal.setAttribute('aria-label', titleText);

    const head = el('div', 'modal-head');
    const hwrap = el('div');
    hwrap.append(el('h2', null, titleText));
    if (subtitle) hwrap.append(el('div', 'sub', subtitle));
    const closeBtn = el('button', 'modal-close', '×');
    closeBtn.type = 'button';
    closeBtn.setAttribute('aria-label', '关闭');
    closeBtn.addEventListener('click', closeModal);
    head.append(hwrap, closeBtn);

    const body = el('div', 'modal-body');
    body.append(bodyNode);
    if (footNode) {
      const foot = el('div', 'modal-foot');
      foot.append(footNode);
      modal.append(head, body, foot);
    } else {
      modal.append(head, body);
    }

    backdrop.append(modal);
    root.append(backdrop);

    const onKey = (e) => {
      if (e.key === 'Escape') closeModal();
    };
    const onBackdrop = (e) => {
      if (e.target === backdrop) closeModal();
    };
    document.addEventListener('keydown', onKey);
    backdrop.addEventListener('click', onBackdrop);

    modalCleanup = () => {
      document.removeEventListener('keydown', onKey);
      backdrop.removeEventListener('click', onBackdrop);
      backdrop.remove();
    };
    requestAnimationFrame(() => closeBtn.focus());
    return { modal, backdrop };
  }

  function kvRow(k, v, mono = false) {
    const wrap = el('div', 'kv');
    wrap.append(el('div', 'k', k));
    const val = el('div', `v${mono ? ' mono' : ''}`, v);
    wrap.append(val);
    return wrap;
  }

  function openReassignModal(flight) {
    const island = ctrl.islandsById.get(flight.islandId);
    const belt = ctrl.schedule.belts.find((b) => b.id === island.beltId);
    const remaining = ctrl.agentRemaining.get(island.id) ?? island.agentsBase;

    const body = el('div');
    body.style.display = 'flex';
    body.style.flexDirection = 'column';
    body.style.gap = '16px';

    const kv = el('div', 'kv-grid');
    kv.append(
      kvRow('航班号', flight.flightNumber, true),
      kvRow('航司', flight.airline),
      kvRow('目的地', flight.destination),
      kvRow('值机岛', `${island.name}（${island.terminal}）`, true),
      kvRow('开放时段', formatWindow(flight.openStart, flight.openEnd)),
      kvRow('行李皮带', belt ? `${belt.id} · ${belt.label}` : '未知'),
    );
    body.append(kv);

    // Live gate banners: belt maintenance and remaining agents.
    const beltBlocked = !!belt && belt.maintenance;
    const noAgents = remaining <= 0;
    if (beltBlocked) {
      body.append(statusLine('danger', `⛔ ${belt.id} 行李分拣主皮带检修封锁，本岛拒签。`));
    } else {
      body.append(statusLine('ok', `✓ ${belt.id} 主皮带畅通。`));
    }
    if (noAgents) {
      body.append(statusLine('danger', '⛔ 当班值机员人手已用尽，本岛拒签。'));
    } else {
      body.append(statusLine('ok', `✓ 当班值机员剩余 ${remaining} 人，可批出。`));
    }

    // Counter segment input
    const field = el('div', 'field');
    const label = el('label', null, `新柜台段（本站可用 1–${island.counterMax}，格式 起始-结束，如 03-07）`);
    label.htmlFor = 'seg-input';
    const input = el('input');
    input.id = 'seg-input';
    input.value = flight.counterSegment;
    input.autocomplete = 'off';
    input.inputMode = 'numeric';
    const hint = el('div', 'hint', '改派成功后本岛消耗 1 名当班值机员；调柜单只读锁存。');
    const err = el('div', 'err');
    err.hidden = true;
    field.append(label, input, hint, err);
    body.append(field);

    const resultHost = el('div');
    body.append(resultHost);

    // Existing read-only orders for this island.
    const recHost = el('div');
    const recTitle = el('div', 'side-note', '本岛调柜单台账（只读锁存）');
    recTitle.style.marginBottom = '6px';
    const recList = el('div', 'record-list');
    recHost.append(recTitle, recList);
    body.append(recHost);
    refreshIslandRecords(flight.islandId, recList);

    const submit = el('button', 'btn btn-primary', '批出调柜单');
    submit.type = 'button';
    const cancel = el('button', 'btn btn-ghost', '取消');
    cancel.type = 'button';
    cancel.addEventListener('click', closeModal);

    function validate() {
      const m = /^(\d{1,2})-(\d{1,2})$/.exec(input.value.trim());
      if (!m) return { ok: false, msg: '柜台段格式应为 起始-结束（如 03-07）' };
      const s = Number(m[1]);
      const e = Number(m[2]);
      if (s < 1 || e <= s) return { ok: false, msg: '结束柜台需大于起始柜台' };
      if (e > island.counterMax) return { ok: false, msg: `柜台段超出本站上限 1–${island.counterMax}` };
      return { ok: true, normalized: `${String(s).padStart(2, '0')}-${String(e).padStart(2, '0')}` };
    }

    input.addEventListener('input', () => {
      err.hidden = true;
      submit.disabled = false;
    });

    submit.addEventListener('click', async () => {
      const v = validate();
      if (!v.ok) {
        err.textContent = v.msg;
        err.hidden = false;
        input.focus();
        return;
      }
      submit.disabled = true;
      submit.textContent = '提交中…';
      const res = await postReassign({
        flightNumber: flight.flightNumber,
        counterSegment: v.normalized,
        generation: ctrl.generation,
      });
      submit.disabled = false;
      submit.textContent = '批出调柜单';

      if (res.ok) {
        ctrl.agentRemaining.set(island.id, res.data.agentsRemaining);
        resultHost.replaceChildren(
          resultBlock('ok', '调柜单已批出', `柜台段 ${res.data.record.counterSegment} · 剩余人手 ${res.data.agentsRemaining} 人`),
        );
        const bar = ctrl.dom.grid.querySelector(`[data-flight-id="${flight.id}"]`);
        if (bar) {
          bar.classList.remove('flash');
          void bar.offsetWidth;
          bar.classList.add('flash');
        }
        refreshIslandRecords(flight.islandId, recList);
        toast(`${flight.flightNumber} 调柜单已批出`, 'ok');
      } else {
        resultHost.replaceChildren(
          resultBlock('danger', '拒签', `${res.data.message || '调柜被拒'}${res.data.reason ? `（${res.data.reason}）` : ''}`),
        );
        toast(`拒签：${res.data.message || res.data.reason || '未知原因'}`, 'danger');
      }
    });

    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        submit.click();
      }
    });

    const foot = el('div');
    foot.style.display = 'flex';
    foot.style.gap = '10px';
    foot.append(cancel, submit);

    mountModal(
      `改派柜台 · ${flight.flightNumber}`,
      `${island.name} · ${TERMINAL_LABELS[island.terminal] || island.terminal}`,
      body,
      foot,
    );
    input.focus();
    input.select();
  }

  function statusLine(kind, text) {
    const line = el('div', `status-line ${kind}`.trim(), text);
    return line;
  }

  function resultBlock(kind, title, detail) {
    const block = el('div', `result-block ${kind}`);
    block.append(el('div', 'rb-title', title), el('div', null, detail));
    return block;
  }

  function recordItem(rec) {
    const item = el('div', 'record-item');
    const top = el('div', 'ri-top');
    top.append(
      el('span', 'ri-flight', rec.flightNumber),
      el('span', 'ri-lock', `🔒 G${rec.generation} · 只读`),
    );
    const meta = el('div', 'ri-meta', `柜台 ${rec.counterSegment} · 开放 ${rec.openWindow} · ${rec.islandName || rec.islandCode || rec.islandId}`);
    const sub = el('div', 'ri-meta', `批出 ${rec.createdAt?.replace('T', ' ').slice(0, 19) || ''}`);
    item.append(top, meta, sub);
    return item;
  }

  async function refreshIslandRecords(islandId, host) {
    try {
      const recs = await fetchRecords({ islandId });
      if (!host.isConnected) return;
      if (!recs.length) {
        host.replaceChildren(el('div', 'record-empty', '暂无调柜单'));
        return;
      }
      const frag = document.createDocumentFragment();
      for (const r of recs) frag.append(recordItem(r));
      host.replaceChildren(frag);
    } catch {
      if (host.isConnected) host.replaceChildren(el('div', 'record-empty', '台账加载失败'));
    }
  }

  async function onOpenAllRecords() {
    const body = el('div');
    const summaryLine = el('div', 'side-note', '全部代次的调柜单永久只读锁存；旧代次单据不受后续换版影响。');
    const host = el('div', 'record-list');
    body.append(summaryLine, host);
    mountModal('调柜单台账', '只读锁存 · 全代次', body, null);
    try {
      const recs = await fetchRecords();
      if (!recs.length) {
        host.replaceChildren(el('div', 'record-empty', '暂无调柜单'));
        return;
      }
      const frag = document.createDocumentFragment();
      for (const r of recs) frag.append(recordItem(r));
      host.replaceChildren(frag);
    } catch {
      host.replaceChildren(el('div', 'record-empty', '台账加载失败'));
    }
  }

  // ---------------------------------------------------------------- lifecycle
  async function mount(container, { summary } = {}) {
    ctrl.container = container;
    ctrl.summary = summary || null;
    buildSkeleton();
    ctrl.mounted = true;
  }

  function destroy() {
    for (const fn of ctrl.unwind) fn();
    ctrl.unwind = [];
    closeModal();
    if (ctrl.dom?.root) ctrl.dom.root.replaceChildren();
    ctrl.mounted = false;
  }

  return {
    mount,
    activate,
    deactivate,
    destroy,
    focusIsland,
    get generation() {
      return ctrl.generation;
    },
    get schedule() {
      return ctrl.schedule;
    },
    _ctrl: ctrl,
  };
}
