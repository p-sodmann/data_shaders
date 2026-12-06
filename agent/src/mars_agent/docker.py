"""Docker containers of this host (ADR-0013), read from the Engine API with GET requests only.

The API is reached at `MARS_DOCKER_URL`: `http://127.0.0.1:2375` (the socket proxy of the
default compose file, which allows nothing but GET on containers and images) or
`unix:///var/run/docker.sock`. A background thread refreshes the snapshot every few seconds;
each push or scrape renders the latest one, so a slow Docker never delays the host readings.

Whether a container runs the current version is checked twice:

- local: the container's image is the one its tag points to on this host now;
- registry: the tag's manifest digest at its registry is one of the image's RepoDigests
  (HEAD requests with an anonymous bearer token, every `registry_every` seconds per image).
"""

from __future__ import annotations

import calendar
import http.client
import json
import re
import socket
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass, field

DOCKER_HUB = "registry-1.docker.io"
MANIFEST_TYPES = ", ".join(
    [
        "application/vnd.oci.image.index.v1+json",
        "application/vnd.docker.distribution.manifest.list.v2+json",
        "application/vnd.docker.distribution.manifest.v2+json",
        "application/vnd.oci.image.manifest.v1+json",
    ]
)


class _UnixConnection(http.client.HTTPConnection):
    def __init__(self, path: str, timeout: float):
        super().__init__("localhost", timeout=timeout)
        self._path = path

    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.settimeout(self.timeout)
        self.sock.connect(self._path)


class Engine:
    """GET-only client of the Docker Engine API at `url` (http://host:port or unix:///path)."""

    def __init__(self, url: str, timeout: float = 5.0):
        u = urllib.parse.urlsplit(url)
        if u.scheme == "unix":
            self._connect = lambda: _UnixConnection(u.path, timeout)
        elif u.scheme == "http":
            self._connect = lambda: http.client.HTTPConnection(
                u.hostname, u.port or 2375, timeout=timeout
            )
        else:
            raise ValueError(f"MARS_DOCKER_URL {url!r}: want http://host:port or unix:///path")

    def get(self, path: str):
        conn = self._connect()
        try:
            conn.request("GET", path)
            res = conn.getresponse()
            body = res.read()
            if res.status == 404:
                return None
            if res.status != 200:
                raise OSError(f"docker {path}: {res.status} {body[:200].decode(errors='replace')}")
            return json.loads(body)
        finally:
            conn.close()


def parse_reference(ref: str) -> tuple[str, str, str | None]:
    """An image reference → (registry host, repository, tag); tag None when pinned by digest.

    "redis:8" → ("registry-1.docker.io", "library/redis", "8");
    "ghcr.io/p-sodmann/mars-web:edge" → ("ghcr.io", "p-sodmann/mars-web", "edge").
    """
    name, digest = (ref.split("@", 1) + [None])[:2]
    first, _, rest = name.partition("/")
    if rest and ("." in first or ":" in first or first == "localhost"):
        host, path = first, rest
    else:
        host, path = DOCKER_HUB, name
    tag = None
    if ":" in path.rsplit("/", 1)[-1]:
        path, tag = path.rsplit(":", 1)
    if host in ("docker.io", "index.docker.io"):
        host = DOCKER_HUB
    if host == DOCKER_HUB and "/" not in path:
        path = f"library/{path}"
    if digest:
        return host, path, None
    return host, path, tag or "latest"


class Registry:
    """The manifest digest of a tag, with anonymous bearer tokens where a registry asks."""

    def __init__(self, timeout: float = 10.0, opener=urllib.request.urlopen):
        self.timeout = timeout
        self._open = opener

    def _request(self, url: str, token: str | None, method: str = "HEAD"):
        headers = {"Accept": MANIFEST_TYPES}
        if token:
            headers["Authorization"] = f"Bearer {token}"
        return self._open(
            urllib.request.Request(url, method=method, headers=headers), timeout=self.timeout
        )

    def _token(self, challenge: str) -> str | None:
        if not challenge.lower().startswith("bearer "):
            return None
        params = dict(re.findall(r'(\w+)="([^"]*)"', challenge))
        realm = params.pop("realm", None)
        if not realm:
            return None
        url = f"{realm}?{urllib.parse.urlencode(params)}"
        with self._open(urllib.request.Request(url), timeout=self.timeout) as r:
            data = json.loads(r.read())
        return data.get("token") or data.get("access_token")

    def digest(self, host: str, repo: str, tag: str) -> str | None:
        url = f"https://{host}/v2/{repo}/manifests/{tag}"
        token = None
        for _ in range(2):
            try:
                with self._request(url, token) as r:
                    return r.headers.get("Docker-Content-Digest")
            except urllib.error.HTTPError as e:
                if e.code != 401 or token is not None:
                    raise
                token = self._token(e.headers.get("WWW-Authenticate", ""))
                if token is None:
                    raise
        return None


@dataclass
class Container:
    name: str
    project: str
    service: str
    image: str
    state: str
    health: str
    image_id: str = (
        ""  # the image it runs, 12 hex digits: changes when it is recreated on a new image
    )
    started: float | None = None
    restarts: int = 0
    exit_code: int | None = None
    current: dict[str, int] = field(default_factory=dict)  # check → 1/0
    cpu_ratio: float | None = None
    memory_bytes: int | None = None
    memory_limit_bytes: int | None = None


def _iso_seconds(text: str | None) -> float | None:
    """Docker's RFC 3339 times with nanoseconds → Unix seconds; its zero time → None."""
    if not text or text.startswith("0001-"):
        return None
    m = re.match(r"(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d):(\d\d)(\.\d+)?(Z|[+-]\d\d:\d\d)$", text)
    if not m:
        return None
    y, mo, d, h, mi, s = (int(x) for x in m.groups()[:6])
    frac = float(m.group(7) or 0)
    tz = m.group(8)
    offset = (
        0 if tz == "Z" else (1 if tz[0] == "+" else -1) * (int(tz[1:3]) * 3600 + int(tz[4:6]) * 60)
    )
    return calendar.timegm((y, mo, d, h, mi, s)) + frac - offset


def memory_used(stats: dict) -> int | None:
    """Usage without page cache, as `docker stats` counts it."""
    mem = stats.get("memory_stats") or {}
    usage = mem.get("usage")
    if usage is None:
        return None
    detail = mem.get("stats") or {}
    cache = detail.get("inactive_file", detail.get("total_inactive_file", 0))
    return max(0, usage - cache)


class Docker:
    """The containers of this host, refreshed every `every` seconds in a background thread."""

    def __init__(
        self,
        engine: Engine,
        registry: Registry | None = None,
        every: float = 5.0,
        registry_every: float = 6 * 3600,
        clock=time.monotonic,
        wall=time.time,
    ):
        self.engine = engine
        self.registry = registry
        self.every = every
        self.registry_every = registry_every
        self._clock = clock
        self._wall = wall
        self._lock = threading.Lock()
        self._containers: list[Container] = []
        self._cpu_prev: dict[str, tuple[float, float]] = {}  # id → (container ns, wall s)
        self._digests: dict[str, tuple[str | None, float]] = {}  # ref → (digest, checked at)
        # ref → the local RepoDigests the last answer was compared with: a pull changes them,
        # and the cached answer then says nothing about the new image until checked again
        self._checked_against: dict[str, tuple[str, ...]] = {}
        self._next_check: dict[str, float] = {}  # ref → when to ask its registry again
        self._budget = 0  # registry checks left in this refresh
        self.error: str | None = None
        self._stop = threading.Event()

    def snapshot(self) -> list[Container]:
        with self._lock:
            return list(self._containers)

    def start(self) -> None:
        threading.Thread(target=self._run, name="mars-docker", daemon=True).start()

    def stop(self) -> None:
        self._stop.set()

    def _run(self) -> None:
        while not self._stop.is_set():
            try:
                self.refresh()
                self.error = None
            except Exception as e:  # Docker away or the proxy refusing: report, keep trying
                if str(e) != self.error:
                    print(f"mars-agent: docker: {e}", file=sys.stderr, flush=True)
                self.error = str(e)
                with self._lock:
                    self._containers = []
            self._stop.wait(self.every)

    # A few registry checks per refresh at most, so the first one after a start doesn't hold up
    # the containers behind a slow registry; the rest follow in the next refreshes.
    REGISTRY_PER_REFRESH = 2
    RETRY_AFTER = 1800  # a failed check is tried again after half an hour

    def _registry_current(self, ref: str, repo_digests: list[str]) -> int | None:
        if not self.registry or not self.registry_every:
            return None
        host, repo, tag = parse_reference(ref)
        if tag is None or not repo_digests:
            return None  # pinned by digest, or built here: nothing to compare with
        now = self._clock()
        local = tuple(sorted(repo_digests))
        pulled = ref in self._checked_against and self._checked_against[ref] != local
        if pulled:
            self._next_check[ref] = 0  # a new image here: ask again now
        if now >= self._next_check.get(ref, 0) and self._budget > 0:
            self._budget -= 1
            try:
                self._digests[ref] = (self.registry.digest(host, repo, tag), now)
                self._checked_against[ref] = local
                self._next_check[ref] = now + self.registry_every
            except Exception:
                self._next_check[ref] = now + min(self.registry_every, self.RETRY_AFTER)
        digest, checked = self._digests.get(ref, (None, 0.0))
        # an answer older than two intervals (its registry failing since) no longer counts,
        # nor one about the image this host had before a pull
        if not digest or now - checked >= 2 * self.registry_every:
            return None
        if self._checked_against.get(ref) != local:
            return None
        return int(any(d.endswith("@" + digest) for d in repo_digests))

    def _cpu(self, cid: str, stats: dict) -> float | None:
        usage = ((stats.get("cpu_stats") or {}).get("cpu_usage") or {}).get("total_usage")
        if usage is None:
            return None
        now = self._clock()
        prev = self._cpu_prev.get(cid)
        self._cpu_prev[cid] = (usage, now)
        if not prev or now <= prev[1] or usage < prev[0]:
            return None
        return (usage - prev[0]) / 1e9 / (now - prev[1])

    def refresh(self) -> list[Container]:
        self._budget = self.REGISTRY_PER_REFRESH
        out: list[Container] = []
        images: dict[str, dict | None] = {}
        seen = set()
        for c in self.engine.get("/containers/json?all=1") or []:
            cid = c["Id"]
            info = self.engine.get(f"/containers/{cid}/json")
            if info is None:
                continue  # gone between list and inspect
            labels = (info.get("Config") or {}).get("Labels") or {}
            st = info.get("State") or {}
            ref = (info.get("Config") or {}).get("Image") or c.get("Image", "")
            state = st.get("Status", c.get("State", "unknown"))
            health = (st.get("Health") or {}).get("Status", "none")
            item = Container(
                name=(info.get("Name") or cid[:12]).lstrip("/"),
                project=labels.get("com.docker.compose.project", ""),
                service=labels.get("com.docker.compose.service", ""),
                image=ref,
                state=state,
                health=health,
                image_id=(info.get("Image") or "").removeprefix("sha256:")[:12],
                started=_iso_seconds(st.get("StartedAt")),
                restarts=int(info.get("RestartCount") or 0),
                exit_code=None
                if state in ("running", "restarting", "paused")
                else st.get("ExitCode"),
            )
            if ref not in images:
                images[ref] = self.engine.get(f"/images/{urllib.parse.quote(ref, safe='')}/json")
            image = images[ref]
            if image is not None:
                item.current["local"] = int(image.get("Id") == info.get("Image"))
                remote = self._registry_current(ref, image.get("RepoDigests") or [])
                if remote is not None:
                    item.current["registry"] = remote
            if state == "running":
                seen.add(cid)
                stats = self.engine.get(f"/containers/{cid}/stats?stream=false&one-shot=true")
                if stats:
                    item.cpu_ratio = self._cpu(cid, stats)
                    item.memory_bytes = memory_used(stats)
                    limit = (stats.get("memory_stats") or {}).get("limit")
                    # Docker reports the host's memory as the limit of an unlimited container
                    if limit and info.get("HostConfig", {}).get("Memory"):
                        item.memory_limit_bytes = limit
            out.append(item)
        for cid in list(self._cpu_prev):
            if cid not in seen:
                del self._cpu_prev[cid]
        out.sort(key=lambda x: (x.project, x.name))
        with self._lock:
            self._containers = out
        return out


def _label(v: str) -> str:
    return v.replace("\\", "\\\\").replace('"', '\\"').replace("\n", " ")


def _num(v) -> str:
    return repr(float(v)) if isinstance(v, float) else str(v)


def render(station: str, containers: list[Container]) -> str:
    """The ADR-0013 series, after the host's; empty for no containers."""
    if not containers:
        return ""
    st = f'station="{station}"'
    rows: dict[str, list[str]] = {}

    def add(name: str, c: Container, value, extra: str = "") -> None:
        base = (
            f'{st},container="{_label(c.name)}",'
            f'project="{_label(c.project)}",service="{_label(c.service)}"'
        )
        rows.setdefault(name, []).append(f"{name}{{{base}{extra}}} {_num(value)}")

    for c in containers:
        add(
            "mars_container_info",
            c,
            1,
            f',image="{_label(c.image)}",image_id="{_label(c.image_id)}"'
            f',state="{_label(c.state)}",health="{_label(c.health)}"',
        )
        if c.started is not None:
            add("mars_container_started_seconds", c, c.started)
        add("mars_container_restarts_total", c, c.restarts)
        if c.exit_code is not None:
            add("mars_container_exit_code", c, c.exit_code)
        for check, ok in sorted(c.current.items()):
            add("mars_container_image_current", c, ok, f',check="{check}"')
        if c.cpu_ratio is not None:
            add("mars_container_cpu_ratio", c, c.cpu_ratio)
        if c.memory_bytes is not None:
            add("mars_container_memory_bytes", c, c.memory_bytes)
        if c.memory_limit_bytes is not None:
            add("mars_container_memory_limit_bytes", c, c.memory_limit_bytes)

    meta = {
        "mars_container_info": ("gauge", "A container: its image, state and health"),
        "mars_container_started_seconds": ("gauge", "Unix time the container last started"),
        "mars_container_restarts_total": ("counter", "Restarts by Docker's restart policy"),
        "mars_container_exit_code": ("gauge", "Exit code of a container that isn't running"),
        "mars_container_image_current": ("gauge", "1 if the container runs the current image"),
        "mars_container_cpu_ratio": ("gauge", "CPU seconds per second, 1 = one core"),
        "mars_container_memory_bytes": ("gauge", "Memory used without page cache"),
        "mars_container_memory_limit_bytes": ("gauge", "Memory limit, when one is set"),
    }
    out = []
    for name, lines in rows.items():
        kind, help_ = meta[name]
        out += [f"# HELP {name} {help_}", f"# TYPE {name} {kind}", *lines]
    return "\n".join(out) + "\n"
