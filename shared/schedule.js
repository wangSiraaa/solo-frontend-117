// Reproducible day-long check-in timetable generator.
//
// Called once at process start with a fixed seed: the same seed always yields
// byte-for-byte identical islands, belts, agents and flight windows. Hundreds
// of departures are laid out per island with realistic morning / evening peaks
// so that many open windows overlap and stress the lane packing.

import { makeRng } from './seed.js';

export const DAY_MINUTES = 24 * 60;

const AIRLINES = {
  T1: [
    { code: 'CA', name: '中国国航' },
    { code: 'MF', name: '厦门航空' },
    { code: 'HU', name: '海南航空' },
  ],
  T2: [
    { code: 'MU', name: '东方航空' },
    { code: 'CZ', name: '南方航空' },
    { code: 'FM', name: '上海航空' },
  ],
  T3: [
    { code: 'ZH', name: '深圳航空' },
    { code: '3U', name: '四川航空' },
    { code: 'HO', name: '吉祥航空' },
  ],
};

const DESTINATIONS = [
  '北京首都', '上海虹桥', '广州白云', '深圳宝安', '成都天府', '重庆江北',
  '杭州萧山', '南京禄口', '西安咸阳', '武汉天河', '厦门高崎', '青岛胶东',
  '长沙黄花', '郑州新郑', '昆明长水', '海口美兰', '三亚凤凰', '乌鲁木齐地窝堡',
  '哈尔滨太平', '大连周水子', '天津滨海', '福州长乐', '济南遥墙', '贵阳龙洞堡',
  '南宁吴圩', '兰州中川', '银川河东', '呼和浩特白塔',
];

const PEAK_MORNING = [470, 615];
const PEAK_EVENING = [995, 1150];
const DAY_START = 300;
const DAY_END = 1355;

function terminalForIsland(index) {
  if (index <= 8) return 'T1';
  if (index <= 16) return 'T2';
  return 'T3';
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

export function minutesToHHMM(m) {
  const v = ((Math.round(m) % DAY_MINUTES) + DAY_MINUTES) % DAY_MINUTES;
  return `${pad2(Math.floor(v / 60))}:${pad2(v % 60)}`;
}

function generateDepartureTimes(count, rng) {
  const times = [];
  for (let i = 0; i < count; i++) {
    const r = rng();
    let t;
    if (r < 0.32) t = rng.int(PEAK_MORNING[0], PEAK_MORNING[1]);
    else if (r < 0.62) t = rng.int(PEAK_EVENING[0], PEAK_EVENING[1]);
    else t = rng.int(DAY_START, DAY_END);
    times.push(t);
  }
  times.sort((a, b) => a - b);
  return times;
}

// The special islands the acceptance scenarios care about. 06 is the healthy
// neighbour (clear belt + plenty of agents); 09 sits on a belt under
// maintenance; 12 has its on-shift agents fully drained.
const SPECIAL = {
  I06: { belt: 'B03', agents: 12 },
  I09: { belt: 'B05', agents: 9 },
  I12: { belt: 'B06', agents: 0 },
};

export function generateSchedule(seed = 'HUB-CHECKIN-2026') {
  const rng = makeRng(seed);
  const usedFlightNumbers = new Set();

  const belts = [];
  for (let b = 1; b <= 12; b++) {
    const id = `B${pad2(b)}`;
    belts.push({
      id,
      label: `主皮带 ${id}`,
      maintenance: b === 5 || b === 8, // B05 / B08 are under maintenance
    });
  }
  const beltById = new Map(belts.map((b) => [b.id, b]));

  const islands = [];
  const flights = [];

  for (let i = 1; i <= 24; i++) {
    const id = `I${pad2(i)}`;
    const code = pad2(i);
    const terminal = terminalForIsland(i);
    const counterMax = 12 + (i % 5) * 3; // 12..24 counters
    const special = SPECIAL[id];
    const beltId = special ? special.belt : `B${pad2(Math.ceil(i / 2))}`;
    const agentsBase = special ? special.agents : rng.int(7, 16);

    islands.push({
      id,
      code,
      name: `${code} 号值机岛`,
      terminal,
      counterMin: 1,
      counterMax,
      countersLabel: `1–${counterMax}`,
      beltId,
      beltLabel: beltById.get(beltId).label,
      agentsBase,
    });

    const count = rng.int(12, 18);
    const departures = generateDepartureTimes(count, rng);

    for (const dep of departures) {
      const openStart = Math.max(0, dep - rng.int(95, 165));
      const openEnd = Math.min(DAY_MINUTES - 1, dep - rng.int(10, 28));
      if (openEnd - openStart < 35) continue;

      const airline = rng.pick(AIRLINES[terminal]);
      let flightNumber;
      do {
        flightNumber = `${airline.code}${rng.int(1000, 9899)}`;
      } while (usedFlightNumbers.has(flightNumber));
      usedFlightNumbers.add(flightNumber);

      const segLen = rng.int(2, Math.min(6, counterMax - 1));
      const counterStart = rng.int(1, counterMax - segLen);
      const counterEnd = counterStart + segLen;

      flights.push({
        id: `F${flights.length + 1}`,
        flightNumber,
        airline: airline.name,
        carrier: airline.code,
        terminal,
        islandId: id,
        destination: rng.pick(DESTINATIONS),
        departAt: dep,
        openStart,
        openEnd,
        counterStart,
        counterEnd,
        counterSegment: `${pad2(counterStart)}-${pad2(counterEnd)}`,
      });
    }
  }

  // Sort flights by island then opening time for stable, readable output.
  flights.sort((a, b) => {
    if (a.islandId !== b.islandId) return a.islandId < b.islandId ? -1 : 1;
    if (a.openStart !== b.openStart) return a.openStart - b.openStart;
    return a.flightNumber < b.flightNumber ? -1 : 1;
  });

  return {
    seed,
    dayMinutes: DAY_MINUTES,
    islands,
    belts,
    flights,
  };
}
