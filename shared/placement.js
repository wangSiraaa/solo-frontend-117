// Compact swim-lane (interval-graph colouring) placement.
//
// Given the flights of one check-in island, assign each open window to the
// lowest vertical lane that is already free at its start time. This is the
// classic greedy interval partitioning: within a lane windows never overlap,
// across lanes the vertical offset separates them, so colour bars can never
// cover each other no matter how dense the peak is or how wide the viewport.
//
// Pure data, no DOM / geometry reads: the same result is reused by the board
// and by the backend tests.

function byStartThenEnd(a, b) {
  if (a.openStart !== b.openStart) return a.openStart - b.openStart;
  if (a.openEnd !== b.openEnd) return a.openEnd - b.openEnd;
  return a.flightNumber < b.flightNumber ? -1 : a.flightNumber > b.flightNumber ? 1 : 0;
}

export function assignLanes(flights) {
  const sorted = [...flights].sort(byStartThenEnd);
  const laneEnds = [];
  const laneOf = new Map();
  for (const f of sorted) {
    let lane = -1;
    for (let l = 0; l < laneEnds.length; l++) {
      if (laneEnds[l] <= f.openStart) {
        lane = l;
        break;
      }
    }
    if (lane === -1) {
      lane = laneEnds.length;
      laneEnds.push(f.openEnd);
    } else {
      laneEnds[lane] = f.openEnd;
    }
    laneOf.set(f.id, lane);
  }
  return { laneOf, laneCount: laneEnds.length };
}

export function groupFlightsByIsland(flights) {
  const groups = new Map();
  for (const f of flights) {
    let arr = groups.get(f.islandId);
    if (!arr) {
      arr = [];
      groups.set(f.islandId, arr);
    }
    arr.push(f);
  }
  return groups;
}

// Convenience: islands each enriched with their sorted flights + lane layout.
export function buildIslandLayout(schedule) {
  const groups = groupFlightsByIsland(schedule.flights);
  return schedule.islands.map((island) => {
    const flights = (groups.get(island.id) || []).slice().sort(byStartThenEnd);
    const { laneOf, laneCount } = assignLanes(flights);
    const placed = flights.map((f) => ({ ...f, lane: laneOf.get(f.id) }));
    return { island, flights: placed, laneCount: Math.max(1, laneCount) };
  });
}
