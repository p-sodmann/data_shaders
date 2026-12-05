# ADR-0012: Systems live in a database on the server, pages come from presets

Status: accepted · 2026-12-05 (step 15; amended while building it, marked *built:*). Supersedes the load order of [ADR-0005](0005-config-document.md)
and the system list of [ADR-0011](0011-systems.md) for displays served by a MARS server.
Neither schema changes: a system still runs as a cartridge.

## Context

Running MARS on a real host (paperless, a Raspberry Pi-class arm64 machine) showed that the
configuration is hard to reason about:

- **The browser wins.** A document saved in one browser's localStorage beats
  `/config/mars.json`. A fixed server file, or a restart, changes nothing on a display that
  once saved a layout, and two displays drift apart.
- **Names are matched by hand.** A push key decides its station (`fleet-01`), and a station
  entry has to name exactly that Prometheus station. One typo (`fleet`) leaves the
  station "stale · no data", with nothing pointing at the cause.
- **Pages are assembled by hand.** Every device kind needs a hand-built document, though the
  same few layouts keep recurring (the Raspberry Pi pages of `linux-fleet.json`, the five
  standard pages of a probed service).

The user wants an overview as page 1, always, then the pages of the selected device or stack,
generated from presets ("like we monitor the Raspberry Pi now"), with more device kinds added
later. The configuration goes in a small database on the server.

## Decision

### Where it lives

- **SQLite in the gateway**, one file at `/data/mars.db` on the existing `gateway-data`
  volume. It uses Python's stdlib `sqlite3` in WAL mode, with no new container and no
  credentials. A backup is a copy of one file (`sqlite3 mars.db .backup`).
- The gateway already serves `/api/keys` behind the display's basic auth, and its volume
  already holds `keys.json`. It becomes the config API too. The keys move into the same
  database (imported from `keys.json` once; the file is renamed `keys.json.imported`).
- A server database could replace SQLite later behind the same API. Nothing outside
  `gateway/` touches SQL.

### What a system is

A **system** is one monitored device or stack: a Raspberry Pi, a fleet of hosts on one key,
or a service with its probe. It has:

| Column | |
| --- | --- |
| `id` | `[a-z][a-z0-9-]{0,31}`, also its push station when the preset makes a key |
| `name` | shown on the overview and the system plate |
| `preset` | the id of a preset in `web/src/config/presets.js`, or `custom` |
| `position` | order on the overview, 1-based |
| `settings` | JSON: thresholds, SLO, home, preset options (validated by the web's zod schema) |
| `stations` | JSON: station entries ([ADR-0005](0005-config-document.md)); empty means the preset's |
| `pages` | JSON or NULL: NULL means the preset's pages; set only for `custom` (imported documents) |
| `rev` | integer, bumped on every write |

A key may belong to a system (`keys.system_id`). Making a system whose preset is fed by push
makes its key in the same request, and its station is the system id, so the names can't
disagree.

### Presets

A preset is code in the web, not data: `{ id, name, description, feed, stations(system),
pages(system) }`. `feed` is `push` (needs a key), `pull` (names a Prometheus station) or `sim`.
The first presets:

- `linux-host`: one host running mars-agent; the pages of `linux-fleet.json`
  (Fleet, Nodes, Signal, Almanac, and Docker since [ADR-0013](0013-containers.md)). This is what paperless runs today.
- `fleet`: the same pages for several hosts pushing with one key, so one station has many
  nodes.
- `service`: a service instrumented with mars-probe; the five standard pages
  (`standardPages`).
- `demo`: a simulated station on the standard pages, for trying MARS without a server.

Presets improve with releases, and every system on a preset gets the new pages.
*Built:* editing a system's pages stores them in `pages` and the system keeps its preset (it
still names its kind); **Preset pages** on the service panel sets `pages` back to NULL. Stations
work the same way. `custom` is for imported documents, which have no preset.

### The display

- **Page 1 is always the overview** ([ADR-0011](0011-systems.md)'s tiles), built from the
  systems in the database. It is not part of any document and can't be removed.
- Selecting a system (a tile, its number key, `{` / `}`) shows its pages as pages 2…n. The page
  keys keep working, and `1` always returns to the overview.
- **Load order**, first match wins:
  1. `?config=<url>` or the legacy parameters: that one document, read-only, no overview
     (kiosk links, examples, the smoke test).
  2. `GET /api/systems`: the server's systems. This is the normal case.
  3. *Built:* this browser's own documents, as in [ADR-0011](0011-systems.md) (a dev server, a
     static host, or the smoke test without the gateway), editable as before. The server wins
     whenever it answers.
- The browser keeps **only view state**: the open system and page (`mars.view`), the finish
  and the motion settings. `mars.config`, `mars.config#<id>` and `mars.systems` are no longer
  read once the server answers, except by the one-time import below.
- **Undo** becomes per-session (in memory). The history in localStorage goes, since the
  server is the source of truth.
- Displays pick up each other's changes by polling `GET /api/systems` with `If-None-Match`
  every 10 s. A write carries the `rev` it was based on, and a stale `rev` is answered with
  409; the display then reloads that system and says so.

### API

All routes go through Caddy behind `MARS_BASIC_AUTH`, as `/api/keys` does now.

```
GET    /api/systems                  {systems: [...], etag}
POST   /api/systems                  {name, preset, id?, key?} → system, and {token} once with key
                                     (the display sends key: true for presets fed by push)
PATCH  /api/systems/<id>             {rev, name?, settings?, stations?, pages?, preset?}
PUT    /api/systems/order            {ids: [...]}
DELETE /api/systems/<id>             also revokes its keys (after a second press on the display)
POST   /api/systems/import           {document, name?} → a custom system from a cartridge
```

### Migration

- When the server has no systems and the browser has `mars.config` or `mars.config#<id>`, the
  overview offers **Import this display's layouts**. Each document becomes a `custom` system,
  and the localStorage entries are kept until the user removes them.
- `mars-gateway import <file.json>` does the same from a shell, for `/config/mars.json` and
  `/config/<id>.json`.
- `/config/` stays served for `?config=` links and examples.

## Consequences

- One display state per server. A wall display and a laptop show the same systems, and a
  fix made on either reaches both.
- The gateway gains a schema and its migrations (`PRAGMA user_version`). It stays one process
  and one volume.
- The web loses the localStorage document path for served displays. The cartridge format,
  export and import stay as the exchange format.
- Without the gateway (`npm run dev`, a static host) the display runs on the browser's own
  documents as before; only a server has presets and Add system.
- A new device kind is a new preset in the web, plus, if its data is new, a new feed (the
  3D printer of ADR-0011 is still a later step).
