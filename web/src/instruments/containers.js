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

// The scroll (when the rows don't fit): hold at the top, glide up, stop for a
// moment whenever a project's header reaches the top, and after the last row
// and an end mark start over. Times in ms, distances in dots.
export const SCROLL = { holdTop: 4000, holdHead: 1800, speed: 10 / 1000 };

// The offset (0 ≤ o < period) at time t, from the dot rows the scroll stops at
// (ascending, starting with 0). With reduced motion it jumps from stop to stop.
export function scrollOffset(t, stops, period, { holdTop, holdHead, speed } = SCROLL, reduced = false) {
  const seg = stops.map((at, i) => {
    const to = stops[i + 1] ?? period;
    return { at, hold: i === 0 ? holdTop : holdHead, move: reduced ? 0 : (to - at) / speed, to };
  });
  const cycle = seg.reduce((s, x) => s + x.hold + x.move, 0);
  if (!(cycle > 0)) return 0;
  let r = ((t % cycle) + cycle) % cycle;
  for (const x of seg) {
    if (r < x.hold) return x.at;
    r -= x.hold;
    if (r < x.move) return x.at + r * speed;
    r -= x.move;
  }
  return 0;
}

// When, within the cycle, the hold at stops[i] begins: the auto scroll resumes
// there after the wheel let go, so it carries on from where the reader left it.
export function stopTime(i, stops, period, { holdTop, holdHead, speed } = SCROLL, reduced = false) {
  let t = 0;
  for (let k = 0; k < i && k < stops.length; k++) {
    t += k === 0 ? holdTop : holdHead;
    t += reduced ? 0 : ((stops[k + 1] ?? period) - stops[k]) / speed;
  }
  return t;
}

// The wheel takes over from the auto scroll, and hands back after this long idle.
export const WHEEL_IDLE_MS = 20000;

const MAX_FIT = 18; // lines kept readable; more than this scroll
const reducedMotion = () => globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;

export function createContainers(station, options = {}) {
  const { store } = station;
  const group = options.group !== 'flat';
  let cachedFor, lines = [], stops = [0];
  // wheel: lines waiting to be applied, the manual offset (null: auto), when the wheel
  // last moved, the auto scroll's time base, and the offset on screen (eased)
  let queued = 0, target = null, wheelAt = -Infinity, shift = 0, shown = null;
  const linesOf = (list) => {
    if (list !== cachedFor) {
      cachedFor = list;
      lines = list?.length ? containerLines(list, group) : [];
      stops = [0, ...lines.flatMap((ln, i) => (ln.head && i > 0 ? [i * 8] : []))];
    }
    return lines;
  };

  function drawLine(api, y, ln) {
    if (ln.head) {
      const w = worst(ln.list);
      const ok = ln.list.filter((c) => c.level === C_OK).length;
      api.text(4, y, ln.head.toUpperCase().slice(0, 28), COLOR[w]);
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
  }

  const HEADER = [['', 4], ['CONTAINER', 4], ['UP', 4], ['RST', 4], ['CPU', 4], ['MEM', 4], ['V', 4]];

  const inst = createDotMatrix({
    // readable text: fit the width, and the height only up to MAX_FIT lines
    layout: (w, h) => {
      const n = Math.max(8, Math.min(MAX_FIT, linesOf(store.containers).length + 1));
      return clamp(Math.min(h / (n * 8 + 5), w / (WIDTH * 6 + 10)), 1.6, 4);
    },
    draw(api, f) {
      const list = store.containers;
      const mid = Math.floor((api.h - 7) / 2);
      if (list == null) return api.text(4, mid, 'WAITING FOR DOCKER DATA', 4);
      if (!list.length) return api.text(4, mid, 'NO CONTAINERS REPORTED', 4);
      const all = linesOf(list);
      const content = all.length * 8;
      if ((all.length + 1) * 8 - 1 <= api.h - 2) {
        // everything fits: centred, still
        const y0 = Math.max(0, Math.floor((api.h - ((all.length + 1) * 8 - 1)) / 2));
        row(api, y0, HEADER);
        all.forEach((ln, i) => drawLine(api, y0 + (i + 1) * 8, ln));
        queued = 0;
        target = shown = null;
        return;
      }
      const top = 3; // clear of the bezel's inner shadow
      row(api, top, HEADER);
      const bodyTop = top + 8;
      const view = api.h - bodyTop;
      const period = content + 8; // one line for the end mark
      const reduced = reducedMotion();
      const maxO = Math.max(0, period - view); // the end mark at the bottom
      if (queued) {
        const from = target ?? shown ?? scrollOffset(f.now - shift, stops, period, SCROLL, reduced);
        target = clamp(Math.min(from, maxO) + queued * 8, 0, maxO);
        queued = 0;
      }
      if (target != null && f.now - wheelAt > WHEEL_IDLE_MS) {
        // hand back: the auto scroll goes on from the project the reader stopped in
        let i = 0;
        while (i + 1 < stops.length && stops[i + 1] <= target + 4) i++;
        shift = f.now - stopTime(i, stops, period, SCROLL, reduced);
        target = null;
      }
      const goal = target ?? scrollOffset(f.now - shift, stops, period, SCROLL, reduced);
      if (shown == null || reduced || Math.abs(goal - shown) > period / 2) shown = goal; // a wrap of the loop is seamless
      else shown += (goal - shown) * Math.min(1, (f.dt ?? 1 / 60) * 10);
      const o = Math.round(shown);
      api.clip(bodyTop, api.h);
      for (const k of [0, 1]) {
        const base = bodyTop - o + k * period;
        all.forEach((ln, i) => {
          const y = base + i * 8;
          if (y + 7 >= bodyTop && y < api.h) drawLine(api, y, ln);
        });
        // end mark: a dim dotted rule between the last row and the first
        const e = base + content + 3;
        if (e >= bodyTop && e < api.h) for (let x = 4; x < 4 + WIDTH * 6 - 6; x += 3) api.dot(x, e, 4);
      }
      api.clip();
      // scroll bar on the right edge: track and thumb
      const x = api.w - 2;
      const thumb = Math.max(3, Math.round((view * view) / period));
      const at = bodyTop + Math.round((o / period) * view);
      for (let y = bodyTop; y < api.h; y += 2) api.dot(x, y, 6);
      for (let y = at; y < at + thumb; y++) api.dot(x, bodyTop + ((y - bodyTop) % view), target != null ? 1 : 4); // lit while the wheel holds it
    },
  });
  // the mouse wheel (ui/device.jsx Screen): lines, + = down
  inst.scroll = (n, now = performance.now()) => {
    queued += n;
    wheelAt = now;
  };
  return inst;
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
