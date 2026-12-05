"""`mars-gateway`: takes pushes from mars-agent and mars-probe, serves them to Prometheus
(ADR-0010).

  POST   /push/<instance>    a client's metrics, `Authorization: Bearer <key>`
  GET    /metrics            every client's latest push, for Prometheus (compose network only)
  GET    /api/keys           the keys and the clients pushing with each
  POST   /api/keys           {"name", "station"} → a new key, shown this once
  PATCH  /api/keys/<id>      {"station"} → change a display key’s station
  DELETE /api/keys/<id>      revoke a key
  GET    /api/systems               the systems a display shows (ADR-0012), with an ETag
  POST   /api/systems               {"name", "preset", "id"?, "key"?} → a system (+ its key's token)
  PATCH  /api/systems/<id>          {"rev", "name"?, "preset"?, "settings"?, "stations"?, "pages"?}
  PUT    /api/systems/order         {"ids": [...]}
  DELETE /api/systems/<id>          a system and its keys
  POST   /api/systems/import        {"document", "name"?} → a custom system from a cartridge
  GET    /healthz

  mars-gateway import <file.json>   the same import from a shell, into --db

The display reaches /push and /api/* through Caddy. /api/* sits behind the display's auth
(MARS_BASIC_AUTH); /push carries its own key.

Every option has an environment variable, so the container is configured with `-e` alone.
"""

from __future__ import annotations

import argparse
import contextlib
import json
import os
import re
import signal
import socket
import sqlite3
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import unquote, urlsplit

from prometheus_client import CollectorRegistry
from prometheus_client.exposition import choose_encoder

from ._version import __version__
from .board import Board
from .db import Database
from .keys import KeyStore
from .systems import Conflict, SystemStore

INSTANCE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$")
MAX_BODY = 4 << 20


def handler(
    keys: KeyStore, board: Board, systems: SystemStore | None = None
) -> type[BaseHTTPRequestHandler]:
    systems = systems or SystemStore(keys.db, keys)
    registry = CollectorRegistry(auto_describe=False)
    registry.register(board)

    class Handler(BaseHTTPRequestHandler):
        def _send(self, status: int, body: bytes = b"", ctype: str = "text/plain") -> None:
            self.send_response(status)
            if body:
                self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)

        def _json(self, status: int, data) -> None:
            self._send(status, json.dumps(data).encode(), "application/json")

        def _error(self, status: int, message: str) -> None:
            self._json(status, {"error": message})

        def _body(self) -> bytes | None:
            length = int(self.headers.get("Content-Length") or 0)
            if length > MAX_BODY:
                self._error(413, f"at most {MAX_BODY} bytes")
                return None
            return self.rfile.read(length)

        def _path(self) -> str:
            return urlsplit(self.path).path.rstrip("/")

        def _request(self):
            """The JSON body, or None after answering with the error. JSON only: a cross-site
            form can't send it without a CORS preflight, which this server never answers, so a
            logged-in browser can't be made to change anything."""
            if not self.headers.get("Content-Type", "").startswith("application/json"):
                self._error(415, "send application/json")
                return None
            body = self._body()
            if body is None:
                return None
            try:
                req = json.loads(body)
            except ValueError as e:
                self._error(400, str(e))
                return None
            if not isinstance(req, dict):
                self._error(400, "send a JSON object")
                return None
            return req

        def _systems(self, method: str, path: str) -> None:
            rest = path[len("/api/systems") :].lstrip("/")
            if method == "GET" and not rest:
                tag = systems.etag()
                if self.headers.get("If-None-Match") == tag:
                    self.send_response(304)
                    self.send_header("ETag", tag)
                    self.send_header("Cache-Control", "no-store")
                    self.end_headers()
                    return
                body = json.dumps({"systems": systems.all()}).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.send_header("ETag", tag)
                self.send_header("Cache-Control", "no-store")
                self.end_headers()
                self.wfile.write(body)
                return
            if method == "DELETE" and rest and "/" not in rest:
                revoked = systems.delete(rest)
                if revoked is None:
                    return self._error(404, "no such system")
                for key_id in revoked:
                    board.revoke(key_id)
                return self._send(204)
            if method not in ("POST", "PATCH", "PUT"):
                return self._error(404, "not found")
            req = self._request()
            if req is None:
                return
            try:
                if method == "POST" and not rest:
                    system, token = systems.create(
                        req.get("name"),
                        req.get("preset"),
                        req.get("id"),
                        bool(req.get("key")),
                        req.get("settings"),
                        req.get("stations"),
                        req.get("pages"),
                    )
                    out = {"system": system}
                    if token:
                        out["token"] = token
                    return self._json(201, out)
                if method == "POST" and rest == "import":
                    return self._json(
                        201,
                        {"system": systems.import_document(req.get("document"), req.get("name"))},
                    )
                if method == "PUT" and rest == "order":
                    return self._json(200, {"systems": systems.order(req.get("ids"))})
                if method == "PATCH" and rest and "/" not in rest:
                    changes = {k: v for k, v in req.items() if k != "rev"}
                    system = systems.update(rest, req.get("rev"), changes)
                    if system is None:
                        return self._error(404, "no such system")
                    return self._json(200, {"system": system})
            except Conflict as e:
                return self._json(409, {"error": "changed elsewhere", "system": e.current})
            except (ValueError, TypeError) as e:
                return self._error(400, str(e))
            self._error(404, "not found")

        def do_GET(self):  # noqa: N802 (http.server's names)
            path = self._path()
            if path == "/api/systems" or path.startswith("/api/systems/"):
                return self._systems("GET", path)
            if path == "/metrics":
                encoder, ctype = choose_encoder(self.headers.get("Accept", ""))
                self._send(200, encoder(registry), ctype)
            elif path == "/healthz":
                self._send(200, b"ok\n")
            elif path == "/api/keys":
                self._json(
                    200,
                    {"keys": [{**k.public(), "clients": board.clients(k.id)} for k in keys.all()]},
                )
            else:
                self._error(404, "not found")

        def do_POST(self):  # noqa: N802
            path = self._path()
            if path.startswith("/push/"):
                return self._push(unquote(path[len("/push/") :]))
            if path == "/api/systems" or path.startswith("/api/systems/"):
                return self._systems("POST", path)
            if path != "/api/keys":
                return self._error(404, "not found")
            req = self._request()
            if req is None:
                return
            try:
                key, token = keys.create(str(req.get("name", "")), str(req.get("station", "")))
            except (ValueError, AttributeError) as e:
                return self._error(400, str(e))
            self._json(201, {"key": {**key.public(), "clients": []}, "token": token})

        def do_PATCH(self):  # noqa: N802
            path = self._path()
            if path.startswith("/api/systems/"):
                return self._systems("PATCH", path)
            if not path.startswith("/api/keys/"):
                return self._error(404, "not found")
            req = self._request()
            if req is None:
                return
            try:
                key = board.update_station(
                    keys, path[len("/api/keys/") :], str(req.get("station", ""))
                )
            except (ValueError, AttributeError) as e:
                return self._error(400, str(e))
            if key is None:
                return self._error(404, "no such key, or one from MARS_PUSH_KEYS")
            self._json(200, {"key": {**key.public(), "clients": board.clients(key.id)}})

        def do_PUT(self):  # noqa: N802
            path = self._path()
            if path.startswith("/api/systems/"):
                return self._systems("PUT", path)
            self._error(404, "not found")

        def do_DELETE(self):  # noqa: N802
            path = self._path()
            if path.startswith("/api/systems/"):
                return self._systems("DELETE", path)
            if not path.startswith("/api/keys/"):
                return self._error(404, "not found")
            key_id = path[len("/api/keys/") :]
            if not keys.revoke(key_id):
                return self._error(404, "no such key, or one from MARS_PUSH_KEYS")
            board.revoke(key_id)
            self._send(204)

        def _push(self, instance: str) -> None:
            auth = self.headers.get("Authorization", "")
            key = keys.check(auth[7:].strip()) if auth[:7].lower() == "bearer " else None
            if key is None:
                return self._error(401, "unknown key")
            if not INSTANCE.match(instance):
                return self._error(400, "instance: letters, digits, '.', '_', ':', '-', max 64")
            body = self._body()
            if body is None:
                return
            try:
                text = body.decode()
                board.push(key, instance, text, self.headers.get("Content-Type", ""))
            except PermissionError:
                return self._error(401, "revoked key")
            except (UnicodeDecodeError, ValueError) as e:
                return self._error(400, str(e))
            self._send(204)

        def log_message(self, *_):
            pass  # a push a second per client would flood the log

    return Handler


class Server(ThreadingHTTPServer):
    daemon_threads = True

    def server_bind(self):
        # "::" takes IPv4 as well, as in mars-agent.
        if self.address_family == socket.AF_INET6:
            with contextlib.suppress(OSError):
                self.socket.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY, 0)
        super().server_bind()


def serve(addr: str, port: int, handler_class: type[BaseHTTPRequestHandler]) -> Server:
    if addr in ("", "::"):
        try:
            return type("Server6", (Server,), {"address_family": socket.AF_INET6})(
                ("::", port), handler_class
            )
        except OSError:
            return Server(("0.0.0.0", port), handler_class)
    family = socket.AF_INET6 if ":" in addr else socket.AF_INET
    return type("ServerN", (Server,), {"address_family": family})((addr, port), handler_class)


def parse(argv: list[str] | None) -> argparse.Namespace:
    env = os.environ.get
    p = argparse.ArgumentParser(prog="mars-gateway", description=__doc__.split("\n")[0])
    p.add_argument("--host", default=env("MARS_GATEWAY_HOST", ""), help="MARS_GATEWAY_HOST")
    p.add_argument(
        "--port", type=int, default=int(env("MARS_GATEWAY_PORT", "9111")), help="MARS_GATEWAY_PORT"
    )
    p.add_argument(
        "--db",
        default=env("MARS_GATEWAY_DB", "/data/mars.db"),
        help="the database of keys and systems (MARS_GATEWAY_DB)",
    )
    p.add_argument(
        "--keys",
        default=env("MARS_GATEWAY_KEYS", "/data/keys.json"),
        help="keys.json from before the database, imported once if it exists (MARS_GATEWAY_KEYS)",
    )
    p.add_argument(
        "--ttl",
        type=float,
        default=float(env("MARS_GATEWAY_TTL", "5")),
        help="seconds without a push before a client reads as down (MARS_GATEWAY_TTL)",
    )
    p.add_argument("--version", action="version", version=__version__)
    return p.parse_args(argv)


def import_main(argv: list[str]) -> int:
    """`mars-gateway import <file.json> [--name NAME] [--db PATH]`: a cartridge as a system."""
    p = argparse.ArgumentParser(prog="mars-gateway import", description=import_main.__doc__)
    p.add_argument("file")
    p.add_argument("--name", default=None, help="the system's name (default: from the document)")
    p.add_argument("--db", default=os.environ.get("MARS_GATEWAY_DB", "/data/mars.db"))
    args = p.parse_args(argv)
    try:
        with open(args.file) as f:
            document = json.load(f)
        db = Database(args.db)
        system = SystemStore(db, KeyStore(db)).import_document(document, args.name)
    except (OSError, ValueError) as e:
        print(f"mars-gateway import: {e}", file=sys.stderr)
        return 2
    print(f"imported {args.file} as system {system['id']} ({system['name']})")
    return 0


def main(argv: list[str] | None = None) -> int:
    argv = sys.argv[1:] if argv is None else argv
    if argv[:1] == ["import"]:
        return import_main(argv[1:])
    args = parse(argv)
    try:
        db = Database(args.db)
        imported = db.import_keys_json(args.keys)
        keys = KeyStore(db, os.environ.get("MARS_PUSH_KEYS", ""))
    except (ValueError, OSError, sqlite3.Error) as e:
        print(f"mars-gateway: {e}", file=sys.stderr)
        return 2
    systems = SystemStore(db, keys)
    server = serve(args.host, args.port, handler(keys, Board(args.ttl), systems))
    print(
        f"mars-gateway {__version__}: {len(keys.all())} keys"
        f"{f' ({imported} imported from {args.keys})' if imported else ''}, "
        f"{len(systems.all())} systems, port {server.server_address[1]}, database {args.db}",
        file=sys.stderr,
        flush=True,
    )
    # As PID 1 in a container, Python would ignore SIGTERM and `docker stop` would wait 10 s.
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
    with contextlib.suppress(KeyboardInterrupt, SystemExit):
        server.serve_forever()
    server.server_close()
    return 0
