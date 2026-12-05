# Step 16: Docker containers of a Linux host

Status: done (live check on paperless pending deploy)
Depends on: 15
Read first: [ADR-0009](../adr/0009-linux-hosts.md), [ADR-0010](../adr/0010-push-gateway.md),
[ADR-0012](../adr/0012-systems-database.md), [ADR-0013](../adr/0013-containers.md)

## Goal

A Linux host's system shows its Docker containers: whether each one is operational, whether it
runs the current image (locally and upstream), its health, restarts, CPU and memory, grouped by
Compose stack.

## Decisions

- User, 2026-12-05: a Docker state for the Linux host preset: operational, current version,
  and more.
- User, 2026-12-05: version = local and registry checks; access through a socket proxy; health
  and restarts, CPU and memory, and Compose grouping.

## Plan

1. **Agent:** `docker.py`: an Engine API client (TCP or unix socket, stdlib), a 5 s collector
   thread (list, inspect, images, one-shot stats, CPU from successive samples), a registry
   checker (6 h, anonymous bearer tokens, `HEAD` manifests), and the exposition of ADR-0013.
   Options `MARS_DOCKER_URL` and `MARS_REGISTRY_EVERY`. Tests with a fake Engine API and a fake
   registry.
2. **Agent compose:** a `docker-proxy` service (docker-socket-proxy, GET on containers and images
   only) on `127.0.0.1:2375`, and the agent pointed at it.
3. **Web data:** in the Prometheus source, a 5 s container query into `store.containers`, state
   derivation, and log lines on state changes. Tests.
4. **Web instrument:** `containers` in the registry (dot-matrix table, grouped by project), the
   Docker page in the Linux host and Fleet presets, and container counts on the overview tile.
5. **Docs:** agent README, ADR-0009 note, web README instruments, deploy, CHANGELOG.

## Acceptance criteria

- [ ] On paperless, the Docker page lists every container grouped by its Compose project, with
      the right state, health, restarts, CPU and memory.
- [ ] A container whose image was pulled but not recreated reads `L`. One with a newer image in
      its registry reads `R`. A locally built one shows no mark.
- [ ] Stopping a container turns its line off (exit 0) or crit (exit ≠ 0) within 10 s and logs
      it.
- [ ] The agent can't reach the Docker socket itself, and the proxy refuses POST.
- [x] Without `MARS_DOCKER_URL` the agent behaves as before.
- [x] `scripts/check.sh` passes (promtool and compose steps not run locally: Podman was down).

## Handoff

### Built

- **Agent:** [agent/src/mars_agent/docker.py](../../agent/src/mars_agent/docker.py): Engine API
  client (http or unix socket, GET only, 404 → `None`), reference parsing (Docker Hub defaults),
  anonymous-token registry `HEAD` checks, the 5 s collector thread, CPU from successive one-shot
  stats, memory without inactive page cache, and the ADR-0013 exposition. `cli.py`: options
  `--docker-url` / `MARS_DOCKER_URL` and `--registry-every` / `MARS_REGISTRY_EVERY`; push and
  serve append the containers to the host's text.
- **Agent compose:** `docker-proxy` (tecnativa/docker-socket-proxy, `CONTAINERS=1 IMAGES=1
  POST=0`, socket read-only, `127.0.0.1:2375`); the agent defaults `MARS_DOCKER_URL` to it.
- **Web data:** [web/src/data/containers.js](../../web/src/data/containers.js) (query, parse,
  levels, log lines, counts); `store.containers` / `setContainers`; the Prometheus source polls
  every 5th tick.
- **Web instrument:** [web/src/instruments/containers.js](../../web/src/instruments/containers.js),
  registry entry `containers` (option `group`), a `✓` glyph in the 5×7 font, the Docker page in
  `linux-fleet.json` (so both host presets get it), and `n/m containers ok` on the overview
  tile.
- **Tests:** agent `tests/test_docker.py` (9 cases with a fake Engine API and registry); web
  `test/containers.test.js` (8); smoke: the server-systems check feeds container series, opens
  `06 DOCKER`, checks the caption and the overview tile.

### Deviations

- Docker statuses that the Engine API reports with `removing` are shown as warn (anything not
  running and not exited/created/dead).
- The uptime column says `EXIT 255`, `UNHEALTH`, `RESTART` or `CREATED` instead of an uptime when
  that is the news.

### Surprises

- The 5×7 font had no check mark; a `✓` glyph was added.
- `EXIT 255` didn't fit a 6-character column in the first screenshot.

### Verification

```
agent$ uv run pytest -q                       26 passed
agent$ uv run ruff check . && ruff format --check .   All checks passed
gateway$ uv run pytest -q                     35 passed
web$ npx vitest run                           Tests 205 passed (205)
web$ npm run smoke                            smoke: ok (incl. server systems with the Docker page)
```

Still to check on paperless: the acceptance items above that need a real host (proxy refusing
POST, a stopped container within 10 s, `L`/`R` marks).
