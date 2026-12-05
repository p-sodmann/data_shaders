"""Systems in the database (ADR-0012): the store, the keys.json import and the HTTP API."""

from __future__ import annotations

import json
import threading
import urllib.error
import urllib.request

import pytest

from mars_gateway.board import Board
from mars_gateway.cli import handler, import_main, serve
from mars_gateway.db import Database
from mars_gateway.keys import KeyStore, digest
from mars_gateway.systems import Conflict, SystemStore, slug

JSON = {"Content-Type": "application/json"}
DOC = {
    "version": 1,
    "device": {"finish": "ivory"},
    "prometheus": {"url": "/prom"},
    "stations": [
        {"id": "api", "name": "API-01", "source": {"kind": "prometheus", "station": "api"}}
    ],
    "pages": [{"id": "p", "name": "P", "panels": []}],
}


@pytest.fixture
def store(tmp_path):
    db = Database(tmp_path / "mars.db")
    return SystemStore(db, KeyStore(db, "fleet:demo-fleet-key"))


def test_schema_is_migrated_once(tmp_path):
    db = Database(tmp_path / "mars.db")
    assert db.version == 1
    db.close()
    assert Database(tmp_path / "mars.db").version == 1  # opening again changes nothing


def test_keys_json_is_imported_once(tmp_path):
    old = {
        "keys": [
            {
                "id": "ab12",
                "name": "pi",
                "station": "fleet-01",
                "created": 1.0,
                "hash": digest("mars_old"),
                "source": "display",
            }
        ]
    }
    (tmp_path / "keys.json").write_text(json.dumps(old))
    db = Database(tmp_path / "mars.db")
    assert db.import_keys_json(tmp_path / "keys.json") == 1
    assert not (tmp_path / "keys.json").exists() and (tmp_path / "keys.json.imported").exists()
    assert db.import_keys_json(tmp_path / "keys.json") == 0
    assert KeyStore(db).check("mars_old").station == "fleet-01"


def test_create_with_key_ties_station_to_system(store):
    system, token = store.create("Pi 5 (attic)", "linux-host", key=True)
    assert system["id"] == "pi-5-attic" and system["rev"] == 1 and system["position"] == 1
    assert system["stations"] == [] and system["pages"] is None
    key = store.keys.check(token)
    assert key.station == "pi-5-attic" and key.system_id == "pi-5-attic"
    # the id is free of other systems and of other keys' stations
    assert store.create("Pi 5 attic", "linux-host")[0]["id"] == "pi-5-attic-2"
    assert store.create("fleet", "fleet")[0]["id"] == "fleet-2"  # an env key's station
    assert [s["position"] for s in store.all()] == [1, 2, 3]


@pytest.mark.parametrize(
    "kwargs",
    [
        {"name": "", "preset": "linux-host"},
        {"name": "x" * 25, "preset": "linux-host"},
        {"name": "ok", "preset": "Bad Preset"},
        {"name": "ok", "preset": "demo", "system_id": "Bad"},
        {"name": "ok", "preset": "demo", "stations": {}},
        {"name": "ok", "preset": "demo", "pages": "x"},
    ],
)
def test_create_refuses_bad_input(store, kwargs):
    with pytest.raises(ValueError):
        store.create(**kwargs)


def test_update_needs_current_rev(store):
    system, token = store.create("Pi", "linux-host", key=True)
    updated = store.update("pi", 1, {"name": "Attic Pi", "pages": [{"id": "x"}]})
    assert (
        updated["rev"] == 2 and updated["name"] == "Attic Pi" and updated["pages"] == [{"id": "x"}]
    )
    assert store.keys.check(token).name == "Attic Pi"  # the key follows the system's name
    with pytest.raises(Conflict) as e:
        store.update("pi", 1, {"name": "Lost write"})
    assert e.value.current["name"] == "Attic Pi"
    assert store.update("pi", 2, {"pages": None})["pages"] is None  # back to the preset
    assert store.update("nope", 1, {}) is None
    with pytest.raises(ValueError):
        store.update("pi", "3", {})


def test_order_and_delete(store):
    for name in ("a", "b", "c"):
        store.create(name, "demo")
    _, token = store.create("d", "linux-host", key=True)
    assert [s["id"] for s in store.order(["c", "a"])] == ["c", "a", "b", "d"]
    with pytest.raises(ValueError):
        store.order(["zzz"])
    key_id = store.keys.check(token).id
    assert store.delete("d") == [key_id]
    assert store.keys.check(token) is None
    assert store.delete("d") is None
    assert [s["id"] for s in store.all()] == ["c", "a", "b"]


def test_import_document(store):
    system = store.import_document(DOC)
    assert system["preset"] == "custom" and system["name"] == "API-01"
    assert system["stations"] == DOC["stations"] and system["pages"] == DOC["pages"]
    assert system["settings"] == {
        "device": {"finish": "ivory"},
        "prometheus": {"url": "/prom"},
        "version": 1,
    }
    with pytest.raises(ValueError):
        store.import_document({"stations": [], "pages": []})


def test_import_command(tmp_path, capsys):
    (tmp_path / "mars.json").write_text(json.dumps(DOC))
    db_path = tmp_path / "mars.db"
    assert (
        import_main([str(tmp_path / "mars.json"), "--name", "Paperless", "--db", str(db_path)]) == 0
    )
    assert "paperless" in capsys.readouterr().out
    assert [s["name"] for s in SystemStore(Database(db_path), None).all()] == ["Paperless"]
    assert import_main([str(tmp_path / "missing.json"), "--db", str(db_path)]) == 2


def test_slug():
    assert slug("Raspberry Pi 5") == "raspberry-pi-5"
    assert slug("3D printer") == "s-3d-printer"
    assert slug("!!!") == "system"


@pytest.fixture
def server(store):
    srv = serve("127.0.0.1", 0, handler(store.keys, Board(), store))
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    yield f"http://127.0.0.1:{srv.server_address[1]}"
    srv.shutdown()
    srv.server_close()


def call(method, url, body=None, headers=None):
    data = json.dumps(body).encode() if body is not None and not isinstance(body, str) else body
    if isinstance(data, str):
        data = data.encode()
    req = urllib.request.Request(url, data=data, method=method, headers=headers or {})
    try:
        with urllib.request.urlopen(req) as r:
            return r.status, r.read().decode(), r.headers
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode(), e.headers


def test_http_systems(server):
    status, body, headers = call("GET", f"{server}/api/systems")
    assert status == 200 and json.loads(body) == {"systems": []}
    etag = headers["ETag"]
    assert call("GET", f"{server}/api/systems", headers={"If-None-Match": etag})[0] == 304

    status, body, _ = call(
        "POST",
        f"{server}/api/systems",
        {"name": "Paperless", "preset": "linux-host", "key": True},
        JSON,
    )
    assert status == 201
    created = json.loads(body)
    assert created["system"]["id"] == "paperless" and created["token"].startswith("mars_")
    # the key pushes as the system, and the keys plate lists it with its system
    bearer = {"Authorization": f"Bearer {created['token']}", "Content-Type": "text/plain"}
    assert call("POST", f"{server}/push/paperless", 'mars_info{version="x"} 1\n', bearer)[0] == 204
    keys = json.loads(call("GET", f"{server}/api/keys")[1])["keys"]
    assert keys[-1]["system_id"] == "paperless" and keys[-1]["station"] == "paperless"

    status, _, headers = call("GET", f"{server}/api/systems", headers={"If-None-Match": etag})
    assert status == 200 and headers["ETag"] != etag

    url = f"{server}/api/systems/paperless"
    status, body, _ = call(
        "PATCH", url, {"rev": 1, "settings": {"device": {"finish": "graphite"}}}, JSON
    )
    assert status == 200 and json.loads(body)["system"]["rev"] == 2
    status, body, _ = call("PATCH", url, {"rev": 1, "name": "Stale"}, JSON)
    assert status == 409 and json.loads(body)["system"]["rev"] == 2
    assert call("PATCH", url, {"name": "no rev"}, JSON)[0] == 400
    assert call("PATCH", url, "name=x")[0] == 415
    assert call("PATCH", f"{server}/api/systems/nope", {"rev": 1}, JSON)[0] == 404

    status, body, _ = call("POST", f"{server}/api/systems/import", {"document": DOC}, JSON)
    assert status == 201 and json.loads(body)["system"]["id"] == "api-01"
    status, body, _ = call("PUT", f"{server}/api/systems/order", {"ids": ["api-01"]}, JSON)
    assert status == 200 and [s["id"] for s in json.loads(body)["systems"]] == [
        "api-01",
        "paperless",
    ]

    assert call("DELETE", url)[0] == 204
    assert call("DELETE", url)[0] == 404
    assert call("POST", f"{server}/push/paperless", 'mars_info{version="x"} 1\n', bearer)[0] == 401
    assert call("POST", f"{server}/api/systems", "[]", JSON)[0] == 400
    assert call("POST", f"{server}/api/systems/nope", {}, JSON)[0] == 404
