"""Containers (ADR-0013): the Engine API client, the version checks and the exposition."""

from __future__ import annotations

import io
import json
import threading
import urllib.error
from email.message import Message
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest

from mars_agent.docker import Docker, Engine, Registry, memory_used, parse_reference, render

OLD = "sha256:old"
NEW = "sha256:new"


def container(cid, name, state="running", health=None, image="redis:8", image_id=NEW, **extra):
    st = {
        "Status": state,
        "StartedAt": "2026-12-05T18:00:00.123456789Z",
        "ExitCode": extra.pop("exit", 0),
    }
    if health:
        st["Health"] = {"Status": health}
    labels = {
        "com.docker.compose.project": extra.pop("project", "paperless"),
        "com.docker.compose.service": name.split("-")[1] if "-" in name else name,
    }
    return {
        "Id": cid,
        "Name": f"/{name}",
        "Image": image_id,
        "RestartCount": extra.pop("restarts", 0),
        "State": st,
        "Config": {"Image": image, "Labels": labels},
        "HostConfig": {"Memory": 0},
    }


class FakeEngine(Engine):
    """The Engine API as a dict of path → JSON; counts requests."""

    def __init__(self, routes):
        self.routes = routes
        self.calls = []

    def get(self, path):
        self.calls.append(path)
        return self.routes.get(path)


def stats(total_ns, usage=300 << 20, cache=100 << 20):
    return {
        "cpu_stats": {"cpu_usage": {"total_usage": total_ns}},
        "memory_stats": {"usage": usage, "limit": 8 << 30, "stats": {"inactive_file": cache}},
    }


def routes(cpu_ns=0):
    web = container(
        "a1",
        "paperless-webserver-1",
        health="healthy",
        image="ghcr.io/paperless-ngx/paperless-ngx:latest",
        image_id=OLD,
    )
    redis = container("b2", "paperless-broker-1", restarts=2)
    gone = container(
        "c3",
        "ironweaver-db-1",
        state="exited",
        project="ironweaver",
        exit=255,
        image="iwdb-server:dev",
        image_id="sha256:local",
    )
    return {
        "/containers/json?all=1": [{"Id": "a1"}, {"Id": "b2"}, {"Id": "c3"}, {"Id": "d4"}],
        "/containers/a1/json": web,
        "/containers/b2/json": redis,
        "/containers/c3/json": gone,
        # d4: removed between list and inspect → None
        "/images/ghcr.io%2Fpaperless-ngx%2Fpaperless-ngx%3Alatest/json": {
            "Id": NEW,
            "RepoDigests": ["ghcr.io/paperless-ngx/paperless-ngx@sha256:idx-new"],
        },
        "/images/redis%3A8/json": {"Id": NEW, "RepoDigests": ["redis@sha256:idx-redis"]},
        "/images/iwdb-server%3Adev/json": {"Id": "sha256:local", "RepoDigests": []},
        "/containers/a1/stats?stream=false&one-shot=true": stats(cpu_ns),
        "/containers/b2/stats?stream=false&one-shot=true": stats(cpu_ns // 2),
    }


class FakeRegistry:
    def __init__(self, digests, fail=()):
        self.digests, self.fail, self.calls = digests, set(fail), []

    def digest(self, host, repo, tag):
        self.calls.append((host, repo, tag))
        if repo in self.fail:
            raise OSError("registry down")
        return self.digests.get(repo)


class Clock:
    t = 1000.0

    def __call__(self):
        return self.t


@pytest.mark.parametrize(
    "ref, want",
    [
        ("redis:8", ("registry-1.docker.io", "library/redis", "8")),
        ("caddy", ("registry-1.docker.io", "library/caddy", "latest")),
        ("nickfedor/watchtower:latest", ("registry-1.docker.io", "nickfedor/watchtower", "latest")),
        ("ghcr.io/p-sodmann/mars-web:edge", ("ghcr.io", "p-sodmann/mars-web", "edge")),
        ("localhost:5000/app", ("localhost:5000", "app", "latest")),
        (
            "docker.io/library/postgres:16-alpine",
            ("registry-1.docker.io", "library/postgres", "16-alpine"),
        ),
        ("redis@sha256:abc", ("registry-1.docker.io", "library/redis", None)),
    ],
)
def test_parse_reference(ref, want):
    assert parse_reference(ref) == want


def test_refresh_reads_state_health_versions_and_usage():
    clock = Clock()
    registry = FakeRegistry(
        {"paperless-ngx/paperless-ngx": "sha256:idx-newer", "library/redis": "sha256:idx-redis"}
    )
    engine = FakeEngine(routes())
    d = Docker(engine, registry, clock=clock)
    first = {c.name: c for c in d.refresh()}
    assert list(first) == ["ironweaver-db-1", "paperless-broker-1", "paperless-webserver-1"]
    web, redis, gone = (
        first["paperless-webserver-1"],
        first["paperless-broker-1"],
        first["ironweaver-db-1"],
    )
    assert (web.state, web.health, web.project, web.service) == (
        "running",
        "healthy",
        "paperless",
        "webserver",
    )
    assert web.current == {"local": 0, "registry": 0}  # pulled, not recreated; and newer upstream
    assert redis.current == {"local": 1, "registry": 1} and redis.restarts == 2
    assert gone.current == {"local": 1} and gone.exit_code == 255  # built here: no registry check
    assert web.exit_code is None and web.started == pytest.approx(1796493600.123, abs=0.01)
    assert web.memory_bytes == 200 << 20 and web.memory_limit_bytes is None  # no limit set
    assert web.cpu_ratio is None  # needs two samples
    engine.routes.update({k: v for k, v in routes(cpu_ns=2_000_000_000).items() if "stats" in k})
    clock.t += 4.0
    again = {c.name: c for c in d.refresh()}
    assert again["paperless-webserver-1"].cpu_ratio == pytest.approx(0.5)
    assert len(registry.calls) == 2  # checked once per interval, not every refresh


def test_registry_checks_are_paced_and_survive_a_failure():
    clock = Clock()
    registry = FakeRegistry({"library/redis": "sha256:idx-redis"})
    d = Docker(FakeEngine(routes()), registry, clock=clock, registry_every=3600)
    d.REGISTRY_PER_REFRESH = 1
    d.refresh()
    assert len(registry.calls) == 1  # one image this refresh, the other next time
    d.refresh()
    assert len(registry.calls) == 2
    registry.fail.add("library/redis")
    clock.t += 3600
    redis = {c.name: c for c in d.refresh()}["paperless-broker-1"]
    assert redis.current["registry"] == 1  # the last answer holds for a while
    clock.t += 3600 + 1800
    d.refresh()
    d.refresh()
    redis = {c.name: c for c in d.refresh()}["paperless-broker-1"]
    assert "registry" not in redis.current  # two intervals without an answer: unknown
    assert Docker(FakeEngine(routes()), None).refresh()[1].current == {"local": 1}


def test_render():
    d = Docker(FakeEngine(routes()), FakeRegistry({}))
    text = render("paperless", d.refresh())
    assert "# TYPE mars_container_restarts_total counter" in text
    assert (
        'mars_container_info{station="paperless",container="paperless-webserver-1",'
        'project="paperless",service="webserver",image="ghcr.io/paperless-ngx/paperless-ngx:latest",'
        'image_id="old",state="running",health="healthy"} 1'
    ) in text
    assert (
        'mars_container_exit_code{station="paperless",container="ironweaver-db-1",'
        'project="ironweaver",service="db"} 255' in text
    )
    assert (
        'container="paperless-webserver-1",project="paperless",service="webserver",check="local"} 0'
        in text
    )
    assert 'exit_code{station="paperless",container="paperless-webserver-1"' not in text
    assert render("paperless", []) == ""


def test_memory_used_without_cache():
    assert (
        memory_used({"memory_stats": {"usage": 500, "stats": {"total_inactive_file": 200}}}) == 300
    )
    assert memory_used({"memory_stats": {}}) is None


def test_engine_over_http():
    seen = []

    class Api(BaseHTTPRequestHandler):
        def do_GET(self):  # noqa: N802
            seen.append(self.path)
            if self.path == "/containers/json?all=1":
                body, status = b'[{"Id": "x"}]', 200
            elif self.path == "/forbidden":
                body, status = b"forbidden", 403
            else:
                body, status = b"{}", 404
            self.send_response(status)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *_):
            pass

    srv = ThreadingHTTPServer(("127.0.0.1", 0), Api)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    try:
        engine = Engine(f"http://127.0.0.1:{srv.server_address[1]}")
        assert engine.get("/containers/json?all=1") == [{"Id": "x"}]
        assert engine.get("/nope") is None
        with pytest.raises(OSError, match="403"):
            engine.get("/forbidden")
    finally:
        srv.shutdown()
        srv.server_close()
    with pytest.raises(ValueError):
        Engine("tcp://x")


def test_registry_takes_an_anonymous_token():
    calls = []

    class Response(io.BytesIO):
        def __init__(self, body=b"", headers=None):
            super().__init__(body)
            self.headers = Message()
            for k, v in (headers or {}).items():
                self.headers[k] = v

    def opener(req, timeout):
        calls.append((req.get_method(), req.full_url, req.get_header("Authorization")))
        if "token" in req.full_url:
            return Response(json.dumps({"token": "anon"}).encode())
        if req.get_header("Authorization") != "Bearer anon":
            h = Message()
            h["WWW-Authenticate"] = (
                'Bearer realm="https://ghcr.io/token",service="ghcr.io",scope="repository:p/m:pull"'
            )
            raise urllib.error.HTTPError(req.full_url, 401, "unauthorized", h, None)
        return Response(headers={"Docker-Content-Digest": "sha256:abc"})

    assert Registry(opener=opener).digest("ghcr.io", "p/m", "edge") == "sha256:abc"
    assert calls[0][:2] == ("HEAD", "https://ghcr.io/v2/p/m/manifests/edge")
    assert calls[1][1] == "https://ghcr.io/token?service=ghcr.io&scope=repository%3Ap%2Fm%3Apull"
    assert calls[2] == ("HEAD", "https://ghcr.io/v2/p/m/manifests/edge", "Bearer anon")


def test_body_without_docker_is_unchanged(tmp_path):
    from mars_agent.cli import body

    class Host:
        def read(self):
            from mars_agent.host import Reading

            return Reading(cpus=4)

    plain = body(Host(), "pi")
    assert "mars_container" not in plain and "mars_host_cpus" in plain
    d = Docker(FakeEngine(routes()), None)
    d.refresh()
    assert body(Host(), "pi", d).startswith(plain) and "mars_container_info" in body(
        Host(), "pi", d
    )


def test_a_pull_asks_the_registry_again():
    clock = Clock()
    r = routes()
    registry = FakeRegistry({"library/redis": "sha256:idx-redis2"})
    d = Docker(FakeEngine(r), registry, clock=clock)
    broker = lambda: {c.name: c for c in d.refresh()}["paperless-broker-1"]  # noqa: E731
    assert broker().current["registry"] == 0  # newer upstream
    calls = len(registry.calls)
    clock.t += 60
    broker()
    assert len(registry.calls) == calls  # cached for the interval
    # Watchtower pulls the new image: the old answer no longer applies, and it asks again
    r["/images/redis%3A8/json"] = {"Id": NEW, "RepoDigests": ["redis@sha256:idx-redis2"]}
    clock.t += 60
    assert broker().current["registry"] == 1
    assert len(registry.calls) == calls + 1
    # if the budget is spent elsewhere this refresh, the answer is unknown rather than stale
    r["/images/redis%3A8/json"] = {"Id": NEW, "RepoDigests": ["redis@sha256:idx-redis3"]}
    d.REGISTRY_PER_REFRESH = 0
    assert "registry" not in broker().current
