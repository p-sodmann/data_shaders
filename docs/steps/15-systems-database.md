# Step 15: Systems in the database, overview first, pages from presets

Status: done (live check on paperless pending deploy)
Depends on: 14
Read first: [ADR-0005](../adr/0005-config-document.md), [ADR-0010](../adr/0010-push-gateway.md),
[ADR-0011](../adr/0011-systems.md), [ADR-0012](../adr/0012-systems-database.md)

## Goal

A display served by a MARS server always opens on the overview of every monitored system.
Choosing one shows that system's pages, generated from its preset. Systems, their keys and
their settings live in SQLite in the gateway, so every display shows the same thing and no
browser can silently override the server.

## Decisions

- User, 2026-12-05: overview always page 1, then the pages of the selected device or stack
  (one or several devices or instances); a small database for systems and their config;
  presets like the Raspberry Pi monitoring now, more device kinds later.
- User, 2026-12-05: SQLite in the gateway rather than a MariaDB or Postgres container.
- Made in this step (ADR-0012): presets are web code and systems reference them by id; making a
  pushed system makes its key, with the system id as the station; the browser keeps only view
  state; `?config=` links stay as a read-only path.

## Plan

1. **Gateway: store.** `gateway/src/mars_gateway/db.py`: open `/data/mars.db` (WAL), migrate
   by `PRAGMA user_version`, tables `systems`, `keys` and `meta`. Import `keys.json` once.
   `KeyStore` keeps its interface on top of the table. Tests: the import, migrations, `rev`
   conflicts, and concurrent writers.
2. **Gateway: API.** The routes of ADR-0012 in `cli.py`, with an ETag on `GET /api/systems`.
   `POST` with a push preset returns the token once. `DELETE` revokes the system's keys. Add a
   `mars-gateway import <file>` subcommand.
3. **Caddy and dev proxy.** Route `/api/systems*` like `/api/keys*` (behind basic auth), and
   the same in the Vite dev proxy.
4. **Web: presets.** In `presets.js`, add the preset registry (`linux-host`, `fleet`,
   `service`, `demo`) and `cartridgeOf(system)`, which turns a system row into a cartridge
   (stations from the preset unless set, pages from the preset unless `custom`). Unit tests:
   each preset gives a valid document for a sample system, and the `linux-host` pages equal
   `linux-fleet.json`'s.
5. **Web: systems source.** `config/systems.js` loads from the API (load order of ADR-0012),
   polls with `If-None-Match`, and writes with `rev`. `store.js` saves through the API
   instead of localStorage, with undo in memory. Without the API, show the demo, read-only.
6. **Web: navigation.** The overview is page 1 and a system's pages are 2…n. `1` returns
   to the overview, and the selected system and page go in `mars.view`. The tile press and
   `{` / `}` work as before.
7. **Web: add system.** On the overview with the housing open: **Add system** → name and
   preset → for a push preset, the key is shown once with the agent's `.env` lines to copy.
   Rename, reorder and remove (second press) live on the same plate. Editing a preset
   system's layout asks to make it `custom`.
8. **Web: import.** When the server has no systems and the browser holds documents, show
   **Import this display's layouts**.
9. **Docs.** ADR-0012 → accepted. ADR-0005/0011 notes, deploy README (backup of
   `mars.db`), web README, tutorial (add a Pi = Add system → `linux-host`), and the CHANGELOG.

## Acceptance criteria

- [x] A fresh server opens on an empty overview with **Add system**. Adding a `linux-host`
      system shows a key, and an agent pushing with it lights that system's tile within seconds,
      with no station id typed anywhere. *(Gateway test: the new key pushes as the system's
      station; smoke test: tile, key, pages. The tile lighting from a real agent is the live
      check on paperless.)*
- [x] Opening the system shows the four Raspberry Pi pages as pages 2–5, and `1` returns to
      the overview.
- [x] A change made on one display (rename, thresholds) shows on a second display within
      10 s. Two concurrent edits give a 409 and a notice, not a lost write.
- [x] A browser with an old `mars.config` doesn't override the server. On an empty server it
      offers the import, and the imported layout runs as a `custom` system.
- [x] Keys made before this step keep working after the `keys.json` import.
- [x] `?config=` links and the examples still load read-only, and the smoke test passes.
- [x] `/api/systems*` sits behind `MARS_BASIC_AUTH`, and `/push/*` stays outside it.
- [ ] `scripts/check.sh` passes. *(Its parts ran separately, see Verification: Podman wasn't
      running on the dev machine for the compose and promtool steps; CI runs the whole script.)*

## Out of scope

- New data feeds (3D printer, SNMP). A preset may only use data the existing sources give.
- Login and users beyond basic auth.
- Editing presets from the display.

## Handoff

### Built

- **Gateway:** [db.py](../../gateway/src/mars_gateway/db.py) (SQLite, WAL, `PRAGMA user_version`
  migrations, one-time `keys.json` import), [systems.py](../../gateway/src/mars_gateway/systems.py)
  (rows, `rev` conflicts, ETag, order, delete with its keys, document import),
  [keys.py](../../gateway/src/mars_gateway/keys.py) on the database with `system_id`,
  [cli.py](../../gateway/src/mars_gateway/cli.py) routes of ADR-0012, `--db`, and
  `mars-gateway import`. 15 new tests ([test_systems.py](../../gateway/tests/test_systems.py)).
- **Web:** presets and `cartridgeOf` / `overridesOf` in
  [presets.js](../../web/src/config/presets.js) (Linux host = `linux-fleet.json`),
  [server.js](../../web/src/config/server.js) (API client), `persist` / `replace` in the doc store,
  `startServerSystem` / `createServerRack` / `localDocuments` and the load order in
  [runtime.js](../../web/src/runtime.js), overview as page 1 and Add system in
  [App.jsx](../../web/src/App.jsx) and [AddSystem.jsx](../../web/src/ui/AddSystem.jsx), move and
  server remove on the System plate. 11 new unit tests, smoke check *server systems*.
- **Deploy:** Caddy and the Vite proxy route `/api/systems*` (behind basic auth).
- **Docs:** ADR-0012 accepted with amendments, notes in ADR-0005/0011, gateway, web and deploy
  READMEs, CHANGELOG.

### Deviations (written into ADR-0012)

- Without the gateway the display keeps ADR-0011's local path instead of a read-only demo, so
  dev servers, static hosts and the existing smoke checks work unchanged.
- Edited pages don't make a system `custom`: they are stored as its override and **Preset
  pages** clears them. `custom` is only for imports.
- `POST /api/systems` takes `key: true` from the display, since the gateway doesn't know which
  presets push.
- `mars.system` now remembers the last *system* (the overview's page keys follow it); the
  overview is where every display starts.

### Surprises

- The Add tile unmounted the moment the first system existed (the server was no longer
  empty), before it could show the key; it now stays up from Add until Done.
- Vite's preview proxies `/api/systems` to a gateway that isn't there and Chromium logs the 500
  as a console error; the smoke test answers it like a static host's SPA fallback.

### Verification

```
gateway$ uv run --group dev pytest -q        35 passed
gateway$ uv run --group dev ruff check . && ruff format --check .   All checks passed
web$ npx vitest run                          Tests 197 passed (197)
web$ npm run smoke                           smoke: ok (17 checks, incl. server systems)
```
