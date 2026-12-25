"""API tests: WebSocket analysis flow, studio mode, consent-gated recordings."""
import base64
import io
import json
import struct

import numpy as np
import pytest
from fastapi.testclient import TestClient

from app.main import app
from app.analysis import FRAME, SR


@pytest.fixture()
def client(tmp_path, monkeypatch):
    from app import config, recordings
    monkeypatch.setattr(config, "RECORDINGS_DIR", tmp_path / "recordings")
    monkeypatch.setattr(recordings.config, "RECORDINGS_DIR", tmp_path / "recordings")
    with TestClient(app) as c:
        yield c


def make_frame(freq: float, amp: float = 0.3) -> bytes:
    t = np.arange(FRAME) / SR
    x = (amp * np.sin(2 * np.pi * freq * t) * 32767).astype("<i2")
    return struct.pack("<I", 12345) + x.tobytes()


def test_health(client):
    r = client.get("/api/health")
    assert r.status_code == 200
    body = r.json()
    assert body["status"] == "ok"
    assert body["features"]["pitch"] == "yin"
    assert body["sampleRate"] == SR
    tr = body["features"]["transcription"]
    assert set(tr) >= {"available", "engine", "reason", "languages"}
    assert "en" in tr["languages"] and "hi" in tr["languages"] and "mr" in tr["languages"]


def test_websocket_analysis_roundtrip(client):
    with client.websocket_connect("/ws/analyze?lang=en") as ws:
        ready = ws.receive_json()
        assert ready["type"] == "ready"
        assert ready["frameSize"] == FRAME
        assert ready["sampleRate"] == SR

        # a 440 Hz tone for ~2 s -> A4
        got = None
        for _ in range(int(2.0 * SR / FRAME)):
            ws.send_bytes(make_frame(440.0))
            got = ws.receive_json()
        assert got["type"] == "analysis"
        assert got["ts"] == 12345                      # client timestamp echoed for latency
        assert got["voiced"] is True
        assert got["note"] == "A4"
        assert abs(got["pitchHz"] - 440) < 5
        assert got["key"] is None                      # one pitch is not a key
        assert got["bpm"] is None                      # a held tone has no beat

        # silence -> pause, no fake values
        for _ in range(int(1.0 * SR / FRAME)):
            ws.send_bytes(struct.pack("<I", 7) + np.zeros(FRAME, dtype="<i2").tobytes())
            got = ws.receive_json()
        assert got["isPause"] is True
        assert got["note"] is None
        assert got["pitchHz"] is None

        ws.send_text(json.dumps({"type": "ping", "ts": 99}))
        pong = ws.receive_json()
        assert pong["type"] == "pong" and pong["ts"] == 99


def test_websocket_key_and_tempo(client):
    # short D-major melody at 100 BPM, 16th-note onsets
    sr = SR
    notes = [(62, 1), (64, .5), (66, .5), (69, 1), (67, 1), (66, 1), (64, .5), (62, .5), (62, 1), (None, 1),
             (69, 1), (71, .5), (69, .5), (66, 1), (64, 1), (66, 1), (64, .5), (62, .5), (62, 1), (None, 1)]
    spb = 60.0 / 100
    parts = []
    for m, beats in notes:
        n = int(beats * spb * sr)
        if m is None:
            parts.append(np.zeros(n, dtype=np.float32))
        else:
            t = np.arange(n) / sr
            f = 440.0 * 2 ** ((m - 69) / 12)
            parts.append((0.3 * np.sin(2 * np.pi * f * t)).astype(np.float32))
    audio = np.concatenate(parts)
    frames = (audio[: len(audio) // FRAME * FRAME] * 32767).astype("<i2").reshape(-1, FRAME)

    with client.websocket_connect("/ws/analyze?lang=en") as ws:
        ws.receive_json()
        last = None
        for f in frames:
            ws.send_bytes(struct.pack("<I", 1) + f.tobytes())
            last = ws.receive_json()
        assert last["key"] is not None
        assert last["key"]["label"] == "D major"
        assert last["bpm"] is not None
        assert abs(last["bpm"] - 100) < 5


def test_studio_arrange(client):
    body = {
        "key": {"tonic": 2, "mode": "major"},
        "bpm": 100,
        "style": "pop",
        "duration": 16,
        "chords": [{"start": 0, "end": 2.4, "root": 2, "quality": "major"},
                   {"start": 2.4, "end": 4.8, "root": 9, "quality": "major"}],
        "notes": [{"start": 0.1, "end": 0.5, "midi": 62}],
    }
    r = client.post("/api/studio/arrange", json=body)
    assert r.status_code == 200
    out = r.json()
    assert out["engine"] == "local-arranger"
    assert out["bpm"] == 100.0 and out["key"]["label"] == "D major"
    assert out["keyWasDefault"] is False and out["bpmWasDefault"] is False
    assert len(out["events"]) > 50
    instruments = {e["instrument"] for e in out["events"]}
    assert {"piano", "bass", "strings", "drums"} <= instruments
    midi = base64.b64decode(out["midiBase64"])
    assert midi[:4] == b"MThd"
    assert struct.unpack(">HH", midi[8:12]) == (1, 5)   # format 1, 5 tracks (tempo + 4)


def test_studio_arrange_defaults_are_flagged(client):
    r = client.post("/api/studio/arrange", json={"style": "acoustic", "duration": 10})
    assert r.status_code == 200
    out = r.json()
    assert out["keyWasDefault"] is True and out["bpmWasDefault"] is True
    assert "default" in out["summary"]


def test_recordings_need_consent(client):
    files = {"file": ("take.webm", io.BytesIO(b"fake-audio-bytes"), "audio/webm")}
    r = client.post("/api/recordings", files=files, data={"consent": "false", "duration_s": "3"})
    assert r.status_code == 400
    assert "consent" in r.json()["detail"].lower()
    assert client.get("/api/recordings").json()["recordings"] == []


def test_recordings_save_list_delete(client):
    files = {"file": ("take.webm", io.BytesIO(b"fake-audio-bytes"), "audio/webm")}
    r = client.post("/api/recordings", files=files, data={"consent": "true", "duration_s": "3.5"})
    assert r.status_code == 200
    meta = r.json()
    rid = meta["id"]
    listed = client.get("/api/recordings").json()["recordings"]
    assert len(listed) == 1 and listed[0]["id"] == rid

    audio = client.get(f"/api/recordings/{rid}/audio")
    assert audio.status_code == 200 and audio.content == b"fake-audio-bytes"

    assert client.delete(f"/api/recordings/{rid}").status_code == 200
    assert client.get("/api/recordings").json()["recordings"] == []
    assert client.delete(f"/api/recordings/{rid}").status_code == 404
    assert client.delete("/api/recordings/nope").status_code == 404


def test_delete_all_recordings(client):
    for i in range(2):
        files = {"file": (f"take{i}.webm", io.BytesIO(b"x" * 10), "audio/webm")}
        assert client.post("/api/recordings", files=files, data={"consent": "true", "duration_s": "1"}).status_code == 200
    r = client.delete("/api/recordings")
    assert r.json()["deleted"] == 2
    assert client.get("/api/recordings").json()["recordings"] == []


def test_lyrics_stream_with_fake_engine(client, monkeypatch):
    """The transcription plumbing: a fake Whisper engine emits words over the socket,
    uncertain words are flagged, and repeated words from overlapping windows are dropped."""
    from app import config, lyrics
    from app.main import app as main_app

    tr = main_app.state.transcriber
    monkeypatch.setattr(tr, "available", True)
    monkeypatch.setattr(tr, "engine", "faster-whisper")
    monkeypatch.setattr(tr, "model_name", "fake-tiny")
    monkeypatch.setattr(tr, "reason", "")
    monkeypatch.setattr(config, "LYRICS_INTERVAL_S", 0.2)

    calls = {"n": 0}

    def fake_transcribe(audio, language="auto", offset=0.0):
        calls["n"] += 1
        assert language == "hi"           # language chosen by the client is passed through
        # The second call repeats the first word (overlapping window) plus one new word.
        first = [lyrics.Word("नमस्ते", offset + 0.2, offset + 0.5, 0.92, False)]
        if calls["n"] == 1:
            return first + [lyrics.Word("गाना", offset + 0.6, offset + 0.9, 0.30, True)]
        return first + [lyrics.Word("सुनो", offset + 1.0, offset + 1.3, 0.80, False)]

    monkeypatch.setattr(tr, "transcribe", fake_transcribe)

    with client.websocket_connect("/ws/analyze?lang=hi") as ws:
        ready = ws.receive_json()
        assert ready["transcription"]["available"] is True
        assert ready["transcription"]["engine"] == "faster-whisper"

        seen_words = []
        lyrics_msgs = 0
        for _ in range(120):
            ws.send_bytes(make_frame(440.0))
            msg = ws.receive_json()
            if msg["type"] == "lyrics":
                lyrics_msgs += 1
                seen_words.extend(msg["words"])
            if lyrics_msgs >= 2:
                break

    assert lyrics_msgs >= 2
    texts = [w["text"] for w in seen_words]
    assert texts.count("नमस्ते") == 1            # duplicate from the overlapping window dropped
    assert "गाना" in texts and "सुनो" in texts
    uncertain = {w["text"]: w["uncertain"] for w in seen_words}
    assert uncertain["गाना"] is True             # low confidence -> flagged
    assert uncertain["नमस्ते"] is False


def test_lyrics_toggle_control_message(client):
    with client.websocket_connect("/ws/analyze?lang=en") as ws:
        ws.receive_json()
        ws.send_text(json.dumps({"type": "lyrics_toggle", "enabled": False}))
        msg = ws.receive_json()
        assert msg["type"] == "lyrics_state"
        assert msg["enabled"] is False
        assert msg["available"] is False          # no engine installed in this test run
