"""Saved recordings: explicit consent required, and a way to delete them."""
from __future__ import annotations

import json
import re
import time
import uuid
from pathlib import Path

from . import config

ID_RE = re.compile(r"^[a-zA-Z0-9_-]{4,64}$")
ALLOWED_EXT = {"webm", "ogg", "wav", "mp3", "m4a"}


def _dir() -> Path:
    config.RECORDINGS_DIR.mkdir(parents=True, exist_ok=True)
    return config.RECORDINGS_DIR


def list_recordings() -> list[dict]:
    items = []
    for meta in sorted(_dir().glob("*.json")):
        try:
            items.append(json.loads(meta.read_text()))
        except Exception:
            continue
    items.sort(key=lambda r: r.get("createdAt", 0), reverse=True)
    return items


def save_recording(data: bytes, filename: str, content_type: str, duration_s: float, consent: bool) -> dict:
    if not consent:
        raise PermissionError("Consent is required before saving a recording.")
    ext = (filename.rsplit(".", 1)[-1] if "." in filename else "webm").lower()
    if ext not in ALLOWED_EXT:
        ext = "webm"
    rid = uuid.uuid4().hex[:12]
    audio_path = _dir() / f"{rid}.{ext}"
    audio_path.write_bytes(data)
    meta = {
        "id": rid,
        "filename": f"{rid}.{ext}",
        "sizeBytes": len(data),
        "contentType": content_type or "audio/webm",
        "durationSeconds": round(float(duration_s or 0), 2),
        "createdAt": int(time.time()),
        "consent": True,
    }
    (_dir() / f"{rid}.json").write_text(json.dumps(meta, indent=1))
    return meta


def get_recording(rid: str) -> tuple[dict, Path] | None:
    if not ID_RE.match(rid):
        return None
    meta_path = _dir() / f"{rid}.json"
    if not meta_path.exists():
        return None
    meta = json.loads(meta_path.read_text())
    audio_path = _dir() / meta["filename"]
    if not audio_path.exists():
        return None
    return meta, audio_path


def delete_recording(rid: str) -> bool:
    if not ID_RE.match(rid):
        return False
    meta_path = _dir() / f"{rid}.json"
    if not meta_path.exists():
        return False
    try:
        meta = json.loads(meta_path.read_text())
        audio_path = _dir() / meta["filename"]
        if audio_path.exists():
            audio_path.unlink()
    finally:
        meta_path.unlink(missing_ok=True)
    return True


def delete_all() -> int:
    count = 0
    for meta_path in list(_dir().glob("*.json")):
        rid = meta_path.stem
        if delete_recording(rid):
            count += 1
    return count
