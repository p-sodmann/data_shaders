import { deviceSettings, defaultDoc, prepare, STORAGE_KEY } from './config/load.js';
import { createDocStore } from './config/store.js';
import { cartridgeOf, overridesOf, standardPages, stationName } from './config/presets.js';
import { loadSystems, newSystemId, systemKeys, initialView, systemName, fromLinkParams, parseSystems, SYSTEMS_KEY } from './config/systems.js';
import { Conflict, createSystemsClient } from './config/server.js';
import { createStationManager } from './station/manager.js';

// Start-up: load every system's config document (ADR-0011), put each in its
// own store, and keep one running station per document entry. Each manager
// follows its store, so any later change to a document (the console handle
// below, the service panel) adds, removes or rebuilds stations live.
//
// Every system keeps running while another is on screen: the overview's lamps
// and boards stay live, and switching never reloads a tape.

// one system: its document store and the stations it runs
export function startSystem(def, loaded) {
  const { doc, origin, key } = loaded;
  const docStore = createDocStore({ doc, origin, key });
  const manager = createStationManager();
  // subscribed before React, so stations are in place when the page re-renders
  const sync = () => {
    const d = docStore.getDoc();
    manager.sync(d.stations, { prometheus: d.prometheus?.url ?? '/prom', system: def.id });
  };
  const off = docStore.subscribe(sync);
  sync();
  return Object.freeze({
    id: def.id,
    name: def.name,
    url: def.url,
    docStore,
    manager,
    stop() {
      off();
      manager.dispose();
    },
  });
}

// The systems on this display, as an external store for useSyncExternalStore.
// add / rename / remove change the list and save it, so the next start finds it.
// start: how a new system is started (tests pass their own).
export function createRack(entries, { fixed = false, storage = globalThis.localStorage, start = startSystem } = {}) {
  let systems = Object.freeze(entries);
  const listeners = new Set();
  const persist = () => {
    try {
      storage?.setItem(SYSTEMS_KEY, JSON.stringify(systems.map((s) => (s.url ? { id: s.id, name: systemName(s), url: s.url } : { id: s.id, name: systemName(s) }))));
    } catch (e) {
      console.warn(`[MARS] systems not saved: ${e.message}`);
    }
  };
  const set = (next) => {
    systems = Object.freeze(next);
    if (!fixed) persist();
    listeners.forEach((fn) => fn());
  };
  return {
    fixed,
    getSystems: () => systems,
    get: (id) => systems.find((s) => s.id === id) ?? null,
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    // a new system on the built-in document (or `doc`); returns its id
    add(name, doc = defaultDoc()) {
      if (fixed) return null;
      const clean = String(name).trim().slice(0, 24) || 'SYSTEM';
      const id = newSystemId(clean, systems.map((s) => s.id));
      const { storageKey } = systemKeys(id);
      const entry = start({ id, name: clean }, { doc, origin: 'local', key: storageKey });
      entry.docStore.save(); // a new system is this display's own from the start
      set([...systems, entry]);
      return id;
    },
    rename(id, name) {
      const clean = String(name).trim().slice(0, 24);
      const old = systems.find((s) => s.id === id);
      if (fixed || !clean || !old || systemName(old) === clean) return;
      set(systems.map((s) => (s.id === id ? Object.freeze({ ...s, name: clean }) : s)));
    },
    // stop its stations and forget its document; the last system stays
    remove(id) {
      const old = systems.find((s) => s.id === id);
      if (fixed || !old || systems.length <= 1) return false;
      set(systems.filter((s) => s !== old));
      old.stop();
      old.docStore.forget();
      try {
        storage?.removeItem(systemKeys(id).pageKey);
      } catch {
        // nothing to clean up then
      }
      return true;
    },
  };
}

// ---------------------------------------------------------------------------
// Systems on a MARS server (ADR-0012). Each row of /api/systems names a preset;
// its document is generated from it (presets.js) and runs like any other
// system. Edits go back to the server as the row's overrides, with the rev
// they were based on; a stale rev reloads the system as the server has it.

// a document for a row, or a placeholder that says what is wrong with it
function docOf(row) {
  const doc = cartridgeOf(row);
  try {
    prepare(doc);
    return doc;
  } catch (e) {
    console.warn(`[MARS] system ${row.id}: ${e.message}`);
    return {
      version: 1,
      stations: [{ id: 'broken', name: stationName(row.name), source: { kind: 'sim', hosts: 1 } }],
      pages: [{ id: 'broken', name: 'Unreadable', panels: [] }],
    };
  }
}

const sameDoc = (a, b) => JSON.stringify(prepare(a)) === JSON.stringify(b);

export function startServerSystem(row, client) {
  let current = row;
  let saving = 0;
  let chain = Promise.resolve();
  const listeners = new Set();
  const changed = () => listeners.forEach((fn) => fn());
  // saves run one after another, each based on the rev the last one returned
  const persist = (doc) => {
    saving++;
    chain = chain
      .then(async () => {
        try {
          current = await client.update(current.id, current.rev, overridesOf(doc, current, prepare));
        } catch (e) {
          if (!(e instanceof Conflict)) throw e;
          current = e.system;
          docStore.replace(docOf(current), 'Changed on another display · reloaded');
          changed();
        }
      })
      .catch((e) => console.warn(`[MARS] system ${current.id} not saved: ${e.message}`))
      .finally(() => saving--);
  };
  const docStore = createDocStore({ doc: docOf(row), origin: 'server', persist });
  const manager = createStationManager();
  const sync = () => {
    const d = docStore.getDoc();
    manager.sync(d.stations, { prometheus: d.prometheus?.url ?? '/prom', system: row.id });
  };
  const off = docStore.subscribe(sync);
  sync();
  return Object.freeze({
    id: row.id,
    get name() {
      return current.name;
    },
    get preset() {
      return current.preset;
    },
    get row() {
      return current;
    },
    docStore,
    manager,
    // the row as the server has it now: from a poll (another display's change,
    // `notice` set) or from this display's own rename or reset
    accept(next, notice = null) {
      if (next.rev === current.rev && next.position === current.position) return;
      if (notice && (saving || docStore.pending)) return; // our own save decides; a conflict reloads
      const nameChanged = next.name !== current.name;
      current = next;
      const doc = docOf(next);
      if (!sameDoc(doc, docStore.getDoc())) docStore.replace(doc, notice);
      if (nameChanged) changed();
    },
    // stop following edits of the pages: back to the preset's
    async resetPages() {
      await chain;
      this.accept(await client.update(current.id, current.rev, { pages: null }));
    },
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    stop() {
      off();
      manager.dispose();
    },
  });
}

// The documents this browser kept before ADR-0012 (mars.config, mars.config#<id>),
// for the overview's one-time import onto an empty server: [{ key, name?, doc }].
export function localDocuments(storage = globalThis.localStorage) {
  const out = [];
  try {
    const names = Object.fromEntries((parseSystems(JSON.parse(storage.getItem(SYSTEMS_KEY) ?? 'null')) ?? []).map((s) => [s.id, s.name]));
    for (let i = 0; i < storage.length; i++) {
      const key = storage.key(i);
      const id = key === STORAGE_KEY ? 'main' : key.startsWith(`${STORAGE_KEY}#`) ? key.slice(STORAGE_KEY.length + 1) : null;
      if (!id) continue;
      try {
        out.push({ key, name: names[id], doc: prepare(JSON.parse(storage.getItem(key))) });
      } catch {
        // an unreadable document isn't offered
      }
    }
  } catch {
    // no storage
  }
  return out;
}

// The systems of a MARS server as the display's rack: the same interface as
// createRack, but every change goes through the systems API, and a poll picks
// up the other displays' changes. `server` tells the UI it may offer presets.
export function createServerRack(rows, client, { etag = null, start = startServerSystem, poll = 10_000 } = {}) {
  let systems = Object.freeze(rows.map((r) => start(r, client)));
  const listeners = new Set();
  const notify = () => listeners.forEach((fn) => fn());
  const watch = (s) => s.subscribe(notify);
  let unwatch = new Map(systems.map((s) => [s.id, watch(s)]));
  const set = (next) => {
    for (const s of systems) if (!next.includes(s)) (unwatch.get(s.id)?.(), unwatch.delete(s.id));
    for (const s of next) if (!unwatch.has(s.id)) unwatch.set(s.id, watch(s));
    systems = Object.freeze(next);
    notify();
  };
  // the server's list, applied: new rows start, gone ones stop, the rest follow
  function apply(list, notice) {
    const byId = new Map(systems.map((s) => [s.id, s]));
    const next = list.map((row) => {
      const s = byId.get(row.id);
      if (!s) return start(row, client);
      s.accept(row, notice);
      return s;
    });
    for (const s of systems) if (!next.includes(s)) s.stop();
    set(next);
  }
  async function refresh(notice = 'Changed on another display') {
    const r = await client.list(etag);
    if (!r || r.unchanged) return;
    etag = r.etag;
    apply(r.systems, notice);
  }
  const timer = poll ? setInterval(() => refresh().catch(() => {}), poll) : null;
  const find = (id) => systems.find((s) => s.id === id) ?? null;

  return {
    fixed: false,
    server: true,
    getSystems: () => systems,
    get: find,
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    refresh,
    // { id, token? }: a push preset's key comes back once, with its token
    async add(name, preset, feed) {
      const { system, token } = await client.create({ name: String(name).trim().slice(0, 24), preset, key: feed === 'push' });
      await refresh(null);
      if (!find(system.id)) set([...systems, start(system, client)]);
      return { id: system.id, token };
    },
    async rename(id, name) {
      const s = find(id);
      const clean = String(name).trim().slice(0, 24);
      if (!s || !clean || clean === s.name) return;
      s.accept(await client.update(id, s.row.rev, { name: clean }));
      notify();
    },
    async remove(id) {
      if (!find(id)) return false;
      await client.remove(id);
      await refresh(null);
      return true;
    },
    // one place earlier (-1) or later (1)
    async move(id, dir) {
      const ids = systems.map((s) => s.id);
      const i = ids.indexOf(id), j = i + dir;
      if (i < 0 || j < 0 || j >= ids.length) return;
      [ids[i], ids[j]] = [ids[j], ids[i]];
      apply(await client.order(ids), null);
    },
    // this browser's old documents as custom systems (the overview offers it on an empty server)
    async importLocal(docs) {
      for (const d of docs) await client.import(d.doc, d.name);
      await refresh(null);
    },
    dispose() {
      clearInterval(timer);
      for (const s of systems) s.stop();
    },
  };
}

// Where the systems come from (ADR-0012): a link names one document; otherwise
// a MARS server's /api/systems; otherwise this browser's own (ADR-0011), as on
// a dev server or a static host without the gateway.
async function loadRack(search) {
  if (!fromLinkParams(search)) {
    const client = createSystemsClient();
    const listed = await client.list();
    if (listed) return { rack: createServerRack(listed.systems, client, { etag: listed.etag }), server: true };
  }
  const { systems: defs, fixed, problems } = await loadSystems({ search });
  for (const p of problems) console.warn(`[MARS] systems ${p}`);
  const entries = defs.map((def) => {
    for (const p of def.loaded.problems) console.warn(`[MARS] config${defs.length > 1 ? ` (${def.id})` : ''} ${p}`);
    return startSystem(def, def.loaded);
  });
  return { rack: createRack(entries, { fixed }), server: false };
}

export async function boot() {
  const { search } = location;
  const { rack } = await loadRack(search);
  const entries = rack.getSystems();

  // Debug handle for the devtools console, e.g.
  //   __mars.setDoc((d) => ({ ...d, stations: [...d.stations, { id: 'b', name: 'B-01', source: { kind: 'sim', seed: 3 } }] }))
  // setDoc throws on an invalid document and keeps the current one. It acts on
  // the system on screen (App points `active` at it); App adds stats().
  const handle = {
    active: entries[0] ?? null,
    getDoc: () => handle.active?.docStore.getDoc(),
    setDoc: (next) => handle.active.docStore.setDoc(next),
    save: () => handle.active.docStore.save(),
    get origin() {
      return handle.active?.docStore.origin;
    },
    stations: () => handle.active?.manager.list() ?? [],
    systems: () => rack.getSystems(),
    // a server display: poll /api/systems now instead of within 10 s
    refresh: () => rack.refresh?.(),
    standardPages,
  };
  window.__mars = handle;

  // the canvas runs at the first system's frame rate and resolution: there is one engine
  const first = entries[0]?.docStore.getDoc() ?? prepare(defaultDoc());
  return {
    rack,
    device: deviceSettings(first, { search }),
    view: initialView(entries, { search, overview: !rack.fixed }),
    handle,
  };
}
