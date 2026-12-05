# ADR-0011: Several systems on one display, each its own cartridge

Status: accepted · 2026-12-05. Extends [ADR-0005](0005-config-document.md): a display can now
carry several config documents.

## Context

A display has always loaded exactly one config document, with one station manager and one
Prometheus URL. The user wants one display to monitor unrelated things, such as a Raspberry Pi
fleet and a 3D printer. Each thing keeps its own layout. A selector switches between them, and
an overview shows them all at once, with a click opening one.

There were two ways to model this:

1. **Groups in one document.** Add a `systems` list to the document, and have each page belong
   to one system. This needs a v2 schema, one namespace for every station and page id, and one
   Prometheus URL.
2. **One cartridge per system.** Each system is a whole document: its own stations, pages,
   Prometheus URL, undo history and remembered page.

## Decision

- **Option 2.** A system is a cartridge, and the document schema does not change. A system
  can be exported, imported or loaded from an example like any document. Station and page ids
  only have to be unique within their own system.
- **Which systems a display has** (`web/src/config/systems.js`), first match wins:
  1. `?config=<url>` or the legacy station parameters. That one document is the only system,
     and the list is fixed: a kiosk link shows what it names.
  2. `localStorage["mars.systems"]`: `[{ id, name, url? }]`, written once a system is added,
     renamed or removed on this display.
  3. `/config/systems.json`: `{ "systems": [{ "id", "name", "url"? }] }` on the config volume.
  4. One unnamed system, `main`. This is the single document every display had before.
- **Storage keys stay compatible.** System `main` keeps `mars.config`, `/config/mars.json`,
  `mars.undo@mars.config` and `mars.page`, so an existing display finds its document, undo
  history and page unchanged. Any other system `<id>` uses its own keys:

  | What | Key |
  | --- | --- |
  | Document | `mars.config#<id>` |
  | Undo history | `mars.undo@mars.config#<id>` |
  | Server copy | `/config/<id>.json`, or the `url` from the list |
  | Remembered page | `mars.page@<id>` |

- **Station archives are kept apart.** Almanac records outside `main` get an `@<id>` suffix on
  their key (`stationHistoryKey`), so two systems with the same station entry never share a
  record.
- **Naming.** An unnamed system (`main` without a list) is named after its document: the
  station's name, or `N STATIONS`. A display with one system therefore looks exactly as
  before.
- **Every system keeps running** (`web/src/runtime.js`, one store and one station manager
  each). This keeps the overview's lamps and boards live and means switching never reloads a
  tape. Systems are few, and a manager already handles its own Prometheus URL and alerts.
- **The display.** It has one canvas and engine, using the first system's `fps` and `dpr`.
  - The System plate in the header names what is on screen. Pressing it drops down the list:
    the overview, then each system with its lamp.
  - With the housing open, the list also adds systems (on the built-in document), renames them
    and removes them. Remove asks for a second press; the last system stays.
  - The overview gives each system one module: its alarm lamp (the worst station), an EXT
    lamp, its counts, and a live station board.
  - `?system=<id|overview>` picks the first view. Otherwise the display opens on the view it
    showed last (`mars.system`).
- **Keys:**
  - `O` toggles the overview, and `{` / `}` step through systems.
  - On the overview, `1`–`9` open systems and `E` manages the list.
  - Inside a system, every key works as before.

- *(ADR-0012, 2026-12-05.)* On a MARS server the list comes from `/api/systems` instead, page
  1 is always the overview (a display starts on it; `mars.system` now remembers the last
  system, not the last view), and a system's pages follow as 2…n.

## Consequences

- A system's view is keyed on the system, so switching starts afresh on that system's own
  page. Its stations go on running underneath. The smoke test checks that switching leaks no
  GPU objects.
- Cross-station instruments (`'*'`) see only their own system's stations.
- A list from `/config/systems.json` that doesn't name `main` leaves an existing
  `mars.config` unused, though it is not deleted.
- Systems made from a 3D printer's own data (temperatures, print progress) need a data source
  of their own. That is a later step. Until then, such a system uses the existing sources,
  such as `mars-agent` on the printer's host.
