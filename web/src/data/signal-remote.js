import { SHORT, SPAN, createSignal } from './signal.js';

// The page-4 analyser in a Web Worker, so opening the Signal page never
// stalls the render loop (a cold start is ~0.6 s of CPU on a Raspberry Pi 5).
//
// The client looks like createSignal(): instruments call update(wall) every
// frame and read spec, fall, curve and corr. update() only ships the store's
// new seconds to the worker when it is idle; the worker runs the analyser on
// its copy and posts back what changed. Until the first answer the client
// shows createSignal()'s empty state ("ANALYSING").
//
// Without Worker (tests, an old browser) or when the worker fails, the client
// is the analyser itself and runs on the main thread, as before.

// seconds re-sent behind the last shipped one, in case a late sample landed
const OVERLAP = 60;
// at most this often (wall ms) does the client ship new data
const EVERY_MS = 200;

function spawnWorker() {
  if (typeof Worker === 'undefined') return null;
  return new Worker(new URL('./signal.worker.js', import.meta.url), { type: 'module' });
}

export function createSignalClient(store, profile, { spawn = spawnWorker } = {}) {
  const local = createSignal(store, profile);
  let worker = null;
  try {
    worker = spawn();
  } catch {
    worker = null;
  }
  if (!worker) return local;

  let failed = false, busy = false, lastPost = -Infinity, sentT = null, sentHV = null;
  const fail = () => {
    failed = true;
    worker.terminate();
  };
  worker.onerror = (e) => {
    e?.preventDefault?.();
    fail();
  };
  worker.onmessageerror = fail;
  worker.onmessage = ({ data: r }) => {
    if (failed) return;
    if (r.spec) Object.assign(local.spec, r.spec);
    if (r.fall) Object.assign(local.fall, r.fall);
    if (r.curve) Object.assign(local.curve, r.curve);
    if (r.corr) Object.assign(local.corr, r.corr);
    if (r.done) busy = false;
  };
  worker.postMessage({ type: 'init', signals: store.signals, thresh: profile.thresh });

  return {
    get spec() {
      return local.spec;
    },
    get fall() {
      return local.fall;
    },
    get curve() {
      return local.curve;
    },
    get corr() {
      return local.corr;
    },
    longP: local.longP,
    shortP: local.shortP,
    // called by every page-4 instrument each frame; cheap unless data is due
    update(wall) {
      if (failed) return local.update(wall);
      const now = store.latest?.t;
      if (now == null || busy) return;
      const hv = store.historyVersion ?? 0;
      const full = hv !== sentHV || sentT == null || now - sentT > SPAN;
      if (!full && (now === sentT || wall - lastPost < EVERY_MS)) return;
      const t0 = full ? now - SPAN + 1 : Math.max(now - SPAN + 1, sentT - OVERLAP);
      const n = now - t0 + 1;
      const data = store.signals.map((_, k) => Float64Array.from(store.window(k, t0, n, 1)));
      worker.postMessage({ type: 'data', full, t0, now, historyVersion: hv, wall, data }, data.map((d) => d.buffer));
      busy = true;
      lastPost = wall;
      sentT = now;
      sentHV = hv;
    },
    dispose() {
      failed = true;
      worker.terminate();
    },
  };
}

// The worker's side: a copy of the store's last SPAN seconds, and the
// analyser on it. Returns the message handler; `post` sends to the client.
export function createSignalHost(post) {
  let mirror = null, signal = null;
  // what the client has, so unchanged parts are not copied again
  let sent = {};

  function init({ signals, thresh }) {
    const vals = signals.map(() => new Float64Array(SPAN).fill(NaN));
    const ts = new Float64Array(SPAN).fill(NaN);
    mirror = {
      signals,
      latest: null,
      historyVersion: 0,
      vals,
      ts,
      window(k, t0, n, step = 1) {
        const out = new Float64Array(n);
        const ser = vals[k];
        for (let i = 0; i < n; i++) {
          let sum = 0, cnt = 0;
          for (let j = 0; j < step; j++) {
            const t = t0 + i * step + j;
            const slot = ((t % SPAN) + SPAN) % SPAN;
            if (ts[slot] === t && ser[slot] === ser[slot]) {
              sum += ser[slot];
              cnt++;
            }
          }
          out[i] = cnt ? sum / cnt : NaN;
        }
        return out;
      },
    };
    // nothing waits on the worker: fill the waterfall in big steps, posting
    // between them so the rows appear as they come
    signal = createSignal(mirror, { thresh }, { fillMs: 50 });
    sent = {};
  }

  function ingest({ full, t0, now, historyVersion, data }) {
    if (full) mirror.ts.fill(NaN);
    for (let i = 0; i < data[0].length; i++) {
      const t = t0 + i, slot = ((t % SPAN) + SPAN) % SPAN;
      mirror.ts[slot] = t;
      for (let k = 0; k < data.length; k++) mirror.vals[k][slot] = data[k][i];
    }
    mirror.latest = { t: now };
    mirror.historyVersion = historyVersion;
  }

  // the parts of the analysis that changed since the last post
  function changes(done) {
    const { spec, fall, curve, corr } = signal;
    const out = { done };
    if (spec.t !== sent.spec || spec.peaks !== sent.peaks || spec.searched !== sent.searched) {
      out.spec = { amp: spec.amp, hold: spec.hold, live: spec.live, t: spec.t, peaks: spec.peaks, searched: spec.searched, ref: spec.ref };
      sent.spec = spec.t;
      sent.peaks = spec.peaks;
      sent.searched = spec.searched;
    }
    if (fall.version !== sent.fall) {
      out.fall = { rows: fall.rows, lastRow: fall.lastRow, liveT: fall.liveT, filled: fall.filled, version: fall.version };
      sent.fall = fall.version;
    }
    if (curve.t !== sent.curve) {
      out.curve = { med: curve.med, hi: curve.hi, knee: curve.knee, t: curve.t, cloud: curve.cloud };
      sent.curve = curve.t;
    }
    if (corr.t !== sent.corr) {
      out.corr = { now: corr.now, base: corr.base, t: corr.t, tBase: corr.tBase };
      sent.corr = corr.t;
    }
    return out;
  }

  return (msg) => {
    if (msg.type === 'init') return init(msg);
    if (msg.type !== 'data' || !signal) return;
    ingest(msg);
    // The first pass may run the spectrum, the second the rhythm search
    // (never both in one update); then the waterfall rows still missing.
    for (let pass = 0; ; pass++) {
      signal.update(msg.wall);
      const done = (pass >= 1 && signal.fall.filled >= SHORT.rows) || pass >= 100;
      post(changes(done));
      if (done) break;
    }
  };
}
