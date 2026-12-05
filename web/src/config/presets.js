import linuxFleet from '../../public/examples/linux-fleet.json';

// The five standard pages, as a generator so a document can have them for
// any station ("the 5 standard pages for station X"). The built-in default
// document binds them to the station `main`.
// Positions are on the 12 × 8 deck grid (ADR-0005). Rows 0–5 are the old
// deck and rows 6–7 the old bank below it, which keeps their 72 : 28 split
// (the old split was about 71 : 29 at 1920 × 1080).
//
// Panel order is module-number order: numbers are assigned in panel order
// across pages, and the narrow-screen layout stacks panels in this order.

// `prefix` goes in front of every page id, so the standard pages of two
// stations can sit in one document (page ids are unique per document).
export function standardPages(station, prefix = '') {
  const panel = (id, type, x, y, w, h, options = {}) => ({ id, type, station, x, y, w, h, options });
  return PAGES(panel).map((p) => ({ ...p, id: prefix + p.id }));
}

const PAGES = (panel) => [
  {
    id: 'tape',
    name: 'Tape',
    panels: [
      panel('tape', 'tape', 0, 0, 8, 6),
      panel('load', 'meter', 8, 0, 4, 3),
      panel('nodes', 'matrix', 8, 3, 4, 3),
      panel('latency', 'readout', 0, 6, 2, 2, { signal: 'latency' }),
      panel('throughput', 'readout', 2, 6, 2, 2, { signal: 'throughput' }),
      panel('errors', 'readout', 4, 6, 2, 2, { signal: 'errors' }),
      panel('log', 'log', 6, 6, 6, 2),
    ],
  },
  {
    id: 'orbit',
    name: 'Orbit',
    panels: [
      panel('orbit', 'orbit', 0, 0, 7, 6),
      panel('fleet', 'fleet', 7, 0, 5, 3),
      panel('pipeline', 'pipeline', 0, 6, 5, 2),
      panel('slices', 'slices', 7, 3, 5, 3),
      panel('rules', 'rules', 5, 6, 4, 2),
      panel('trace', 'trace', 9, 6, 3, 2),
    ],
  },
  {
    id: 'sweep',
    name: 'Sweep',
    panels: [
      panel('radar', 'radar', 0, 0, 5, 6),
      panel('ground', 'ground', 5, 0, 7, 6),
      panel('contacts', 'contacts', 0, 6, 6, 2),
      panel('origins', 'origins', 6, 6, 6, 2),
    ],
  },
  {
    id: 'signal',
    name: 'Signal',
    panels: [
      panel('spectrum', 'spectrum', 0, 0, 7, 3),
      panel('waterfall', 'waterfall', 0, 3, 7, 3),
      panel('xy', 'xy', 7, 0, 5, 6),
      panel('correlator', 'correlator', 0, 6, 6, 2),
      panel('rhythms', 'rhythms', 6, 6, 6, 2),
    ],
  },
  {
    id: 'almanac',
    name: 'Almanac',
    panels: [
      panel('dial', 'dial', 0, 0, 4, 6),
      panel('heatmap', 'heatmap', 4, 0, 8, 6),
      panel('budget', 'budget', 0, 6, 3, 2),
      panel('burn', 'burn', 3, 6, 5, 2),
      panel('logbook', 'logbook', 8, 6, 4, 2),
    ],
  },
];

export const DEFAULT_PAGES = standardPages('main');

// ---------------------------------------------------------------------------
// Presets (ADR-0012): what a system on a MARS server is. A system row names a
// preset; the display generates the system's document from it, so a better
// preset in a later release reaches every system that uses it. A row's own
// `stations` and `pages` replace the preset's when set (a station retuned on
// the stations plate, a page edited on the service panel); `settings` holds
// the rest of the document (device, prometheus).
//
// feed: how the system's data arrives, which decides what adding one makes:
//   'push'  a push key whose station is the system id (mars-agent, mars-probe)
//   'sim'   a simulated station, nothing to set up
//   custom  whatever its stored document says (imported layouts)

// The Raspberry Pi / Linux host pages are the Linux fleet example's, so the
// example and the preset can't drift apart.
const rebind = (pages, from, to) =>
  pages.map((p) => ({ ...p, panels: p.panels.map((q) => (q.station === from ? { ...q, station: to } : q)) }));

// a station's display name from the system's: upper case, at most 24 characters
export const stationName = (name) => String(name).trim().toUpperCase().slice(0, 24) || 'STATION';

const HOST_TEMPLATE = linuxFleet.stations[0];
const hostStation = (sys) => ({
  id: sys.id,
  name: stationName(sys.name),
  source: { kind: 'prometheus', station: sys.id },
  thresh: HOST_TEMPLATE.thresh,
  slo: HOST_TEMPLATE.slo,
});
const hostPages = (sys) => rebind(linuxFleet.pages, HOST_TEMPLATE.id, sys.id);

export const PRESETS = {
  'linux-host': {
    id: 'linux-host',
    name: 'Linux host',
    description: 'One computer running mars-agent: a Raspberry Pi, a server, a NAS',
    feed: 'push',
    stations: (sys) => [hostStation(sys)],
    pages: hostPages,
  },
  fleet: {
    id: 'fleet',
    name: 'Fleet',
    description: 'Several hosts pushing with one key: one station, a node per host',
    feed: 'push',
    stations: (sys) => [hostStation(sys)],
    pages: hostPages,
  },
  service: {
    id: 'service',
    name: 'Service',
    description: 'A service instrumented with mars-probe: latency, throughput, errors, routes',
    feed: 'push',
    stations: (sys) => [{ id: sys.id, name: stationName(sys.name), source: { kind: 'prometheus', station: sys.id } }],
    pages: (sys) => standardPages(sys.id),
  },
  demo: {
    id: 'demo',
    name: 'Demo',
    description: 'A simulated station on the five standard pages, nothing to set up',
    feed: 'sim',
    stations: (sys) => [{ id: sys.id, name: stationName(sys.name), source: { kind: 'sim', hosts: 32 } }],
    pages: (sys) => standardPages(sys.id),
  },
};

// the presets offered when adding a system, in this order
export const PRESET_LIST = ['linux-host', 'fleet', 'service', 'demo'].map((id) => PRESETS[id]);

export const CUSTOM = 'custom';
export const presetName = (id) => PRESETS[id]?.name ?? (id === CUSTOM ? 'Custom' : id);

// A system row → its config document (not yet validated: the store prepares
// it). A preset this build doesn't know, or `custom`, uses the row's own
// stations and pages.
export function cartridgeOf(row) {
  const preset = PRESETS[row.preset];
  const { version = 1, ...settings } = row.settings ?? {};
  return {
    ...settings,
    version,
    stations: row.stations?.length || !preset ? row.stations ?? [] : preset.stations(row),
    pages: row.pages ?? (preset ? preset.pages(row) : []),
  };
}

// The inverse: what a row stores for this document. Stations and pages equal
// to the preset's are stored as "the preset's" ([] and null), so the system
// keeps following its preset. `prepare` normalises both sides (defaults
// filled in), so an untouched document always compares equal.
export function overridesOf(doc, row, prepare) {
  const preset = PRESETS[row.preset];
  const { stations, pages, version, ...settings } = doc;
  const base = preset ? prepare(cartridgeOf({ ...row, stations: [], pages: null, settings: {} })) : null;
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  return {
    settings: { ...settings, version },
    stations: base && same(stations, base.stations) ? [] : stations,
    pages: base && same(pages, base.pages) ? null : pages,
  };
}
