// Docker containers of a Linux host's station (ADR-0013): the raw
// `mars_container_*` series of one instant query, as one row per container and
// node, with the state the display shows:
//
//   0 ok    running, and healthy or without a healthcheck
//   1 warn  starting, restarting, unhealthy, paused, or not on the current image
//   2 crit  exited with a code other than 0, or dead
//   3 off   exited 0 or created: stopped on purpose
//
// version: 'ok' (every check that can tell says current), 'local' (pulled but
// not recreated), 'registry' (a newer image upstream), or null (unknown).

export const CONTAINERS_QUERY = (station) => `{__name__=~"mars_container_.+",station=${JSON.stringify(station)}}`;
export const C_OK = 0, C_WARN = 1, C_CRIT = 2, C_OFF = 3;
export const STATE_WORD = ['OK', 'WARN', 'CRIT', 'OFF'];

export function containerState(c) {
  if (c.state === 'dead') return C_CRIT;
  if (c.state === 'exited') return c.exitCode ? C_CRIT : C_OFF;
  if (c.state === 'created') return C_OFF;
  if (c.state !== 'running' || c.health === 'unhealthy' || c.health === 'starting') return C_WARN;
  if (c.version === 'local' || c.version === 'registry') return C_WARN;
  return C_OK;
}

// what a row's condition is called in the log and on the table
export function condition(c) {
  if (c.state === 'running') {
    if (c.health === 'unhealthy' || c.health === 'starting') return c.health.toUpperCase();
    if (c.version === 'local') return 'NOT RECREATED';
    if (c.version === 'registry') return 'UPDATE AVAILABLE';
    return 'RUNNING';
  }
  if (c.state === 'exited') return `EXITED ${c.exitCode ?? 0}`;
  return String(c.state).toUpperCase();
}

// Prometheus instant-query result → rows sorted by project, then name.
export function parseContainers(result, now = Date.now() / 1000) {
  const rows = new Map();
  const rowOf = (m) => {
    const key = `${m.instance ?? ''}\0${m.container}`;
    let r = rows.get(key);
    if (!r) {
      r = {
        key,
        instance: m.instance ?? '',
        name: m.container,
        project: m.project ?? '',
        service: m.service ?? '',
        image: '',
        imageId: '',
        started: null,
        state: 'unknown',
        health: 'none',
        uptime: null,
        restarts: 0,
        exitCode: null,
        checks: {},
        cpu: null,
        memory: null,
        memoryLimit: null,
      };
      rows.set(key, r);
    }
    return r;
  };
  for (const { metric: m, value } of result) {
    if (!m.container) continue;
    const v = +value[1];
    const r = rowOf(m);
    switch (m.__name__) {
      case 'mars_container_info':
        Object.assign(r, { image: m.image ?? '', imageId: m.image_id ?? '', state: m.state ?? 'unknown', health: m.health ?? 'none' });
        break;
      case 'mars_container_started_seconds':
        r.started = v;
        r.uptime = Math.max(0, now - v);
        break;
      case 'mars_container_restarts_total':
        r.restarts = v;
        break;
      case 'mars_container_exit_code':
        r.exitCode = v;
        break;
      case 'mars_container_image_current':
        r.checks[m.check] = v === 1;
        break;
      case 'mars_container_cpu_ratio':
        r.cpu = v;
        break;
      case 'mars_container_memory_bytes':
        r.memory = v;
        break;
      case 'mars_container_memory_limit_bytes':
        r.memoryLimit = v;
        break;
    }
  }
  const list = [...rows.values()].filter((r) => r.state !== 'unknown');
  for (const r of list) {
    if (r.state === 'running') r.exitCode = null;
    r.version = r.checks.local === false ? 'local' : r.checks.registry === false ? 'registry' : Object.keys(r.checks).length ? 'ok' : null;
    r.level = containerState(r);
  }
  // natural order: worker-2 before worker-10
  const cmp = (x, y) => x.localeCompare(y, 'en', { numeric: true });
  return list.sort((a, b) => cmp(a.project, b.project) || cmp(a.name, b.name) || cmp(a.instance, b.instance));
}

// What happened to one container between two readings, as log lines
// [level 0–2, text] for the container log (ADR-0013): updated to a new image,
// restarted, stopped or exited, unhealthy and recovered, a newer image found.
// `was` null: a container that wasn't there before.
const phase = (c) => {
  if (c.state === 'running') return c.health === 'unhealthy' ? 'unhealthy' : 'up';
  return c.state;
};
export function rowChanges(was, c) {
  const n = String(c.name).toUpperCase();
  if (!was) return c.state === 'exited' && c.exitCode ? [[0, `${n} NEW`], [2, `${n} EXITED ${c.exitCode}`]] : [[0, `${n} NEW`]];
  const out = [];
  const updated = was.imageId && c.imageId && was.imageId !== c.imageId;
  if (updated) out.push([0, `${n} UPDATED`]);
  const a = phase(was), b = phase(c);
  if (a !== b) {
    if (b === 'up') out.push(a === 'unhealthy' ? [0, `${n} RECOVERED`] : updated ? null : [0, `${n} STARTED`]);
    else if (b === 'unhealthy') out.push([1, `${n} UNHEALTHY`]);
    else if (b === 'exited') out.push(c.exitCode ? [2, `${n} EXITED ${c.exitCode}`] : [0, `${n} STOPPED`]);
    else if (b === 'dead') out.push([2, `${n} DEAD`]);
    else if (b === 'created') out.push(updated ? null : [0, `${n} CREATED`]);
    else out.push([1, `${n} ${b.toUpperCase()}`]); // paused, restarting, removing
  } else if (!updated && b !== 'exited' && c.started != null && was.started != null && c.started > was.started + 1) {
    // started again between two readings: Docker's restart policy (after a crash) or by hand
    out.push(c.restarts > was.restarts ? [1, `${n} RESTARTED · ${c.restarts}×`] : [0, `${n} RESTARTED`]);
  }
  if (c.version !== was.version && !updated) {
    if (c.version === 'registry') out.push([1, `${n} UPDATE AVAILABLE`]);
    else if (c.version === 'local') out.push([1, `${n} PULLED, NOT RECREATED`]);
  }
  return out.filter(Boolean);
}

// Log lines for what changed between two lists; the first list a station sees
// isn't news (the history backfill tells what came before).
export function containerChanges(before, after) {
  if (!before) return [];
  const old = new Map(before.map((c) => [c.key, c]));
  const out = [];
  for (const c of after) {
    out.push(...rowChanges(old.get(c.key), c));
    old.delete(c.key);
  }
  for (const c of old.values()) out.push([0, `${String(c.name).toUpperCase()} REMOVED`]);
  return out;
}

// The container log's history: the last hours of `mars_container_info`,
// `_started_seconds` and `_exit_code` (range results, one step apart) replayed
// as successive readings → [{ t, level, text }] in time order. A step without
// any of the station's series (the agent was away) changes nothing.
export function containerHistory([info, started = [], exits = []]) {
  const keyOf = (m) => `${m.instance ?? ''}\0${m.container}`;
  const at = new Map(); // t → Map(key → row)
  const rowAt = (t, m) => {
    if (!at.has(t)) at.set(t, new Map());
    const rows = at.get(t);
    const k = keyOf(m);
    if (!rows.has(k)) rows.set(k, { key: k, name: m.container, state: 'unknown', health: 'none', imageId: '', started: null, exitCode: null, restarts: 0, version: null });
    return rows.get(k);
  };
  for (const { metric: m, values } of info) {
    if (!m.container) continue;
    for (const [t] of values) Object.assign(rowAt(+t, m), { state: m.state ?? 'unknown', health: m.health ?? 'none', imageId: m.image_id ?? '' });
  }
  for (const { metric: m, values } of started) for (const [t, v] of values) if (at.get(+t)?.has(keyOf(m))) rowAt(+t, m).started = +v;
  for (const { metric: m, values } of exits) for (const [t, v] of values) if (at.get(+t)?.has(keyOf(m))) rowAt(+t, m).exitCode = +v;
  const out = [];
  let prev = null;
  for (const t of [...at.keys()].sort((a, b) => a - b)) {
    const rows = at.get(t);
    for (const r of rows.values()) if (r.state === 'running') r.exitCode = null;
    if (prev) {
      for (const r of rows.values()) for (const [level, text] of rowChanges(prev.get(r.key), r)) out.push({ t, level, text });
      for (const [k, r] of prev) if (!rows.has(k)) out.push({ t, level: 0, text: `${String(r.name).toUpperCase()} REMOVED` });
    }
    prev = rows;
  }
  return out;
}

// { total, ok, warn, crit, off } for captions
export function containerCounts(list) {
  const n = { total: list.length, ok: 0, warn: 0, crit: 0, off: 0 };
  for (const c of list) n[['ok', 'warn', 'crit', 'off'][c.level]]++;
  return n;
}
