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
        Object.assign(r, { image: m.image ?? '', state: m.state ?? 'unknown', health: m.health ?? 'none' });
        break;
      case 'mars_container_started_seconds':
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

// Log lines for what changed between two lists ([level 0–2, text]); the first
// list a station sees isn't news.
export function containerChanges(before, after) {
  if (!before) return [];
  const old = new Map(before.map((c) => [c.key, c]));
  const out = [];
  for (const c of after) {
    const was = old.get(c.key);
    old.delete(c.key);
    const now = condition(c);
    if (was && condition(was) === now) continue;
    if (!was && c.level === C_OK) continue; // a new container that just runs
    out.push([c.level === C_CRIT ? 2 : c.level === C_WARN ? 1 : 0, `CONTAINER ${c.name} ${now}`.toUpperCase()]);
  }
  for (const c of old.values()) out.push([1, `CONTAINER ${c.name} GONE`.toUpperCase()]);
  return out;
}

// { total, ok, warn, crit, off } for captions
export function containerCounts(list) {
  const n = { total: list.length, ok: 0, warn: 0, crit: 0, off: 0 };
  for (const c of list) n[['ok', 'warn', 'crit', 'off'][c.level]]++;
  return n;
}
