// Backend + shared-core tests. Run with: node --test tests/backend.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createStore, REASONS } from '../server/store.js';
import { generateSchedule } from '../shared/schedule.js';
import { assignLanes, buildIslandLayout } from '../shared/placement.js';
import { makeRng } from '../shared/seed.js';

// ----------------------------------------------------------------------------
// Determinism
// ----------------------------------------------------------------------------
test('same seed produces an identical timetable', () => {
  const a = generateSchedule('SEED-X');
  const b = generateSchedule('SEED-X');
  assert.deepEqual(a.flights, b.flights);
  assert.deepEqual(a.islands, b.islands);
  assert.equal(a.flights.length, b.flights.length);
  assert.ok(a.flights.length > 250, `expected hundreds of flights, got ${a.flights.length}`);
});

test('different seeds diverge', () => {
  const a = generateSchedule('SEED-A');
  const b = generateSchedule('SEED-B');
  assert.notDeepEqual(a.flights.map((f) => f.flightNumber), b.flights.map((f) => f.flightNumber));
});

test('rng stream is reproducible', () => {
  const r1 = makeRng('abc');
  const r2 = makeRng('abc');
  const s1 = Array.from({ length: 20 }, () => r1());
  const s2 = Array.from({ length: 20 }, () => r2());
  assert.deepEqual(s1, s2);
});

test('generated windows are well-formed', () => {
  const s = generateSchedule('WELLFORMED');
  for (const f of s.flights) {
    assert.ok(f.openStart >= 0 && f.openStart < f.openEnd, `${f.flightNumber} window`);
    assert.ok(f.openEnd < 24 * 60);
    assert.ok(f.counterStart >= 1 && f.counterEnd > f.counterStart, `${f.flightNumber} counters`);
    const island = s.islands.find((i) => i.id === f.islandId);
    assert.ok(f.counterEnd <= island.counterMax, `${f.flightNumber} counter within island max`);
  }
  // island ids unique
  assert.equal(new Set(s.islands.map((i) => i.id)).size, s.islands.length);
});

// ----------------------------------------------------------------------------
// Lane placement: the core anti-overlap guarantee
// ----------------------------------------------------------------------------
test('no two flights in the same lane overlap, across every island', () => {
  const sched = generateSchedule('LANES');
  const layout = buildIslandLayout(sched);
  for (const { island, flights } of layout) {
    const byLane = new Map();
    for (const f of flights) {
      if (!byLane.has(f.lane)) byLane.set(f.lane, []);
      byLane.get(f.lane).push(f);
    }
    for (const [lane, arr] of byLane) {
      arr.sort((a, b) => a.openStart - b.openStart);
      for (let i = 1; i < arr.length; i++) {
        // Half-open [start, end): touching endpoints are fine.
        assert.ok(
          arr[i].openStart >= arr[i - 1].openEnd,
          `island ${island.id} lane ${lane}: ${arr[i - 1].flightNumber} overlaps ${arr[i].flightNumber}`,
        );
      }
    }
  }
});

test('lane count equals the peak simultaneous-overlap depth', () => {
  const sched = generateSchedule('DEPTH');
  const layout = buildIslandLayout(sched);
  for (const { island, flights, laneCount } of layout) {
    // Compute max concurrency via a sweep line.
    const events = [];
    for (const f of flights) {
      events.push([f.openStart, 1]);
      events.push([f.openEnd, -1]);
    }
    events.sort((a, b) => (a[0] !== b[0] ? a[0] - b[0] : a[1] - b[1]));
    let cur = 0;
    let peak = 0;
    for (const [, d] of events) {
      cur += d;
      if (cur > peak) peak = cur;
    }
    assert.equal(laneCount, Math.max(1, peak), `island ${island.id} laneCount ${laneCount} vs peak ${peak}`);
  }
});

test('assignLanes is greedy-minimal on a hand-built case', () => {
  const flights = [
    { id: 'a', flightNumber: 'A1', openStart: 0, openEnd: 10 },
    { id: 'b', flightNumber: 'A2', openStart: 5, openEnd: 15 },
    { id: 'c', flightNumber: 'A3', openStart: 10, openEnd: 20 },
    { id: 'd', flightNumber: 'A4', openStart: 5, openEnd: 12 },
  ];
  const { laneOf, laneCount } = assignLanes(flights);
  assert.equal(laneCount, 3); // peak concurrency of 3 at t≈5..12
  assert.equal(laneOf.get('a'), 0);
  assert.equal(laneOf.get('d'), 1); // same start as b, ends earlier -> takes lane 1
  assert.equal(laneOf.get('b'), 2); // overlaps both -> lane 2
  assert.equal(laneOf.get('c'), 0); // reuses lane freed at t=10
});

// ----------------------------------------------------------------------------
// Reassignment backend
// ----------------------------------------------------------------------------
function firstFlightOn(store, islandId) {
  const sched = store.snapshotSchedule();
  const f = sched.flights.find((x) => x.islandId === islandId);
  assert.ok(f, `flight on ${islandId}`);
  return f;
}

test('healthy neighbour island approves and consumes an agent', () => {
  const store = createStore();
  const f = firstFlightOn(store, 'I06');
  const before = store._agentsRemaining(store.currentGeneration, 'I06');
  const res = store.reassign({ flightNumber: f.flightNumber, counterSegment: '05-09', generation: store.currentGeneration });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.reason, REASONS.OK);
  assert.equal(res.record.counterSegment, '05-09');
  assert.equal(res.record.readonly, true);
  assert.equal(store._agentsRemaining(store.currentGeneration, 'I06'), before - 1);
});

test('belt maintenance blocks the island', () => {
  const store = createStore();
  const f = firstFlightOn(store, 'I09'); // B05 under maintenance
  const res = store.reassign({ flightNumber: f.flightNumber, counterSegment: '03-06', generation: store.currentGeneration });
  assert.equal(res.ok, false);
  assert.equal(res.reason, REASONS.BELT_MAINTENANCE);
  assert.equal(store.listRecords().length, 0);
});

test('drained agents block the island', () => {
  const store = createStore();
  const f = firstFlightOn(store, 'I12'); // agentsBase 0
  const res = store.reassign({ flightNumber: f.flightNumber, counterSegment: '03-06', generation: store.currentGeneration });
  assert.equal(res.ok, false);
  assert.equal(res.reason, REASONS.NO_AGENTS);
});

test('neighbour island still approves while locked island is blocked', () => {
  const store = createStore();
  const f9 = firstFlightOn(store, 'I09');
  const f6 = firstFlightOn(store, 'I06');
  assert.equal(store.reassign({ flightNumber: f9.flightNumber, counterSegment: '03-06', generation: store.currentGeneration }).reason, REASONS.BELT_MAINTENANCE);
  const ok = store.reassign({ flightNumber: f6.flightNumber, counterSegment: '03-06', generation: store.currentGeneration });
  assert.equal(ok.ok, true);
});

test('agents can be exhausted by repeated approvals', () => {
  const store = createStore();
  const gen = store.currentGeneration;
  const sched = store.snapshotSchedule();
  const flights = sched.flights.filter((f) => f.islandId === 'I06');
  const cap = store._agentsRemaining(gen, 'I06');
  let approved = 0;
  for (const f of flights) {
    const r = store.reassign({ flightNumber: f.flightNumber, counterSegment: '01-03', generation: gen });
    if (r.ok) approved++;
    if (!r.ok) {
      assert.equal(r.reason, REASONS.NO_AGENTS);
      break;
    }
  }
  assert.equal(approved, cap, 'approvals capped at on-shift agents');
  assert.equal(store._agentsRemaining(gen, 'I06'), 0);
});

test('stale generation request is rejected, current one passes', () => {
  const store = createStore();
  const f = firstFlightOn(store, 'I06');
  const stale = store.reassign({ flightNumber: f.flightNumber, counterSegment: '02-04', generation: 999 });
  assert.equal(stale.reason, REASONS.STALE_GENERATION);
  const fresh = store.reassign({ flightNumber: f.flightNumber, counterSegment: '02-04', generation: store.currentGeneration });
  assert.equal(fresh.ok, true);
});

test('expired base timetable cannot be read; current can', () => {
  const store = createStore();
  const oldGen = store.currentGeneration;
  store.publishNewGeneration();
  const expired = store.scheduleForGeneration(oldGen);
  assert.equal(expired.ok, false);
  assert.equal(expired.reason, REASONS.STALE_GENERATION);
  const live = store.scheduleForGeneration(store.currentGeneration);
  assert.equal(live.ok, true);
  assert.equal(live.schedule.generation, store.currentGeneration);
});

test('a re-versioned island can open a new order', () => {
  const store = createStore();
  const f1 = firstFlightOn(store, 'I06');
  const first = store.reassign({ flightNumber: f1.flightNumber, counterSegment: '04-07', generation: store.currentGeneration });
  assert.equal(first.ok, true);
  const oldGen = store.currentGeneration;

  const info = store.publishNewGeneration();
  assert.ok(info.generation > oldGen);
  const f2 = firstFlightOn(store, 'I06'); // new generation flight
  const second = store.reassign({ flightNumber: f2.flightNumber, counterSegment: '08-11', generation: store.currentGeneration });
  assert.equal(second.ok, true, JSON.stringify(second));
  assert.equal(second.record.generation, info.generation);
  assert.notEqual(second.record.id, first.record.id);
});

test('the first accepted order is frozen even after re-versioning', () => {
  const store = createStore();
  const f = firstFlightOn(store, 'I06');
  const first = store.reassign({ flightNumber: f.flightNumber, counterSegment: '04-07', generation: store.currentGeneration });
  const snapshot = JSON.stringify(first.record);

  store.publishNewGeneration();
  const f2 = firstFlightOn(store, 'I06');
  store.reassign({ flightNumber: f2.flightNumber, counterSegment: '08-11', generation: store.currentGeneration });

  const stored = store.getRecord(first.record.id);
  assert.equal(JSON.stringify(stored), snapshot, 'old record must be byte-identical');
  assert.equal(stored.generation, first.record.generation);
  assert.equal(stored.counterSegment, '04-07');
});

test('invalid counter segments are refused', () => {
  const store = createStore();
  const f = firstFlightOn(store, 'I06');
  const gen = store.currentGeneration;
  for (const seg of ['abc', '0-5', '9-5', '05', '', '5-5']) {
    const r = store.reassign({ flightNumber: f.flightNumber, counterSegment: seg, generation: gen });
    assert.equal(r.ok, false, `segment "${seg}" should be refused`);
  }
});

test('counter segment beyond island max is refused', () => {
  const store = createStore();
  const f = firstFlightOn(store, 'I06');
  const island = store.snapshotSchedule().islands.find((i) => i.id === 'I06');
  const r = store.reassign({ flightNumber: f.flightNumber, counterSegment: `01-${island.counterMax + 1}`, generation: store.currentGeneration });
  assert.equal(r.ok, false);
  assert.equal(r.reason, REASONS.BAD_COUNTER_SEGMENT);
});

test('unknown flight number is refused', () => {
  const store = createStore();
  const r = store.reassign({ flightNumber: 'ZZ0000', counterSegment: '01-03', generation: store.currentGeneration });
  assert.equal(r.ok, false);
  assert.equal(r.reason, REASONS.FLIGHT_NOT_FOUND);
});

test('duplicate order for the same flight in one generation is refused', () => {
  const store = createStore();
  const f = firstFlightOn(store, 'I06');
  const gen = store.currentGeneration;
  const a = store.reassign({ flightNumber: f.flightNumber, counterSegment: '01-03', generation: gen });
  assert.equal(a.ok, true);
  const b = store.reassign({ flightNumber: f.flightNumber, counterSegment: '04-06', generation: gen });
  assert.equal(b.ok, false);
  assert.equal(b.reason, REASONS.DUPLICATE);
});

test('records list is append-only and ordered', () => {
  const store = createStore();
  const sched = store.snapshotSchedule();
  const flights = sched.flights.filter((f) => f.islandId === 'I06').slice(0, 3);
  for (const f of flights) {
    store.reassign({ flightNumber: f.flightNumber, counterSegment: '01-02', generation: store.currentGeneration });
  }
  const recs = store.listRecords();
  assert.equal(recs.length, 3);
  assert.deepEqual(recs.map((r) => r.id), [1, 2, 3]);
});
