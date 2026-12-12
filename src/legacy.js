// Legacy board: reproduces the pre-fix failure modes for the first acceptance
// channel. It deliberately:
//   * uses a hard-coded pixel track width (700px) that ignores the viewport,
//   * puts every flight bar of an island on ONE shared lane (bars overlap),
//   * performs a per-frame, alternating read-then-write layout thrash loop that
//     reads offsetWidth and writes styles back inside the same loop.
// We expose window.__legacyStats so the test can quantify the damage.

import { fetchSchedule } from './lib/api.js';
import { colorForFlight } from './shared/viewmodel.js';

const TRACK_PX = 1200;
const DAY_START = 120;
const DAY_END = 1440;

const root = document.getElementById('legacy-root');
const stats = {
  layoutReads: 0,
  styleWrites: 0,
  reflowTimeMs: 0,
  frameDurations: [],
  shiftCount: 0,
  lastShiftPx: 0,
  running: false,
  horizontalOverflow: 0,
};
window.__legacyStats = stats;

function minToPx(m) {
  return ((Math.max(DAY_START, m) - DAY_START) / (DAY_END - DAY_START)) * TRACK_PX;
}

function build(schedule) {
  root.replaceChildren();
  root.classList.remove('legacy-loading');
  // Hard-coded wide track: the board refuses to shrink, forcing horizontal
  // scroll on any viewport narrower than the px width.
  root.style.width = `${TRACK_PX + 40}px`;
  const byIsland = new Map();
  for (const f of schedule.flights) {
    if (!byIsland.has(f.islandId)) byIsland.set(f.islandId, []);
    byIsland.get(f.islandId).push(f);
  }

  for (const island of schedule.islands) {
    const flights = byIsland.get(island.id) || [];
    const card = document.createElement('div');
    card.className = 'legacy-island';
    const h = document.createElement('h3');
    h.textContent = `${island.name} · ${flights.length} 班`;
    const lanes = document.createElement('div');
    lanes.className = 'legacy-lanes';
    lanes.dataset.island = island.id;

    for (const f of flights) {
      const bar = document.createElement('div');
      bar.className = 'legacy-bar';
      bar.dataset.flightId = f.id;
      bar.style.left = `${minToPx(f.openStart)}px`;
      bar.style.width = `${Math.max(2, minToPx(f.openEnd) - minToPx(f.openStart))}px`;
      bar.style.background = colorForFlight(f);
      bar.textContent = `${f.flightNumber} ${f.counterSegment} ${f.destination}`;
      lanes.append(bar);
    }
    card.append(h, lanes);
    root.append(card);
  }
}

// The alternating read/write loop that triggers forced synchronous reflow AND
// visibly jitters the bars frame to frame (because each frame nudges layout).
let framePhase = 0;
function thrash(turns = 4) {
  const lanes = [...document.querySelectorAll('.legacy-lanes')];
  const t0 = performance.now();
  for (let turn = 0; turn < turns; turn++) {
    for (let li = 0; li < lanes.length; li++) {
      const lane = lanes[li];
      // READ geometry...
      const w = lane.offsetWidth; // forced reflow
      stats.layoutReads++;
      // ...then WRITE style back in the same iteration (moves the lane). The
      // phase advances every frame and alternates per lane, so bars visibly
      // jump and overlap neighbours unpredictably.
      const phase = (framePhase + turn + li) % 3;
      lane.style.marginLeft = `${phase - 1}px`;
      lane.style.transform = `translateX(${phase === 0 ? 1.5 : phase === 1 ? -1 : 0.5}px)`;
      stats.styleWrites++;
      // read again -> another forced reflow
      const h = lane.offsetHeight;
      stats.layoutReads++;
      lane.style.paddingTop = `${h > 0 ? 0 : 0}px`;
      lane.style.width = `${w}px`; // dead-width echo, ignores viewport
      stats.styleWrites++;
    }
  }
  framePhase++;
  stats.reflowTimeMs = performance.now() - t0;
}

// Track visual shift between successive frames (how much the layout "jumps").
// The thrash loop nudges lane margins/transforms, so bar positions move.
let lastRects = [];
function measureShift() {
  const bars = [...document.querySelectorAll('.legacy-bar')].slice(0, 200);
  const rects = bars.map((b) => {
    const r = b.getBoundingClientRect();
    return [r.left, r.top];
  });
  if (lastRects.length === rects.length) {
    let maxShift = 0;
    for (let i = 0; i < rects.length; i++) {
      const dx = Math.abs(rects[i][0] - lastRects[i][0]);
      const dy = Math.abs(rects[i][1] - lastRects[i][1]);
      const d = Math.max(dx, dy);
      if (d > maxShift) maxShift = d;
    }
    if (maxShift > 0.2) {
      stats.shiftCount++;
      stats.lastShiftPx = maxShift;
    }
  }
  lastRects = rects;
}

function measureOverlapAndOverflow() {
  // Horizontal overflow of the document.
  stats.horizontalOverflow = Math.max(
    0,
    document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  // Count overlapping bar pairs within the same island (same lane band).
  let overlaps = 0;
  for (const lane of document.querySelectorAll('.legacy-lanes')) {
    const bars = [...lane.querySelectorAll('.legacy-bar')];
    const rects = bars.map((b) => b.getBoundingClientRect());
    for (let i = 0; i < rects.length; i++) {
      for (let j = i + 1; j < rects.length; j++) {
        const a = rects[i];
        const b = rects[j];
        const ox = Math.min(a.right, b.right) - Math.max(a.left, b.left);
        const oy = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
        if (ox > 1 && oy > 1) overlaps++;
      }
    }
  }
  stats.overlapPairs = overlaps;
}

async function boot() {
  const schedule = await fetchSchedule();
  build(schedule);
  measureOverlapAndOverflow();

  // Run the thrash loop a few times while sampling shift.
  let frames = 0;
  stats.running = true;
  const loop = () => {
    const t0 = performance.now();
    thrash(2);
    measureShift();
    measureOverlapAndOverflow();
    stats.frameDurations.push(performance.now() - t0);
    frames++;
    if (frames < 24) {
      requestAnimationFrame(loop);
    } else {
      stats.running = false;
      stats.frames = frames;
      stats.sampleCount = stats.layoutReads;
      stats.avgFrameMs = stats.frameDurations.reduce((a, b) => a + b, 0) / stats.frameDurations.length;
      stats.maxFrameMs = Math.max(...stats.frameDurations);
      window.__legacyReady = true;
    }
  };
  requestAnimationFrame(loop);

  // Re-measure on resize too (with the same thrash), so channel-1 can resize
  // and observe overflow/overlap/shift.
  window.addEventListener('resize', () => {
    thrash(1);
    measureShift();
    measureOverlapAndOverflow();
  });
}

boot().catch((e) => {
  root.textContent = `旧版加载失败：${e.message}`;
});
