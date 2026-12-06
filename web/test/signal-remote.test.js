import { describe, expect, it } from 'vitest';
import { SHORT, createSignal } from '../src/data/signal.js';
import { createSignalClient, createSignalHost } from '../src/data/signal-remote.js';

const NOW = 1_800_000_000;
const SPAN = 3600;
const noise = (t, k) => {
  const x = Math.sin(t * 12.9898 + k * 78.233) * 43758.5453;
  return (x - Math.floor(x)) * 2 - 1;
};
const gen = (k, t) => (k === 0 ? 12 + noise(t, 0) * 0.4 : k === 2 ? 30 * (t % 300 < 20 ? 1.4 : 1) + noise(t, 2) * 1.5 : k === 3 ? 0.3 : 0.001);

function store() {
  const s = {
    signals: ['LAT', 'ERR', 'TPUT', 'SAT'],
    latest: { t: NOW },
    historyVersion: 0,
    window(k, t0, n, step = 1) {
      const out = new Float64Array(n);
      for (let i = 0; i < n; i++) {
        const t = t0 + i * step;
        out[i] = t > s.latest.t || t <= NOW - SPAN ? NaN : gen(k, t);
      }
      return out;
    },
  };
  return s;
}

// A worker that runs the host in-process; messages are delivered on flush(),
// as structured clones, like a real one.
function fakeWorker() {
  const inbox = [], outbox = [];
  let host = null;
  const w = {
    terminated: false,
    postMessage(msg) {
      inbox.push(structuredClone(msg));
    },
    terminate() {
      w.terminated = true;
    },
    flush() {
      while (inbox.length) host(inbox.shift());
      while (outbox.length) w.onmessage({ data: outbox.shift() });
    },
  };
  host = createSignalHost((m) => outbox.push(structuredClone(m)));
  return w;
}

const profile = { thresh: { warn: 25, crit: 35 } };

describe('signal analyser in a worker', () => {
  it('gives the same analysis as on the main thread', () => {
    const w = fakeWorker();
    const client = createSignalClient(store(), profile, { spawn: () => w });
    client.update(0);
    expect(client.spec.t).toBe(-1); // nothing until the worker answers
    w.flush();
    const local = createSignal(store(), profile);
    local.update(0);
    local.update(16);
    expect(client.spec.peaks.map((p) => p.period)).toEqual(local.spec.peaks.map((p) => p.period));
    expect(client.spec.peaks.map((p) => p.period)).toContain(300);
    expect(Array.from(client.spec.amp)).toEqual(Array.from(local.spec.amp));
    expect(client.fall.filled).toBe(SHORT.rows);
    expect(client.corr.base).not.toBeNull();
    expect(client.curve.t).toBe(NOW);
  });

  it('ships only new seconds, and waits while the worker is busy', () => {
    const w = fakeWorker();
    const sent = [];
    const post = w.postMessage;
    w.postMessage = (m) => (sent.push(m), post(m));
    const s = store();
    const client = createSignalClient(s, profile, { spawn: () => w });
    client.update(0);
    s.latest = { t: NOW + 5 };
    client.update(1000); // busy: nothing sent
    expect(sent.filter((m) => m.type === 'data')).toHaveLength(1);
    w.flush();
    client.update(1000);
    const data = sent.filter((m) => m.type === 'data');
    expect(data).toHaveLength(2);
    expect(data[1].full).toBe(false);
    expect(data[1].data[0].length).toBe(66); // 60 s overlap + 6 new
    w.flush();
    expect(client.spec.t).toBe(NOW + 5);
  });

  it('runs on the main thread when the worker fails', () => {
    const w = fakeWorker();
    const client = createSignalClient(store(), profile, { spawn: () => w });
    w.onerror({ preventDefault() {} });
    expect(w.terminated).toBe(true);
    client.update(0);
    client.update(16);
    expect(client.spec.peaks.map((p) => p.period)).toContain(300);
  });

  it('is the plain analyser without Worker', () => {
    const client = createSignalClient(store(), profile, { spawn: () => null });
    client.update(0);
    expect(client.spec.t).toBe(NOW);
  });
});
