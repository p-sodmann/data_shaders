"""Systems (ADR-0012): the devices and stacks a display shows, one row each.

A row names a preset, whose stations and pages the display generates (the presets are web
code; the gateway only stores their id). `stations` and `pages` override the preset's when
set: `[]` and None mean "the preset's". `settings` holds the rest of the system's document
(`device`, `prometheus`, …), which the display validates. Every write bumps `rev`; an update
must name the `rev` it was based on, so two displays can't overwrite each other unseen.
"""

from __future__ import annotations

import hashlib
import json
import re
import time

from .db import Database
from .keys import KeyStore

ID = re.compile(r"^[a-z][a-z0-9-]{0,31}$")
PRESET = re.compile(r"^[a-z][a-z0-9-]{0,31}$")
NAME_MAX = 24
CUSTOM = "custom"


class Conflict(Exception):
    """An update based on an older `rev`; carries the system as it is now."""

    def __init__(self, current: dict):
        super().__init__("changed elsewhere")
        self.current = current


def public(row) -> dict:
    return {
        "id": row["id"],
        "name": row["name"],
        "preset": row["preset"],
        "position": row["position"],
        "settings": json.loads(row["settings"]),
        "stations": json.loads(row["stations"]),
        "pages": json.loads(row["pages"]) if row["pages"] is not None else None,
        "rev": row["rev"],
    }


def slug(name: str) -> str:
    """An id for a system called `name`: "Pi 5 (attic)" → "pi-5-attic"."""
    s = re.sub(r"[^a-z0-9]+", "-", name.lower()).strip("-")[:24]
    if not s:
        return "system"
    return s if s[0].isalpha() else f"s-{s}"[:24]


def _name(value) -> str:
    name = str(value if value is not None else "").strip()
    if not name or len(name) > NAME_MAX:
        raise ValueError(f"name: 1 to {NAME_MAX} characters")
    return name


def _checked(field: str, value, kind, nullable: bool = False):
    if value is None and nullable:
        return None
    if not isinstance(value, kind):
        what = {dict: "an object", list: "a list"}[kind]
        raise ValueError(f"{field}: want {what}{' or null' if nullable else ''}")
    return value


class SystemStore:
    def __init__(self, db: Database, keys: KeyStore):
        self.db = db
        self.keys = keys

    def all(self) -> list[dict]:
        return [public(r) for r in self.db.query("SELECT * FROM systems ORDER BY position, id")]

    def get(self, system_id: str) -> dict | None:
        rows = self.db.query("SELECT * FROM systems WHERE id = ?", (system_id,))
        return public(rows[0]) if rows else None

    def etag(self) -> str:
        """Changes whenever any system does: the ids, revs and order, hashed."""
        rows = self.db.query("SELECT id, rev, position FROM systems ORDER BY id")
        raw = ";".join(f"{r['id']}:{r['rev']}:{r['position']}" for r in rows)
        return '"' + hashlib.sha256(raw.encode()).hexdigest()[:16] + '"'

    def _free_id(self, c, wanted: str) -> str:
        taken = {r[0] for r in c.execute("SELECT id FROM systems")}
        # a key's station is the system id: one used by another key would merge their nodes
        taken |= {k.station for k in self.keys.all()}
        base, n, sid = wanted, 2, wanted
        while sid in taken:
            sid = f"{base[: 32 - len(str(n)) - 1]}-{n}"
            n += 1
        return sid

    def create(
        self,
        name,
        preset,
        system_id: str | None = None,
        key: bool = False,
        settings=None,
        stations=None,
        pages=None,
    ) -> tuple[dict, str | None]:
        """A new system at the end of the list. With `key`, also its push key, whose station is
        the system id; returns the system and that key's token (shown this once)."""
        name = _name(name)
        preset = str(preset or "")
        if not PRESET.match(preset):
            raise ValueError("preset: a preset id")
        if system_id is not None and not ID.match(str(system_id)):
            raise ValueError("id: lower case letters, digits and dashes, max 32")
        settings = _checked("settings", settings if settings is not None else {}, dict)
        stations = _checked("stations", stations if stations is not None else [], list)
        pages = _checked("pages", pages, list, nullable=True)
        now = round(time.time(), 3)
        token = None
        with self.db.tx() as c:
            sid = self._free_id(c, system_id or slug(name))
            position = c.execute("SELECT COALESCE(MAX(position), 0) + 1 FROM systems").fetchone()[0]
            c.execute(
                "INSERT INTO systems (id, name, preset, position, settings, stations, pages,"
                " created, updated) VALUES (?,?,?,?,?,?,?,?,?)",
                (
                    sid,
                    name,
                    preset,
                    position,
                    json.dumps(settings),
                    json.dumps(stations),
                    json.dumps(pages) if pages is not None else None,
                    now,
                    now,
                ),
            )
            if key:
                _, token = self.keys.create(name, sid, sid, conn=c)
        if key:
            self.keys.reload()
        return self.get(sid), token

    def update(self, system_id: str, rev, changes: dict) -> dict | None:
        """Apply `changes` (name, preset, settings, stations, pages) if `rev` is current.
        None if there is no such system; raises Conflict if it changed since `rev`."""
        if not isinstance(rev, int) or isinstance(rev, bool):
            raise ValueError("rev: the system's rev this change is based on")
        sets: dict[str, object] = {}
        if "name" in changes:
            sets["name"] = _name(changes["name"])
        if "preset" in changes:
            if not PRESET.match(str(changes["preset"] or "")):
                raise ValueError("preset: a preset id")
            sets["preset"] = changes["preset"]
        if "settings" in changes:
            sets["settings"] = json.dumps(_checked("settings", changes["settings"], dict))
        if "stations" in changes:
            sets["stations"] = json.dumps(_checked("stations", changes["stations"], list))
        if "pages" in changes:
            pages = _checked("pages", changes["pages"], list, nullable=True)
            sets["pages"] = json.dumps(pages) if pages is not None else None
        with self.db.tx() as c:
            row = c.execute("SELECT * FROM systems WHERE id = ?", (system_id,)).fetchone()
            if row is None:
                return None
            if row["rev"] != rev:
                raise Conflict(public(row))
            if sets:
                cols = ", ".join(f"{k} = ?" for k in sets)
                c.execute(
                    f"UPDATE systems SET {cols}, rev = rev + 1, updated = ? WHERE id = ?",
                    (*sets.values(), round(time.time(), 3), system_id),
                )
            if "name" in sets:
                c.execute("UPDATE keys SET name = ? WHERE system_id = ?", (sets["name"], system_id))
        if "name" in sets:
            self.keys.reload()
        return self.get(system_id)

    def order(self, ids) -> list[dict]:
        """Put the systems in this order; ids not named keep their order after these."""
        if not isinstance(ids, list) or not all(isinstance(i, str) for i in ids):
            raise ValueError("ids: a list of system ids")
        with self.db.tx() as c:
            current = [r[0] for r in c.execute("SELECT id FROM systems ORDER BY position, id")]
            unknown = set(ids) - set(current)
            if unknown:
                raise ValueError(f"no such system: {sorted(unknown)[0]}")
            named = list(dict.fromkeys(ids))
            for position, sid in enumerate(named + [i for i in current if i not in named], 1):
                c.execute(
                    "UPDATE systems SET position = ?, rev = rev + (position != ?) WHERE id = ?",
                    (position, position, sid),
                )
        return self.all()

    def delete(self, system_id: str) -> list[str] | None:
        """Remove a system and its keys; returns the revoked key ids, None if no such system."""
        with self.db.tx() as c:
            if c.execute("SELECT 1 FROM systems WHERE id = ?", (system_id,)).fetchone() is None:
                return None
            revoked = [
                r[0] for r in c.execute("SELECT id FROM keys WHERE system_id = ?", (system_id,))
            ]
            c.execute("DELETE FROM keys WHERE system_id = ?", (system_id,))
            c.execute("DELETE FROM systems WHERE id = ?", (system_id,))
        self.keys.reload()
        return revoked

    def import_document(self, document, name=None) -> dict:
        """A cartridge (ADR-0005) as a `custom` system: its stations and pages kept as they
        are, the rest of it in `settings`. The display validates the document when it loads."""
        doc = _checked("document", document, dict)
        stations = _checked("document.stations", doc.get("stations"), list)
        pages = _checked("document.pages", doc.get("pages"), list)
        if not stations or not pages:
            raise ValueError("document: needs stations and pages")
        if name is None:
            first = stations[0] if isinstance(stations[0], dict) else {}
            name = (
                str(first.get("name") or "IMPORTED")
                if len(stations) == 1
                else f"{len(stations)} STATIONS"
            )
        settings = {k: v for k, v in doc.items() if k not in ("stations", "pages", "version")}
        settings["version"] = doc.get("version", 1)
        system, _ = self.create(
            str(name)[:NAME_MAX], CUSTOM, settings=settings, stations=stations, pages=pages
        )
        return system
