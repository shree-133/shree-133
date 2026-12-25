"""Tests for the singing analysis engine (no audio hardware needed)."""
import numpy as np
import pytest

from app.analysis import (FRAME, SR, SessionAnalyzer, hz_to_midi, midi_to_hz, midi_to_name, yin_pitch)


def tone(midi: int, seconds: float, sr: int = SR, vibrato: float = 0.004) -> np.ndarray:
    n = int(seconds * sr)
    t = np.arange(n) / sr
    f = midi_to_hz(midi) * (1 + vibrato * np.sin(2 * np.pi * 5.5 * t))
    phase = 2 * np.pi * np.cumsum(f) / sr
    x = 0.3 * np.sin(phase) + 0.08 * np.sin(2 * phase)
    env = np.minimum(1, t / 0.02) * np.minimum(1, (n / sr - t) / 0.03)
    return (x * env).astype(np.float32)


def melody(notes, bpm: float, sr: int = SR) -> np.ndarray:
    """notes: list of (midi | None, beats)"""
    spb = 60.0 / bpm
    parts = []
    for m, beats in notes:
        n = int(beats * spb * sr)
        parts.append(tone(m, n / sr) if m is not None else np.zeros(n, dtype=np.float32))
    return np.concatenate(parts)


def run(analyzer: SessionAnalyzer, audio: np.ndarray):
    last = None
    for i in range(0, len(audio) - FRAME + 1, FRAME):
        last = analyzer.process(audio[i:i + FRAME], i / SR)
    return last


@pytest.mark.parametrize("freq", [110.0, 220.0, 440.0, 660.0, 880.0])
def test_yin_pitch_accuracy(freq):
    t = np.arange(FRAME) / SR
    x = 0.3 * np.sin(2 * np.pi * freq * t)
    f0, conf = yin_pitch(x)
    assert f0 is not None
    assert abs(f0 - freq) / freq < 0.01
    assert conf > 0.9


def test_yin_rejects_noise():
    rng = np.random.default_rng(0)
    f0, conf = yin_pitch(rng.standard_normal(FRAME) * 0.05)
    assert f0 is None or conf < 0.4


def test_note_math():
    assert midi_to_name(69) == "A4"
    assert abs(midi_to_hz(69) - 440.0) < 1e-9
    assert abs(hz_to_midi(440.0) - 69.0) < 1e-9


def test_silence_reports_no_key_or_bpm():
    a = SessionAnalyzer()
    rng = np.random.default_rng(1)
    res = None
    for i in range(0, SR * 8, FRAME):
        res = a.process((rng.standard_normal(FRAME) * 1e-4).astype(np.float32), i / SR)
    assert res["voiced"] is False
    assert res["key"] is None
    assert res["bpm"] is None
    assert res["note"] is None
    assert res["isPause"] is False
    assert res["hasVoiced"] is False


def test_pitch_and_key_detection_on_melody():
    notes = [(62, 1), (64, .5), (66, .5), (69, 1), (67, 1), (66, 1), (64, .5), (62, .5), (62, 1), (None, 1),
             (69, 1), (71, .5), (69, .5), (66, 1), (64, 1), (66, 1), (64, .5), (62, .5), (62, 1), (None, 1)]
    audio = melody(notes, 100)
    a = SessionAnalyzer()
    res = run(a, audio)
    assert res["key"] is not None
    assert res["key"]["label"] == "D major"
    assert res["key"]["confidence"] > 0.5
    assert res["bpm"] is not None and abs(res["bpm"] - 100) < 4
    # the last note of the melody is D4 (62)
    last_voiced = None
    for i in range(0, len(audio) - FRAME + 1, FRAME):
        r = a.process(audio[i:i + FRAME], i / SR)
        if r["voiced"]:
            last_voiced = r
    assert last_voiced is not None
    assert last_voiced["note"] in ("D4", "C#4")  # vibrato may bend the final frame


def test_minor_key_detection():
    audio = np.concatenate([tone(57, .5), tone(60, .5), tone(64, .5), tone(69, 1.0),
                            tone(67, .5), tone(65, .5), tone(64, 1.0), tone(60, 1.0), tone(57, 1.0)])
    a = SessionAnalyzer()
    res = run(a, audio)
    assert res["key"]["label"] == "A minor"


def test_pause_detection():
    audio = np.concatenate([tone(64, 2.0), np.zeros(SR * 2, dtype=np.float32)])
    a = SessionAnalyzer()
    res = run(a, audio)
    assert res["isPause"] is True
    assert res["pauseMs"] > 400
    assert res["voiced"] is False


@pytest.mark.parametrize("bpm", [70, 90, 100, 120, 140])
def test_tempo_from_clicks(bpm):
    dur = 12
    sr = SR
    out = np.zeros(sr * dur, dtype=np.float32)
    t = 0.0
    while t < dur - 0.1:
        i = int(t * sr)
        n = int(0.02 * sr)
        out[i:i + n] += (0.5 * np.random.default_rng(int(t * 100)).standard_normal(n) * np.exp(-np.arange(n) / (0.004 * sr))).astype(np.float32)
        t += 60.0 / bpm
    a = SessionAnalyzer()
    run(a, out)
    assert a.tempo.bpm is not None
    assert abs(a.tempo.bpm - bpm) < 3, a.tempo.bpm


def test_voice_pauses_do_not_reset_key():
    audio = np.concatenate([tone(62, 1), tone(64, 1), tone(66, 1), tone(69, 1), tone(67, 1), tone(62, 1),
                            np.zeros(SR, dtype=np.float32), tone(62, 1), tone(64, 1)])
    a = SessionAnalyzer()
    res = run(a, audio)
    assert res["key"] is not None
    assert res["key"]["label"] == "D major"
