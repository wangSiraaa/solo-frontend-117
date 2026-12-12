// Counter reassignment backend (in-memory, single process).
//
// Rules enforced on every request:
//   * The referenced schedule generation must be the currently published one.
//     A late read against an expired base timetable is rejected.
//   * The flight must exist in the current generation's timetable.
//   * The flight's baggage belt must not be under maintenance.
//   * The island must still have on-shift agents left; drained islands reject.
//   * On success one agent is consumed and an immutable, append-only record is
//     stored. Records are frozen: an earlier accepted order never changes, even
//     after later requests or a schedule re-version.
//
// A single island may open a new order after the schedule is re-published
// because the flight identity is looked up per generation.

import { generateSchedule, minutesToHHMM } from '../shared/schedule.js';

export const REASONS = Object.freeze({
  OK: 'OK',
  INVALID_PAYLOAD: 'INVALID_PAYLOAD',
  BAD_COUNTER_SEGMENT: 'BAD_COUNTER_SEGMENT',
  STALE_GENERATION: 'STALE_GENERATION',
  FLIGHT_NOT_FOUND: 'FLIGHT_NOT_FOUND',
  BELT_MAINTENANCE: 'BELT_MAINTENANCE',
  NO_AGENTS: 'NO_AGENTS',
  DUPLICATE: 'DUPLICATE',
});

const REASON_TEXT = {
  INVALID_PAYLOAD: '请求缺少航班号或柜台段',
  BAD_COUNTER_SEGMENT: '柜台段格式非法',
  STALE_GENERATION: '排班底表已换版，旧代次请求拒签',
  FLIGHT_NOT_FOUND: '当前排班底表中查无此航班',
  BELT_MAINTENANCE: '行李分拣主皮带检修封锁，拒签',
  NO_AGENTS: '当班值机员人手已用尽，拒签',
  DUPLICATE: '该航班本代次已有生效调柜单',
};

function cloneDeep(value) {
  return JSON.parse(JSON.stringify(value));
}

function parseSegment(segment) {
  const m = /^(\d{1,2})-(\d{1,2})$/.exec(String(segment || '').trim());
  if (!m) return null;
  const start = Number(m[1]);
  const end = Number(m[2]);
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end <= start) return null;
  return { start, end, normalized: `${String(start).padStart(2, '0')}-${String(end).padStart(2, '0')}` };
}

export function createStore({ seed = 'HUB-CHECKIN-2026' } = {}) {
  let generationSeq = 1;
  const generations = []; // [{ generation, schedule, beltById, islandById }]
  const agents = new Map(); // `${generation}:${islandId}` -> remaining agents
  const records = []; // frozen, append-only
  const recordsById = new Map();
  const activeByKey = new Map(); // `${generation}:${flightNumber}` -> record id
  let nextRecordId = 1;

  function indexSchedule(schedule) {
    const beltById = new Map(schedule.belts.map((b) => [b.id, b]));
    const islandById = new Map(schedule.islands.map((i) => [i.id, i]));
    const flightByNumber = new Map(schedule.flights.map((f) => [f.flightNumber, f]));
    return { beltById, islandById, flightByNumber };
  }

  function seedAgents(schedule) {
    for (const island of schedule.islands) {
      agents.set(`${current.generation}:${island.id}`, island.agentsBase);
    }
  }

  const current = {};
  function publishGeneration(schedule) {
    const generation = generationSeq++;
    const indexed = indexSchedule(schedule);
    Object.assign(current, { generation, schedule, ...indexed });
    const entry = { generation, schedule, ...indexed };
    generations.push(entry);
    seedAgents(schedule);
    return entry;
  }

  // Publish the first generation at startup.
  publishGeneration(generateSchedule(seed));

  function reject(reason, extra = {}) {
    return {
      ok: false,
      status: reason === REASONS.INVALID_PAYLOAD || reason === REASONS.BAD_COUNTER_SEGMENT ? 400
        : reason === REASONS.FLIGHT_NOT_FOUND ? 404
        : reason === REASONS.DUPLICATE ? 409
        : reason === REASONS.STALE_GENERATION ? 410
        : 422,
      reason,
      message: REASON_TEXT[reason],
      ...extra,
    };
  }

  function agentsRemaining(generation, islandId) {
    return agents.get(`${generation}:${islandId}`) ?? 0;
  }

  function reassign(payload) {
    const flightNumber = String(payload?.flightNumber || '').trim();
    const rawSegment = payload?.counterSegment;
    const requestedGen = payload?.generation;

    if (!flightNumber || !rawSegment) {
      return reject(REASONS.INVALID_PAYLOAD);
    }
    const segment = parseSegment(rawSegment);
    if (!segment) {
      return reject(REASONS.BAD_COUNTER_SEGMENT, { counterSegment: rawSegment });
    }

    // Generation gate: a request pinned to an older base timetable is refused.
    if (requestedGen !== undefined && requestedGen !== null) {
      const g = Number(requestedGen);
      if (!Number.isInteger(g) || g !== current.generation) {
        return reject(REASONS.STALE_GENERATION, {
          requestedGeneration: requestedGen,
          currentGeneration: current.generation,
        });
      }
    }

    const flight = current.flightByNumber.get(flightNumber);
    if (!flight) {
      return reject(REASONS.FLIGHT_NOT_FOUND, {
        flightNumber,
        currentGeneration: current.generation,
      });
    }

    const island = current.islandById.get(flight.islandId);
    const belt = current.beltById.get(island.beltId);
    if (belt && belt.maintenance) {
      return reject(REASONS.BELT_MAINTENANCE, {
        flightNumber,
        islandId: island.id,
        beltId: belt.id,
        beltLabel: belt.label,
      });
    }

    const remaining = agentsRemaining(current.generation, island.id);
    if (remaining <= 0) {
      return reject(REASONS.NO_AGENTS, {
        flightNumber,
        islandId: island.id,
        agentsRemaining: 0,
      });
    }

    if (segment.end > island.counterMax) {
      return reject(REASONS.BAD_COUNTER_SEGMENT, {
        counterSegment: segment.normalized,
        counterMax: island.counterMax,
      });
    }

    const dedupKey = `${current.generation}:${flightNumber}`;
    if (activeByKey.has(dedupKey)) {
      const existing = recordsById.get(activeByKey.get(dedupKey));
      return reject(REASONS.DUPLICATE, { recordId: existing.id, record: existing });
    }

    // Commit: consume one on-shift agent and freeze a new record.
    agents.set(`${current.generation}:${island.id}`, remaining - 1);

    const record = Object.freeze({
      id: nextRecordId++,
      generation: current.generation,
      flightNumber,
      flightId: flight.id,
      islandId: island.id,
      islandCode: island.code,
      terminal: island.terminal,
      beltId: belt ? belt.id : null,
      beltLabel: belt ? belt.label : null,
      counterSegment: segment.normalized,
      counterStart: segment.start,
      counterEnd: segment.end,
      openStart: flight.openStart,
      openEnd: flight.openEnd,
      departAt: flight.departAt,
      openWindow: `${minutesToHHMM(flight.openStart)}–${minutesToHHMM(flight.openEnd)}`,
      status: 'active',
      readonly: true,
      createdAt: new Date().toISOString(),
    });
    records.push(record);
    recordsById.set(record.id, record);
    activeByKey.set(dedupKey, record.id);

    return {
      ok: true,
      status: 201,
      reason: REASONS.OK,
      message: '调柜单已批出',
      record: cloneDeep(record),
      agentsRemaining: remaining - 1,
    };
  }

  function getRecord(id) {
    const rec = recordsById.get(Number(id));
    return rec ? cloneDeep(rec) : null;
  }

  function listRecords({ islandId, flightNumber } = {}) {
    return records
      .filter((r) => (islandId ? r.islandId === islandId : true))
      .filter((r) => (flightNumber ? r.flightNumber === flightNumber : true))
      .map((r) => cloneDeep(r));
  }

  function publishNewGeneration() {
    // A fresh base timetable; carries a new seed so old flight identities expire.
    const nextSeed = `${seed}#gen${generationSeq}`;
    const entry = publishGeneration(generateSchedule(nextSeed));
    return {
      generation: entry.generation,
      seed: entry.schedule.seed,
      islandCount: entry.schedule.islands.length,
      flightCount: entry.schedule.flights.length,
    };
  }

  function snapshotSchedule() {
    return {
      generation: current.generation,
      seed: current.schedule.seed,
      dayMinutes: current.schedule.dayMinutes,
      islands: cloneDeep(current.schedule.islands),
      belts: cloneDeep(current.schedule.belts),
      flights: cloneDeep(current.schedule.flights),
    };
  }

  // Lightweight payload for the cold-start island guide: no flight rows.
  function summary() {
    const counts = new Map();
    for (const f of current.schedule.flights) {
      counts.set(f.islandId, (counts.get(f.islandId) || 0) + 1);
    }
    return {
      generation: current.generation,
      seed: current.schedule.seed,
      dayMinutes: current.schedule.dayMinutes,
      islands: current.schedule.islands.map((i) => ({
        ...i,
        flightCount: counts.get(i.id) || 0,
      })),
      belts: cloneDeep(current.schedule.belts),
      totals: {
        islands: current.schedule.islands.length,
        flights: current.schedule.flights.length,
      },
    };
  }

  // Read an older base timetable read: expired generations are refused.
  function scheduleForGeneration(generation) {
    if (generation === undefined || generation === null || generation === '') {
      return { ok: true, schedule: snapshotSchedule() };
    }
    const g = Number(generation);
    if (!Number.isInteger(g) || g !== current.generation) {
      return {
        ok: false,
        reason: REASONS.STALE_GENERATION,
        requestedGeneration: generation,
        currentGeneration: current.generation,
      };
    }
    return { ok: true, schedule: snapshotSchedule() };
  }

  function state() {
    const agentPools = current.schedule.islands.map((i) => ({
      islandId: i.id,
      agentsBase: i.agentsBase,
      agentsRemaining: agentsRemaining(current.generation, i.id),
    }));
    return {
      generation: current.generation,
      generations: generations.map((g) => ({ generation: g.generation, seed: g.schedule.seed })),
      agentPools,
      recordCount: records.length,
      belts: cloneDeep(current.schedule.belts),
    };
  }

  return {
    reassign,
    getRecord,
    listRecords,
    publishNewGeneration,
    snapshotSchedule,
    summary,
    scheduleForGeneration,
    state,
    get currentGeneration() {
      return current.generation;
    },
    _agentsRemaining: agentsRemaining,
    _current: current,
  };
}
