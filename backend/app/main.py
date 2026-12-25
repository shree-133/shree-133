"""SingSync AI FastAPI backend: live analysis WebSocket, studio mode, recordings."""
from __future__ import annotations

import asyncio
import json
import time
from typing import Any

import numpy as np
from fastapi import FastAPI, File, Form, HTTPException, Query, UploadFile, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from . import __version__, config, recordings
from .analysis import FRAME, SR, SessionAnalyzer
from .lyrics import Transcriber, TranscriptionError
from .studio import arrange

app = FastAPI(title="SingSync AI", version=__version__)
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
)
app.state.transcriber = Transcriber()


# ---------------------------------------------------------------------------
# Info
# ---------------------------------------------------------------------------
@app.get("/api/health")
async def health() -> dict:
    tr: Transcriber = app.state.transcriber
    return {
        "status": "ok",
        "version": __version__,
        "sampleRate": SR,
        "frameSize": FRAME,
        "features": {
            "pitch": "yin",
            "key": "krumhansl-schmuckler",
            "tempo": "spectral-flux-autocorrelation",
            "transcription": tr.describe(),
            "studio": {"mode": config.STUDIO_MODE, "available": True, "engine": "local-arranger"},
        },
    }


# ---------------------------------------------------------------------------
# Live analysis over WebSocket
# ---------------------------------------------------------------------------
def _safe_send_factory(ws: WebSocket):
    async def _send(payload: dict) -> None:
        try:
            await ws.send_text(json.dumps(payload, separators=(",", ":")))
        except Exception:
            pass
    return _send


async def _run_transcription(ws: WebSocket, transcriber: Transcriber, audio: np.ndarray,
                             language: str, offset: float, state: dict) -> None:
    try:
        words = await asyncio.to_thread(transcriber.transcribe, audio, language, offset)
    except TranscriptionError as exc:
        await _safe_send_factory(ws)({"type": "lyrics_error", "message": str(exc)})
        return
    except Exception as exc:  # pragma: no cover - depends on engine
        await _safe_send_factory(ws)({"type": "lyrics_error", "message": f"{type(exc).__name__}: {exc}"})
        return

    new = [w for w in words if w.end > state["lastEnd"] + 0.05]
    if not new:
        return
    state["lastEnd"] = max(w.end for w in new)
    await _safe_send_factory(ws)({
        "type": "lyrics",
        "words": [w.as_dict() for w in new],
        "text": " ".join(w.text for w in new),
        "engine": transcriber.engine,
        "model": transcriber.model_name,
    })


@app.websocket("/ws/analyze")
async def ws_analyze(ws: WebSocket) -> None:
    await ws.accept()
    transcriber: Transcriber = app.state.transcriber
    analyzer = SessionAnalyzer(sr=SR, frame_size=FRAME)
    language = ws.query_params.get("lang", "auto")
    lyrics_enabled = ws.query_params.get("lyrics", "1") != "0"
    send = _safe_send_factory(ws)

    await send({
        "type": "ready",
        "version": __version__,
        "sampleRate": SR,
        "frameSize": FRAME,
        "transcription": transcriber.describe(),
        "language": language,
        "lyricsEnabled": lyrics_enabled,
    })

    max_len = int(config.LYRICS_WINDOW_S * SR)
    min_len = int(min(3.0, config.LYRICS_WINDOW_S) * SR)
    buffer = np.zeros(0, dtype=np.float32)
    state: dict[str, Any] = {"lastRun": -1e9, "lastEnd": 0.0, "task": None}

    try:
        while True:
            msg = await ws.receive()
            if msg.get("type") == "websocket.disconnect":
                break

            raw = msg.get("bytes")
            text = msg.get("text")

            if raw is not None:
                if len(raw) < 6:
                    continue
                ts = int.from_bytes(raw[:4], "little", signed=False)
                samples = np.frombuffer(raw[4:], dtype="<i2").astype(np.float32) / 32768.0
                t = analyzer.frame_index * FRAME / SR
                try:
                    result = analyzer.process(samples, t)
                except Exception as exc:  # pragma: no cover
                    await send({"type": "error", "message": f"analysis failed: {exc}"})
                    continue
                result["ts"] = ts
                await send(result)

                if lyrics_enabled and transcriber.available:
                    buffer = np.concatenate([buffer, samples])[-max_len:]
                    task = state["task"]
                    if (task is None or task.done()) and (t - state["lastRun"] >= config.LYRICS_INTERVAL_S) and buffer.size >= min_len:
                        state["lastRun"] = t
                        offset = t + FRAME / SR - buffer.size / SR
                        state["task"] = asyncio.create_task(
                            _run_transcription(ws, transcriber, buffer.copy(), language, offset, state)
                        )
                continue

            if text is not None:
                try:
                    ctrl = json.loads(text)
                except Exception:
                    continue
                kind = ctrl.get("type")
                if kind == "ping":
                    await send({"type": "pong", "ts": ctrl.get("ts"), "serverTime": time.time()})
                elif kind == "language":
                    language = str(ctrl.get("language", "auto"))
                elif kind == "lyrics_toggle":
                    lyrics_enabled = bool(ctrl.get("enabled", True))
                    await send({"type": "lyrics_state", "enabled": lyrics_enabled,
                                "available": transcriber.available, "reason": transcriber.reason})
                elif kind == "stop":
                    break
    except WebSocketDisconnect:
        pass
    except Exception as exc:  # pragma: no cover
        await send({"type": "error", "message": f"session error: {exc}"})
    finally:
        task = state.get("task")
        if task is not None and not task.done():
            task.cancel()


# ---------------------------------------------------------------------------
# Studio mode (after recording)
# ---------------------------------------------------------------------------
class KeyIn(BaseModel):
    tonic: int = 0
    mode: str = "major"


class ChordIn(BaseModel):
    start: float
    end: float
    root: int
    quality: str = "major"


class NoteIn(BaseModel):
    start: float
    end: float
    midi: int


class StudioRequest(BaseModel):
    key: KeyIn | None = None
    bpm: float | None = None
    style: str = "pop"
    duration: float = Field(default=0.0, ge=0)
    chords: list[ChordIn] = []
    notes: list[NoteIn] = []


@app.post("/api/studio/arrange")
async def studio_arrange(req: StudioRequest) -> dict:
    result = await asyncio.to_thread(arrange, req.model_dump())
    return result


# ---------------------------------------------------------------------------
# Recordings: saved only with consent, and deletable
# ---------------------------------------------------------------------------
@app.post("/api/recordings")
async def upload_recording(
    file: UploadFile = File(...),
    consent: bool = Form(False),
    duration_s: float = Form(0.0),
) -> dict:
    data = await file.read()
    if not data:
        raise HTTPException(status_code=400, detail="Empty recording")
    if len(data) > 60 * 1024 * 1024:
        raise HTTPException(status_code=413, detail="Recording is larger than 60 MB")
    try:
        meta = recordings.save_recording(data, file.filename or "recording.webm",
                                         file.content_type or "audio/webm", duration_s, consent)
    except PermissionError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    return meta


@app.get("/api/recordings")
async def list_recordings() -> dict:
    return {"recordings": recordings.list_recordings()}


@app.get("/api/recordings/{rid}/audio")
async def get_recording_audio(rid: str) -> Response:
    found = recordings.get_recording(rid)
    if not found:
        raise HTTPException(status_code=404, detail="Recording not found")
    meta, path = found
    return FileResponse(path, media_type=meta.get("contentType", "audio/webm"), filename=meta["filename"])


@app.delete("/api/recordings/{rid}")
async def delete_recording(rid: str) -> dict:
    if not recordings.delete_recording(rid):
        raise HTTPException(status_code=404, detail="Recording not found")
    return {"deleted": rid}


@app.delete("/api/recordings")
async def delete_all_recordings() -> dict:
    return {"deleted": recordings.delete_all()}


# ---------------------------------------------------------------------------
# Static frontend (built with `npm run build` in frontend/)
# ---------------------------------------------------------------------------
if config.FRONTEND_DIST.exists() and (config.FRONTEND_DIST / "index.html").exists():
    app.mount("/", StaticFiles(directory=str(config.FRONTEND_DIST), html=True), name="frontend")
