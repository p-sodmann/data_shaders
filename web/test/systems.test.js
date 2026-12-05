import { describe, expect, it, vi } from 'vitest';
import { STORAGE_KEY, SERVER_URL, loadDoc } from '../src/config/load.js';
import { createDocStore, undoKey } from '../src/config/store.js';
import {
  ACTIVE_KEY,
  MAIN_ID,
  OVERVIEW,
  SYSTEMS_KEY,
  SYSTEMS_URL,
  initialView,
  loadSystems,
  nameOf,
  newSystemId,
  parseSystems,
  systemKeys,
  systemName,
} from '../src/config/systems.js';
import { createRack } from '../src/runtime.js';
import { stationHistoryKey } from '../src/station/station.js';

const docNamed = (...names) => ({
  version: 1,
  stations: names.map((name, i) => ({ id: `s${i}`, name, source: { kind: 'sim' } })),
  pages: [{ id: 'p', name: 'P', panels: [] }],
});

function memoryStorage(init = {}) {
  const m = new Map(Object.entries(init));
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k), map: m };
}

function fakeFetch(files = {}) {
  return vi.fn(async (url) => {
    if (!(url in files)) return { ok: false, status: 404, text: async () => '' };
    const body = files[url];
    return { ok: true, status: 200, text: async () => (typeof body === 'string' ? body : JSON.stringify(body)) };
  });
}

const firstName = (sys) => sys.loaded.doc.stations[0].name;

describe('system keys', () => {
  it('keep the main system on the keys every display had before', () => {
    expect(systemKeys(MAIN_ID)).toEqual({ storageKey: STORAGE_KEY, serverUrl: SERVER_URL, pageKey: 'mars.page' });
  });

  it('give every other system keys of its own', () => {
    expect(systemKeys('printer')).toEqual({ storageKey: 'mars.config#printer', serverUrl: '/config/printer.json', pageKey: 'mars.page@printer' });
    expect(systemKeys('printer', '/x/p.json').serverUrl).toBe('/x/p.json');
  });

  it("keep two systems' station histories apart, and main's as it was", () => {
    const def = { id: 'main', source: { kind: 'sim' } };
    expect(stationHistoryKey(def, '/prom', 'main')).toBe(stationHistoryKey(def, '/prom'));
    expect(stationHistoryKey(def, '/prom', 'printer')).not.toBe(stationHistoryKey(def, '/prom'));
  });
});

describe('system lists', () => {
  it('drop bad entries and repeated ids', () => {
    const list = parseSystems({
      systems: [{ id: 'pi', name: ' Pi fleet ' }, { id: 'pi', name: 'again' }, { id: 'Bad Id' }, { id: OVERVIEW }, null, { id: 'printer', url: '/p.json' }],
    });
    expect(list).toEqual([{ id: 'pi', name: 'Pi fleet' }, { id: 'printer', name: 'PRINTER', url: '/p.json' }]);
    expect(parseSystems({ systems: [] })).toBeNull();
    expect(parseSystems('nope')).toBeNull();
  });

  it('make new ids from names, never one that is taken', () => {
    expect(newSystemId('3D Printer', [])).toBe('3d-printer');
    expect(newSystemId('3D Printer', ['3d-printer'])).toBe('3d-printer-2');
    expect(newSystemId('!!!', [])).toBe('system');
    expect(newSystemId('Overview', [])).toBe('overview-1');
  });

  it('name an unnamed system after its document', () => {
    expect(nameOf(docNamed('API-01'))).toBe('API-01');
    expect(nameOf(docNamed('A', 'B'))).toBe('2 STATIONS');
    const store = createDocStore({ doc: docNamed('A'), storage: memoryStorage() });
    expect(systemName({ name: null, docStore: store })).toBe('A');
    expect(systemName({ name: 'PRINTER', docStore: store })).toBe('PRINTER');
  });
});

describe('loading systems', () => {
  it('without a list is the one document a display always had', async () => {
    const storage = memoryStorage({ [STORAGE_KEY]: JSON.stringify(docNamed('LOCAL')) });
    const r = await loadSystems({ storage, fetch: fakeFetch() });
    expect(r.systems).toHaveLength(1);
    expect(r.systems[0]).toMatchObject({ id: MAIN_ID, name: null });
    expect([r.systems[0].loaded.origin, r.systems[0].loaded.key, firstName(r.systems[0])]).toEqual(['local', STORAGE_KEY, 'LOCAL']);
    expect(r.fixed).toBe(false);
  });

  it("reads the server's list and each system's document", async () => {
    const fetch = fakeFetch({
      [SYSTEMS_URL]: { systems: [{ id: 'main', name: 'Pi fleet' }, { id: 'printer', name: 'Printer' }] },
      [SERVER_URL]: docNamed('PI'),
      '/config/printer.json': docNamed('PRUSA'),
    });
    const r = await loadSystems({ storage: memoryStorage(), fetch });
    expect(r.systems.map((s) => [s.id, s.name, s.loaded.origin, firstName(s)])).toEqual([
      ['main', 'Pi fleet', 'server', 'PI'],
      ['printer', 'Printer', 'server', 'PRUSA'],
    ]);
    expect(r.systems[1].loaded.key).toBe('mars.config#printer');
  });

  it("prefers the display's own list, and a system's own copy", async () => {
    const storage = memoryStorage({
      [SYSTEMS_KEY]: JSON.stringify([{ id: 'main', name: 'MAIN' }, { id: 'bench', name: 'Bench' }]),
      'mars.config#bench': JSON.stringify(docNamed('BENCH')),
    });
    const fetch = fakeFetch({ [SYSTEMS_URL]: { systems: [{ id: 'other', name: 'Other' }] } });
    const r = await loadSystems({ storage, fetch });
    expect(r.systems.map((s) => [s.id, s.loaded.origin])).toEqual([
      ['main', 'default'],
      ['bench', 'local'],
    ]);
    expect(firstName(r.systems[1])).toBe('BENCH');
  });

  it('falls back to the server list when the stored one is broken', async () => {
    const storage = memoryStorage({ [SYSTEMS_KEY]: '{oops' });
    const fetch = fakeFetch({ [SYSTEMS_URL]: { systems: [{ id: 'pi', name: 'Pi' }] } });
    const r = await loadSystems({ storage, fetch });
    expect(r.systems.map((s) => s.id)).toEqual(['pi']);
    expect(r.problems).toHaveLength(1);
  });

  it('shows only the linked document for a ?config= link, and fixes the list', async () => {
    const storage = memoryStorage({ [SYSTEMS_KEY]: JSON.stringify([{ id: 'main' }, { id: 'bench' }]) });
    const r = await loadSystems({ storage, fetch: fakeFetch({ '/cfg/a.json': docNamed('URL') }), search: '?config=/cfg/a.json' });
    expect(r.systems.map((s) => s.id)).toEqual([MAIN_ID]);
    expect([r.systems[0].loaded.origin, firstName(r.systems[0]), r.fixed]).toEqual(['url', 'URL', true]);
  });

  it('loadDoc reads and keys a system under its own key and URL', async () => {
    const storageKey = 'mars.config#printer';
    const fetch = fakeFetch({ '/config/printer.json': docNamed('SERVER') });
    const fromServer = await loadDoc({ storage: memoryStorage(), fetch, storageKey, serverUrl: '/config/printer.json' });
    expect([fromServer.origin, fromServer.key]).toEqual(['server', storageKey]);
    const own = await loadDoc({ storage: memoryStorage({ [storageKey]: JSON.stringify(docNamed('OWN')) }), fetch, storageKey, serverUrl: '/config/printer.json' });
    expect([own.origin, own.doc.stations[0].name]).toEqual(['local', 'OWN']);
  });
});

describe('the first view', () => {
  const systems = [{ id: 'main' }, { id: 'printer' }];
  it('is the overview, page 1, unless the address names a system or a page (ADR-0012)', () => {
    const last = memoryStorage({ [ACTIVE_KEY]: 'printer' });
    expect(initialView(systems, { storage: last })).toBe(OVERVIEW);
    expect(initialView([{ id: 'main' }], { storage: memoryStorage({ [ACTIVE_KEY]: 'main' }) })).toBe(OVERVIEW);
    expect(initialView(systems, { search: '?system=printer', storage: memoryStorage() })).toBe('printer');
    expect(initialView(systems, { search: '?system=overview', storage: last })).toBe(OVERVIEW);
    expect(initialView(systems, { search: '?system=gone', storage: last })).toBe(OVERVIEW);
    // ?page= is a system's page: the one shown last, else the first
    expect(initialView(systems, { search: '?page=2', storage: last })).toBe('printer');
    expect(initialView(systems, { search: '?page=2', storage: memoryStorage({ [ACTIVE_KEY]: 'gone' }) })).toBe('main');
    expect(initialView([], { storage: last })).toBe(OVERVIEW);
  });

  it('is the only system on a link, which has no overview', () => {
    expect(initialView(systems, { storage: memoryStorage({ [ACTIVE_KEY]: OVERVIEW }), overview: false })).toBe('main');
  });
});

describe('rack', () => {
  // a system without stations: a store and a manager that does nothing
  const fakeSystem = (storage) => (def, loaded) => {
    const docStore = createDocStore({ ...loaded, storage });
    return { ...def, docStore, manager: {}, stop: vi.fn() };
  };

  it('adds, renames and removes systems and saves the list', () => {
    const storage = memoryStorage();
    const start = fakeSystem(storage);
    const main = start({ id: 'main', name: null }, { doc: docNamed('PI'), origin: 'local', key: STORAGE_KEY });
    const rack = createRack([main], { storage, start });
    const seen = vi.fn();
    rack.subscribe(seen);

    const id = rack.add('3D Printer');
    expect(id).toBe('3d-printer');
    expect(storage.map.has('mars.config#3d-printer')).toBe(true); // its own from the start
    expect(JSON.parse(storage.getItem(SYSTEMS_KEY))).toEqual([{ id: 'main', name: 'PI' }, { id: '3d-printer', name: '3D Printer' }]);

    rack.rename(id, 'PRUSA');
    expect(systemName(rack.get(id))).toBe('PRUSA');

    storage.setItem('mars.page@3d-printer', '2');
    const gone = rack.get(id);
    expect(rack.remove(id)).toBe(true);
    expect(gone.stop).toHaveBeenCalled();
    expect(['mars.config#3d-printer', undoKey('mars.config#3d-printer'), 'mars.page@3d-printer'].some((k) => storage.map.has(k))).toBe(false);
    expect(rack.getSystems().map((s) => s.id)).toEqual(['main']);
    expect(seen).toHaveBeenCalledTimes(3);
  });

  it('keeps the last system, and a fixed list stays as it is', () => {
    const storage = memoryStorage();
    const start = fakeSystem(storage);
    const main = start({ id: 'main', name: null }, { doc: docNamed('PI'), origin: 'url', key: STORAGE_KEY });
    expect(createRack([main], { storage, start }).remove('main')).toBe(false);
    const fixed = createRack([main], { storage, start, fixed: true });
    expect(fixed.add('X')).toBeNull();
    fixed.rename('main', 'Y');
    expect(storage.map.has(SYSTEMS_KEY)).toBe(false);
  });
});

describe('a system document saved under its own key', () => {
  it("counts as this display's own copy", () => {
    vi.useFakeTimers();
    const storage = memoryStorage();
    const store = createDocStore({ doc: docNamed('A'), origin: 'server', key: 'mars.config#printer', storage });
    store.setDoc((d) => ({ ...d, stations: [{ ...d.stations[0], name: 'B' }] }));
    vi.runAllTimers();
    expect(store.origin).toBe('local');
    expect(JSON.parse(storage.getItem('mars.config#printer')).stations[0].name).toBe('B');
    vi.useRealTimers();
  });
});
