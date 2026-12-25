"""Runtime configuration, read from environment variables.

Nothing here is secret by default; API keys are optional and never hard-coded.
"""
from __future__ import annotations

import os
from pathlib import Path

BACKEND_DIR = Path(__file__).resolve().parents[1]
PROJECT_DIR = BACKEND_DIR.parent
FRONTEND_DIST = Path(os.getenv("FRONTEND_DIST", PROJECT_DIR / "frontend" / "dist"))

# --- Analysis ---------------------------------------------------------------
SAMPLE_RATE = 16000          # the browser downsamples microphone audio to this
FRAME_SIZE = 1024            # 64 ms per frame at 16 kHz

# --- Lyrics transcription (optional feature) --------------------------------
# "auto"  -> use faster-whisper if installed, else Sarvam if SARVAM_API_KEY is set, else off
# "whisper" -> force faster-whisper   "sarvam" -> force Sarvam API   "off" -> disabled
LYRICS_ENGINE = os.getenv("LYRICS_ENGINE", "auto").lower()
WHISPER_MODEL = os.getenv("WHISPER_MODEL", "small")
WHISPER_DEVICE = os.getenv("WHISPER_DEVICE", "cpu")
WHISPER_COMPUTE_TYPE = os.getenv("WHISPER_COMPUTE_TYPE", "int8")
WHISPER_CACHE = os.getenv("WHISPER_CACHE") or None
SARVAM_API_KEY = os.getenv("SARVAM_API_KEY") or None
SARVAM_STT_URL = os.getenv("SARVAM_STT_URL", "https://api.sarvam.ai/speech-to-text")

# Transcription cadence: analyse the trailing window every `LYRICS_INTERVAL_S` seconds.
LYRICS_WINDOW_S = float(os.getenv("LYRICS_WINDOW_S", "5.0"))
LYRICS_INTERVAL_S = float(os.getenv("LYRICS_INTERVAL_S", "3.0"))

# --- Studio mode (optional, after recording) --------------------------------
# "local" -> built-in arranger (no GPU, no API).  Set STUDIO_MODEL_ENDPOINT to plug a
# generative music model later; see app/studio.py.
STUDIO_MODE = os.getenv("STUDIO_MODE", "local")

# --- Recordings -------------------------------------------------------------
RECORDINGS_DIR = Path(os.getenv("RECORDINGS_DIR", BACKEND_DIR / "data" / "recordings"))
