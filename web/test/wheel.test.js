import { describe, expect, it } from 'vitest';
import { createLog, createLogbook, LOG_IDLE_MS } from '../src/instruments/panels.js';
import { createContainers, WHEEL_IDLE_MS } from '../src/instruments/containers.js';
import { parseContainers } from '../src/data/containers.js';
import { wheelLines } from '../src/ui/device.jsx';

// Renders a dot-matrix instrument without WebGL: the bitmap it uploads, as a string.
function screen(inst, cssW = 600, cssH = 300) {
  let last = '';
  inst.init({ R8: 0, RED: 0, UNSIGNED_BYTE: 0 }, { dataTexture: () => ({ tex: null, upload: (w, h, bits) => (last = bits.join('')), dispose() {} }) });
  return (now) => {
    inst.update(null, null, { cssW, cssH, w: cssW, h: cssH, dpr: 1, now, dt: 1 / 60 });
    return last;
  };
}

// a station's store with n logged events, typed out long ago
const logStation = (n) => ({ store: { events: Array.from({ length: n }, (_, i) => ({ t: 1000 + i, wall: -1e9, level: 0, text: `EVENT ${i}` })) } });

describe('mouse wheel', () => {
  it('reads wheel deltas as lines', () => {
    expect(wheelLines({ deltaY: 120, deltaMode: 0 })).toBe(3);
    expect(wheelLines({ deltaY: -2, deltaMode: 1 })).toBe(-2);
    expect(wheelLines({ deltaY: 1, deltaMode: 2 }, 400)).toBe(10);
  });

  it('pages the event log back and returns to live', () => {
    const st = logStation(60);
    const log = createLog(st);
    const draw = screen(log);
    const t = 10_000; // cursor lit (t % 1000 < 550)
    const live = draw(t);
    log.scroll(-5, t);
    const back = draw(t);
    expect(back).not.toBe(live);
    // new events don't move a page that was scrolled back
    st.store.events.push({ t: 2000, wall: -1e9, level: 2, text: 'NEW' });
    const ref = createLog(st); // the same events, scrolled back one line further
    const drawRef = screen(ref);
    ref.scroll(-6, t);
    expect(draw(t + 10)).toBe(drawRef(t + 10)); // the same rows, now "6 NEWER"
    // scrolling down to the newest is live again
    log.scroll(+50, t + 20);
    const liveAgain = draw(t + 20);
    expect(liveAgain).not.toBe(back);
    log.scroll(-5, t + 30);
    expect(draw(t + 30)).not.toBe(liveAgain);
    // and idling brings it back too
    expect(draw(t + 30 + LOG_IDLE_MS + 1)).toBe(liveAgain);
  });

  it('collects trackpad fractions into whole log lines', () => {
    const log = createLog(logStation(60));
    const draw = screen(log);
    const live = draw(10_000);
    log.scroll(-0.4, 10_000);
    expect(draw(10_000)).toBe(live);
    log.scroll(-0.7, 10_000);
    expect(draw(10_000)).not.toBe(live);
  });

  it('scrolls the containers table by hand, then hands back to the auto scroll', () => {
    const now = 1_800_000_000;
    const series = [];
    for (let i = 1; i <= 40; i++) {
      const l = { container: `app-w-${i}`, project: 'app', service: 'w', instance: 'h' };
      series.push({ metric: { __name__: 'mars_container_info', ...l, image: 'x', state: 'running', health: 'none' }, value: [now, '1'] });
    }
    const store = { containers: parseContainers(series, now) };
    const inst = createContainers({ store });
    const draw = screen(inst, 600, 300);
    const t0 = 1000; // inside the first hold at the top
    const top = draw(t0);
    expect(draw(t0 + 1000)).toBe(top);
    inst.scroll(3, t0 + 1000);
    for (let k = 1; k <= 60; k++) draw(t0 + 1000 + k * 16); // ease in
    const moved = draw(t0 + 2000);
    expect(moved).not.toBe(top);
    // held while the wheel rests (the auto scroll would have moved on by now)
    expect(draw(t0 + 9000)).toBe(moved);
    // scrolling up past the top stops at the top
    inst.scroll(-100, t0 + 9000);
    for (let k = 1; k <= 120; k++) draw(t0 + 9000 + k * 16);
    const held = draw(t0 + 11_000);
    expect(held).not.toBe(top); // the same rows, but the scroll bar is lit while the wheel holds it
    // idle: handed back to the auto scroll, holding at the top as at the start
    expect(draw(t0 + 9000 + WHEEL_IDLE_MS + 500)).toBe(top);
  });

  it('scrolls the logbook', () => {
    const incidents = Array.from({ length: 30 }, (_, i) => ({ start: 29_000_000 - i * 600, end: 29_000_010 - i * 600, peakLat: 30, peakErr: 0.01, cost: 0.001 }));
    const station = {
      profile: { thresh: { errWarn: 0.01, errCrit: 0.05 } },
      almanac: { analyse: () => ({ end: 1, incidents, stats: { open: false, since: 60, day: 1, week: 3, mttr: 10, mtbf: 300 } }) },
    };
    const book = createLogbook(station);
    const draw = screen(book, 600, 200);
    const first = draw(1000);
    book.scroll(4, 1000);
    expect(draw(1000)).not.toBe(first);
    expect(draw(1000 + LOG_IDLE_MS + 1)).toBe(first);
  });

  it('shows only container events in a container log', () => {
    const store = {
      events: [{ t: 1, wall: -1e9, level: 0, text: 'TAPE 05:00 ARCHIVED' }],
      containerEvents: [],
      containers: null,
    };
    const all = screen(createLog({ store }))(10_000);
    const draw = screen(createLog({ store }, { only: 'containers' }));
    const waiting = draw(10_000);
    expect(waiting).not.toBe(all);
    store.containers = [];
    const quiet = draw(10_000);
    expect(quiet).not.toBe(waiting); // "no container changes in 24 h"
    store.containerEvents.push({ t: 2, wall: -1e9, level: 0, text: 'WEB UPDATED' });
    expect(draw(10_000)).not.toBe(quiet);
  });
});
