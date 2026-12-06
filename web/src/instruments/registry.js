import { createTape, FRAG as tapeFrag } from './tape.js';
import { FRAG as dotmatrixFrag } from './dotmatrix.js';
import { createMeter, FRAG as meterFrag } from './meter.js';
import { createMatrix, FRAG as matrixFrag } from './matrix.js';
import { createReadout, createLog, createClock, createStatus, createRules, createTrace, createContacts, createOrigins, createRhythms, createLogbook } from './panels.js';
import { createOrbit } from './orbit.js';
import { createFleet } from './fleet.js';
import { createSlices } from './slices.js';
import { createPipeline } from './pipeline.js';
import { createRadar } from './radar.js';
import { createGroundTrack } from './groundtrack.js';
import { createSpectrum } from './spectrum.js';
import { createWaterfall, FRAG as waterfallFrag } from './waterfall.js';
import { createXYScope } from './xyscope.js';
import { createCorrelator } from './correlator.js';
import { createWeekDial, FRAG as weekdialFrag } from './weekdial.js';
import { createHeatmap, FRAG as heatmapFrag } from './heatmap.js';
import { createBudget, createBurnRate } from './budget.js';
import { createStationBoard, FRAG as boardFrag } from './board.js';
import { createStationRadar } from './stationradar.js';
import { createStationStrands } from './strands.js';
import { createContainers, containerMeta } from './containers.js';
import { stationCount } from './stations.js';
import { TapeOverlay } from './overlays/tape.jsx';
import { WaterfallOverlay } from './overlays/waterfall.jsx';
import { DialOverlay } from './overlays/dial.jsx';
import { HeatOverlay } from './overlays/heat.jsx';

// Every instrument a page can mount, by panel type. An entry says how to
// build the instrument from a station and what the module around it looks like:
//
//   name      module header text, or (options) => text
//   meta      header text on the right, or ({ station, snap, options }) => text;
//             snap is the station's store snapshot, so live captions follow the data
//   reads     one line on the module bay's faceplate: what the instrument reads as
//   scope     'station' (built from one station) | 'device' (cross-station, step 10)
//             | 'either' (one station, or every station when the panel is bound to '*')
//   create    (station, options) => instrument (see gl/engine.js for the interface);
//             device and '*' panels get the device instead: { stations } (read-only, live).
//             A device instrument is built once and reads `device.stations` and each
//             station's `store` every frame, so stations that come, go, rebuild or
//             retune need no rebuild (instruments/stations.js)
//   overlay   optional React component rendered inside the glass, gets { inst, station, snap, options }
//   needs     station tables the instrument reads; step 07 uses it for discovered stations.
//             'signal' (the page 4 analyser) is held only while such a panel is mounted
//   minW/minH, defaultSize [w, h], aspect   grid cells, enforced by the editor (step 08)
//   options   option schema { key: { type, default, label, ... } }, rendered by the
//             service panel's settings plate. Types: 'enum' (values), 'number' (min, max,
//             step), 'boolean', 'string' (max)

// The three readouts are one instrument with different presets. Scales come
// from the station's thresholds, so they are resolved at build time.
const READOUTS = {
  latency: {
    name: 'Latency',
    meta: 'P50 · ms',
    // two decimals below 1 ms, so a sub-millisecond service or a host's run-queue wait isn't 0.0
    preset: (t) => ({ value: (s) => s.disp?.lat, format: (v) => v.toFixed(v < 1 ? 2 : 1), max: t.max, warn: t.warn, crit: t.crit }),
  },
  throughput: {
    name: 'Throughput',
    meta: 'req / s',
    preset: (t) => ({ value: (s) => s.disp?.tp, format: (v) => String(Math.round(v)), max: t.tpMax }),
  },
  errors: {
    name: 'Errors',
    meta: '% of req',
    preset: (t) => ({ value: (s) => s.disp?.err, format: (v) => (v * 100).toFixed(2), max: t.errMax, warn: t.errWarn, crit: t.errCrit }),
  },
};
const readoutOf = (o) => {
  const r = READOUTS[o.signal];
  if (!r) throw new Error(`unknown readout signal "${o.signal}"`);
  return r;
};

const nodeMeta = ({ snap }) => {
  const c = snap.counts;
  return [`${c.ok} OK`, c.warn && `${c.warn} WARN`, c.crit && `${c.crit} CRIT`, c.off && `${c.off} OFF`].filter(Boolean).join(' · ');
};
const contactMeta = ({ station }) => {
  const closing = station.store.endpoints.filter((ep) => ep.live && ep.state).length;
  return closing ? `${closing} inside 75 %` : 'All clear of limits';
};

// Fields every entry shares unless it says otherwise.
const BASE = { reads: '', scope: 'station', overlay: null, needs: [], minW: 2, minH: 2, aspect: null, options: {} };
const entry = (e) => Object.freeze({ ...BASE, ...e });

export const REGISTRY = Object.freeze({
  // page 1: tape
  tape: entry({
    name: 'Tape archive',
    reads: 'Latency as a 4 h ridgeline tape, one row per 10 min',
    meta: 'P50 latency · 10 min per row · 4 h',
    create: createTape,
    overlay: TapeOverlay,
    minW: 5, minH: 3, defaultSize: [8, 6],
    options: { limits: { type: 'boolean', default: true, label: 'Limit lines' } },
  }),
  meter: entry({ name: 'Load', reads: 'Cluster saturation on a needle meter', meta: 'Cluster saturation %', create: createMeter, minW: 3, defaultSize: [4, 3] }),
  matrix: entry({ name: 'Nodes', reads: 'One lamp per node, lit by its state', meta: nodeMeta, create: createMatrix, minW: 3, defaultSize: [4, 3] }),
  readout: entry({
    name: (o) => readoutOf(o).name,
    reads: 'One number in big digits: latency, throughput or errors',
    meta: ({ options }) => readoutOf(options).meta,
    create: (st, o) => createReadout(st, { ...readoutOf(o).preset(st.profile.thresh), chars: 5 }),
    defaultSize: [2, 2],
    options: { signal: { type: 'enum', values: Object.keys(READOUTS), default: 'latency', label: 'Signal' } },
  }),
  log: entry({
    name: (o) => (o.only === 'containers' ? 'Container log' : 'Event log'),
    reads: 'Events typed out as they happen',
    meta: ({ station, options }) =>
      options?.only === 'containers' ? 'Docker · updates, restarts, exits · 24 h' : station.stations ? 'Teletype · all stations' : 'Teletype',
    scope: 'either',
    create: createLog,
    minW: 3, defaultSize: [6, 2],
    // containers: only what happened to a Linux host's Docker containers (ADR-0013)
    options: { only: { type: 'enum', values: ['all', 'containers'], default: 'all', label: 'Show' } },
  }),

  // page 2: orbit
  orbit: entry({ name: 'Orbit', reads: 'Services circling, calls drawn as they fly', meta: 'Service topology · live calls', create: createOrbit, minW: 4, minH: 3, defaultSize: [7, 6] }),
  fleet: entry({ name: 'Fleet', reads: 'Per-node latency traces, last 3 min', meta: 'Per-node latency · 3 min', create: createFleet, minW: 3, defaultSize: [5, 3] }),
  pipeline: entry({ name: 'Pipeline', reads: 'Time spent in each request stage', meta: 'Request stages · ms', create: createPipeline, needs: ['stages'], minW: 3, defaultSize: [5, 2] }),
  slices: entry({ name: 'Slices', reads: 'Latency shape of the fleet, as stacked slices', meta: 'Fleet fingerprint · 10 min', create: createSlices, minW: 3, defaultSize: [5, 3] }),
  rules: entry({ name: 'Caution & warning', reads: 'Caution and warning rules, lit when they trip', meta: 'Rules', create: createRules, minW: 3, defaultSize: [4, 2] }),
  trace: entry({ name: 'Trace', reads: 'Sampled requests broken into stages', meta: 'Sampled requests', create: createTrace, needs: ['stages'], minW: 3, defaultSize: [3, 2] }),

  // page 3: sweep
  radar: entry({ name: 'Proximity', reads: 'Endpoints closing on their SLO, as range', meta: 'Endpoints · range = headroom to SLO', create: createRadar, needs: ['endpoints'], minW: 3, minH: 3, defaultSize: [5, 6] }),
  ground: entry({ name: 'Ground track', reads: 'Where traffic comes from, on a world map', meta: 'Traffic origins · centre of traffic, 4 h', create: createGroundTrack, needs: ['regions'], minW: 4, minH: 3, defaultSize: [7, 6] }),
  contacts: entry({ name: 'Contacts', reads: 'Endpoints nearest their limits, as a list', meta: contactMeta, create: createContacts, needs: ['endpoints'], minW: 4, defaultSize: [6, 2] }),
  containers: entry({
    name: 'Containers',
    reads: "A Linux host's Docker containers: state, version, CPU, memory",
    meta: ({ station }) => containerMeta(station.store.containers),
    create: createContainers,
    minW: 4,
    minH: 3,
    defaultSize: [8, 8],
    options: { group: { type: 'enum', values: ['project', 'flat'], default: 'project', label: 'Group' } },
  }),
  origins: entry({ name: 'Origins', reads: 'Client regions with RTT and error rate', meta: 'Client regions · RTT ms · err %', create: createOrigins, needs: ['regions'], minW: 4, defaultSize: [6, 2] }),

  // page 4: signal
  spectrum: entry({ name: 'Spectrum', reads: 'Periodic patterns in latency', meta: 'P50 latency · 4 h reference · 10 min live', create: createSpectrum, needs: ['signal'], minW: 4, defaultSize: [7, 3] }),
  waterfall: entry({
    name: 'Waterfall',
    reads: 'The spectrum scrolling over 30 min',
    meta: 'Spectrogram · 30 min window · 1 row per 30 s',
    create: createWaterfall,
    overlay: WaterfallOverlay,
    needs: ['signal'],
    minW: 4, defaultSize: [7, 3],
  }),
  xy: entry({ name: 'X‑Y scope', reads: 'Latency against load: the operating curve', meta: 'Latency vs load · operating curve', create: createXYScope, needs: ['signal'], minW: 3, minH: 3, defaultSize: [5, 6] }),
  correlator: entry({ name: 'Correlator', reads: 'Which signals move together, now vs 4 h', meta: 'Signal pairs · 10 min vs 4 h', create: createCorrelator, needs: ['signal'], minW: 4, defaultSize: [6, 2] }),
  rhythms: entry({ name: 'Rhythms', reads: 'Scheduled jobs found by epoch folding', meta: 'Scheduled behaviour · epoch folding', create: createRhythms, needs: ['signal'], minW: 4, defaultSize: [6, 2] }),

  // page 5: almanac
  dial: entry({
    name: 'Week dial',
    reads: 'Seven days of latency around a 24 h clock',
    meta: 'P50 · 7 days on a 24 h clock',
    create: createWeekDial,
    overlay: DialOverlay,
    needs: ['almanac'],
    minW: 3, minH: 3, defaultSize: [4, 6],
  }),
  heatmap: entry({
    name: 'Habits',
    reads: 'Typical latency by weekday and hour',
    meta: 'Typical P50 by weekday and hour · 30 d · ■ incident share',
    create: createHeatmap,
    overlay: HeatOverlay,
    needs: ['almanac'],
    minW: 5, minH: 3, defaultSize: [8, 6],
  }),
  budget: entry({
    name: 'Error budget',
    reads: 'Error budget left in the SLO window',
    meta: ({ station }) => `Availability SLO · rolling ${station.profile.slo.days} d`,
    create: createBudget,
    needs: ['almanac'],
    defaultSize: [3, 2],
  }),
  burn: entry({ name: 'Burn rate', reads: 'How fast the budget burns, 24 h', meta: '× sustainable · 24 h · multi-window alerts', create: createBurnRate, needs: ['almanac'], minW: 3, defaultSize: [5, 2] }),
  logbook: entry({ name: 'Logbook', reads: 'Incidents of the last 30 days', meta: 'Incidents · 30 d', create: createLogbook, needs: ['almanac'], minW: 3, defaultSize: [4, 2] }),

  // cross-station (step 10): every station at once, on the device
  stationBoard: entry({
    name: 'Station board',
    reads: 'One lamp per station: fill is saturation, colour is state',
    meta: (a) => `${stationCount(a)} · fill = saturation`,
    scope: 'device',
    create: createStationBoard,
    minW: 3, defaultSize: [7, 4],
    options: { numerals: { type: 'boolean', default: true, label: 'P50 and RPS' } },
  }),
  stationRadar: entry({
    name: 'Station radar',
    reads: 'Stations closing on their crit limits, as range',
    meta: (a) => `${stationCount(a)} · range = headroom to crit`,
    scope: 'device',
    create: createStationRadar,
    minW: 3, minH: 3, defaultSize: [5, 6],
  }),
  stationStrands: entry({
    name: 'Station strands',
    reads: "Every station's P50 as a share of its crit, 3 min",
    meta: (a) => `${stationCount(a)} · P50 / crit · 3 min`,
    scope: 'device',
    create: createStationStrands,
    minW: 4, defaultSize: [7, 4],
  }),
  // the event log bound to '*' (step 06), offered with the cross-station group
  stationLog: entry({
    name: 'Station log',
    reads: "Every station's events on one teletype",
    meta: 'Teletype · all stations',
    scope: 'device',
    create: createLog,
    minW: 3, defaultSize: [5, 2],
  }),
});

// Instruments built into the housing (header), not mountable as panels.
export const HOUSING = Object.freeze({ status: createStatus, clock: createClock });

// Panel options with the schema's defaults filled in.
export function resolveOptions(def, options = {}) {
  const out = {};
  for (const [k, spec] of Object.entries(def.options)) out[k] = spec.default;
  return { ...out, ...options };
}

export const panelName = (def, options) => (typeof def.name === 'function' ? def.name(options) : def.name);
export const panelMeta = (def, args) => (typeof def.meta === 'function' ? def.meta(args) : def.meta);

// Every instrument fragment shader, compiled at boot (engine.warm) so that no
// page switch waits on the shader compiler.
export const SHADERS = [tapeFrag, meterFrag, matrixFrag, waterfallFrag, weekdialFrag, heatmapFrag, boardFrag, dotmatrixFrag];
