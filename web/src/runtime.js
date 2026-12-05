import { deviceSettings, defaultDoc } from './config/load.js';
import { createDocStore } from './config/store.js';
import { standardPages } from './config/presets.js';
import { loadSystems, newSystemId, systemKeys, initialView, systemName, SYSTEMS_KEY } from './config/systems.js';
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

export async function boot() {
  const { search } = location;
  const { systems: defs, fixed, problems } = await loadSystems({ search });
  for (const p of problems) console.warn(`[MARS] systems ${p}`);
  const entries = defs.map((def) => {
    for (const p of def.loaded.problems) console.warn(`[MARS] config${defs.length > 1 ? ` (${def.id})` : ''} ${p}`);
    return startSystem(def, def.loaded);
  });
  const rack = createRack(entries, { fixed });

  // Debug handle for the devtools console, e.g.
  //   __mars.setDoc((d) => ({ ...d, stations: [...d.stations, { id: 'b', name: 'B-01', source: { kind: 'sim', seed: 3 } }] }))
  // setDoc throws on an invalid document and keeps the current one. It acts on
  // the system on screen (App points `active` at it); App adds stats().
  const handle = {
    active: entries[0],
    getDoc: () => handle.active.docStore.getDoc(),
    setDoc: (next) => handle.active.docStore.setDoc(next),
    save: () => handle.active.docStore.save(),
    get origin() {
      return handle.active.docStore.origin;
    },
    stations: () => handle.active.manager.list(),
    systems: () => rack.getSystems(),
    standardPages,
  };
  window.__mars = handle;

  // the canvas runs at the first system's frame rate and resolution: there is one engine
  const first = entries[0].docStore.getDoc();
  return {
    rack,
    device: deviceSettings(first, { search }),
    view: initialView(entries, { search }),
    handle,
  };
}
