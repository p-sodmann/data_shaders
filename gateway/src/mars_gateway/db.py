"""The gateway's SQLite database (ADR-0012): push keys and the systems a display shows.

One file, `/data/mars.db` by default, in WAL mode. Every change is a transaction under one
lock, so the threaded HTTP server and the CLI's `import` can share it. The schema is migrated
forward by `PRAGMA user_version`. `keys.json`, the store of ADR-0010, is imported once and
renamed `keys.json.imported`.
"""

from __future__ import annotations

import json
import os
import sqlite3
import threading
from contextlib import contextmanager
from pathlib import Path

MIGRATIONS = [
    # 1: keys (formerly keys.json) and systems
    """
    CREATE TABLE systems (
        id       TEXT PRIMARY KEY,
        name     TEXT NOT NULL,
        preset   TEXT NOT NULL,
        position INTEGER NOT NULL,
        settings TEXT NOT NULL DEFAULT '{}',
        stations TEXT NOT NULL DEFAULT '[]',
        pages    TEXT,
        rev      INTEGER NOT NULL DEFAULT 1,
        created  REAL NOT NULL,
        updated  REAL NOT NULL
    );
    CREATE TABLE keys (
        id        TEXT PRIMARY KEY,
        name      TEXT NOT NULL,
        station   TEXT NOT NULL,
        created   REAL NOT NULL,
        hash      TEXT NOT NULL UNIQUE,
        system_id TEXT REFERENCES systems(id) ON DELETE SET NULL
    );
    """,
]


class Database:
    """A connection to the gateway's database; `path` None keeps it in memory (tests)."""

    def __init__(self, path: str | os.PathLike | None):
        self.path = Path(path) if path else None
        self._lock = threading.RLock()
        self._conn = sqlite3.connect(
            str(self.path) if self.path else ":memory:",
            check_same_thread=False,
            isolation_level=None,  # transactions are explicit, in `tx`
        )
        self._conn.row_factory = sqlite3.Row
        self._conn.execute("PRAGMA foreign_keys = ON")
        if self.path:
            self._conn.execute("PRAGMA journal_mode = WAL")
            os.chmod(self.path, 0o600)  # key hashes: not for other users of the host
        self._migrate()

    def _migrate(self) -> None:
        with self.tx() as c:
            version = c.execute("PRAGMA user_version").fetchone()[0]
            for i, script in enumerate(MIGRATIONS[version:], start=version + 1):
                for statement in filter(str.strip, script.split(";")):
                    c.execute(statement)
                c.execute(f"PRAGMA user_version = {i}")

    @property
    def version(self) -> int:
        return self._conn.execute("PRAGMA user_version").fetchone()[0]

    @contextmanager
    def tx(self):
        """One write transaction: committed on success, rolled back on any exception."""
        with self._lock:
            self._conn.execute("BEGIN IMMEDIATE")
            try:
                yield self._conn
            except BaseException:
                self._conn.execute("ROLLBACK")
                raise
            self._conn.execute("COMMIT")

    def query(self, sql: str, args: tuple = ()) -> list[sqlite3.Row]:
        with self._lock:
            return self._conn.execute(sql, args).fetchall()

    def import_keys_json(self, path: str | os.PathLike | None) -> int:
        """The keys of a `keys.json` from before ADR-0012, once: the file is renamed after."""
        if not path:
            return 0
        path = Path(path)
        if not path.exists():
            return 0
        keys = json.loads(path.read_text()).get("keys", [])
        with self.tx() as c:
            for k in keys:
                c.execute(
                    "INSERT OR IGNORE INTO keys (id, name, station, created, hash)"
                    " VALUES (?, ?, ?, ?, ?)",
                    (k["id"], k["name"], k["station"], k["created"], k["hash"]),
                )
        path.replace(path.with_name(path.name + ".imported"))
        return len(keys)

    def close(self) -> None:
        with self._lock:
            self._conn.close()
