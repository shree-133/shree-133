"""Optional live lyrics transcription.

Two engines are supported, both optional:

  * faster-whisper (local, CPU, needs the `faster-whisper` package + a model
    download on first use) - word timestamps and word probabilities.
  * Sarvam AI speech-to-text (`saaras:v4`) - needs SARVAM_API_KEY.

If neither is configured the accompaniment still runs; the UI is told that
lyrics are unavailable instead of showing made-up text.
"""
from __future__ import annotations

import io
import threading
import wave
from dataclasses import dataclass, asdict

import numpy as np

from . import config

SR = 16000
LANGUAGES = ["auto", "en", "hi", "mr"]
# word probability below this is shown as uncertain in the UI
UNCERTAIN_BELOW = 0.55
SARVAM_LANG = {"en": "en-IN", "hi": "hi-IN", "mr": "mr-IN"}


@dataclass
class Word:
    text: str
    start: float
    end: float
    confidence: float
    uncertain: bool

    def as_dict(self) -> dict:
        return asdict(self)


class TranscriptionError(RuntimeError):
    pass


class Transcriber:
    def __init__(self) -> None:
        self.engine: str | None = None
        self.model_name: str | None = None
        self.reason: str = ""
        self.available = False
        self._model = None
        self._lock = threading.Lock()
        self._load_error: str | None = None
        self._choose_engine()

    # -- setup ---------------------------------------------------------------
    def _choose_engine(self) -> None:
        choice = config.LYRICS_ENGINE
        if choice == "off":
            self.reason = "Lyrics transcription is disabled (LYRICS_ENGINE=off)."
            return

        whisper_ok = False
        whisper_why = ""
        try:
            import faster_whisper  # noqa: F401
            whisper_ok = True
        except Exception as exc:  # pragma: no cover - depends on install
            whisper_why = f"faster-whisper is not installed ({type(exc).__name__})"

        if choice in ("auto", "whisper") and whisper_ok:
            self.engine = "faster-whisper"
            self.model_name = config.WHISPER_MODEL
            self.available = True
            return
        if choice in ("auto", "sarvam") and config.SARVAM_API_KEY:
            self.engine = "sarvam"
            self.model_name = "saaras:v4"
            self.available = True
            return
        if choice == "whisper":
            self.reason = f"{whisper_why}. Install it with `pip install faster-whisper`."
        elif choice == "sarvam":
            self.reason = "SARVAM_API_KEY is not set."
        else:
            self.reason = "faster-whisper is not installed and SARVAM_API_KEY is not set."

    def describe(self) -> dict:
        return {
            "available": self.available,
            "engine": self.engine,
            "model": self.model_name,
            "reason": self.reason,
            "languages": LANGUAGES,
            "uncertainBelow": UNCERTAIN_BELOW,
        }

    # -- engines -------------------------------------------------------------
    def _load_whisper(self):
        if self._model is not None:
            return self._model
        try:
            from faster_whisper import WhisperModel
            self._model = WhisperModel(
                config.WHISPER_MODEL,
                device=config.WHISPER_DEVICE,
                compute_type=config.WHISPER_COMPUTE_TYPE,
                download_root=config.WHISPER_CACHE,
            )
            return self._model
        except Exception as exc:
            self._load_error = f"{type(exc).__name__}: {exc}"
            raise TranscriptionError(f"Could not load Whisper model: {self._load_error}") from exc

    def _transcribe_whisper(self, audio: np.ndarray, language: str, offset: float) -> list[Word]:
        model = self._load_whisper()
        lang = None if language in (None, "", "auto") else language
        segments, _info = model.transcribe(
            audio,
            language=lang,
            word_timestamps=True,
            vad_filter=False,
            condition_on_previous_text=False,
            beam_size=1,
            temperature=0.0,
        )
        words: list[Word] = []
        for seg in segments:
            seg_words = getattr(seg, "words", None) or []
            if not seg_words:
                text = (seg.text or "").strip()
                if text:
                    conf = float(np.exp(seg.avg_logprob)) if getattr(seg, "avg_logprob", None) is not None else 0.0
                    words.append(Word(text, offset + float(seg.start), offset + float(seg.end), round(conf, 3), conf < UNCERTAIN_BELOW))
                continue
            for w in seg_words:
                text = (w.word or "").strip()
                if not text:
                    continue
                conf = float(getattr(w, "probability", 0.0) or 0.0)
                words.append(Word(text, offset + float(w.start), offset + float(w.end), round(conf, 3), conf < UNCERTAIN_BELOW))
        return words

    def _transcribe_sarvam(self, audio: np.ndarray, language: str, offset: float) -> list[Word]:
        import httpx

        pcm = np.clip(audio, -1.0, 1.0)
        pcm16 = (pcm * 32767.0).astype("<i2")
        buf = io.BytesIO()
        with wave.open(buf, "wb") as w:
            w.setnchannels(1)
            w.setsampwidth(2)
            w.setframerate(SR)
            w.writeframes(pcm16.tobytes())
        wav_bytes = buf.getvalue()

        data = {"model": "saaras:v4", "mode": "transcribe", "timestamp_granularity": "word"}
        if language in SARVAM_LANG:
            data["language_code"] = SARVAM_LANG[language]
        headers = {"api-subscription-key": config.SARVAM_API_KEY}
        try:
            r = httpx.post(
                config.SARVAM_STT_URL,
                headers=headers,
                data=data,
                files={"file": ("chunk.wav", wav_bytes, "audio/wav")},
                timeout=30.0,
            )
        except Exception as exc:
            raise TranscriptionError(f"Sarvam request failed: {type(exc).__name__}: {exc}") from exc
        if r.status_code != 200:
            detail = ""
            try:
                detail = r.json().get("error", {}).get("message", "")
            except Exception:
                detail = r.text[:200]
            raise TranscriptionError(f"Sarvam returned {r.status_code}: {detail}")
        body = r.json()
        prob = float(body.get("language_probability", 1.0) or 1.0)
        items = body.get("words") or body.get("segments") or []
        if not items:
            text = (body.get("transcript") or "").strip()
            if not text:
                return []
            return [Word(text, offset, offset + len(audio) / SR, round(prob, 3), prob < UNCERTAIN_BELOW)]
        words = []
        for it in items:
            text = (it.get("text") or "").strip()
            if not text:
                continue
            words.append(Word(
                text,
                offset + float(it.get("start", 0.0)),
                offset + float(it.get("end", 0.0)),
                round(prob, 3),
                prob < UNCERTAIN_BELOW,
            ))
        return words

    # -- public --------------------------------------------------------------
    def transcribe(self, audio: np.ndarray, language: str = "auto", offset: float = 0.0) -> list[Word]:
        """Transcribe a short 16 kHz mono float32 window. `offset` is its session start (s)."""
        if not self.available:
            raise TranscriptionError(self.reason or "Transcription is not available")
        if audio.size < int(0.5 * SR):
            return []
        with self._lock:
            if self.engine == "faster-whisper":
                return self._transcribe_whisper(audio.astype(np.float32), language, offset)
            if self.engine == "sarvam":
                return self._transcribe_sarvam(audio.astype(np.float32), language, offset)
        raise TranscriptionError("No transcription engine configured")
