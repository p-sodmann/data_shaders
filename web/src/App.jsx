import React, { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { createEngine } from './gl/engine.js';
import { HOUSING, SHADERS } from './instruments/registry.js';
import { EngineContext, Key, Module, Screen } from './ui/device.jsx';
import { PageView, firstNumbers } from './ui/PageView.jsx';
import { OverviewView } from './ui/OverviewView.jsx';
import { SystemMenu } from './ui/SystemMenu.jsx';
import { AddSystem } from './ui/AddSystem.jsx';
import { presetName } from './config/presets.js';
import { localDocuments } from './runtime.js';
import { noStore, useAllStations, useDeviceAlerts, useWorstState } from './ui/hooks.js';
import { ACTIVE_KEY, OVERVIEW, systemKeys, systemName } from './config/systems.js';
import { Field } from './ui/service/controls.jsx';
import { addPage, deletePage, movePage, renamePage } from './config/edit.js';

// The service panel (and react-grid-layout with it) loads when the housing is
// first opened; a display on a wall never needs it.
const Workbench = lazy(() => import('./ui/service/Workbench.jsx').then((m) => ({ default: m.Workbench })));

const SPEEDS = [1, 10, 60];
const DEFAULT_CYCLE = 90;
const UNLOCK_HOLD_MS = 2000;
const CONFIRM_MS = 3000;

const toggleFullscreen = () => {
  if (document.fullscreenElement) document.exitFullscreen?.();
  else document.documentElement.requestFullscreen?.();
};

// The footer shows at most this many page keys: a window around the current
// page, with a mark on the side where more are hidden. Keys 1–9 reach the
// first nine pages, [ ] and ← → step through all of them. With an overview
// (ADR-0012) it is key and page 1, and a system's pages are 2…n.
const PAGE_KEYS = 9;
function pageWindow(pageNo, total, size = PAGE_KEYS) {
  if (total <= size) return [0, total];
  const start = Math.min(Math.max(0, pageNo - 1 - (size >> 1)), total - size);
  return [start, start + size];
}

// the pages of a system, following its document; none for no system
const noPages = { subscribe: () => () => {}, getDoc: () => null };
function usePages(system) {
  const store = system?.docStore ?? noPages;
  return useSyncExternalStore(store.subscribe, store.getDoc)?.pages ?? [];
}

// The stations the current page shows, in panel order. A page that binds none
// (only '*' panels, say) stands for every station.
function stationsOnPage(page, byId, list) {
  const ids = [...new Set(page.panels.map((p) => p.station).filter((id) => id && id !== '*'))];
  const found = ids.map((id) => byId[id]).filter(Boolean);
  return found.length ? found : list;
}

// One system on screen (ADR-0011): its pages, service panel and keys. Keyed
// on the system, so switching systems starts afresh on that system's own
// page; its stations keep running underneath.
function SystemView({ system, rack, device, shell }) {
  const { docStore, manager } = system;
  const doc = useSyncExternalStore(docStore.subscribe, docStore.getDoc);
  const meta = useSyncExternalStore(docStore.subscribe, docStore.getMeta);
  const { list, byId } = useSyncExternalStore(manager.subscribe, manager.getSnapshot);
  const pages = doc.pages;
  const first = useMemo(() => firstNumbers(pages), [pages]);
  const named = doc.stations.length > 1;
  // key 1 is the overview, when there is one: the pages' keys start at 2
  const offset = shell.overview ? 1 : 0;

  // The first station drives the clock and the time-base caption.
  const lead = list[0] ?? null;
  const leadStore = lead?.store ?? noStore;
  const snap = useSyncExternalStore(leadStore.subscribe, leadStore.getSnapshot);
  const lamp = useWorstState(list);
  const ext = useDeviceAlerts(manager);
  // The time base (S) only exists for simulated stations; a live one runs at ×1.
  const sim = list.find((s) => s.source.kind === 'SIMULATED') ?? null;
  const simStore = sim?.store ?? noStore;
  const simSnap = useSyncExternalStore(simStore.subscribe, simStore.getSnapshot);

  const [page, setPage] = useState(() => shell.startPage(system));
  const [cycle, setCycle] = useState(() => (device.urlCycle ? device.cycle : doc.device.cycle));
  // which of the current page's stations T injects into (Shift+T cycles)
  const [target, setTarget] = useState(0);

  // The service panel (step 08). A locked device (doc.device.locked) only
  // opens after a 2 s press on the SERVICE key, or with ?unlock=1; the
  // long-press unlock lasts until the housing is closed again.
  const [editing, setEditing] = useState(false);
  const [unlocked, setUnlocked] = useState(() => new URLSearchParams(location.search).get('unlock') === '1');
  const urlUnlock = useRef(unlocked).current;
  const [holding, setHolding] = useState(false);
  const holdTimer = useRef(null);
  const [notice, setNotice] = useState(null);
  const [renaming, setRenaming] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [stdOpen, setStdOpen] = useState(false);
  // the stations plate (step 09), and a cartridge file waiting on it to be imported
  const [stationsOpen, setStationsOpen] = useState(false);
  const [cartridge, setCartridge] = useState(null);
  const locked = doc.device.locked && !unlocked;

  // a document edit may remove pages under us
  const pageNo = Math.min(Math.max(1, page), pages.length);
  const current = pages[pageNo - 1];
  const [winStart, winEnd] = pageWindow(pageNo, pages.length, PAGE_KEYS - offset);
  const onPage = useMemo(() => stationsOnPage(current, byId, list), [current, byId, list]);
  // only a simulated station can take a test incident
  const testable = useMemo(() => onPage.filter((s) => s.source.kind === 'SIMULATED'), [onPage]);
  const testStation = testable.length ? testable[target % testable.length] : null;

  // The housing tubes are built once on the device view, which always lists
  // the current stations.
  const housing = useMemo(() => ({ status: HOUSING.status(manager.device), clock: HOUSING.clock(manager.device) }), [manager]);

  // Key handlers are bound once; they read the latest values from here.
  const live = useRef(null);
  live.current = { pages, testable, testStation, list, editing, locked };

  useEffect(() => localStorage.setItem(systemKeys(system.id).pageKey, pageNo), [system.id, pageNo]);
  useEffect(() => setTarget(0), [current.id]);
  // pages don't turn while the housing is open
  useEffect(() => {
    if (!cycle || editing) return undefined;
    const id = setInterval(() => setPage((p) => (p % live.current.pages.length) + 1), cycle * 1000);
    return () => clearInterval(id);
  }, [cycle, editing]);
  useEffect(() => {
    if (!confirmDelete) return undefined;
    const id = setTimeout(() => setConfirmDelete(false), CONFIRM_MS);
    return () => clearTimeout(id);
  }, [confirmDelete]);
  useEffect(() => {
    setRenaming(false);
    setConfirmDelete(false);
  }, [pageNo, editing]);


  const actions = useMemo(
    () => ({
      fullscreen: toggleFullscreen,
      test() {
        const s = live.current.testStation;
        if (!s || s.source.kind !== 'SIMULATED') return;
        s.source.triggerIncident();
        s.store.note(1, 'TEST ALARM INJECTED BY OPERATOR');
      },
      target() {
        if (live.current.testable.length > 1) setTarget((t) => t + 1);
      },
      // The time base is one setting for the device: every simulated station follows it.
  // Live stations (Prometheus, poll) ignore it.
      speed() {
        const sims = live.current.list.filter((s) => s.source.kind === 'SIMULATED');
        if (!sims.length) return;
        const next = SPEEDS[(SPEEDS.indexOf(sims[0].source.speed) + 1) % SPEEDS.length];
        for (const s of sims) {
          s.source.setSpeed(next);
          s.store.note(0, `TIME BASE X${next}`);
          s.store.refresh();
        }
      },
      finish: () => shell.toggleFinish(),
      overview: () => shell.open(OVERVIEW),
      system: (dir) => shell.step(dir),
      page: (n) => setPage(n),
      next: () => setPage((p) => (Math.min(p, live.current.pages.length) % live.current.pages.length) + 1),
      prev: () => {
        const n = live.current.pages.length;
        setPage((p) => ((Math.min(p, n) + n - 2) % n) + 1);
      },
      auto: () => setCycle((c) => (c ? 0 : device.cycle || DEFAULT_CYCLE)),
      service() {
        const { editing: open, locked: shut } = live.current;
        if (open) actions.close();
        else if (!shut) setEditing(true);
      },
      close() {
        setEditing(false);
        setStdOpen(false);
        setStationsOpen(false);
        setCartridge(null);
        setNotice(null);
        if (!urlUnlock) setUnlocked(false);
      },
    }),
    [],
  );

  // A document edit from the service panel. The store refuses an invalid
  // document by throwing; the first line of its reason goes on the panel.
  const edit = useCallback(
    (fn) => {
      try {
        docStore.setDoc(fn);
        setNotice(null);
        return true;
      } catch (e) {
        setNotice(String(e.message).split('\n')[0]);
        return false;
      }
    },
    [docStore],
  );

  // SERVICE key: a click toggles the housing; on a locked device only a 2 s
  // press opens it.
  const servicePress = () => {
    if (!locked || editing) return;
    setHolding(true);
    holdTimer.current = setTimeout(() => {
      holdTimer.current = 'opened';
      setHolding(false);
      setUnlocked(true);
      setEditing(true);
    }, UNLOCK_HOLD_MS);
  };
  // the click that ends a successful long press must not close it again
  const serviceClick = () => {
    if (holdTimer.current === 'opened') holdTimer.current = null;
    else if (!locked) actions.service();
  };
  const serviceRelease = () => {
    if (holdTimer.current !== 'opened') clearTimeout(holdTimer.current);
    setHolding(false);
  };
  useEffect(() => () => clearTimeout(holdTimer.current), []);

  const pageOps = {
    add() {
      if (edit((d) => addPage(d))) setPage(pages.length + 1);
    },
    move(dir) {
      let index = pageNo - 1;
      const moved = edit((d) => {
        const r = movePage(d, pageNo - 1, dir);
        index = r.index;
        return r.doc;
      });
      if (moved) setPage(index + 1);
    },
    rename(name) {
      edit((d) => renamePage(d, pageNo - 1, name));
      setRenaming(false);
    },
    remove() {
      if (!confirmDelete) return setConfirmDelete(true);
      setConfirmDelete(false);
      if (edit((d) => deletePage(d, pageNo - 1))) setPage(Math.max(1, pageNo - 1));
    },
  };

  useEffect(() => {
    // 1–9: the overview (key 1, if there is one) and the pages after it
    const digit = (n) => {
      if (!(n >= 1 && n <= 9)) return null;
      if (shell.overview && n === 1) return actions.overview;
      const page = n - (shell.overview ? 1 : 0);
      return page <= live.current.pages.length ? () => actions.page(page) : null;
    };
    const onKey = (e) => {
      if (e.target instanceof HTMLInputElement) return;
      const key = e.key.toLowerCase();
      const { editing: open } = live.current;
      if (open && (e.metaKey || e.ctrlKey) && (key === 'z' || key === 'y')) {
        e.preventDefault();
        if (key === 'y' || e.shiftKey) docStore.redo();
        else docStore.undo();
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (key === 'e' || (key === 'escape' && open)) {
        e.preventDefault();
        if (key === 'escape') actions.close();
        else actions.service();
        return;
      }
      const fn =
        key === 't' && e.shiftKey
          ? actions.target
          : ({
              f: actions.fullscreen,
              t: actions.test,
              s: actions.speed,
              b: actions.finish,
              a: actions.auto,
              arrowright: actions.next,
              arrowleft: actions.prev,
              ']': actions.next,
              '[': actions.prev,
              o: actions.overview,
              '{': () => actions.system(-1),
              '}': () => actions.system(1),
            }[key] ?? digit(+e.key));
      if (fn) {
        e.preventDefault();
        fn();
      }
    };
    // hide the pointer when nobody is touching the device
    let idle;
    const wake = () => {
      document.body.classList.remove('idle');
      clearTimeout(idle);
      idle = setTimeout(() => document.body.classList.add('idle'), 2500);
    };
    wake();
    window.addEventListener('keydown', onKey);
    window.addEventListener('pointermove', wake);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('pointermove', wake);
      clearTimeout(idle);
    };
  }, [actions, docStore, shell]);

  // A cartridge file dropped on the open device goes to the stations plate's
  // import summary. Only files: the module bay's own drags carry text, and the
  // deck handles those. Capture phase, so the deck never sees a file.
  const files = (e) => editing && e.dataTransfer?.types?.includes('Files');
  const dropFile = {
    onDragOverCapture(e) {
      if (!files(e)) return;
      e.preventDefault();
      e.stopPropagation();
    },
    async onDropCapture(e) {
      if (!files(e)) return;
      e.preventDefault();
      e.stopPropagation();
      const file = e.dataTransfer.files[0];
      if (!file) return;
      setStdOpen(false);
      setStationsOpen(true);
      setCartridge({ name: file.name, text: await file.text() });
    },
  };

  const nodes = list.reduce((n, s) => n + s.store.hostCount, 0);

  const stationsCap = named ? `${doc.stations.length} stations` : doc.stations[0].name;
  const kind = system.preset ? presetName(system.preset) : 'System';
  return (
    <div className="sysview" {...dropFile}>
      <Housing
        plate={
          <SystemMenu
            rack={rack}
            active={system.id}
            cap={`${system.name ? `${kind} · ${stationsCap}` : 'Station'}${meta.origin === 'url-local' ? ' · local copy' : ''}`}
            onOpen={shell.open}
            onAdd={shell.addSystem}
            manage={editing}
          />
        }
        pageCap={`Page${cycle ? ` · auto ${cycle}s` : ''}`}
        pageVal={`${String(pageNo + offset).padStart(2, '0')} ${current.name.toUpperCase()}`}
        lamp={lamp}
        ext={ext}
        housing={housing}
        clockMeta={snap && snap.speed !== 1 ? `×${snap.speed}` : null}
      />

          {editing ? (
            <Suspense fallback={<main className="deck" />}>
              <Workbench
                key={current.id}
                doc={doc}
                meta={meta}
                pageIndex={pageNo - 1}
                stations={byId}
                device={manager.device}
                named={named}
                first={first[pageNo - 1]}
                edit={edit}
                notice={notice ?? meta.notice}
                onNotice={setNotice}
                store={docStore}
                stdOpen={stdOpen}
                onStdClose={() => setStdOpen(false)}
                onPage={setPage}
                stationsOpen={stationsOpen}
                onStationsToggle={() => {
                  setStationsOpen((o) => !o);
                  setStdOpen(false);
                }}
                cartridge={cartridge}
                onCartridge={setCartridge}
              />
            </Suspense>
          ) : (
            <PageView key={current.id} page={current} stations={byId} device={manager.device} named={named} first={first[pageNo - 1]} />
          )}

          <footer className="ft">
            <div className="keys">
              {shell.overview && (
                <Key k={1} onClick={actions.overview} active={false} className="overview-key">
                  Overview
                </Key>
              )}
              {winStart > 0 && <button className="keymore" onClick={actions.prev} tabIndex={-1} aria-label={`${winStart} more pages`}>◂</button>}
              {pages.slice(winStart, winEnd).map((p, j) => {
                const i = winStart + j;
                return editing && renaming && pageNo === i + 1 ? (
                  <span key={p.id} className="key latch on renaming">
                    <kbd>{i + 1 + offset}</kbd>
                    <Field value={p.name} maxLength={16} autoFocus onCommit={pageOps.rename} onCancel={() => setRenaming(false)} />
                  </span>
                ) : (
                  <Key key={p.id} k={i + 1 + offset} onClick={() => actions.page(i + 1)} active={pageNo === i + 1}>
                    {p.name}
                  </Key>
                );
              })}
              {winEnd < pages.length && <button className="keymore" onClick={actions.next} tabIndex={-1} aria-label={`${pages.length - winEnd} more pages`}>▸</button>}
              {editing ? (
                <>
                  <span className="keysep" />
                  <Key k="+" onClick={pageOps.add} className="page-add">New page</Key>
                  <Key k="◀" onClick={() => pageOps.move(-1)} disabled={pageNo === 1} className="page-left" />
                  <Key k="▶" onClick={() => pageOps.move(1)} disabled={pageNo === pages.length} className="page-right" />
                  <Key k="✎" onClick={() => setRenaming(true)} className="page-rename">Rename</Key>
                  <Key k="✕" onClick={pageOps.remove} disabled={pages.length <= 1} className="page-delete">
                    {confirmDelete ? 'Press again' : 'Delete'}
                  </Key>
                  <Key
                    k="▦"
                    onClick={() => {
                      setStdOpen((o) => !o);
                      setStationsOpen(false);
                    }}
                    active={stdOpen}
                    className="page-std"
                  >
                    Std pages
                  </Key>
                  {system.row?.pages && (
                    <Key k="↺" onClick={() => system.resetPages().catch((e) => setNotice(e.message))} className="page-preset" title="Back to the pages of this system's preset">
                      Preset pages
                    </Key>
                  )}
                </>
              ) : (
                <>
                  <Key k="A" onClick={actions.auto} active={!!cycle}>Auto</Key>
                  <span className="keysep" />
                  <Key k="F" onClick={actions.fullscreen}>Fullscreen</Key>
                  <Key k="T" onClick={actions.test} accent>
                    {onPage.length > 1 && testStation ? `Test · ${testStation.name}` : 'Test alarm'}
                  </Key>
                  <Key k="S" onClick={actions.speed}>{sim ? `Time ×${simSnap?.speed ?? 1}` : 'Time ×1 live'}</Key>
                  <Key k="B" onClick={actions.finish}>Finish</Key>
                </>
              )}
              <span className="keysep" />
              <Key
                k="E"
                className={`service-key${holding ? ' holding' : ''}`}
                active={editing}
                onClick={serviceClick}
                onPointerDown={servicePress}
                onPointerUp={serviceRelease}
                onPointerLeave={serviceRelease}
              >
                {locked ? 'Service · hold' : 'Service'}
              </Key>
            </div>
            <div className="grille" />
            <div className="serial">
              {list.length > 1 ? `${list.length} stations` : `Source ${snap?.kind ?? '–'}`} · {nodes} nodes · SN 0001
            </div>
          </footer>

    </div>
  );
}

// The header: brand, the System plate (selector), the page plate, the lamps
// and the housing's tubes.
function Housing({ plate, pageCap, pageVal, lamp, ext, housing, clockMeta }) {
  return (
    <header className="hd">
      <div className="brand">
        <div className="wordmark">MARS</div>
        <div className="brand-sub">
          <b>Monitor Any Remote System</b>
          <span>Model M-01 · Tape Archive Terminal</span>
        </div>
      </div>
      {plate}
      <div className="plate">
        <span className="cap">{pageCap}</span>
        <span className="plate-val">{pageVal}</span>
      </div>
      <div className="hd-right">
        <div className="lampwrap">
          <i className={`lamp ${lamp}`} />
          <span className="cap">Alarm</span>
        </div>
        {ext !== null && (
          <div className="lampwrap" title="Prometheus alerts without a station label">
            <i className={`lamp ${ext ? 'DEGRADED' : 'NOMINAL'}`} />
            <span className="cap">Ext</span>
          </div>
        )}
        <Module name="System" className="status-mod">
          <Screen inst={housing.status} />
        </Module>
        <Module name="Local time" className="clock-mod" meta={clockMeta}>
          <Screen inst={housing.clock} />
        </Module>
      </div>
    </header>
  );
}

// Whether any system's alerts without a station label are firing; null when
// no system reads from Prometheus.
function useAnyAlerts(systems) {
  const subscribe = useCallback(
    (fn) => {
      const offs = systems.map((s) => s.manager.subscribe(fn));
      return () => offs.forEach((off) => off());
    },
    [systems],
  );
  return useSyncExternalStore(subscribe, () => {
    const all = systems.map((s) => s.manager.device.alerts).filter(Boolean);
    return all.length ? all.some((a) => a.external.length > 0) : null;
  });
}

// The overview on screen (ADR-0011): every system's tile and the housing over
// all of them. It is page 1 (ADR-0012): the keys after it are the pages of the
// system shown last, and a tile opens its system. E manages the systems: the
// System plate renames, moves and removes them, and on a MARS server the
// Add system tile makes new ones (on an empty server it is always there).
function OverviewScreen({ rack, shell, canManage, adding, setAdding }) {
  const systems = useSyncExternalStore(rack.subscribe, rack.getSystems);
  const all = useAllStations(systems);
  const lamp = useWorstState(all);
  const ext = useAnyAlerts(systems);
  const [manage, setManage] = useState(false);
  const lastSystem = systems.find((s) => s.id === shell.last) ?? null;
  const lastPages = usePages(lastSystem);
  const imports = useMemo(() => (rack.server && !systems.length ? localDocuments() : []), [rack.server, systems.length]);
  // the housing's tubes read every system's stations, whichever are there now
  const housing = useMemo(() => {
    const device = { get stations() { return rack.getSystems().flatMap((s) => s.manager.getSnapshot().list); } };
    return { status: HOUSING.status(device), clock: HOUSING.clock(device) };
  }, [rack]);
  const live = useRef(null);
  live.current = { systems, canManage, last: shell.last, pages: lastPages.length, manage };
  const showAdd = rack.server && canManage && (adding || !systems.length);
  // E: the System plate's management and, on a server, the Add system tile, together
  const toggleManage = useCallback(() => {
    if (!live.current.canManage) return;
    const next = !live.current.manage;
    setManage(next);
    setAdding(next);
  }, [setAdding]);

  useEffect(() => {
    const onKey = (e) => {
      if (e.target instanceof HTMLInputElement) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const key = e.key.toLowerCase();
      const { last, pages } = live.current;
      const n = +e.key;
      const fn =
        {
          f: toggleFullscreen,
          b: shell.toggleFinish,
          e: toggleManage,
          escape: () => (setManage(false), setAdding(false)),
          o: () => last && shell.open(last),
          '{': () => shell.step(-1),
          '}': () => shell.step(1),
        }[key] ?? (n >= 2 && n <= 9 && last && n - 1 <= pages ? () => shell.openPage(last, n - 1) : null);
      if (fn) {
        e.preventDefault();
        fn();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [shell, setAdding, toggleManage]);

  const shownPages = lastPages.slice(0, PAGE_KEYS - 1);
  return (
    <div className="sysview">
      <Housing
        plate={<SystemMenu rack={rack} active={OVERVIEW} cap="System · all" onOpen={shell.open} onAdd={() => setAdding(true)} manage={manage} openOnManage />}
        pageCap="Overview"
        pageVal={`01 ${systems.length} ${systems.length === 1 ? 'SYSTEM' : 'SYSTEMS'}`}
        lamp={lamp}
        ext={ext}
        housing={housing}
        clockMeta={null}
      />
      <OverviewView
        systems={systems}
        onOpen={shell.open}
        extra={
          showAdd
            ? (style) => (
                <AddSystem
                  key="add"
                  rack={rack}
                  style={style}
                  imports={imports}
                  onStart={() => setAdding(true)}
                  onAdded={(id) => {
                    setAdding(false);
                    setManage(false);
                    shell.open(id);
                  }}
                  onClose={systems.length ? () => (setAdding(false), setManage(false)) : null}
                />
              )
            : null
        }
      />
      <footer className="ft">
        <div className="keys">
          <Key k={1} active className="overview-key">
            Overview
          </Key>
          {shownPages.map((p, i) => (
            <Key key={p.id} k={i + 2} onClick={() => shell.openPage(lastSystem.id, i + 1)}>
              {p.name}
            </Key>
          ))}
          {lastPages.length > shownPages.length && <span className="keymore">▸</span>}
          <span className="keysep" />
          <Key k="F" onClick={toggleFullscreen}>Fullscreen</Key>
          <Key k="B" onClick={shell.toggleFinish}>Finish</Key>
          <span className="keysep" />
          <Key
            k="E"
            className="service-key"
            active={manage}
            onClick={toggleManage}
            disabled={!canManage}
          >
            {canManage ? 'Systems' : 'Locked'}
          </Key>
        </div>
        <div className="grille" />
        <div className="serial">
          {lastSystem ? `${systemName(lastSystem)} · ` : ''}
          {systems.length} systems · {all.length} stations · SN 0001
        </div>
      </footer>
    </div>
  );
}

// The device: one canvas and WebGL engine for whatever is on screen, the
// finish, and which view that is: one system, or the overview (ADR-0011).
export default function App({ rack, device, view, handle }) {
  const systems = useSyncExternalStore(rack.subscribe, rack.getSystems);
  const canvasRef = useRef(null);
  const [engine, setEngine] = useState(null);
  const [failure, setFailure] = useState(null);
  const [finish, setFinish] = useState(device.finish);
  const [active, setActive] = useState(view);
  // the system the overview's O key goes back to, and whose pages follow it
  const [last, setLast] = useState(() => {
    if (view !== OVERVIEW) return view;
    const stored = localStorage.getItem(ACTIVE_KEY);
    return systems.some((s) => s.id === stored) ? stored : (systems[0]?.id ?? null);
  });
  // the overview's Add system tile, open (from the System plate's New system)
  const [adding, setAdding] = useState(false);
  // ?page= is for the first system shown; after that each system has its own.
  // A page key on the overview opens its system on that page the same way.
  const urlPage = useRef(device.page);
  // a removed system falls back to the first one, or the overview
  const system = active === OVERVIEW ? null : (systems.find((s) => s.id === active) ?? systems[0] ?? null);
  const shown = system?.id ?? OVERVIEW;

  useEffect(() => {
    let e = null;
    try {
      e = createEngine(canvasRef.current, { fps: device.fps, dpr: device.dpr });
      e.warm(SHADERS);
      setEngine(e);
      // debug hook: live screens and GPU objects, read by the smoke test's page-switch check
      window.__mars = Object.assign(window.__mars ?? {}, { stats: e.stats, frames: e.frames });
    } catch (err) {
      setFailure(String(err?.message || err));
    }
    return () => e?.destroy();
  }, []);

  useEffect(() => localStorage.setItem('mars.finish', finish), [finish]);
  // the last system shown is remembered (the overview is always where a display starts)
  useEffect(() => {
    if (system) {
      localStorage.setItem(ACTIVE_KEY, system.id);
      handle.active = system;
      setLast(system.id);
    }
  }, [system, handle]);
  // a system removed (here or on another display) is no longer the last one
  useEffect(() => {
    if (last && !systems.some((s) => s.id === last)) setLast(systems[0]?.id ?? null);
    if (!systems.length) handle.active = null;
  }, [systems, last, handle]);

  const live = useRef(null);
  live.current = { systems, shown };
  const shell = useMemo(
    () => ({
      open: (id) => setActive(id),
      // a system on one of its pages (1-based), from the overview's page keys
      openPage(id, page) {
        urlPage.current = page;
        setActive(id);
      },
      // the overview with its Add system tile open (the System plate's New system)
      addSystem() {
        setAdding(true);
        setActive(OVERVIEW);
      },
      // step through the systems; from the overview, to the first or last
      step(dir) {
        const { systems: list, shown: at } = live.current;
        if (!list.length) return;
        const i = list.findIndex((s) => s.id === at);
        const next = i < 0 ? (dir > 0 ? 0 : list.length - 1) : (i + dir + list.length) % list.length;
        setActive(list[next].id);
      },
      toggleFinish: () => setFinish((f) => (f === 'ivory' ? 'graphite' : 'ivory')),
      startPage(sys) {
        const fromUrl = urlPage.current;
        urlPage.current = null;
        if (fromUrl) return fromUrl;
        return Math.round(+localStorage.getItem(systemKeys(sys.id).pageKey) || 1);
      },
    }),
    [],
  );
  const viewShell = useMemo(() => ({ ...shell, count: systems.length, last, overview: !rack.fixed }), [shell, systems.length, last, rack.fixed]);
  const canManage = !rack.fixed && (!systems.some((s) => s.docStore.getDoc().device.locked) || new URLSearchParams(location.search).get('unlock') === '1');

  return (
    <EngineContext.Provider value={engine}>
      <div className={`room ${finish}`}>
        <div className="device" onDoubleClick={toggleFullscreen}>
          <canvas className="gl" ref={canvasRef} />
          {system ? (
            <SystemView key={system.id} system={system} rack={rack} device={device} shell={viewShell} />
          ) : (
            <OverviewScreen rack={rack} shell={viewShell} canManage={canManage} adding={adding} setAdding={setAdding} />
          )}
          {failure && (
            <div className="failure">
              <b>NO PICTURE</b>
              <span>{failure}</span>
            </div>
          )}
        </div>
      </div>
    </EngineContext.Provider>
  );
}
