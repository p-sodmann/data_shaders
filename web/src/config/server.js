// The systems API of mars-gateway (ADR-0012), which Caddy serves at
// /api/systems on the display's own origin. Every display of a server reads
// the same systems from it, and writes go back with the `rev` they were based
// on: a stale one comes back as a Conflict carrying the system as it is now.

export const SYSTEMS_API = '/api/systems';

export class Conflict extends Error {
  constructor(system) {
    super('changed on another display');
    this.system = system;
  }
}

export function createSystemsClient({ base = SYSTEMS_API, fetch: f = globalThis.fetch?.bind(globalThis), timeout = 5000 } = {}) {
  async function call(method, path = '', body, headers = {}) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeout);
    try {
      return await f(base + path, {
        method,
        signal: ctl.signal,
        cache: 'no-store',
        headers: body ? { 'Content-Type': 'application/json', ...headers } : headers,
        body: body ? JSON.stringify(body) : undefined,
      });
    } finally {
      clearTimeout(timer);
    }
  }
  async function json(method, path, body) {
    const res = await call(method, path, body);
    if (res.status === 204) return null;
    const data = await res.json().catch(() => ({}));
    if (res.status === 409 && data.system) throw new Conflict(data.system);
    if (!res.ok) throw new Error(data.error ?? `gateway answered ${res.status}`);
    return data;
  }
  return {
    // { systems, etag }, { unchanged: true } for a matching etag, or null when
    // there is no systems API here (a dev server, a static host, an older gateway)
    async list(etag) {
      let res;
      try {
        res = await call('GET', '', undefined, etag ? { 'If-None-Match': etag } : {});
      } catch {
        return null;
      }
      if (res.status === 304) return { unchanged: true, etag };
      if (!res.ok || !(res.headers.get('Content-Type') ?? '').includes('application/json')) return null;
      const data = await res.json().catch(() => null);
      if (!Array.isArray(data?.systems)) return null;
      return { systems: data.systems, etag: res.headers.get('ETag') };
    },
    // { system, token? }: token only when `key` asked for one, shown this once
    create: (fields) => json('POST', '', fields),
    update: async (id, rev, changes) => (await json('PATCH', `/${encodeURIComponent(id)}`, { rev, ...changes })).system,
    order: async (ids) => (await json('PUT', '/order', { ids })).systems,
    remove: (id) => json('DELETE', `/${encodeURIComponent(id)}`),
    import: async (document, name) => (await json('POST', '/import', name ? { document, name } : { document })).system,
  };
}
