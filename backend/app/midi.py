"""Minimal Standard MIDI File (format 1) writer - no third-party dependencies."""
from __future__ import annotations

import struct


def _vlq(value: int) -> bytes:
    value = max(0, int(value))
    out = [value & 0x7F]
    value >>= 7
    while value:
        out.append((value & 0x7F) | 0x80)
        value >>= 7
    return bytes(reversed(out))


def write_midi(tracks: list[dict], bpm: float, ppq: int = 480) -> bytes:
    """tracks: [{"name": str, "program": int, "channel": int (0-15),
                 "notes": [(start_s, dur_s, midi, velocity)]}]"""
    bpm = float(bpm) if bpm and bpm > 20 else 90.0
    tempo_us = int(round(60_000_000 / bpm))
    chunks: list[bytes] = []

    tempo_track = b"\x00\xff\x51\x03" + tempo_us.to_bytes(3, "big") + b"\x00\xff\x2f\x00"
    chunks.append(b"MTrk" + struct.pack(">I", len(tempo_track)) + tempo_track)

    for tr in tracks:
        channel = int(tr.get("channel", 0)) & 0x0F
        events: list[tuple[int, int, bytes]] = []
        name = tr.get("name", "track").encode("utf-8")
        events.append((0, 0, b"\xff\x03" + _vlq(len(name)) + name))
        if channel != 9:
            events.append((0, 1, bytes([0xC0 | channel, int(tr.get("program", 0)) & 0x7F])))
        for start, dur, midi, vel in tr.get("notes", []):
            t0 = int(round(start * bpm / 60.0 * ppq))
            t1 = max(t0 + 1, int(round((start + dur) * bpm / 60.0 * ppq)))
            events.append((t0, 3, bytes([0x90 | channel, int(midi) & 0x7F, max(1, min(127, int(vel)))])))
            events.append((t1, 2, bytes([0x80 | channel, int(midi) & 0x7F, 0])))
        events.sort(key=lambda e: (e[0], e[1]))
        data = b""
        last = 0
        for tick, _order, evb in events:
            data += _vlq(tick - last) + evb
            last = tick
        data += b"\x00\xff\x2f\x00"
        chunks.append(b"MTrk" + struct.pack(">I", len(data)) + data)

    header = b"MThd" + struct.pack(">IHHH", 6, 1, len(chunks), ppq)
    return header + b"".join(chunks)
