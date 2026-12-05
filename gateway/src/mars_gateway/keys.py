"""Push keys (ADR-0010): each key belongs to one station and lets its holder push as that station.

A key is shown once, when it is made; the store keeps its SHA-256 only. Keys are high-entropy
random strings, so a plain hash is enough (no password hashing needed). Keys made on the display
live in the gateway's database (ADR-0012, formerly `keys.json`), optionally tied to a system;
keys from `MARS_PUSH_KEYS` live in the environment and can't be revoked from the display.
"""

from __future__ import annotations

import hashlib
import os
import re
import secrets
import threading
import time
from dataclasses import asdict, dataclass

from .db import Database

# The same pattern as the probe's and the agent's station names (ADR-0003).
STATION = re.compile(r"^[a-z][a-z0-9-]{0,31}$")
PREFIX = "mars_"
NAME_MAX = 48


def digest(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


@dataclass
class Key:
    id: str
    name: str
    station: str
    created: float
    hash: str
    source: str = "display"  # or "env": from MARS_PUSH_KEYS, not revocable
    system_id: str | None = None  # the system it was made for (ADR-0012), if any

    def public(self) -> dict:
        d = asdict(self)
        del d["hash"]
        return d


def parse_env(text: str) -> list[Key]:
    """`MARS_PUSH_KEYS`: `<station>:<key>` pairs, separated by commas or whitespace."""
    keys = []
    for i, pair in enumerate(re.split(r"[\s,]+", text.strip())):
        if not pair:
            continue
        station, sep, token = pair.partition(":")
        if not sep or not STATION.match(station) or len(token) < 8:
            raise ValueError(f"MARS_PUSH_KEYS entry {i + 1}: want <station>:<key of 8+ characters>")
        name = f"{station} (environment)"
        keys.append(Key(f"env-{i + 1}", name, station, 0, digest(token), "env"))
    return keys


class KeyStore:
    """The keys of one gateway. Thread-safe; every change is written to the database at once.

    `db` is a Database or a path to one (None: in memory)."""

    def __init__(self, db: Database | str | os.PathLike | None, env: str = ""):
        self.db = db if isinstance(db, Database) else Database(db)
        self._lock = threading.Lock()
        self._env = parse_env(env)
        self.reload()

    def reload(self) -> None:
        rows = self.db.query("SELECT * FROM keys ORDER BY created, id")
        keys = [
            Key(
                r["id"], r["name"], r["station"], r["created"], r["hash"], "display", r["system_id"]
            )
            for r in rows
        ]
        with self._lock:
            self._keys = keys
            self._index()

    def _index(self) -> None:
        self._by_hash = {k.hash: k for k in self._env + self._keys}

    def all(self) -> list[Key]:
        with self._lock:
            return self._env + self._keys

    def check(self, token: str) -> Key | None:
        return self._by_hash.get(digest(token))

    def create(
        self, name: str, station: str, system_id: str | None = None, conn=None
    ) -> tuple[Key, str]:
        """A new key for `station`; returns it and the token, which is never shown again.
        `conn`: an open transaction to make it in (a new system's key, ADR-0012); the caller
        then calls reload() after committing."""
        name = name.strip()
        if not name or len(name) > NAME_MAX:
            raise ValueError(f"name: 1 to {NAME_MAX} characters")
        if not STATION.match(station):
            raise ValueError("station: lower case letters, digits and dashes, max 32")
        token = PREFIX + secrets.token_urlsafe(24)
        key = Key(
            secrets.token_hex(4),
            name,
            station,
            round(time.time(), 3),
            digest(token),
            "display",
            system_id,
        )
        row = (key.id, key.name, key.station, key.created, key.hash, key.system_id)
        sql = "INSERT INTO keys (id, name, station, created, hash, system_id) VALUES (?,?,?,?,?,?)"
        if conn is not None:
            conn.execute(sql, row)
            return key, token
        with self._lock:
            with self.db.tx() as c:
                c.execute(sql, row)
            self._keys.append(key)
            self._index()
        return key, token

    def update_station(self, key_id: str, station: str) -> Key | None:
        """Change a display key's station without rotating its token."""
        if not STATION.match(station):
            raise ValueError("station: lower case letters, digits and dashes, max 32")
        with self._lock:
            key = next((k for k in self._keys if k.id == key_id), None)
            if key:
                with self.db.tx() as c:
                    c.execute("UPDATE keys SET station = ? WHERE id = ?", (station, key_id))
                key.station = station
            return key

    def revoke(self, key_id: str) -> Key | None:
        """Removes a key made on the display; None if there is none (env keys can't go)."""
        with self._lock:
            key = next((k for k in self._keys if k.id == key_id), None)
            if key:
                with self.db.tx() as c:
                    c.execute("DELETE FROM keys WHERE id = ?", (key_id,))
                self._keys.remove(key)
                self._index()
            return key

    def of_system(self, system_id: str) -> list[Key]:
        with self._lock:
            return [k for k in self._keys if k.system_id == system_id]
