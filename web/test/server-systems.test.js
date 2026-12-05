import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import linuxFleet from '../public/examples/linux-fleet.json';
import { cartridgeOf, overridesOf, PRESET_LIST, PRESETS, standardPages } from '../src/config/presets.js';
import { prepare } from '../src/config/load.js';
import { Conflict } from '../src/config/server.js';
import { createServerRack, localDocuments, startServerSystem } from '../src/runtime.js';

// A system row as /api/systems returns it (ADR-0012).
const row = (over = {}) => ({ id: 'paperless', name: 'Paperless', preset: 'linux-host', position: 1, settings: {}, stations: [], pages: null, rev: 1, ...over });

const memoryStorage = (init = {}) => {
  const m = new Map(Object.entries(init));
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => m.set(k, String(v)),
    removeItem: (k) => m.delete(k),
    key: (i) => [...m.keys()][i] ?? null,
    get length() {
      return m.size;
    },
  };
};

describe('presets', () => {
  it('each makes a valid document for a system', () => {
    for (const p of PRESET_LIST) {
      const doc = prepare(cartridgeOf(row({ preset: p.id })));
      expect(doc.stations[0].id).toBe('paperless');
      expect(doc.pages.length).toBeGreaterThan(0);
    }
  });

  it('linux-host is the Linux fleet example, bound to the system, its station the push station', () => {
    const doc = prepare(cartridgeOf(row()));
    const example = prepare(linuxFleet);
    expect(doc.pages.map((p) => p.name)).toEqual(example.pages.map((p) => p.name));
    expect(JSON.stringify(doc.pages)).toBe(JSON.stringify(example.pages).replaceAll('"station":"fleet"', '"station":"paperless"'));
    expect(doc.stations[0]).toMatchObject({ name: 'PAPERLESS', source: { kind: 'prometheus', station: 'paperless' }, thresh: example.stations[0].thresh });
    expect(PRESETS['linux-host'].feed).toBe('push');
  });

  it('service and demo use the five standard pages', () => {
    expect(prepare(cartridgeOf(row({ preset: 'service' }))).pages).toEqual(prepare({ version: 1, stations: [{ id: 'paperless', name: 'X', source: { kind: 'sim' } }], pages: standardPages('paperless') }).pages);
    expect(prepare(cartridgeOf(row({ preset: 'demo' }))).stations[0].source.kind).toBe('sim');
  });

  it("a row's own stations, pages and settings win; custom and unknown presets use only those", () => {
    const pages = [{ id: 'one', name: 'One', panels: [] }];
    const stations = [{ id: 'x', name: 'X', source: { kind: 'sim' } }];
    const doc = prepare(cartridgeOf(row({ pages, settings: { device: { finish: 'ivory' }, version: 1 } })));
    expect(doc.pages).toEqual(pages);
    expect(doc.device.finish).toBe('ivory');
    expect(prepare(cartridgeOf(row({ preset: 'custom', stations, pages }))).stations[0].id).toBe('x');
    expect(cartridgeOf(row({ preset: 'from-the-future', stations, pages })).stations).toEqual(stations);
  });

  it('stores only what differs from the preset', () => {
    const r = row();
    const doc = prepare(cartridgeOf(r));
    expect(overridesOf(doc, r, prepare)).toMatchObject({ stations: [], pages: null, settings: { version: 1, device: doc.device } });
    const edited = { ...doc, pages: doc.pages.slice(1) };
    expect(overridesOf(edited, r, prepare).pages).toEqual(doc.pages.slice(1));
    const retuned = { ...doc, stations: [{ ...doc.stations[0], thresh: { warn: 9 } }] };
    expect(overridesOf(retuned, r, prepare)).toMatchObject({ stations: retuned.stations, pages: null });
  });
});

describe('a system on the server', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const settle = async () => {
    await vi.advanceTimersByTimeAsync(600); // the store's save pause
    for (let i = 0; i < 5; i++) await Promise.resolve();
  };

  it('saves edits as overrides with the rev it was based on, and follows the new rev', async () => {
    const client = { update: vi.fn(async (id, rev, changes) => row({ preset: 'demo', rev: rev + 1, ...changes })) };
    const sys = startServerSystem(row({ preset: 'demo' }), client);
    const doc = sys.docStore.getDoc();
    sys.docStore.setDoc({ ...doc, pages: doc.pages.slice(0, 2) });
    await settle();
    expect(client.update).toHaveBeenCalledTimes(1);
    const [id, rev, changes] = client.update.mock.calls[0];
    expect([id, rev, changes.stations, changes.pages.length]).toEqual(['paperless', 1, [], 2]);
    sys.docStore.setDoc((d) => ({ ...d, pages: d.pages.slice(0, 1) }));
    await settle();
    expect(client.update.mock.calls[1][1]).toBe(2);
    expect(sys.row.rev).toBe(3);
    sys.stop();
  });

  it('reloads the server copy after a conflict, with a notice', async () => {
    const theirs = row({ preset: 'demo', name: 'Theirs', rev: 5 });
    const client = { update: vi.fn(async () => { throw new Conflict(theirs); }) };
    const sys = startServerSystem(row({ preset: 'demo' }), client);
    const seen = vi.fn();
    sys.subscribe(seen);
    sys.docStore.setDoc((d) => ({ ...d, pages: d.pages.slice(0, 1) }));
    await settle();
    expect(sys.row).toBe(theirs);
    expect(sys.docStore.getDoc().pages.length).toBe(5);
    expect(sys.docStore.getMeta().notice).toMatch(/another display/);
    expect(sys.docStore.canUndo).toBe(false);
    expect(seen).toHaveBeenCalled();
    sys.stop();
  });

  it("takes another display's change, but not over its own unsaved edit", async () => {
    const sys = startServerSystem(row({ preset: 'demo' }), { update: vi.fn() });
    const pages = [{ id: 'p', name: 'Theirs', panels: [] }];
    sys.accept(row({ preset: 'demo', rev: 2, pages }), 'Changed on another display');
    expect(sys.docStore.getDoc().pages[0].name).toBe('Theirs');
    expect(sys.docStore.getMeta().notice).toBe('Changed on another display');
    sys.docStore.setDoc((d) => ({ ...d, pages: [{ id: 'q', name: 'Mine', panels: [] }] }));
    sys.accept(row({ preset: 'demo', rev: 3 }), 'Changed on another display');
    expect(sys.docStore.getDoc().pages[0].name).toBe('Mine');
    sys.stop();
  });
});

describe('the server rack', () => {
  // systems without stations: just their rows
  const fakeStart = (r) => {
    let current = r;
    return { id: r.id, get name() { return current.name; }, get row() { return current; }, accept: vi.fn((next) => (current = next)), subscribe: () => () => {}, stop: vi.fn() };
  };
  const fakeClient = (rows) => {
    let list = rows, n = 0;
    return {
      list: vi.fn(async (etag) => (etag === `e${n}` ? { unchanged: true } : { systems: list, etag: `e${n}` })),
      create: vi.fn(async ({ name, preset, key }) => {
        const system = row({ id: name.toLowerCase(), name, preset, position: list.length + 1 });
        list = [...list, system];
        n++;
        return key ? { system, token: 'mars_x' } : { system };
      }),
      update: vi.fn(async (id, rev, changes) => {
        list = list.map((r) => (r.id === id ? { ...r, ...changes, rev: rev + 1 } : r));
        n++;
        return list.find((r) => r.id === id);
      }),
      order: vi.fn(async (ids) => (list = ids.map((id) => list.find((r) => r.id === id)))),
      remove: vi.fn(async (id) => ((list = list.filter((r) => r.id !== id)), n++)),
      import: vi.fn(async (doc, name) => {
        const system = row({ id: 'imported', name: name ?? 'IMPORTED', preset: 'custom' });
        list = [...list, system];
        n++;
        return system;
      }),
      push: (r) => ((list = [...list, r]), n++),
    };
  };

  it('adds with a key for push presets, renames, moves and removes through the API', async () => {
    const client = fakeClient([row()]);
    const rack = createServerRack([row()], client, { etag: 'e0', start: fakeStart, poll: 0 });
    expect(rack.server).toBe(true);
    const added = await rack.add('Printer', 'linux-host', 'push');
    expect(added).toEqual({ id: 'printer', token: 'mars_x' });
    expect(client.create).toHaveBeenCalledWith({ name: 'Printer', preset: 'linux-host', key: true });
    expect(rack.getSystems().map((s) => s.id)).toEqual(['paperless', 'printer']);
    expect((await rack.add('Demo', 'demo', 'sim')).token).toBeUndefined();

    await rack.rename('printer', 'Prusa');
    expect(rack.get('printer').name).toBe('Prusa');
    await rack.move('demo', -1);
    expect(rack.getSystems().map((s) => s.id)).toEqual(['paperless', 'demo', 'printer']);
    const printer = rack.get('printer');
    await rack.remove('printer');
    expect(printer.stop).toHaveBeenCalled();
    expect(rack.getSystems().map((s) => s.id)).toEqual(['paperless', 'demo']);
    rack.dispose();
  });

  it("polls for other displays' systems and leaves an unchanged list alone", async () => {
    const client = fakeClient([row()]);
    const rack = createServerRack([row()], client, { etag: 'e0', start: fakeStart, poll: 0 });
    const seen = vi.fn();
    rack.subscribe(seen);
    await rack.refresh();
    expect(seen).not.toHaveBeenCalled();
    client.push(row({ id: 'nas', name: 'NAS', position: 2 }));
    await rack.refresh();
    expect(rack.getSystems().map((s) => s.name)).toEqual(['Paperless', 'NAS']);
    expect(rack.get('paperless').accept).toHaveBeenCalledWith(expect.objectContaining({ id: 'paperless' }), 'Changed on another display');
    rack.dispose();
  });

  it("imports this browser's old documents", async () => {
    const doc = { version: 1, stations: [{ id: 'a', name: 'A-01', source: { kind: 'sim' } }], pages: [{ id: 'p', name: 'P', panels: [] }] };
    const storage = memoryStorage({
      'mars.config': JSON.stringify(doc),
      'mars.config#printer': JSON.stringify(doc),
      'mars.config#broken': '{',
      'mars.systems': JSON.stringify([{ id: 'main', name: 'PI FLEET' }, { id: 'printer', name: 'PRINTER' }]),
      'mars.finish': 'ivory',
    });
    const docs = localDocuments(storage);
    expect(docs.map((d) => [d.key, d.name])).toEqual([['mars.config', 'PI FLEET'], ['mars.config#printer', 'PRINTER']]);
    const client = fakeClient([]);
    const rack = createServerRack([], client, { etag: 'e0', start: fakeStart, poll: 0 });
    await rack.importLocal(docs);
    expect(client.import).toHaveBeenCalledTimes(2);
    expect(client.import.mock.calls[0][1]).toBe('PI FLEET');
    rack.dispose();
  });
});
