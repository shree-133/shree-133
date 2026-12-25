"""Studio mode: turn a recorded live session into a fuller arrangement.

This is deliberately separate from live playback.  It runs once, after the
singer stops, and it never touches the live audio path.

The built-in arranger is local, deterministic and CPU-only (no GPU, no API).
A generative music model can be plugged in later by implementing
`generate_with_model()`; when STUDIO_MODEL_ENDPOINT is unset the local
arranger is used, and the response says which path produced the arrangement.
"""
from __future__ import annotations

import base64
import math
from typing import Any

from .midi import write_midi

NOTE_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"]
DRUM = {"kick": 36, "snare": 38, "hat": 42, "openhat": 46, "crash": 49, "tomLow": 45, "tomHigh": 47, "clap": 39}
DRUM_GM = {"kick": 36, "snare": 38, "hat": 42, "openhat": 46, "crash": 49, "tomLow": 45, "tomHigh": 47, "clap": 39}
GM_PROGRAM = {"piano": 0, "guitar": 24, "bass": 33, "strings": 48}

PROGRESSIONS = {
    "pop": {"major": [(0, "major"), (7, "major"), (9, "minor"), (5, "major")],
            "minor": [(0, "minor"), (8, "major"), (3, "major"), (10, "major")]},
    "acoustic": {"major": [(0, "major"), (5, "major"), (9, "minor"), (7, "major")],
                 "minor": [(0, "minor"), (5, "minor"), (8, "major"), (10, "major")]},
    "romantic": {"major": [(9, "minor"), (5, "major"), (0, "major"), (7, "major")],
                 "minor": [(0, "minor"), (8, "major"), (3, "major"), (7, "minor")]},
    "cinematic": {"major": [(0, "major"), (8, "major"), (5, "major"), (7, "major")],
                  "minor": [(0, "minor"), (8, "major"), (3, "major"), (10, "major")]},
    "energetic": {"major": [(0, "major"), (5, "major"), (7, "major"), (9, "minor")],
                  "minor": [(0, "minor"), (10, "major"), (8, "major"), (7, "minor")]},
}

STYLE = {
    "pop": dict(hats="8th", bass="quarter", piano="8th", guitar=False, strings=True, kick=(0, 2), snare=(1, 3), crash=True),
    "acoustic": dict(hats="8th", bass="half", piano=False, guitar=True, strings=False, kick=(0, 2), snare=(1, 3), crash=False),
    "romantic": dict(hats="none", bass="half", piano="broken", guitar=False, strings=True, kick=(0,), snare=(), crash=False),
    "cinematic": dict(hats="none", bass="whole", piano="low", guitar=False, strings=True, kick=(0, 2.5), snare=(3,), crash=True),
    "energetic": dict(hats="16th", bass="8th", piano="chords", guitar=False, strings=False, kick=(0, 1.5, 2, 3.5), snare=(1, 3), crash=True),
}


def _triad(root_pc: int, quality: str) -> list[int]:
    third = 4 if quality == "major" else 3
    return [root_pc % 12, (root_pc + third) % 12, (root_pc + 7) % 12]


def _in_range(pc: int, low: int) -> int:
    """Smallest MIDI note >= low with pitch class pc."""
    return low + ((pc - low) % 12)


def generate_with_model(session: dict) -> dict:  # pragma: no cover - optional hook
    """Optional hook for a generative music model.

    To use one, set STUDIO_MODEL_ENDPOINT (and any key your provider needs) and
    implement the request here; return {"tracks": [...], "notes": [...]}.
    A model call is deliberately NOT part of live playback.
    """
    raise NotImplementedError(
        "No generative model is configured. Set STUDIO_MODEL_ENDPOINT and implement "
        "generate_with_model(); the built-in local arranger is used instead."
    )


def arrange(session: dict[str, Any]) -> dict[str, Any]:
    """Build a fuller arrangement from a recorded session summary."""
    style = str(session.get("style") or "pop").lower()
    if style not in STYLE:
        style = "pop"
    st = STYLE[style]

    key = session.get("key") or {}
    tonic = int(key.get("tonic", 0)) % 12
    mode = "minor" if key.get("mode") == "minor" else "major"
    key_was_default = not session.get("key")

    bpm = float(session.get("bpm") or 0)
    bpm_was_default = bpm <= 0
    if bpm_was_default:
        bpm = 90.0

    duration = float(session.get("duration") or 0)
    beat = 60.0 / bpm
    bar = 4 * beat
    if duration <= 0:
        duration = 8 * bar
    n_bars = max(1, min(400, int(math.ceil(duration / bar))))

    # ---- chord timeline ----------------------------------------------------
    chords_in = session.get("chords") or []
    chords: list[tuple[float, float, int, str]] = []
    for c in chords_in:
        try:
            start = float(c["start"])
            end = float(c["end"])
            root = int(c["root"]) % 12
            quality = "minor" if c.get("quality") == "minor" else "major"
            if end > start:
                chords.append((start, end, root, quality))
        except Exception:
            continue
    chords.sort(key=lambda c: c[0])

    prog = PROGRESSIONS[style][mode]
    if not chords:
        for b in range(n_bars):
            off, q = prog[b % len(prog)]
            chords.append((b * bar, (b + 1) * bar, (tonic + off) % 12, q))

    def chord_at(t: float) -> tuple[int, str]:
        for start, end, root, quality in chords:
            if start <= t < end:
                return root, quality
        return chords[-1][2], chords[-1][3]

    events: list[dict[str, Any]] = []
    tracks: dict[str, list[tuple[float, float, int, int]]] = {
        "piano": [], "guitar": [], "bass": [], "strings": [], "drums": [],
    }

    def add(inst: str, start: float, dur: float, midi: int, vel: float) -> None:
        if start < 0 or dur <= 0:
            return
        events.append({"instrument": inst, "start": round(start, 4), "dur": round(dur, 4),
                       "midi": int(midi), "velocity": round(float(vel), 2)})
        tracks[inst].append((round(start, 4), round(dur, 4), int(midi), int(round(vel * 127))))

    for b in range(n_bars):
        t0 = b * bar
        root, quality = chord_at(t0 + 0.01)
        triad = _triad(root, quality)

        # --- strings pad ----------------------------------------------------
        if st["strings"]:
            base = _in_range(triad[0], 48)
            notes = [base, base + (triad[1] - triad[0]) % 12, base + 7]
            notes = [n if n < 72 else n - 12 for n in notes]
            for n in notes:
                add("strings", t0, bar * 0.97, n, 0.45)
            if style == "cinematic":
                add("strings", t0, bar * 0.97, base - 12, 0.4)

        # --- piano ------------------------------------------------------------
        if st["piano"] == "8th":
            base = _in_range(triad[0], 60)
            tones = [base, base + (triad[1] - triad[0]) % 12, base + 7]
            order = [0, 1, 2, 1, 0, 1, 2, 1]
            for i in range(8):
                add("piano", t0 + i * beat / 2, beat * 0.45, tones[order[i]], 0.55)
        elif st["piano"] == "broken":
            base = _in_range(triad[0], 60)
            tones = [base, base + (triad[1] - triad[0]) % 12, base + 7, base + 12]
            for i in range(8):
                add("piano", t0 + i * beat / 2, beat * 0.45, tones[i % 4], 0.5)
        elif st["piano"] == "low":
            base = _in_range(triad[0], 48)
            for n in (base, base + 7):
                add("piano", t0, bar * 0.95, n, 0.55)
        elif st["piano"] == "chords":
            base = _in_range(triad[0], 60)
            for i in (0, 1.5, 2, 3.5):
                for off in (0, (triad[1] - triad[0]) % 12, 7):
                    add("piano", t0 + i * beat, beat * 0.3, base + off, 0.5)

        # --- guitar -----------------------------------------------------------
        if st["guitar"]:
            base = _in_range(triad[0], 52)
            tones = [base, base + (triad[1] - triad[0]) % 12, base + 7, base + 12]
            for i in range(4):
                for k, n in enumerate(tones):
                    add("guitar", t0 + i * beat + k * 0.012, beat * 0.9, n, 0.42)

        # --- bass -------------------------------------------------------------
        bass_root = _in_range(triad[0], 36)
        bass_fifth = bass_root + 7
        if st["bass"] == "quarter":
            for i in range(4):
                add("bass", t0 + i * beat, beat * 0.9, bass_root if i != 2 else bass_fifth, 0.6)
        elif st["bass"] == "half":
            add("bass", t0, beat * 1.9, bass_root, 0.6)
            add("bass", t0 + 2 * beat, beat * 1.9, bass_fifth, 0.55)
        elif st["bass"] == "whole":
            add("bass", t0, bar * 0.98, bass_root, 0.62)
        elif st["bass"] == "8th":
            for i in range(8):
                add("bass", t0 + i * beat / 2, beat * 0.42, bass_root if i % 4 != 3 else bass_fifth, 0.6)

        # --- drums ------------------------------------------------------------
        for bt in st["kick"]:
            add("drums", t0 + bt * beat, 0.12, DRUM["kick"], 0.9)
        for bt in st["snare"]:
            add("drums", t0 + bt * beat, 0.12, DRUM["snare"], 0.8)
        if st["hats"] == "8th":
            for i in range(8):
                add("drums", t0 + i * beat / 2, 0.06, DRUM["hat"], 0.55 if i % 2 == 0 else 0.42)
        elif st["hats"] == "16th":
            for i in range(16):
                add("drums", t0 + i * beat / 4, 0.04, DRUM["hat"], 0.5 if i % 2 == 0 else 0.35)
        if st["crash"] and b % 8 == 0:
            add("drums", t0, 0.5, DRUM["crash"], 0.6)

        # drum fill every 4th bar, last beat
        if b % 4 == 3:
            for i in range(4):
                add("drums", t0 + 3 * beat + i * beat / 4, 0.08,
                    DRUM["snare"] if i < 2 else DRUM["tomHigh"] if i == 2 else DRUM["tomLow"], 0.7)

        # --- counter melody from chord tones -----------------------------------
        base = _in_range(triad[0], 72)
        if b % 2 == 0:
            add("piano", t0 + 1.5 * beat, beat * 0.5, base + (triad[1] - triad[0]) % 12, 0.42)
            add("piano", t0 + 2.5 * beat, beat * 0.5, base + 7, 0.42)
        else:
            add("piano", t0 + 0.5 * beat, beat * 0.5, base, 0.42)
            add("piano", t0 + 3.0 * beat, beat * 0.9, base + 7, 0.42)

    # ---- MIDI ----------------------------------------------------------------
    midi_tracks = []
    for inst in ("piano", "guitar", "bass", "strings"):
        if tracks[inst]:
            midi_tracks.append({"name": inst, "program": GM_PROGRAM[inst], "channel": 0, "notes": tracks[inst]})
    if tracks["drums"]:
        midi_tracks.append({"name": "drums", "program": 0, "channel": 9, "notes": tracks["drums"]})
    midi_bytes = write_midi(midi_tracks, bpm)

    return {
        "engine": "local-arranger",
        "style": style,
        "bpm": round(bpm, 1),
        "bpmWasDefault": bpm_was_default,
        "key": {"tonic": tonic, "mode": mode, "label": f"{NOTE_NAMES[tonic]} {mode}"},
        "keyWasDefault": key_was_default,
        "bars": n_bars,
        "duration": round(n_bars * bar, 3),
        "events": events,
        "midiBase64": base64.b64encode(midi_bytes).decode("ascii"),
        "summary": (
            f"{n_bars} bars at {round(bpm, 1)} BPM in {NOTE_NAMES[tonic]} {mode}, "
            f"{len(events)} notes across {sum(1 for t in tracks.values() if t)} tracks"
            + (" (default tempo used - none was detected)" if bpm_was_default else "")
            + (" (default key used - none was detected)" if key_was_default else "")
        ),
    }
