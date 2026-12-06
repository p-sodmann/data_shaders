# ADR-0013: Docker containers of a Linux host

Status: accepted · 2026-12-05. Extends [ADR-0009](0009-linux-hosts.md) (mars-agent) and the
Linux host preset of [ADR-0012](0012-systems-database.md).

## Context

A Linux host in MARS shows CPU, memory, disk and network. The hosts it watches mostly run
Docker: paperless runs paperless-ngx, Traefik, a print service, MARS itself, and Watchtower
updates them every night. The user wants to see, per container, whether it is operational,
whether it runs the current version, and more: health, restarts, CPU and memory, grouped by
Compose stack.

## Decision

### Where the agent reads it

- mars-agent reads the **Docker Engine API**, GET requests only, at `MARS_DOCKER_URL`:
  `http://127.0.0.1:2375` (the default compose file) or `unix:///var/run/docker.sock`. Unset,
  the agent reports no containers, as before.
- **Through a socket proxy.** Read access to the Docker socket is effectively root on the host,
  even when it is mounted read-only. `agent/compose.yaml` therefore runs
  [docker-socket-proxy](https://github.com/Tecnativa/docker-socket-proxy) next to the agent, on
  `127.0.0.1:2375`, allowing only `GET` on containers and images (`CONTAINERS=1 IMAGES=1
  POST=0`, everything else off). The agent never sees the socket.
- The Docker readings run in a background thread every 5 s (list, inspect, one-shot stats),
  and each push sends the latest snapshot. The 1 s host readings stay as they are.

### Is it the current version?

Two checks, each reported separately:

- **local**, every 5 s: the container runs the image its tag points to on this host now
  (`Image` of the container = `Id` of `GET /images/<Config.Image>/json`). A pulled image whose
  container wasn't recreated reads 0.
- **registry**, every 6 h per image (`MARS_REGISTRY_EVERY`, seconds; `0` turns it off): a `HEAD`
  of the tag's manifest at its registry, with an anonymous bearer token where the registry asks
  for one, compared with the image's `RepoDigests`. Docker Hub doesn't count `HEAD` requests as
  pulls. Images without a registry digest (built locally) or pinned by digest are left out:
  unknown, not outdated. A failed check keeps the last answer for one more interval, then drops
  it. A pull changes the image's `RepoDigests`: the cached answer then no longer
  counts, and the registry is asked again on the next refresh.

### Metrics

Labels on every series: `container` (name), `project` and `service` (Compose labels, empty if
none). The gateway adds `station` and `instance` as for every push.

| Name | Type | |
| --- | --- | --- |
| `mars_container_info{image, image_id, state, health}` | gauge 1 | `image_id`: the image it runs, 12 hex digits (a new one when it is recreated on a new image); `state`: running, restarting, paused, exited, created, dead; `health`: healthy, unhealthy, starting, none |
| `mars_container_started_seconds` | gauge | Unix time the container last started |
| `mars_container_restarts_total` | counter | Docker's restart count |
| `mars_container_exit_code` | gauge | of the last exit; only for a container that isn't running |
| `mars_container_image_current{check}` | gauge 0/1 | `check` = `local` or `registry`; a check that can't tell is absent |
| `mars_container_cpu_ratio` | gauge | CPU time per second, 1 = one core |
| `mars_container_memory_bytes`, `mars_container_memory_limit_bytes` | gauge | usage without page cache; the limit only when one is set |

No recording rules: the display reads these raw series every 5 s, outside the 1 s live query.

### The display

- The Prometheus source reads `{__name__=~"mars_container_.+", station}` every 5 s into
  `store.containers`: one row per container and instance, with its derived state:
  - **ok**: running, and healthy or without a healthcheck;
  - **warn**: starting, restarting, unhealthy, paused, or outdated (either check);
  - **crit**: exited with a code other than 0, or dead;
  - **off**: exited 0 or created (stopped on purpose).
  In this version containers don't move the station's alarm lamp.
- **Container events** (amended 2026-12-06): what happened to a container between two readings:
  `UPDATED` (same name, new `image_id`: Watchtower or `compose up` on a new image), `RESTARTED`
  (a new start time; amber with Docker's restart count when its restart policy did it),
  `STOPPED` / `EXITED n`, `UNHEALTHY` / `RECOVERED`, `UPDATE AVAILABLE`, `PULLED, NOT
  RECREATED`, `NEW`, `REMOVED`. They go to `store.containerEvents` and, prefixed `DOCKER`, to
  the station's event log. When a station's first container list arrives, the source replays
  the last 24 h of `mars_container_info`, `_started_seconds` and `_exit_code` (1 min steps), so
  the night's updates are there in the morning. Version events are live only.
- The event log has an option `only` (`all`, `containers`). The Docker page's log is a
  **Container log**: container events only, `HH:MM` stamps, type sized for container names.
- A new instrument, **Containers** (`containers`): a dot-matrix table grouped by Compose
  project. Each project gets a header line with its worst state, then one line per container:
  lamp, name, uptime, restarts, CPU, memory, and a version mark (`✓` current, `L` pulled but not
  recreated, `R` newer in the registry, blank unknown). Option `group` (by project, or flat).
- The **Linux host** and **Fleet** presets get a fifth page, **Docker**: the containers table
  over most of the deck, with the event log and the nodes beside it. Systems on these presets
  get it automatically (ADR-0012).
- The overview tile's caption adds `n/m containers ok` when a system has containers.

## Consequences

- The agent gets threads and network calls to registries it didn't have. Both stop when
  `MARS_DOCKER_URL` is unset, and registry calls stop with `MARS_REGISTRY_EVERY=0`.
- Image and container names reach Prometheus and the display. They are already visible to
  anyone with access to the display's LAN; the push key is unchanged.
- Per-container CPU and memory cost one stats call per container every 5 s (one-shot, without
  Docker's one-second sampling wait).
- Podman's Docker-compatible API should work through `MARS_DOCKER_URL`; it isn't tested.
