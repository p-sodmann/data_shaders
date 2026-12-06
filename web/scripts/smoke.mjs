// Headless smoke test: build, serve the build with `vite preview`, open every page in Chromium
// and fail on console errors, page errors or missing module headers: the built-in default
// document, the two-station example (?config=), an old kiosk URL (legacy parameters, v0
// migration) and the sixteen-station Fleet page (step 10). Then switch pages 50 times and fail
// if the engine's GPU object count grew, and run
// a scripted service-panel session (step 08) and a stations-plate session against a recorded
// Prometheus (step 09). Screenshots go to snapshots/ so a person can compare them; nothing here
// diffs pixels.
//
//   npm run smoke            (SMOKE_SKIP_BUILD=1 reuses an existing dist/)

import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SNAPSHOTS = join(ROOT, 'snapshots');
const PORT = 4179;
const BASE = `http://127.0.0.1:${PORT}/`;
const SETTLE_MS = 4000;
const SWITCHES = 50;

// Module numbers per page, as listed in the README tables. Only the active page is mounted,
// so each page is checked for its own headers; together the five pages cover 01–27.
const PAGES = {
  1: ['01', '02', '03', '04', '05', '06', '07'],
  2: ['08', '09', '10', '11', '12', '13'],
  3: ['14', '15', '16', '17'],
  4: ['18', '19', '20', '21', '22'],
  5: ['23', '24', '25', '26', '27'],
};

const npx = process.platform === 'win32' ? 'npx.cmd' : 'npx';

function build() {
  if (process.env.SMOKE_SKIP_BUILD) return;
  const r = spawnSync(npx, ['vite', 'build'], { cwd: ROOT, stdio: 'inherit' });
  if (r.status !== 0) throw new Error('vite build failed');
}

async function startPreview() {
  // Its own process group: npx runs vite as a child, and killing npx alone leaves vite holding
  // the pipes open, so this script would never exit (stopPreview kills the group).
  const proc = spawn(npx, ['vite', 'preview', '--host', '127.0.0.1', '--port', String(PORT), '--strictPort'], {
    cwd: ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
  });
  let log = '';
  proc.stdout.on('data', (d) => (log += d));
  proc.stderr.on('data', (d) => (log += d));
  // Poll rather than parse vite's banner, whose format changes between versions.
  for (let i = 0; i < 100; i++) {
    if (proc.exitCode != null) throw new Error(`vite preview exited:\n${log}`);
    try {
      if ((await fetch(BASE)).ok) return proc;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  stopPreview(proc);
  throw new Error(`vite preview did not come up on ${BASE}:\n${log}`);
}

function stopPreview(proc) {
  try {
    if (process.platform === 'win32') proc.kill();
    else process.kill(-proc.pid, 'SIGTERM');
  } catch {
    // already gone
  }
}

// The two-station example document (public/examples/two-stations.json): its pages and their
// module numbers, plus checks that only make sense with several stations.
const TWO = '?config=/examples/two-stations.json';
const TWO_PAGES = {
  1: ['01', '02', '03', '04', '05', '06', '07', '08', '09'],
  2: ['10', '11', '12', '13'],
  3: ['14', '15', '16', '17', '18'],
  4: ['19', '20', '21', '22', '23'],
};

// An old kiosk URL from before the config document, served a stub JSON feed.
const LEGACY = '?source=/telemetry.json&station=edge-eu-2&hosts=48';
const telemetry = () =>
  JSON.stringify({
    timestamp: Date.now(),
    latency: 14 + Math.random() * 3,
    throughput: 320,
    errorRate: 0.002,
    saturation: 0.4,
    hosts: Array.from({ length: 48 }, (_, i) => ({ load: 0.3 + (i % 5) * 0.05, state: 'ok' })),
  });

const text = (page, sel) => page.$$eval(sel, (els) => els.map((e) => e.textContent.trim()));

async function checkPage(browser, query, expected, shot, extra) {
  // A fresh context per page: the app remembers the last page in localStorage.
  const context = await browser.newContext({ viewport: { width: 1920, height: 1080 } });
  const page = await context.newPage();
  const errors = [];
  page.on('console', (m) => m.type() === 'error' && errors.push(`console.error: ${m.text()}`));
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  await page.route('**/telemetry.json', (r) => r.fulfill({ contentType: 'application/json', body: telemetry() }));

  await page.goto(`${BASE}${query}`, { waitUntil: 'load' });
  await page.waitForTimeout(SETTLE_MS);

  const nums = await text(page, '.mod-head .num');
  const missing = expected.filter((num) => !nums.includes(num));
  if (missing.length) errors.push(`missing module headers: ${missing.join(', ')}`);
  if (extra) errors.push(...(await extra(page)));

  await page.screenshot({ path: join(SNAPSHOTS, shot) });
  await context.close();
  return errors;
}

// Two stations: the header counts them, module headers name them, the merged log is there,
// and each station keeps its own almanac record in IndexedDB.
async function twoStationExtras(page) {
  const errors = [];
  const plates = await text(page, '.plate-val');
  if (!plates.includes('2 STATIONS')) errors.push(`station plate: ${plates.join(' | ')}`);
  const names = await text(page, '.mod-head .name');
  for (const want of ['· INFERENCE-01', '· SEARCH-01']) {
    if (!names.some((n) => n.endsWith(want))) errors.push(`no module header ending "${want}"`);
  }
  const metas = await text(page, '.mod-head .meta');
  if (!metas.includes('Teletype · all stations')) errors.push('merged event log missing');
  const keys = await page.evaluate(async () => {
    for (const s of window.__mars.stations()) s.almanac.save();
    await new Promise((r) => setTimeout(r, 300));
    const db = await new Promise((res, rej) => {
      const r = indexedDB.open('mars');
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
    return new Promise((res) => {
      const q = db.transaction('almanac').objectStore('almanac').getAllKeys();
      q.onsuccess = () => res(q.result);
    });
  });
  for (const k of ['station:v2:["main","sim",[1,32]]', 'station:v2:["search","sim",[2,24]]']) {
    if (!keys.includes(k)) errors.push(`almanac record "${k}" missing (have ${keys.join(', ')})`);
  }
  return errors;
}

// Sixteen stations on the Fleet page (step 10): the cross-station modules count them, and
// follow a station that is removed while the page is up.
const SIXTEEN = '?config=/examples/sixteen-stations.json';
async function sixteenExtras(page) {
  const errors = [];
  const metas = await text(page, '.mod-head .meta');
  if (metas.filter((m) => m.startsWith('16 stations')).length !== 3) errors.push(`fleet captions: ${metas.join(' | ')}`);
  await page.evaluate(() => window.__mars.setDoc((d) => ({ ...d, stations: d.stations.filter((s) => s.id !== 'edge') })));
  await page.waitForTimeout(500);
  const after = await text(page, '.mod-head .meta');
  if (after.filter((m) => m.startsWith('15 stations')).length !== 3) errors.push(`after removing a station: ${after.join(' | ')}`);
  return errors;
}

async function legacyExtras(page) {
  const errors = [];
  const plates = await text(page, '.plate-val');
  if (!plates.includes('EDGE-EU-2')) errors.push(`station plate: ${plates.join(' | ')}`);
  const serial = (await text(page, '.serial'))[0] ?? '';
  if (!/Source LIVE · 48 nodes/.test(serial)) errors.push(`footer: ${serial}`);
  const latest = await page.evaluate(() => window.__mars.stations()[0].store.latest?.throughput);
  if (latest !== 320) errors.push(`no samples from /telemetry.json (latest throughput ${latest})`);
  return errors;
}

// Mounting a page builds its instruments and allocates their GPU objects; leaving it must free
// them all. Starts and ends on page 1 (50 is a multiple of 5 pages), so the counts must match.
async function checkSwitching(browser) {
  const context = await browser.newContext({ viewport: { width: 1920, height: 1080 } });
  const page = await context.newPage();
  const errors = [];
  page.on('console', (m) => m.type() === 'error' && errors.push(`console.error: ${m.text()}`));
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  const stats = () => page.evaluate(() => window.__mars?.stats?.());

  await page.goto(`${BASE}?page=1`, { waitUntil: 'load' });
  await page.waitForTimeout(SETTLE_MS);
  const before = await stats();
  if (!before) return { errors: ['window.__mars.stats() is missing'] };
  let peak = before.textures;
  for (let i = 0; i < SWITCHES; i++) {
    await page.keyboard.press('ArrowRight');
    // long enough for every screen to render a frame and allocate its targets
    await page.waitForTimeout(150);
    peak = Math.max(peak, (await stats()).textures);
  }
  await page.waitForTimeout(1000);
  const after = await stats();
  await context.close();
  for (const k of Object.keys(before)) {
    if (after[k] !== before[k]) errors.push(`${k}: ${before[k]} before, ${after[k]} after ${SWITCHES} switches`);
  }
  return { errors, before, after, peak };
}

// The service panel (step 08), driven like a person would: open the housing on the two-station
// example, add a page, take a radar from the module bay, carry it three columns right by its
// label, rebind it to the second station, save the URL cartridge as local, close the housing and
// reload the same link. The saved copy must win over the link (step 08b), with its undo history;
// Revert to URL brings the file's version back. Then grow the document to 12 pages (the footer
// shows nine keys and a mark, [ wraps round), lock the device and check that E no longer opens it.
async function checkServicePanel(browser) {
  const context = await browser.newContext({ viewport: { width: 1920, height: 1080 } });
  const page = await context.newPage();
  const errors = [];
  page.on('console', (m) => m.type() === 'error' && errors.push(`console.error: ${m.text()}`));
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  const doc = () => page.evaluate(() => window.__mars.getDoc());
  const editing = async () => (await page.$('.service')) !== null;
  const expect = (ok, what) => ok || errors.push(what);

  await page.goto(`${BASE}${TWO}&page=1`, { waitUntil: 'load' });
  await page.waitForTimeout(1500);
  await page.keyboard.press('e');
  await page.waitForSelector('.service', { timeout: 5000 });
  expect(/not saved/i.test(await page.textContent('.cartridge')), 'URL cartridge not shown as "not saved"');
  await page.screenshot({ path: join(SNAPSHOTS, 'service-edit.png') });

  await page.click('.page-add');
  await page.click('.faceplate[data-type="radar"]');
  await page.waitForTimeout(800);
  let added = (await doc()).pages.at(-1);
  expect(added.name === 'PAGE 5', `new page is "${added.name}"`);
  const radar = added.panels.find((p) => p.type === 'radar');
  expect(radar && radar.x === 0 && radar.y === 0 && radar.station === 'main', `radar placed as ${JSON.stringify(radar)}`);

  // carry it by its label strip
  const head = await page.$('.slot[data-panel="radar"] .mod-head');
  const grid = await (await page.$('.service-grid')).boundingBox();
  const hb = await head.boundingBox();
  const col = grid.width / 12;
  await page.mouse.move(hb.x + 40, hb.y + hb.height / 2);
  await page.mouse.down();
  for (let i = 1; i <= 10; i++) await page.mouse.move(hb.x + 40 + (3 * col * i) / 10, hb.y + hb.height / 2);
  await page.mouse.up();
  await page.waitForTimeout(400);
  const moved = (await doc()).pages.at(-1).panels.find((p) => p.id === 'radar');
  expect(moved.x === 3 && moved.y === 0, `radar after the drag at ${moved.x},${moved.y}, expected 3,0`);

  await page.click('.slot[data-panel="radar"] .mod-head');
  await page.click('.station-pick[data-station="search"]');
  await page.waitForTimeout(800);
  await page.screenshot({ path: join(SNAPSHOTS, 'service-settings.png') });
  await page.click('.save-local');
  await page.waitForTimeout(200);
  expect(/local copy wins/i.test(await page.textContent('.cartridge')), 'cartridge not shown as a local copy after Save as local');
  await page.keyboard.press('Escape');
  expect(!(await editing()), 'Esc did not close the housing');

  await page.goto(`${BASE}${TWO}&page=5`, { waitUntil: 'load' });
  await page.waitForTimeout(2000);
  const back = (await doc()).pages.at(-1);
  const r = back.panels.find((p) => p.id === 'radar');
  expect(back.name === 'PAGE 5' && r && r.x === 3 && r.y === 0 && r.station === 'search', `after reload: ${JSON.stringify(back)}`);
  const origin = await page.evaluate(() => window.__mars.origin);
  expect(origin === 'url-local', `after reload the document came from "${origin}"`);
  expect(/local copy/i.test(await page.textContent('.hd .plate .cap')), 'header shows no local-copy marker');
  const names = await text(page, '.mod-head .name');
  expect(names.includes('Proximity · SEARCH-01'), `module headers after reload: ${names.join(' | ')}`);

  // the undo history came back with the copy: the last change was the rebinding
  await page.keyboard.press('e');
  await page.waitForSelector('.service', { timeout: 5000 });
  const radarStation = async () => (await doc()).pages.at(-1).panels.find((p) => p.id === 'radar')?.station;
  await page.keyboard.press('ControlOrMeta+z');
  expect((await radarStation()) === 'main', `undo after reload left the radar on "${await radarStation()}"`);
  await page.keyboard.press('ControlOrMeta+Shift+z');
  expect((await radarStation()) === 'search', 'redo after reload did not rebind the radar');

  // Revert to URL: two presses, then the page reloads with the file's document
  await page.click('.revert-url');
  await Promise.all([page.waitForNavigation({ waitUntil: 'load' }), page.click('.revert-url')]);
  await page.waitForTimeout(1500);
  const reverted = await doc();
  const rOrigin = await page.evaluate(() => window.__mars.origin);
  expect(rOrigin === 'url' && !reverted.pages.some((p) => p.name === 'PAGE 5'), `after Revert to URL: origin "${rOrigin}", pages ${reverted.pages.map((p) => p.name).join(', ')}`);

  // more pages than keys
  await page.keyboard.press('e');
  await page.waitForSelector('.service', { timeout: 5000 });
  while ((await doc()).pages.length < 12) await page.click('.page-add');
  await page.keyboard.press('Escape');
  await page.keyboard.press('1');
  await page.waitForTimeout(200);
  const pageKeys = await page.$$eval('.ft .keys > .key', (ks) => ks.filter((k) => /^\d+$/.test(k.querySelector('kbd')?.textContent ?? '')).length);
  const marks = await page.$$eval('.ft .keymore', (ks) => ks.map((k) => k.textContent));
  expect(pageKeys === 9 && marks.join('') === '▸', `12 pages: ${pageKeys} page keys, marks "${marks.join('')}"`);
  await page.keyboard.press('[');
  await page.waitForTimeout(200);
  const plate = await page.$$eval('.hd .plate', (ps) => ps.find((p) => /^page/i.test(p.querySelector('.cap').textContent)).querySelector('.plate-val').textContent);
  expect(/^12 /.test(plate.trim()), `[ from page 1 shows "${plate.trim()}", expected page 12`);

  // lock it: E is ignored from then on
  await page.keyboard.press('e');
  await page.waitForSelector('.service', { timeout: 5000 });
  await page.click('.service .key:has-text("Lock")');
  await page.keyboard.press('Escape');
  await page.keyboard.press('e');
  await page.waitForTimeout(300);
  expect(!(await editing()), 'E opened a locked device');

  await context.close();
  return errors;
}

// A recorded Prometheus for the stations plate (step 09): the fixtures of the unit tests
// (src/data/prometheus/__fixtures__), served for the /prom routes. Instant answers are moved to
// the time asked for; range queries come back empty, so a station's tape starts blank.
const FIXTURES = join(ROOT, 'src/data/prometheus/__fixtures__');
const fixture = (name) => JSON.parse(readFileSync(join(FIXTURES, name), 'utf8'));
const READOUTS = '{__name__=~"mars:latency_p50_ms|mars:throughput_rps"}';
function recordedProm(route) {
  const url = new URL(route.request().url());
  const path = url.pathname.replace(/^\/prom\/api\/v1\//, '');
  const q = url.searchParams.get('query') ?? '';
  const now = Date.now() / 1000;
  const at = (body, t = +(url.searchParams.get('time') ?? now)) => {
    for (const r of body.data.result) r.value[0] = t;
    return body;
  };
  let body;
  if (path === 'status/buildinfo') body = fixture('buildinfo.json');
  else if (path === 'label/station/values') body = fixture('labels-station.json');
  else if (path.startsWith('label/')) body = fixture(`labels-${path.split('/')[1]}.json`);
  else if (path === 'series') body = fixture('series-node_up.json');
  else if (path === 'alerts') body = fixture('alerts-empty.json');
  else if (path === 'query_exemplars') body = fixture('exemplars.json');
  else if (path === 'query_range') body = { status: 'success', data: { resultType: 'matrix', result: [] } };
  else if (q === 'time()') body = { status: 'success', data: { resultType: 'scalar', result: [now, String(now)] } };
  else if (q.startsWith('histogram_quantile')) body = fixture('endpoint-p95-4h.json');
  else if (q.startsWith('avg_over_time(mars:stage')) body = fixture('stage-mean-4h.json');
  else if (q.includes('mars_stage_info')) body = fixture('stage-info.json');
  else if (q === READOUTS) body = at(fixture('readouts.json'));
  else body = at(fixture('live.json'));
  return route.fulfill({ contentType: 'application/json', body: JSON.stringify(body) });
}

// The stations plate (step 09) on the built-in document: discover `api` on the recorded
// Prometheus, add it with its standard pages, export the cartridge, reset the device, import the
// file again and check that the document is the same as before the reset. Then an invalid file
// must leave the document alone.
async function checkStationsPlate(browser) {
  const context = await browser.newContext({ viewport: { width: 1920, height: 1080 }, acceptDownloads: true });
  await context.route('**/prom/**', recordedProm);
  const page = await context.newPage();
  const errors = [];
  page.on('console', (m) => m.type() === 'error' && errors.push(`console.error: ${m.text()}`));
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  const doc = () => page.evaluate(() => window.__mars.getDoc());
  const expect = (ok, what) => ok || errors.push(what);

  await page.goto(`${BASE}?page=1`, { waitUntil: 'load' });
  await page.waitForTimeout(1500);
  await page.keyboard.press('e');
  await page.waitForSelector('.service', { timeout: 5000 });
  await page.click('.stations-key');
  await page.waitForSelector('.st-row.avail[data-value="api"]', { timeout: 8000 });
  const avail = await page.$$eval('.st-row.avail', (rs) => rs.map((r) => r.dataset.value));
  expect(avail.join() === 'api,search', `Available lists ${avail.join(', ')}`);
  expect(/contact/i.test(await page.textContent('.st-contact')), 'no contact lamp caption');
  await page.screenshot({ path: join(SNAPSHOTS, 'stations-plate.png') });

  await page.click('.st-row.avail[data-value="api"] .st-add');
  await page.click('.st-add-pages');
  const live = await page
    .waitForFunction(() => window.__mars.stations().find((s) => s.id === 'api')?.getStatus().phase === 'live', null, { timeout: 10000 })
    .then(() => true, () => false);
  expect(live, 'the added station never went live');
  const added = await doc();
  const api = added.stations.find((s) => s.id === 'api');
  expect(JSON.stringify(api) === JSON.stringify({ id: 'api', name: 'API-01', source: { kind: 'prometheus', station: 'api' } }), `added ${JSON.stringify(api)}`);
  expect(added.pages.length === 10 && added.pages[5].id === 'api-tape', `pages after adding: ${added.pages.map((p) => p.id).join(', ')}`);
  await page.waitForTimeout(1000);
  await page.screenshot({ path: join(SNAPSHOTS, 'stations-added.png') });

  const [download] = await Promise.all([page.waitForEvent('download'), page.click('.st-export')]);
  const file = join(SNAPSHOTS, download.suggestedFilename());
  await download.saveAs(file);
  expect(/^mars-\d{4}-\d{2}-\d{2}\.mars\.json$/.test(download.suggestedFilename()), `export named ${download.suggestedFilename()}`);
  const exported = JSON.stringify(JSON.parse(readFileSync(file, 'utf8')));
  expect(exported === JSON.stringify(added), 'the exported file is not the document');

  await page.click('.st-reset');
  await page.click('.st-reset');
  const reset = await doc();
  expect(reset.stations.length === 1 && reset.stations[0].id === 'main' && reset.pages.length === 5, `after reset: ${reset.stations.map((s) => s.id)} / ${reset.pages.length} pages`);

  await page.setInputFiles('.st-cartridge input[type=file]', file);
  await page.waitForSelector('.st-replace', { timeout: 3000 });
  expect(/2 stations/i.test(await page.textContent('.st-import-summary')), 'import summary does not count 2 stations');
  await page.click('.st-replace');
  expect(JSON.stringify(await doc()) === exported, 'export → reset → import did not give the same document');

  const before = JSON.stringify(await doc());
  await page.setInputFiles('.st-cartridge input[type=file]', { name: 'broken.mars.json', mimeType: 'application/json', buffer: Buffer.from('{"version": 1, "stations": []}') });
  await page.waitForSelector('.st-import-summary.bad', { timeout: 3000 });
  expect(/not loaded/i.test(await page.textContent('.st-import-summary')) && !(await page.$('.st-replace')), 'invalid file not refused');
  await page.screenshot({ path: join(SNAPSHOTS, 'stations-import-invalid.png') });
  expect(JSON.stringify(await doc()) === before, 'an invalid import changed the document');

  await context.close();
  return errors;
}

// A suspended tab returns twelve minutes later. Keep the range responses pending so
// the current readouts must stay live while the missing archive is still being fetched.
async function checkRecovery(browser) {
  const context = await browser.newContext({ viewport: { width: 1920, height: 1080 } });
  const page = await context.newPage();
  const errors = [], releases = [];
  let skew = 0, hold = false, ranges = 0;
  const serverNow = () => Date.now() / 1000 + skew;
  page.on('console', (m) => m.type() === 'error' && errors.push(`console.error: ${m.text()}`));
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  const doc = {
    version: 1,
    stations: [{ id: 'api', name: 'API-01', source: { kind: 'prometheus', station: 'api' } }],
    pages: [{ id: 'recovery', name: 'RECOVERY', panels: [
      { id: 'tape', type: 'tape', station: 'api', x: 0, y: 0, w: 8, h: 8 },
      { id: 'fleet', type: 'fleet', station: 'api', x: 8, y: 0, w: 4, h: 8 },
    ] }],
  };
  await context.addInitScript((config) => localStorage.setItem('mars.config', JSON.stringify(config)), doc);
  await context.route('**/prom/**', async (route) => {
    const url = new URL(route.request().url()), q = url.searchParams.get('query') ?? '';
    const path = url.pathname.replace(/^\/prom\/api\/v1\//, '');
    const reply = (data) => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ status: 'success', data }) });
    if (path === 'query' && q === 'time()') return reply({ resultType: 'scalar', result: [serverNow(), String(serverNow())] });
    if (path === 'query' && q.includes('__name__=~"mars:.+"')) {
      const body = fixture('live.json');
      for (const r of body.data.result) r.value[0] = serverNow();
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify(body) });
    }
    if (path !== 'query_range') return recordedProm(route);
    const from = +url.searchParams.get('start'), to = +url.searchParams.get('end'), step = +url.searchParams.get('step');
    if (step !== 1) return reply({ resultType: 'matrix', result: [] });
    ranges++;
    const node = q.includes('node_');
    const names = node ? ['node_up', 'node_load_ratio', 'node_latency_p50_ms'] : ['latency_p50_ms', 'throughput_rps', 'error_ratio', 'saturation_ratio'];
    const result = names.map((name) => ({
      metric: { __name__: `mars:${name}`, station: 'api', ...(node ? { instance: 'demo-api:8000' } : {}) },
      values: Array.from({ length: Math.max(0, Math.floor(to - from + 1)) }, (_, i) => {
        const t = from + i;
        const v = { latency_p50_ms: 15 + Math.sin(t / 23) * 6, throughput_rps: 30, error_ratio: 0.001, saturation_ratio: 0.3, node_up: 1, node_load_ratio: 0.3, node_latency_p50_ms: 16 + Math.sin(t / 19) * 4 }[name];
        return [t, String(v)];
      }),
    }));
    if (hold) return new Promise((resolve) => releases.push(async () => { await reply({ resultType: 'matrix', result }); resolve(); }));
    return reply({ resultType: 'matrix', result });
  });
  try {
    await page.goto(`${BASE}?page=1`); // a system page: the overview has no tape
    await page.waitForFunction(() => window.__mars?.stations()[0]?.getStatus().phase === 'live');
    await page.waitForTimeout(500);
    const before = await page.evaluate(() => window.__mars.stations()[0].store.latest.t);
    const oldRanges = ranges;
    skew += 720;
    hold = true;
    await page.evaluate(() => { window.dispatchEvent(new Event('focus')); document.dispatchEvent(new Event('visibilitychange')); });
    await page.waitForFunction((old) => window.__mars.stations()[0].store.latest.t > old + 700, before);
    // The two range queries must stay single-flight even with repeated focus events.
    await page.waitForTimeout(150);
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    if (ranges - oldRanges !== 2) errors.push(`expected two recovery queries, got ${ranges - oldRanges}`);
    const missing = await page.evaluate((t) => window.__mars.stations()[0].store.latencyAt(t + 30), before);
    if (missing !== -1) errors.push('the suspension did not leave a gap before recovery');
    hold = false;
    await Promise.all(releases.splice(0).map((release) => release()));
    await page.waitForSelector('.recovery-notice');
    await page.waitForTimeout(250);
    await page.screenshot({ path: join(SNAPSHOTS, 'recovery-during.png') });
    const restored = await page.evaluate((t) => {
      const s = window.__mars.stations()[0].store;
      return { value: s.latencyAt(t + 30), node: s.hostLatAt(s.latest.t - 20, 0), count: s.recovery?.count, latency: s.latest.latency };
    }, before);
    if (!(restored.value > 0 && restored.node > 0 && restored.count > 700)) errors.push(`archive not restored: ${JSON.stringify(restored)}`);
    if (Math.abs(restored.latency - 18.02) > 0.1) errors.push(`live readout rewound to ${restored.latency}`);
    await page.waitForTimeout(2400);
    await page.screenshot({ path: join(SNAPSHOTS, 'recovery-complete.png') });
    // Reduced motion restores the same data immediately without the moving beam.
    await page.emulateMedia({ reducedMotion: 'reduce' });
    skew += 80;
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await page.waitForFunction(() => window.__mars.stations()[0].store.recovery?.duration === 0);
  } finally {
    hold = false;
    await Promise.all(releases.splice(0).map((release) => release()));
    await context.close();
  }
  return errors;
}

// Systems (ADR-0011): a display with two cartridges opens on the overview (?system=overview)
// with a tile each, a press on a tile opens that system on its own pages, { } and O move
// between systems and the overview without leaking GPU objects, the System plate lists them,
// and a reload comes back to the view it left.
async function checkSystems(browser) {
  const context = await browser.newContext({ viewport: { width: 1920, height: 1080 } });
  const page = await context.newPage();
  const errors = [];
  page.on('console', (m) => m.type() === 'error' && errors.push(`console.error: ${m.text()}`));
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  const printer = {
    version: 1,
    stations: [{ id: 'printer', name: 'PRUSA-01', source: { kind: 'sim', hosts: 4, seed: 7 } }],
    pages: [{ id: 'bed', name: 'Bed', panels: [{ id: 'tape', type: 'tape', station: 'printer', x: 0, y: 0, w: 12, h: 8 }] }],
  };
  await context.addInitScript((doc) => {
    if (localStorage.getItem('mars.systems')) return;
    localStorage.setItem('mars.systems', JSON.stringify([{ id: 'main', name: 'PI FLEET' }, { id: 'printer', name: 'PRINTER' }]));
    localStorage.setItem('mars.config#printer', JSON.stringify(doc));
  }, printer);
  const stats = () => page.evaluate(() => window.__mars?.stats?.());
  const plates = () => text(page, '.hd .plate-val');
  const expect = (ok, what) => ok || errors.push(what);

  await page.goto(`${BASE}?system=overview`, { waitUntil: 'load' });
  await page.waitForTimeout(SETTLE_MS);
  const tiles = await text(page, '.systile .mod-head .name');
  expect(tiles.join('|') === 'PI FLEET|PRINTER', `overview tiles: ${tiles.join(' | ')}`);
  expect((await plates()).some((p) => p.startsWith('OVERVIEW')), `overview plate: ${(await plates()).join(' | ')}`);
  await page.screenshot({ path: join(SNAPSHOTS, 'systems-overview.png') });
  const before = await stats();

  await page.click('.systile:nth-child(2)');
  await page.waitForTimeout(500);
  // page 1 is the overview (ADR-0012), so a system's first page is 02
  expect((await plates()).some((p) => p.startsWith('PRINTER')) && (await plates()).includes('02 BED'), `printer opened: ${(await plates()).join(' | ')}`);
  await page.screenshot({ path: join(SNAPSHOTS, 'systems-printer.png') });
  await page.keyboard.press('Shift+BracketLeft');
  await page.waitForTimeout(300);
  expect((await plates()).some((p) => p.startsWith('PI FLEET')), `{ to the Pi fleet: ${(await plates()).join(' | ')}`);

  for (let i = 0; i < 10; i++) {
    await page.keyboard.press('Shift+BracketRight');
    await page.waitForTimeout(150);
    await page.keyboard.press('o');
    await page.waitForTimeout(150);
    await page.keyboard.press('o');
    await page.waitForTimeout(150);
  }
  await page.keyboard.press('o');
  await page.waitForTimeout(1000);
  expect((await text(page, '.systile')).length === 2, 'O did not end on the overview');
  // the overview's tiles rebuild their screens as they come back; give them the settle time the
  // first count had (a slow CI runner needs more than a second). A leak never comes back down.
  let after = await stats();
  for (let t = 0; t < SETTLE_MS && JSON.stringify(after) !== JSON.stringify(before); t += 250) {
    await page.waitForTimeout(250);
    after = await stats();
  }
  for (const k of Object.keys(before ?? {})) {
    if (after[k] !== before[k]) errors.push(`${k}: ${before[k]} on the overview before, ${after[k]} after switching systems`);
  }

  await page.click('.sysplate-btn');
  const rows = await text(page, '.sysmenu .sysrow .name');
  expect(rows.join('|') === 'Overview|PI FLEET|PRINTER', `system menu: ${rows.join(' | ')}`);
  await page.click('.sysmenu .sysrow:nth-child(3) .sysrow-pick');
  await page.waitForTimeout(300);
  expect((await plates()).some((p) => p.startsWith('PRINTER')), `menu opened: ${(await plates()).join(' | ')}`);

  // a reload starts on the overview, always; its keys after 1 are the last system's pages
  await page.goto(BASE, { waitUntil: 'load' });
  await page.waitForTimeout(1000);
  expect((await plates()).some((p) => p.startsWith('OVERVIEW')), `reload shows: ${(await plates()).join(' | ')}`);
  const keys = await text(page, '.ft .key');
  expect(keys[0]?.includes('Overview') && keys.some((k) => k.includes('Bed')), `overview keys: ${keys.join(' | ')}`);
  await page.keyboard.press('2');
  await page.waitForTimeout(300);
  expect((await plates()).includes('02 BED'), `key 2 on the overview: ${(await plates()).join(' | ')}`);
  await context.close();
  return errors;
}

// A display served by a MARS server (ADR-0012), against a stand-in for the gateway's
// /api/systems: an empty server offers Add system (and this browser's old layout, which
// doesn't override it); a Linux host system comes with its key, opens on its preset's pages
// after the overview, and a rename made on another display shows up here.
// Docker containers of the smoke's Linux host (ADR-0013), as the agent pushes them.
const CONTAINERS_STARTED = Date.now() / 1000 - 3 * 3600;
function containerSeries(station) {
  const now = Date.now() / 1000;
  const out = [];
  const add = (name, labels, v) => out.push({ metric: { __name__: `mars_container_${name}`, station, instance: station, ...labels }, value: [now, String(v)] });
  for (const [container, project, state, extra] of [
    ['paperless-webserver-1', 'paperless', 'running', { health: 'healthy', local: 1, registry: 1 }],
    ['paperless-broker-1', 'paperless', 'running', { local: 0, registry: 1 }],
    ['ironweaver-db-1', 'ironweaver', 'exited', { exit: 255, local: 1 }],
    ['traefik', '', 'running', { local: 1, registry: 0 }],
    // enough of them that the table has to scroll
    ...Array.from({ length: 18 }, (_, i) => [`snape-worker-${i + 1}`, 'snape', 'running', { local: 1 }]),
  ]) {
    const l = { container, project, service: container.split('-')[1] ?? container };
    add('info', { ...l, image: 'img:1', state, health: extra.health ?? 'none' }, 1);
    add('started_seconds', l, CONTAINERS_STARTED);
    add('restarts_total', l, 0);
    if (extra.exit != null) add('exit_code', l, extra.exit);
    for (const check of ['local', 'registry']) if (extra[check] != null) add('image_current', { ...l, check }, extra[check]);
    if (state === 'running') add('cpu_ratio', l, 0.12), add('memory_bytes', l, 180 * 2 ** 20);
  }
  return out;
}

async function checkServerSystems(browser) {
  const context = await browser.newContext({ viewport: { width: 1920, height: 1080 } });
  await context.route('**/prom/**', (route) => {
    const q = new URL(route.request().url()).searchParams.get('query') ?? '';
    const m = q.match(/^\{__name__=~"mars_container_\.\+",station="([^"]+)"\}$/);
    // the container log's 24 h backfill: Watchtower updated the webserver an hour ago
    const h = q.match(/^mars_container_info\{station="([^"]+)"\}$/);
    if (h) {
      const end = Math.floor(Date.now() / 60000) * 60;
      const at = (from, to) => Array.from({ length: (to - from) / 60 + 1 }, (_, i) => [from + i * 60, '1']);
      const metric = (image_id) => ({ __name__: 'mars_container_info', station: h[1], instance: h[1], container: 'paperless-webserver-1', project: 'paperless', state: 'running', health: 'healthy', image_id });
      const result = [{ metric: metric('aaa111'), values: at(end - 7200, end - 3600) }, { metric: metric('bbb222'), values: at(end - 3540, end) }];
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ status: 'success', data: { resultType: 'matrix', result } }) });
    }
    if (!m) return recordedProm(route);
    const body = { status: 'success', data: { resultType: 'vector', result: containerSeries(m[1]) } };
    return route.fulfill({ contentType: 'application/json', body: JSON.stringify(body) });
  });
  const page = await context.newPage();
  const errors = [];
  page.on('console', (m) => m.type() === 'error' && errors.push(`console.error: ${m.text()}`));
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  const expect = (ok, what) => ok || errors.push(what);
  const plates = () => text(page, '.hd .plate-val');

  let systems = [];
  let version = 0;
  const made = [];
  await context.route('**/api/systems*', async (route) => {
    const req = route.request(), url = new URL(req.url());
    const rest = url.pathname.replace(/^\/api\/systems\/?/, '');
    const json = (status, body, headers = {}) => route.fulfill({ status, contentType: 'application/json', headers, body: JSON.stringify(body) });
    const etag = `"v${version}"`;
    if (req.method() === 'GET') {
      if (req.headers()['if-none-match'] === etag) return route.fulfill({ status: 304, headers: { ETag: etag } });
      return json(200, { systems }, { ETag: etag });
    }
    const body = req.postDataJSON() ?? {};
    version++;
    if (req.method() === 'POST' && !rest) {
      const system = { id: body.name.toLowerCase(), name: body.name, preset: body.preset, position: systems.length + 1, settings: {}, stations: [], pages: null, rev: 1 };
      systems = [...systems, system];
      made.push(body);
      return json(201, body.key ? { system, token: 'mars_smoke-token' } : { system });
    }
    if (req.method() === 'PATCH') {
      const i = systems.findIndex((s) => s.id === rest);
      if (systems[i].rev !== body.rev) return json(409, { error: 'changed elsewhere', system: systems[i] });
      const { rev, ...changes } = body;
      systems[i] = { ...systems[i], ...changes, rev: rev + 1 };
      return json(200, { system: systems[i] });
    }
    return json(404, { error: 'not found' });
  });
  const old = { version: 1, stations: [{ id: 'old', name: 'OLD-01', source: { kind: 'sim', hosts: 4 } }], pages: [{ id: 'p', name: 'Old', panels: [] }] };
  await context.addInitScript((doc) => localStorage.setItem('mars.config', JSON.stringify(doc)), old);

  await page.goto(BASE, { waitUntil: 'load' });
  await page.waitForSelector('.systile-add', { timeout: 5000 });
  expect((await plates()).some((p) => p.startsWith('OVERVIEW')), `empty server shows: ${(await plates()).join(' | ')}`);
  expect((await text(page, '.add-import')).length === 1, 'no offer to import the old layout');
  expect(!(await text(page, '.systile .mod-head .name')).includes('OLD-01'), 'the old layout overrode the server');
  await page.screenshot({ path: join(SNAPSHOTS, 'server-empty.png') });

  await page.fill('.systile-add input[name="system-name"]', 'Paperless');
  await page.click('.station-pick[data-preset="linux-host"]');
  await page.click('.add-make');
  await page.waitForSelector('.kp-token', { timeout: 5000 });
  expect((await page.inputValue('.kp-token')) === 'mars_smoke-token', 'the new key is not shown');
  expect(made[0]?.preset === 'linux-host' && made[0]?.key === true, `created ${JSON.stringify(made[0])}`);
  await page.screenshot({ path: join(SNAPSHOTS, 'server-key.png') });
  await page.click('.add-done');
  await page.waitForTimeout(500);
  expect((await plates()).some((p) => p.startsWith('PAPERLESS')) && (await plates()).includes('02 FLEET'), `added system opened: ${(await plates()).join(' | ')}`);
  const keys = await text(page, '.ft .key');
  expect(['Overview', 'Fleet', 'Nodes', 'Signal', 'Almanac', 'Docker'].every((k, i) => keys[i]?.includes(k)), `system keys: ${keys.slice(0, 6).join(' | ')}`);
  await page.screenshot({ path: join(SNAPSHOTS, 'server-system.png') });

  // the Docker page: the containers table, fed every 5 s
  await page.keyboard.press('6');
  await page.waitForTimeout(6000);
  expect((await plates()).includes('06 DOCKER'), `Docker page: ${(await plates()).join(' | ')}`);
  const metas = await text(page, '.mod-head .meta');
  expect(metas.includes('Docker · 19/22 ok'), `containers caption: ${metas.join(' | ')}`);
  const names = await text(page, '.mod-head .name');
  expect(names.includes('Container log'), `Docker page modules: ${names.join(' | ')}`);
  await page.screenshot({ path: join(SNAPSHOTS, 'server-docker.png') });
  // 26 lines don't fit: the list scrolls after holding at the top
  const panel = page.locator('.panel', { has: page.locator('.mod-head .name', { hasText: 'Containers' }) }).first();
  const before = await panel.screenshot();
  await page.waitForTimeout(5000);
  const after = await panel.screenshot();
  expect(!before.equals(after), 'the containers list did not scroll');
  await page.screenshot({ path: join(SNAPSHOTS, 'server-docker-scrolled.png') });
  // the mouse wheel takes over the list and pages the event log back
  await panel.hover();
  await page.mouse.wheel(0, 2000);
  const log = page.locator('.panel', { has: page.locator('.mod-head .name', { hasText: 'Container log' }) }).first();
  await log.hover();
  await page.mouse.wheel(0, -120);
  await page.waitForTimeout(1200);
  const scrollY = await page.evaluate(() => [window.scrollY, document.scrollingElement.scrollTop]);
  expect(scrollY.every((v) => v === 0), `the wheel scrolled the page: ${scrollY}`);
  await page.screenshot({ path: join(SNAPSHOTS, 'server-docker-wheel.png') });

  await page.keyboard.press('1');
  await page.waitForTimeout(300);
  expect((await text(page, '.systile .mod-head .name')).join('|') === 'Paperless', 'key 1 did not show the overview with the new system');
  const tile = (await text(page, '.systile .mod-head .meta')).join('|');
  expect(tile.includes('19/22 containers ok'), `overview tile: ${tile}`);

  // another display renames it; the next poll brings it here
  systems = systems.map((s) => ({ ...s, name: 'Attic Pi', rev: s.rev + 1 }));
  version++;
  await page.evaluate(() => window.__mars.refresh());
  await page.waitForTimeout(300);
  expect((await text(page, '.systile .mod-head .name')).join('|') === 'Attic Pi', `rename from elsewhere: ${(await text(page, '.systile .mod-head .name')).join('|')}`);
  await context.close();
  return errors;
}

async function main() {
  build();
  mkdirSync(SNAPSHOTS, { recursive: true });
  const preview = await startPreview();
  // SwiftShader gives headless Chromium a software WebGL2 context on machines without a GPU.
  const browser = await chromium.launch({
    args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'],
  });
  // No gateway behind the preview server: /api/systems answers like a static host's SPA
  // fallback, so the display runs on this browser's own documents (ADR-0012). A check
  // that wants a MARS server routes it itself (checkServerSystems), which takes precedence.
  const newContext = browser.newContext.bind(browser);
  browser.newContext = async (options) => {
    const context = await newContext(options);
    await context.route('**/api/systems*', (route) => route.fulfill({ contentType: 'text/html', body: '<!doctype html>' }));
    return context;
  };
  let failed = 0;
  let checks = 0;
  try {
    if (process.env.SMOKE_ONLY_RECOVERY) {
      const errors = await checkRecovery(browser);
      if (errors.length) throw new Error(errors.join('\n'));
      console.log('✓ archive recovery, live polling, focus deduplication and reduced motion');
      return;
    }
    const runs = [
      ...Object.entries(PAGES).map(([n, expected]) => ({ label: `page ${n}`, query: `?page=${n}`, expected, shot: `page-${n}.png` })),
      ...Object.entries(TWO_PAGES).map(([n, expected]) => ({
        label: `two stations page ${n}`,
        query: `${TWO}&page=${n}`,
        expected,
        shot: `two-stations-${n}.png`,
        extra: n === '1' ? twoStationExtras : null,
      })),
      { label: 'legacy URL', query: `${LEGACY}&page=1`, expected: PAGES[1], shot: 'legacy-url.png', extra: legacyExtras },
      { label: 'sixteen stations, Fleet', query: `${SIXTEEN}&page=1`, expected: ['01', '02', '03', '04'], shot: 'sixteen-fleet.png', extra: sixteenExtras },
    ];
    for (const run of runs) {
      const errors = await checkPage(browser, run.query, run.expected, run.shot, run.extra);
      if (errors.length) {
        failed++;
        console.log(`✗ ${run.label}`);
        for (const e of errors) console.log(`    ${e}`);
      } else {
        console.log(`✓ ${run.label}  modules ${run.expected[0]}–${run.expected.at(-1)}  → snapshots/${run.shot}`);
      }
    }
    checks = runs.length + 1;
    const sw = await checkSwitching(browser);
    const fmt = (s) => (s ? Object.entries(s).map(([k, v]) => `${k} ${v}`).join(', ') : '-');
    if (sw.errors.length) {
      failed++;
      console.log(`✗ ${SWITCHES} page switches`);
      for (const e of sw.errors) console.log(`    ${e}`);
    } else {
      console.log(`✓ ${SWITCHES} page switches  GPU objects unchanged (${fmt(sw.after)}; peak textures ${sw.peak})`);
    }
    checks++;
    const service = await checkServicePanel(browser);
    if (service.length) {
      failed++;
      console.log('✗ service panel');
      for (const e of service) console.log(`    ${e}`);
    } else {
      console.log('✓ service panel  page added, radar placed, moved, rebound, saved, reloaded (copy wins, undo kept), reverted, 12 pages; locked E ignored  → snapshots/service-*.png');
    }
    checks++;
    const recovery = await checkRecovery(browser);
    if (recovery.length) {
      failed++;
      console.log('✗ archive recovery');
      for (const e of recovery) console.log(`    ${e}`);
    } else {
      console.log('✓ archive recovery  12-minute suspension filled; live readouts retained; reduced motion respected → snapshots/recovery-*.png');
    }
    checks++;
    const plate = await checkStationsPlate(browser);
    if (plate.length) {
      failed++;
      console.log('✗ stations plate');
      for (const e of plate) console.log(`    ${e}`);
    } else {
      console.log('✓ stations plate  api discovered, added with pages, live; export → reset → import identical; invalid file refused  → snapshots/stations-*.png');
    }
    checks++;
    const server = await checkServerSystems(browser);
    if (server.length) {
      failed++;
      console.log('✗ server systems');
      for (const e of server) console.log(`    ${e}`);
    } else {
      console.log('✓ server systems  empty server offers Add system and the import; Linux host with key; preset pages after the overview; Docker page, container log, scrolling, mouse wheel; rename from another display → snapshots/server-*.png');
    }
    checks++;
    const systems = await checkSystems(browser);
    if (systems.length) {
      failed++;
      console.log('✗ systems');
      for (const e of systems) console.log(`    ${e}`);
    } else {
      console.log('✓ systems  overview tiles, tile opens a system, { } and O switch without leaking GPU objects, menu, reload keeps the view  → snapshots/systems-*.png');
    }
  } finally {
    await browser.close();
    stopPreview(preview);
  }
  if (failed) {
    console.log(`smoke: ${failed} of ${checks} checks failed`);
    process.exit(1);
  }
  console.log('smoke: ok');
  process.exit(0); // nothing may keep the run waiting once every check passed
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
