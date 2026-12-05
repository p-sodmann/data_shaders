import { createDotMatrix } from './dotmatrix.js';
import { containerCounts, C_OK, C_WARN, C_CRIT } from '../data/containers.js';

// CONTAINERS (ADR-0013): a Linux host's Docker containers as a dot-matrix
// table, grouped by Compose project. A project's header line carries its worst
// state; a container's line: lamp, name, uptime (or why it isn't running),
// restarts, CPU, memory, version mark (✓ current, L pulled but not recreated,
// R newer in the registry, blank unknown).

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const COLS = [0, 2, 21, 30, 34, 40, 46];
const WIDTH = 47; // characters
const NAME = 18;
const COLOR = [1, 2, 3, 4]; // by level: ok, warn, crit, off

export function uptime(sec) {
  if (sec == null) return '';
  if (sec < 60) return `${Math.floor(sec)}S`;
  if (sec < 3600) return `${Math.floor(sec / 60)}M`;
  if (sec < 86400) return `${Math.floor(sec / 3600)}H`;
  return `${Math.floor(sec / 86400)}D`;
}

export function bytes(b) {
  if (b == null) return '';
  const mb = b / 2 ** 20;
  if (mb < 1000) return `${Math.round(mb)}M`;
  return `${(mb / 1024).toFixed(mb < 10240 ? 1 : 0)}G`;
}

// what the uptime column says for a container
function life(c) {
  if (c.state === 'running') {
    if (c.health === 'unhealthy') return 'UNHEALTH';
    if (c.health === 'starting') return 'START';
    return uptime(c.uptime);
  }
  if (c.state === 'exited') return `EXIT ${c.exitCode ?? 0}`;
  return { restarting: 'RESTART', created: 'CREATED' }[c.state] ?? String(c.state).toUpperCase().slice(0, 8);
}

const MARK = { ok: ['✓', 4], local: ['L', 2], registry: ['R', 2] };

// the name without its project's prefix ("paperless-webserver-1" → "webserver-1")
function shortName(c, grouped) {
  const p = `${c.project}-`;
  const n = grouped && c.project && c.name.startsWith(p) ? c.name.slice(p.length) : c.name;
  const host = c.instance && c.multi ? `@${c.instance.split(/[.:]/)[0]}` : '';
  return (n + host).toUpperCase().slice(0, NAME);
}

// The table's lines: { head: project, list } or { c: container }, in order.
export function containerLines(list, group = true) {
  const multi = new Set(list.map((c) => c.instance)).size > 1;
  const rows = list.map((c) => ({ ...c, multi }));
  if (!group) return rows.map((c) => ({ c }));
  const by = new Map();
  for (const c of rows) {
    const k = c.project || '';
    if (!by.has(k)) by.set(k, []);
    by.get(k).push(c);
  }
  // standalone containers last
  const keys = [...by.keys()].sort((a, b) => (!a) - (!b) || a.localeCompare(b));
  return keys.flatMap((k) => [{ head: k || 'STANDALONE', list: by.get(k) }, ...by.get(k).map((c) => ({ c }))]);
}

export const worst = (list) => {
  const l = list.map((c) => c.level);
  return l.includes(C_CRIT) ? C_CRIT : l.includes(C_WARN) ? C_WARN : l.some((v) => v === C_OK) ? C_OK : 3;
};

export function createContainers(station, options = {}) {
  const { store } = station;
  const group = options.group !== 'flat';
  let laidOut, lineCount = 8;
  return createDotMatrix({
    layout: (w, h) => {
      // the exact line count, so the table always fits (layout runs every frame)
      const list = store.containers;
      if (list !== laidOut) {
        laidOut = list;
        lineCount = list?.length ? containerLines(list, group).length + 1 : 8;
      }
      return clamp(Math.min(h / (Math.max(8, lineCount) * 8 + 5), w / (WIDTH * 6 + 10)), 1.2, 4);
    },
    draw(api) {
      const list = store.containers;
      const mid = Math.floor((api.h - 7) / 2);
      if (list == null) return api.text(4, mid, 'WAITING FOR DOCKER DATA', 4);
      if (!list.length) return api.text(4, mid, 'NO CONTAINERS REPORTED', 4);
      const lines = containerLines(list, group);
      const room = Math.max(2, Math.floor((api.h - 3) / 8));
      const fit = Math.min(lines.length + 1, room);
      const y0 = Math.max(0, Math.floor((api.h - (fit * 8 - 1)) / 2));
      const n = containerCounts(list);
      row(api, y0, [['', 4], ['CONTAINER', 4], ['UP', 4], ['RST', 4], ['CPU', 4], ['MEM', 4], ['V', 4]]);
      const shown = lines.length + 1 > room ? lines.slice(0, room - 2) : lines;
      shown.forEach((ln, i) => {
        const y = y0 + (i + 1) * 8;
        if (ln.head) {
          const w = worst(ln.list);
          const ok = ln.list.filter((c) => c.level === C_OK).length;
          api.text(4, y, `${ln.head.toUpperCase().slice(0, 28)}`, COLOR[w]);
          const tally = `${ok}/${ln.list.length}`;
          api.text(4 + WIDTH * 6 - 6 - api.measure(tally), y, tally, w === C_OK ? 4 : COLOR[w]);
          return;
        }
        const c = ln.c;
        const col = COLOR[c.level];
        const running = c.state === 'running';
        const memHot = c.memoryLimit ? c.memory / c.memoryLimit : 0;
        const [mark, markCol] = MARK[c.version] ?? ['', 4];
        row(api, y, [
          ['█', col],
          [shortName(c, group), c.level === C_OK ? 1 : col],
          [life(c), running && c.level !== C_WARN ? 4 : col],
          [c.restarts ? Math.min(999, c.restarts) : '0', c.restarts ? 2 : 4],
          [running && c.cpu != null ? `${Math.round(c.cpu * 100)}%` : '', c.cpu >= 0.9 ? 2 : 1],
          [running ? (c.memory == null ? '--' : bytes(c.memory)) : '', c.memory == null ? 4 : memHot >= 0.9 ? 3 : memHot >= 0.75 ? 2 : 1],
          [mark, markCol],
        ]);
      });
      if (shown.length < lines.length) {
        const more = lines.length - shown.length;
        api.text(4, y0 + (shown.length + 1) * 8, `+${more} MORE · ${n.ok}/${n.total} OK`, 4);
      }
    },
  });
}

function row(api, y, cells) {
  cells.forEach(([text, color], i) => {
    if (text !== '' && text != null) api.text(4 + COLS[i] * 6, y, String(text), color);
  });
}

// header caption: "5/6 OK" or "NO DATA"
export function containerMeta(snapList) {
  if (snapList == null) return 'Docker · no data';
  const n = containerCounts(snapList);
  return n.total ? `Docker · ${n.ok}/${n.total} ok` : 'Docker · none';
}
