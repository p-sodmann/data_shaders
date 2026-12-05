import { describe, expect, it } from 'vitest';
import { CONTAINERS_QUERY, parseContainers, containerChanges, containerCounts, C_OK, C_WARN, C_CRIT, C_OFF } from '../src/data/containers.js';
import { containerLines, uptime, bytes, containerMeta, worst, scrollOffset } from '../src/instruments/containers.js';
import { createTelemetry } from '../src/data/telemetry.js';
import { createProfile } from '../src/station/profile.js';
import { REGISTRY } from '../src/instruments/registry.js';
import { PRESETS } from '../src/config/presets.js';

const NOW = 1_800_000_000;
const base = (container, project = 'paperless', service = container.split('-')[1] ?? container) => ({
  station: 'paperless',
  instance: 'paperless',
  container,
  project,
  service,
});
const series = (name, labels, v) => ({ metric: { __name__: `mars_container_${name}`, ...labels }, value: [NOW, String(v)] });

// what the agent pushes for one container (ADR-0013)
function one(container, { state = 'running', health = 'none', project, local, registry, exit, restarts = 0, cpu = 0.05, mem = 100 << 20, limit } = {}) {
  const l = base(container, project);
  const out = [
    series('info', { ...l, image: 'img:1', state, health }, 1),
    series('started_seconds', l, NOW - 7200),
    series('restarts_total', l, restarts),
  ];
  if (exit != null) out.push(series('exit_code', l, exit));
  if (local != null) out.push(series('image_current', { ...l, check: 'local' }, local));
  if (registry != null) out.push(series('image_current', { ...l, check: 'registry' }, registry));
  if (state === 'running') out.push(series('cpu_ratio', l, cpu), series('memory_bytes', l, mem));
  if (limit) out.push(series('memory_limit_bytes', l, limit));
  return out;
}

const fixture = () => [
  ...one('paperless-webserver-1', { health: 'healthy', local: 1, registry: 1 }),
  ...one('paperless-broker-1', { local: 0, registry: 1, restarts: 2 }),
  ...one('paperless-db-1', { local: 1, registry: 0 }),
  ...one('traefik', { project: '', local: 1 }),
  ...one('ironweaver-db-1', { project: 'ironweaver', state: 'exited', exit: 255, local: 1 }),
  ...one('ironweaver-job-1', { project: 'ironweaver', state: 'exited', exit: 0 }),
  // a stray series without the info line isn't a container
  series('restarts_total', base('ghost'), 1),
];

describe('container data', () => {
  it('builds the station query', () => {
    expect(CONTAINERS_QUERY('paperless')).toBe('{__name__=~"mars_container_.+",station="paperless"}');
  });

  it('parses rows with state, versions and usage', () => {
    const list = parseContainers(fixture(), NOW);
    expect(list.map((c) => c.name)).toEqual(['traefik', 'ironweaver-db-1', 'ironweaver-job-1', 'paperless-broker-1', 'paperless-db-1', 'paperless-webserver-1']);
    const by = Object.fromEntries(list.map((c) => [c.name, c]));
    expect(by['paperless-webserver-1']).toMatchObject({ level: C_OK, version: 'ok', health: 'healthy', uptime: 7200, cpu: 0.05, memory: 100 << 20, exitCode: null });
    expect(by['paperless-broker-1']).toMatchObject({ level: C_WARN, version: 'local', restarts: 2 });
    expect(by['paperless-db-1']).toMatchObject({ level: C_WARN, version: 'registry' });
    expect(by.traefik).toMatchObject({ level: C_OK, version: 'ok', project: '' });
    expect(by['ironweaver-db-1']).toMatchObject({ level: C_CRIT, exitCode: 255, version: 'ok' });
    expect(by['ironweaver-job-1']).toMatchObject({ level: C_OFF, version: null });
    expect(containerCounts(list)).toEqual({ total: 6, ok: 2, warn: 2, crit: 1, off: 1 });
  });

  it('maps every state to a level', () => {
    const lvl = (opts) => parseContainers(one('a-b-1', opts), NOW)[0].level;
    expect(lvl({ health: 'unhealthy' })).toBe(C_WARN);
    expect(lvl({ health: 'starting' })).toBe(C_WARN);
    expect(lvl({ state: 'restarting' })).toBe(C_WARN);
    expect(lvl({ state: 'paused' })).toBe(C_WARN);
    expect(lvl({ state: 'dead' })).toBe(C_CRIT);
    expect(lvl({ state: 'created' })).toBe(C_OFF);
    expect(lvl({ state: 'exited', exit: 0 })).toBe(C_OFF);
  });

  it('logs what changed, not the first list', () => {
    const before = parseContainers(fixture(), NOW);
    expect(containerChanges(null, before)).toEqual([]);
    expect(containerChanges(before, before)).toEqual([]);
    const after = parseContainers(
      [
        ...one('paperless-webserver-1', { health: 'unhealthy', local: 1, registry: 1 }),
        ...one('paperless-broker-1', { local: 1, registry: 1, restarts: 2 }),
        ...one('paperless-db-1', { state: 'exited', exit: 137 }),
        ...one('traefik', { project: '', local: 1 }),
        ...one('ironweaver-db-1', { project: 'ironweaver', state: 'exited', exit: 255, local: 1 }),
        ...one('print-cups-1', { project: 'print' }),
        ...one('print-spool-1', { project: 'print', state: 'exited', exit: 1 }),
      ],
      NOW,
    );
    // in the new list's order, then the containers that are gone
    expect(containerChanges(before, after)).toEqual([
      [0, 'CONTAINER PAPERLESS-BROKER-1 RUNNING'],
      [2, 'CONTAINER PAPERLESS-DB-1 EXITED 137'],
      [1, 'CONTAINER PAPERLESS-WEBSERVER-1 UNHEALTHY'],
      [2, 'CONTAINER PRINT-SPOOL-1 EXITED 1'],
      [1, 'CONTAINER IRONWEAVER-JOB-1 GONE'],
    ]);
  });

  it('goes into the store and its log', () => {
    const store = createTelemetry({ profile: createProfile({ id: 'pi', name: 'PI', endpoints: [] }), hostCount: 1, now: () => 100, kind: 'LIVE', getSpeed: () => 1 });
    expect(store.containers).toBe(null);
    store.setContainers(parseContainers(fixture(), NOW), 100);
    expect(store.containers).toHaveLength(6);
    expect(store.events).toHaveLength(0);
    store.setContainers(parseContainers(one('traefik', { project: '', local: 1 }), NOW), 101);
    expect(store.events.map((e) => e.text)).toContain('CONTAINER PAPERLESS-WEBSERVER-1 GONE');
    store.setContainers([], 102);
    expect(store.containers).toEqual([]);
  });
});

describe('containers instrument', () => {
  it('groups by project, standalone last', () => {
    const list = parseContainers(fixture(), NOW);
    const lines = containerLines(list);
    expect(lines.map((l) => l.head ?? l.c.name)).toEqual([
      'ironweaver', 'ironweaver-db-1', 'ironweaver-job-1',
      'paperless', 'paperless-broker-1', 'paperless-db-1', 'paperless-webserver-1',
      'STANDALONE', 'traefik',
    ]);
    expect(worst(lines[0].list)).toBe(C_CRIT);
    expect(containerLines(list, false)).toHaveLength(6);
  });

  it('formats uptime, memory and the caption', () => {
    expect([uptime(5), uptime(300), uptime(7200), uptime(3 * 86400), uptime(null)]).toEqual(['5S', '5M', '2H', '3D', '']);
    expect([bytes(200 << 20), bytes(1.5 * 2 ** 30), bytes(null)]).toEqual(['200M', '1.5G', '']);
    expect(containerMeta(null)).toBe('Docker · no data');
    expect(containerMeta([])).toBe('Docker · none');
    expect(containerMeta(parseContainers(fixture(), NOW))).toBe('Docker · 2/6 ok');
  });

  it('is registered and on the Linux host page set', () => {
    expect(REGISTRY.containers.options.group.default).toBe('project');
    const pages = PRESETS['linux-host'].pages({ id: 'pi' });
    const docker = pages.find((p) => p.id === 'docker');
    expect(docker.panels.find((q) => q.type === 'containers')).toMatchObject({ station: 'pi', w: 8, h: 8 });
  });

  it('scrolls: holds at the top and at each project, glides between, loops', () => {
    const opts = { holdTop: 4000, holdHead: 1000, speed: 0.01 }; // 10 dots/s
    const stops = [0, 24]; // a second project three lines down
    const period = 48;
    // cycle: hold 4 s, 24 dots in 2.4 s, hold 1 s, 24 dots in 2.4 s = 9.8 s
    expect(scrollOffset(0, stops, period, opts)).toBe(0);
    expect(scrollOffset(3999, stops, period, opts)).toBe(0);
    expect(scrollOffset(5200, stops, period, opts)).toBeCloseTo(12);
    expect(scrollOffset(6400, stops, period, opts)).toBe(24);
    expect(scrollOffset(7399, stops, period, opts)).toBe(24);
    expect(scrollOffset(8600, stops, period, opts)).toBeCloseTo(36);
    expect(scrollOffset(9800, stops, period, opts)).toBe(0); // round again
    expect(scrollOffset(9800 + 5200, stops, period, opts)).toBeCloseTo(12);
    // reduced motion: no glide, it jumps from stop to stop
    expect(scrollOffset(4500, stops, period, opts, true)).toBe(24);
    expect(scrollOffset(5100, stops, period, opts, true)).toBe(0);
  });
});
