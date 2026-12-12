// Presentation helpers shared by the guide and the board. Pure functions over
// schedule data — no DOM access, no geometry reads.

export const TERMINAL_COLORS = {
  T1: '#38bdf8',
  T2: '#a78bfa',
  T3: '#f59e0b',
};

export const TERMINAL_LABELS = {
  T1: 'T1 航站楼',
  T2: 'T2 航站楼',
  T3: 'T3 航站楼',
};

// A stable palette so an island's bars read consistently across re-renders.
const BAR_PALETTE = [
  '#5eead4', '#7dd3fc', '#a5b4fc', '#c4b5fd', '#fca5a5', '#fdba74',
  '#fde047', '#86efac', '#67e8f9', '#d8b4fe', '#f9a8d4', '#fcd34d',
];

export function colorForFlight(flight) {
  let h = 0;
  for (let i = 0; i < flight.flightNumber.length; i++) {
    h = (h * 31 + flight.flightNumber.charCodeAt(i)) >>> 0;
  }
  return BAR_PALETTE[h % BAR_PALETTE.length];
}

function hexToRgb(hex) {
  const v = parseInt(hex.slice(1), 16);
  return [(v >> 16) & 255, (v >> 8) & 255, v & 255];
}

// Blend a palette colour toward a dark base so bars read as tinted surfaces.
// Precomputed to plain hex so the browser never runs color-mix() per bar.
export function barColors(hex) {
  const [r, g, b] = hexToRgb(hex);
  const bg = [11, 18, 32];
  const t = 0.78;
  const mix = (c, base) => Math.round(c * t + base * (1 - t));
  const fill = `rgb(${mix(r, bg[0])}, ${mix(g, bg[1])}, ${mix(b, bg[2])})`;
  const border = `rgb(${Math.round(r * 0.62)}, ${Math.round(g * 0.62)}, ${Math.round(b * 0.62)})`;
  return { fill, border };
}

export function terminalColor(terminal) {
  return TERMINAL_COLORS[terminal] || '#38bdf8';
}

// Pick "nice" hour ticks covering the whole day for a given width budget.
export function axisTicks(dayMinutes, targetCount = 6) {
  const hours = dayMinutes / 60;
  const stepCandidates = [1, 2, 3, 4, 6];
  let step = 3;
  for (const s of stepCandidates) {
    if (hours / s <= targetCount) { step = s; break; }
    step = s;
  }
  const ticks = [];
  for (let h = 0; h <= hours; h += step) ticks.push(h * 60);
  return { step, ticks };
}

export function clamp01(v) {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

export function pctForMinute(minute, dayMinutes) {
  return clamp01(minute / dayMinutes) * 100;
}

export const DAY_MINUTES = 24 * 60;

export function formatWindow(openMinutes, closeMinutes) {
  const fmt = (m) => {
    const v = ((Math.round(m) % DAY_MINUTES) + DAY_MINUTES) % DAY_MINUTES;
    return `${String(Math.floor(v / 60)).padStart(2, '0')}:${String(v % 60).padStart(2, '0')}`;
  };
  return `${fmt(openMinutes)}–${fmt(closeMinutes)}`;
}
