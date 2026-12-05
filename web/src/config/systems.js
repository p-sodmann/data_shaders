import { loadDoc, STORAGE_KEY, SERVER_URL } from './load.js';

// Systems (ADR-0011): one display can carry several cartridges, each a whole
// config document of its own (stations, pages, Prometheus URL), say a Pi fleet
// and a 3D printer. The display switches between them and shows them all on
// the overview.
//
// Which systems there are, first match wins:
//
//   ?config=<url> or the legacy station parameters: that one document, as the
//              only system (a kiosk link shows what it names, nothing else)
//   localStorage["mars.systems"]: the list this display keeps once a system
//              has been added, renamed or removed on it
//   /config/systems.json: { "systems": [{ "id", "name", "url" }] } from the
//              Docker config volume
//   one system, MAIN_ID, which is the single document every display had before
//
// The first system loaded from the old keys keeps them (mars.config,
// /config/mars.json, mars.page), so a display that already has a document
// finds it as its main system, undo history included. Every other system lives
// under keys of its own (systemKeys).

export const MAIN_ID = 'main';
export const SYSTEMS_KEY = 'mars.systems';
export const ACTIVE_KEY = 'mars.system';
export const SYSTEMS_URL = '/config/systems.json';
export const OVERVIEW = 'overview';
const ID = /^[a-z0-9][a-z0-9-]{0,31}$/;

// where a system's document, server copy and last page are kept
export function systemKeys(id, url) {
  if (id === MAIN_ID) return { storageKey: STORAGE_KEY, serverUrl: url ?? SERVER_URL, pageKey: 'mars.page' };
  return { storageKey: `${STORAGE_KEY}#${id}`, serverUrl: url ?? `/config/${id}.json`, pageKey: `mars.page@${id}` };
}

// a list of { id, name, url? } as read from storage or the server; bad
// entries and repeated ids are dropped, so a broken list can't leave the
// display dark. null when nothing usable is left.
export function parseSystems(raw) {
  const list = Array.isArray(raw) ? raw : raw?.systems;
  if (!Array.isArray(list)) return null;
  const seen = new Set();
  const out = [];
  for (const s of list) {
    if (!s || typeof s.id !== 'string' || !ID.test(s.id) || seen.has(s.id) || s.id === OVERVIEW) continue;
    seen.add(s.id);
    const name = typeof s.name === 'string' && s.name.trim() ? s.name.trim().slice(0, 24) : s.id.toUpperCase();
    out.push(typeof s.url === 'string' && s.url ? { id: s.id, name, url: s.url } : { id: s.id, name });
  }
  return out.length ? out : null;
}

// an id for a new system with this name, not yet taken
export function newSystemId(name, taken) {
  const base = String(name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24) || 'system';
  const ids = new Set(taken);
  let id = base === OVERVIEW ? `${base}-1` : base;
  for (let n = 2; ids.has(id); n++) id = `${base}-${n}`;
  return id;
}

// The view to start on. With an overview (any display but a link), that is
// the overview, page 1, always (ADR-0012), unless the address asks for a
// system (?system=<id>) or a page (?page=, then the system shown last).
// Without one, the only system.
export function initialView(systems, { search = '', storage = globalThis.localStorage, overview = true } = {}) {
  if (!systems.length) return OVERVIEW;
  if (!overview) return systems[0].id;
  const q = new URLSearchParams(search);
  const known = (v) => systems.some((s) => s.id === v);
  const asked = q.get('system');
  if (asked === OVERVIEW || known(asked)) return asked;
  if (!q.has('page')) return OVERVIEW;
  let stored = null;
  try {
    stored = storage?.getItem(ACTIVE_KEY);
  } catch {
    // no storage: the first system
  }
  return known(stored) ? stored : systems[0].id;
}

// Whether the address names one document (?config=, or the legacy station
// parameters): a kiosk link shows that, and nothing else.
export const fromLinkParams = (search) => {
  const q = new URLSearchParams(search);
  return q.has('config') || ['source', 'station', 'hosts', 'speed'].some((k) => q.has(k));
};

async function readIndex(fetchFn, url) {
  try {
    const res = await fetchFn(url, { cache: 'no-store' });
    if (!res.ok) return null;
    const text = await res.text();
    if (/^\s*</.test(text)) return null; // a dev server answering with index.html
    return JSON.parse(text);
  } catch {
    return null;
  }
}

// The systems this display shows and their documents:
// [{ id, name (null: unnamed), url?, loaded: loadDoc's result }], plus whether the list came
// from a link (then it is fixed: no adding or removing).
export async function loadSystems({ search = '', storage = globalThis.localStorage, fetch: fetchFn = globalThis.fetch } = {}) {
  if (fromLinkParams(search)) {
    const loaded = await loadDoc({ search, storage, fetch: fetchFn });
    return { systems: [{ id: MAIN_ID, name: null, loaded }], fixed: true, problems: [] };
  }

  const problems = [];
  let defs = null;
  try {
    const stored = storage?.getItem(SYSTEMS_KEY);
    if (stored) {
      defs = parseSystems(JSON.parse(stored));
      if (!defs) problems.push(`localStorage["${SYSTEMS_KEY}"]: no usable systems`);
    }
  } catch (e) {
    problems.push(`localStorage["${SYSTEMS_KEY}"]: ${e.message}`);
  }
  if (!defs) {
    const raw = await readIndex(fetchFn, SYSTEMS_URL);
    if (raw) {
      defs = parseSystems(raw);
      if (!defs) problems.push(`${SYSTEMS_URL}: no usable systems`);
    }
  }

  // only the search parameters other than the link ones reach each document
  const systems = await Promise.all(
    (defs ?? [{ id: MAIN_ID, name: null }]).map(async (def) => {
      const { storageKey, serverUrl } = systemKeys(def.id, def.url);
      const loaded = await loadDoc({ storage, fetch: fetchFn, storageKey, serverUrl });
      return { ...def, loaded };
    }),
  );
  return { systems, fixed: false, problems };
}

// a name for a system nobody named (a display with one document, as before
// systems): its station's, or how many it has, following the document live
export function nameOf(doc) {
  return doc.stations.length === 1 ? doc.stations[0].name : `${doc.stations.length} STATIONS`;
}

// what a system is called: { name } as given, or nameOf its document
export const systemName = (system) => system.name ?? nameOf(system.docStore.getDoc());
