// Thin fetch wrapper for the reassignment backend.

async function jsonFetch(url, options = {}) {
  const res = await fetch(url, {
    headers: { accept: 'application/json', ...(options.body ? { 'content-type': 'application/json' } : {}) },
    ...options,
  });
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  return { ok: res.ok, status: res.status, data };
}

export async function fetchIslandSummary() {
  const r = await jsonFetch('/api/islands');
  if (!r.ok) throw new Error(r.data?.message || `导览加载失败 (${r.status})`);
  return r.data;
}

export async function fetchSchedule(generation) {
  const q = generation != null ? `?generation=${encodeURIComponent(generation)}` : '';
  const r = await jsonFetch(`/api/schedule${q}`);
  if (!r.ok) {
    const err = new Error(r.data?.message || `排班加载失败 (${r.status})`);
    err.status = r.status;
    err.reason = r.data?.reason;
    err.data = r.data;
    throw err;
  }
  return r.data;
}

export async function fetchState() {
  const r = await jsonFetch('/api/state');
  if (!r.ok) throw new Error(r.data?.message || `状态加载失败 (${r.status})`);
  return r.data;
}

export async function fetchRecords(params = {}) {
  const q = new URLSearchParams();
  if (params.islandId) q.set('islandId', params.islandId);
  if (params.flightNumber) q.set('flightNumber', params.flightNumber);
  const suffix = q.toString() ? `?${q}` : '';
  const r = await jsonFetch(`/api/records${suffix}`);
  if (!r.ok) throw new Error(r.data?.message || `调柜单加载失败 (${r.status})`);
  return r.data.records || [];
}

export async function postReassign(payload) {
  const r = await jsonFetch('/api/reassign', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
  return { ok: r.ok && r.data?.ok === true, status: r.status, data: r.data || {} };
}

export async function publishNewGeneration() {
  const r = await jsonFetch('/api/schedule/publish', { method: 'POST', body: '{}' });
  if (!r.ok) throw new Error(r.data?.message || `换版失败 (${r.status})`);
  return r.data;
}
