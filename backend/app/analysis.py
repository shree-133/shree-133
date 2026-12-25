"""Lightweight singing analysis: pitch, key, tempo and pause detection.

Everything here is plain numpy, CPU-only and fast enough to run on a small
Replit instance: one 64 ms frame costs a couple of FFTs.

  * pitch   - YIN (de Cheveigne & Kawahara, 2002) with parabolic interpolation
  * key     - Krumhansl-Schmuckler key profiles over an exponentially
              forgetting chroma histogram, with hysteresis before switching
  * tempo   - autocorrelation of a spectral-flux onset envelope (onset based),
              smoothed and only reported when confident
  * pauses  - voiced/unvoiced state with a 400 ms hold
"""
from __future__ import annotations

import math
from collections import deque

import numpy as np

SR = 16000
FRAME = 1024
FMIN, FMAX = 65.0, 1100.0

NOTE_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"]

KS_MAJOR = np.array([6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88])
KS_MINOR = np.array([6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17])

# Below this RMS (on a -1..1 scale) a frame is treated as silence, not singing.
SILENCE_RMS = 0.006
# YIN confidence needed to call a frame voiced.
VOICED_CONF = 0.40
# A pause is declared after this much unvoiced time, once singing has started.
PAUSE_HOLD_S = 0.40


def hz_to_midi(f: float) -> float:
    return 69.0 + 12.0 * math.log2(f / 440.0)


def midi_to_hz(m: float) -> float:
    return 440.0 * 2.0 ** ((m - 69.0) / 12.0)


def midi_to_name(m: int) -> str:
    return f"{NOTE_NAMES[int(m) % 12]}{int(m) // 12 - 1}"


def yin_pitch(frame: np.ndarray, sr: int = SR, fmin: float = FMIN, fmax: float = FMAX,
              threshold: float = 0.15) -> tuple[float | None, float]:
    """Return (f0_hz, confidence in 0..1) for one frame using YIN.

    Confidence is 1 - the cumulative-mean-normalised difference at the chosen
    lag, so a clean tone scores near 1 and noise scores low.
    """
    x = np.asarray(frame, dtype=np.float64)
    n = x.size
    if n < 64:
        return None, 0.0
    x = x - x.mean()
    if float(np.sqrt(np.mean(x * x))) < 1e-6:
        return None, 0.0

    max_lag = min(int(sr / fmin), n // 2)
    min_lag = max(2, int(sr / fmax))
    if max_lag <= min_lag + 2:
        return None, 0.0

    nfft = 1 << int(math.ceil(math.log2(2 * n)))
    spec = np.fft.rfft(x, nfft)
    acf = np.fft.irfft(spec * np.conj(spec), nfft)[: max_lag + 1]

    cs = np.concatenate(([0.0], np.cumsum(x * x)))
    lags = np.arange(max_lag + 1)
    d = cs[n - lags] + (cs[n] - cs[lags]) - 2.0 * acf
    d[0] = 0.0
    d = np.maximum(d, 0.0)

    cum = np.cumsum(d[1:])
    cmnd = np.ones(max_lag + 1)
    cmnd[1:] = d[1:] * lags[1:] / np.maximum(cum, 1e-12)

    seg = cmnd[min_lag: max_lag + 1]
    tau = int(np.argmin(seg)) + min_lag
    below = np.flatnonzero(seg < threshold)
    if below.size:
        tau = int(below[0]) + min_lag
        while tau + 1 <= max_lag and cmnd[tau + 1] < cmnd[tau]:
            tau += 1

    conf = float(np.clip(1.0 - cmnd[tau], 0.0, 1.0))

    tau_f = float(tau)
    if 1 <= tau < max_lag:
        a, b, c = cmnd[tau - 1], cmnd[tau], cmnd[tau + 1]
        den = a - 2.0 * b + c
        if abs(den) > 1e-12:
            shift = 0.5 * (a - c) / den
            if abs(shift) < 1.0:
                tau_f = tau + shift
    f0 = sr / tau_f
    if not (fmin <= f0 <= fmax):
        return None, 0.0
    return float(f0), conf


class KeyEstimator:
    """Krumhansl-Schmuckler key finding with an exponentially forgetting chroma."""

    def __init__(self, half_life_s: float = 8.0, hold_s: float = 1.5, min_weight: float = 12.0):
        self.chroma = np.zeros(12, dtype=np.float64)
        self.weight = 0.0
        self.half_life_s = half_life_s
        self.hold_s = hold_s
        self.min_weight = min_weight
        self.current: tuple[int, str] | None = None
        self.confidence = 0.0
        self._candidate: tuple[int, str] | None = None
        self._candidate_since = 0.0
        self._last_t: float | None = None
        self._last_evidence_t: float | None = None

    def add(self, pitch_class: int, weight: float, t: float) -> None:
        if self._last_t is not None:
            dt = max(0.0, t - self._last_t)
            decay = 0.5 ** (dt / self.half_life_s)
            self.chroma *= decay
            self.weight *= decay
        self._last_t = t
        self.chroma[pitch_class % 12] += weight
        self.weight += weight

    def _best(self) -> tuple[float, int, str, float] | None:
        if self.weight < self.min_weight:
            return None
        # One or two repeated notes are not a key: require at least ~3 pitch
        # classes to carry real weight (effective number of pitch classes).
        total = float(self.chroma.sum())
        if total <= 0:
            return None
        p = self.chroma / total
        if float(1.0 / np.sum(p * p)) < 2.5:
            return None
        c = self.chroma - self.chroma.mean()
        norm = float(np.linalg.norm(c))
        if norm < 1e-6:
            return None
        scores = []
        for tonic in range(12):
            for mode, prof in (("major", KS_MAJOR), ("minor", KS_MINOR)):
                p = np.roll(prof, tonic)
                p = p - p.mean()
                r = float(np.dot(c, p) / (norm * float(np.linalg.norm(p))))
                scores.append((r, tonic, mode))
        scores.sort(key=lambda s: s[0], reverse=True)
        best_r, tonic, mode = scores[0]
        second_r = scores[1][0]
        return best_r, tonic, mode, second_r

    def _hold(self, t: float) -> dict | None:
        """Keep reporting the last confident key for a few seconds while the
        evidence is thin (a held note, a long rest) instead of flickering."""
        if self.current is not None and self._last_evidence_t is not None and t - self._last_evidence_t <= 8.0:
            self.confidence *= 0.985
            return {
                "tonic": self.current[0],
                "mode": self.current[1],
                "label": f"{NOTE_NAMES[self.current[0]]} {self.current[1]}",
                "confidence": round(float(self.confidence), 3),
            }
        self.current = None
        self.confidence = 0.0
        return None

    def estimate(self, t: float) -> dict | None:
        res = self._best()
        if res is None:
            return self._hold(t)
        best_r, tonic, mode, second_r = res
        if best_r < 0.55:
            return self._hold(t)
        conf = float(np.clip((best_r - second_r) / 0.12, 0.0, 1.0)
                     * np.clip((best_r - 0.5) / 0.25, 0.0, 1.0))
        if self.current is None and conf < 0.10:
            return self._hold(t)  # too ambiguous to name a key yet

        cand = (tonic, mode)
        if self.current is None:
            if self._candidate != cand:
                self._candidate, self._candidate_since = cand, t
            elif t - self._candidate_since >= self.hold_s * 0.5:
                self.current = cand
        elif cand == self.current:
            self._candidate = None
        else:
            if self._candidate != cand:
                self._candidate, self._candidate_since = cand, t
            elif t - self._candidate_since >= self.hold_s:
                self.current = cand
                self._candidate = None

        if self.current is None:
            return None
        self._last_evidence_t = t
        if (tonic, mode) == self.current:
            self.confidence = 0.7 * self.confidence + 0.3 * conf if self.confidence else conf
        return {
            "tonic": self.current[0],
            "mode": self.current[1],
            "label": f"{NOTE_NAMES[self.current[0]]} {self.current[1]}",
            "confidence": round(float(self.confidence), 3),
        }


class TempoEstimator:
    """Onset-based tempo: spectral-flux onset envelope -> comb-filter search.

    Onsets are found as peaks of a log-magnitude spectral flux (below 4 kHz)
    with the slow trend removed, then every candidate tempo (50-180 BPM) is
    scored by how well a regular grid at that tempo fits the onset times.
    """

    def __init__(self, fps: float = SR / FRAME, history_s: float = 12.0,
                 bpm_min: float = 50.0, bpm_max: float = 180.0, hold_s: float = 3.0):
        self.fps = fps
        self.history_s = history_s
        self.bpm_min = bpm_min
        self.bpm_max = bpm_max
        self.hold_s = hold_s
        self.flux: deque[float] = deque(maxlen=int(history_s * fps))
        self._rms: deque[float] = deque(maxlen=int(history_s * fps))
        self._prev_lm: np.ndarray | None = None
        self._win = np.hanning(FRAME)
        # Onset strength is computed on 24 log-spaced bands between 80 Hz and
        # 4 kHz rather than on raw FFT bins: a vibrato that wobbles a partial by
        # a couple of Hz changes individual bins a lot, but not a whole band.
        self._kmax = max(8, int(4000.0 / fps) + 1)   # bins up to 4 kHz
        edges = np.geomspace(80.0, 4000.0, 25)
        self._band_slices = [
            (max(1, int(e1 / fps)), max(2, int(e2 / fps) + 1))
            for e1, e2 in zip(edges[:-1], edges[1:])
        ]
        self.bpm: float | None = None
        self.confidence = 0.0
        self._candidate: float | None = None
        self._candidate_since = 0.0
        self._last_evidence_t: float | None = None
        self._est_hist: deque[tuple[float, float, float]] = deque(maxlen=int(10 * fps))
        self.last_flux = 0.0
        self.onset = False
        self._flux_mean = 0.0
        self._flux_var = 1e-6

    def add_frame(self, frame: np.ndarray, t: float) -> None:
        x = np.asarray(frame, dtype=np.float64)
        self._rms.append(float(np.sqrt(np.mean(x * x))) if x.size else 0.0)
        mag = np.abs(np.fft.rfft(x * self._win))[: self._kmax]
        bands = np.array([mag[a:b].sum() for a, b in self._band_slices])
        # log-compressed band energy: a loud note and a quiet one count alike
        lm = np.log1p(10.0 * bands)
        if self._prev_lm is None:
            flux = 0.0
        else:
            flux = float(np.sum(np.maximum(0.0, lm - self._prev_lm)))
        self._prev_lm = lm
        self.last_flux = flux
        # running statistics for the "is this frame an onset" flag
        self._flux_mean = 0.98 * self._flux_mean + 0.02 * flux
        self._flux_var = 0.98 * self._flux_var + 0.02 * (flux - self._flux_mean) ** 2
        self.onset = flux > self._flux_mean + 1.5 * math.sqrt(self._flux_var) and flux > 1.0
        self.flux.append(flux)

    def _hold(self, t: float) -> dict | None:
        """Keep the last confident tempo briefly while evidence is thin."""
        if self.bpm is not None and self._last_evidence_t is not None and t - self._last_evidence_t <= 8.0:
            self.confidence *= 0.985
            return {"bpm": round(float(self.bpm), 1), "confidence": round(float(self.confidence), 3)}
        self.bpm = None
        self.confidence = 0.0
        return None

    def estimate(self, t: float) -> dict | None:
        n = len(self.flux)
        if n < int(3.0 * self.fps):
            return self._hold(t)
        if not self._rms or max(self._rms) < SILENCE_RMS:
            return self._hold(t)  # silence
        arr = np.asarray(self.flux, dtype=np.float64)
        if float(arr.max()) < 1.0:
            return self._hold(t)  # nothing is happening (held note, steady tone)
        # Remove the slow trend (0.5 s moving average) so vibrato and dynamics
        # do not masquerade as rhythm.
        k = np.ones(8) / 8.0
        env = np.maximum(arr - np.convolve(arr, k, mode="same"), 0.0)
        peak_val = float(env.max())
        if peak_val < 1e-6:
            return self._hold(t)

        bpms = np.arange(self.bpm_min, self.bpm_max + 0.01, 0.5)
        periods = 60.0 / bpms

        # (A) autocorrelation of the onset envelope (4x upsampled for resolution)
        up = 4
        xi = np.arange(len(env) * up) / up
        e = np.interp(xi, np.arange(len(env)), env)
        e = e - e.mean()
        denom = float(np.dot(e, e))
        if denom < 1e-12:
            return self._hold(t)
        acf = np.correlate(e, e, mode="full")[len(e) - 1:] / denom
        fps_up = self.fps * up
        lags = np.clip((fps_up * periods).astype(int), 1, len(acf) - 1)
        l2 = np.minimum(2 * lags, len(acf) - 1)
        l3 = np.minimum(3 * lags, len(acf) - 1)
        raw = acf[lags] + 0.5 * acf[l2] + 0.33 * acf[l3]
        raw_norm = np.clip(raw / (float(raw.max()) + 1e-12), 0.0, 1.0)

        # (B) how well a regular grid at each tempo fits the onset peak times
        fit = np.zeros(len(bpms), dtype=np.float64)
        pk = np.flatnonzero(
            (env[1:-1] > env[:-2]) & (env[1:-1] >= env[2:]) & (env[1:-1] > 0.25 * peak_val)
        ) + 1
        if pk.size >= 3:
            times = np.empty(pk.size, dtype=np.float64)
            for i, p in enumerate(pk):
                a, b, c = env[p - 1], env[p], env[p + 1]
                den = a - 2.0 * b + c
                shift = 0.5 * (a - c) / den if abs(den) > 1e-12 else 0.0
                times[i] = (p + max(-0.5, min(0.5, shift))) / self.fps
            ph = 2.0 * np.pi * times[:, None] / periods[None, :]
            ang = np.angle(np.mean(np.exp(1j * ph), axis=0))
            dev = np.abs(np.angle(np.exp(1j * (ph - ang[None, :])))) * periods[None, :] / (2.0 * np.pi)
            fit = np.mean(np.exp(-0.5 * (dev / (0.035 * periods)) ** 2), axis=0)

        prior = np.exp(-0.5 * (np.log2(bpms / 110.0) / 0.9) ** 2)
        score = (0.5 * raw_norm + 0.5 * fit) * prior
        best_i = int(np.argmax(score))
        est = float(bpms[best_i])
        if 1 <= best_i < len(bpms) - 1:
            a, b, c = score[best_i - 1], score[best_i], score[best_i + 1]
            den = a - 2.0 * b + c
            if abs(den) > 1e-12:
                shift = 0.5 * (a - c) / den
                if abs(shift) < 1.0:
                    est += shift * 0.5
        acf_conf = float(np.clip(acf[lags[best_i]], 0.0, 1.0))
        fit_conf = float(fit[best_i])
        if acf_conf < 0.08 and fit_conf < 0.5:
            return self._hold(t)   # not periodic enough to call it a tempo
        conf = float(np.clip(0.5 * acf_conf + 0.5 * fit_conf, 0.0, 1.0))

        # Consensus over the last ~6 s of estimates: a short ambiguous stretch
        # (a phrase with long notes) must not flip the tempo.
        self._est_hist.append((t, est, conf))
        while self._est_hist and t - self._est_hist[0][0] > 4.0:
            self._est_hist.popleft()
        clusters: list[list[float]] = []          # [weighted sum, weight]
        for _tt, e, c in self._est_hist:
            w = 0.5 + c
            for cl in clusters:
                if abs(cl[0] / cl[1] - e) <= 0.04 * e:
                    cl[0] += e * w
                    cl[1] += w
                    break
            else:
                clusters.append([e * w, w])
        top = max(clusters, key=lambda cl: cl[1])
        consensus = top[0] / top[1]

        # Hysteresis: a new tempo has to persist before it replaces the current one.
        if self.bpm is None:
            if self._candidate is None or abs(consensus - self._candidate) > 0.05 * consensus:
                self._candidate, self._candidate_since = consensus, t
            elif t - self._candidate_since >= 1.0:   # first lock: 1 s of agreement
                self.bpm = consensus
                self._candidate = None
        elif abs(consensus - self.bpm) <= 0.06 * self.bpm:
            self.bpm = 0.85 * self.bpm + 0.15 * consensus   # smooth small corrections
            self._candidate = None
        else:
            if self._candidate is None or abs(consensus - self._candidate) > 0.05 * consensus:
                self._candidate, self._candidate_since = consensus, t
            elif t - self._candidate_since >= self.hold_s:
                self.bpm = 0.7 * self.bpm + 0.3 * consensus
                self._candidate = None

        if self.bpm is None:
            return None
        self._last_evidence_t = t
        self.confidence = 0.7 * self.confidence + 0.3 * conf
        return {"bpm": round(float(self.bpm), 1), "confidence": round(float(self.confidence), 3)}


class SessionAnalyzer:
    """Stateful analyser for one WebSocket singing session."""

    def __init__(self, sr: int = SR, frame_size: int = FRAME):
        self.sr = sr
        self.frame_size = frame_size
        self.key = KeyEstimator()
        self.tempo = TempoEstimator(fps=sr / frame_size)
        self.frame_index = 0
        self._pitch_window: deque[tuple[float, float]] = deque(maxlen=5)
        self.display_midi: float | None = None
        self._display_midi_count = 0
        self.last_voiced_t: float | None = None
        self.has_voiced = False
        self.is_pause = False
        self.pause_ms = 0
        self.voiced = False
        self.pitch_hz: float | None = None
        self.pitch_conf = 0.0
        self.smoothed_midi: float | None = None
        self.rms = 0.0
        self.frames_voiced = 0
        self.frames_total = 0

    # -- helpers ------------------------------------------------------------
    def _smoothed_pitch(self) -> float | None:
        if not self._pitch_window:
            return None
        items = sorted(self._pitch_window)
        weights = np.array([w for _, w in items], dtype=np.float64)
        values = np.array([v for v, _ in items], dtype=np.float64)
        order = np.argsort(values)
        values, weights = values[order], weights[order]
        cum = np.cumsum(weights)
        idx = int(np.searchsorted(cum, cum[-1] * 0.5))
        return float(values[min(idx, len(values) - 1)])

    def _update_display_note(self, midi_smooth: float) -> float:
        """Hysteresis so the reported note does not flicker between semitones."""
        if self.display_midi is None:
            self.display_midi = midi_smooth
            return self.display_midi
        if abs(midi_smooth - self.display_midi) > 0.65:
            self._display_midi_count += 1
            if self._display_midi_count >= 2:
                self.display_midi = midi_smooth
                self._display_midi_count = 0
        else:
            self._display_midi_count = 0
            self.display_midi = 0.7 * self.display_midi + 0.3 * midi_smooth
        return self.display_midi

    # -- main entry ---------------------------------------------------------
    def process(self, frame: np.ndarray, t: float) -> dict:
        """Analyse one frame. `t` is the session time of the frame in seconds."""
        self.frames_total += 1
        x = np.asarray(frame, dtype=np.float32)
        rms = float(np.sqrt(np.mean(x * x))) if x.size else 0.0
        self.rms = rms

        f0, conf = yin_pitch(x, self.sr)
        self.tempo.add_frame(x, t)

        voiced = f0 is not None and conf >= VOICED_CONF and rms >= SILENCE_RMS
        self.voiced = voiced
        self.pitch_conf = round(conf, 3)

        if voiced:
            self.frames_voiced += 1
            midi = hz_to_midi(f0)
            self._pitch_window.append((midi, conf))
            self.smoothed_midi = self._smoothed_pitch()
            self.pitch_hz = round(midi_to_hz(self.smoothed_midi), 2)
            self.last_voiced_t = t
            self.has_voiced = True
            self.key.add(int(round(midi)) % 12, conf, t)
            display = self._update_display_note(self.smoothed_midi)
            cents = int(round((self.smoothed_midi - round(display)) * 100))
            note = midi_to_name(int(round(display)))
        else:
            self.pitch_hz = None
            self._pitch_window.clear()
            cents = None
            note = None
            display = None

        # Pause state: once singing has started, 400 ms without a voiced frame.
        if self.has_voiced and self.last_voiced_t is not None:
            gap = t - self.last_voiced_t
            self.is_pause = gap > PAUSE_HOLD_S
            self.pause_ms = int(gap * 1000) if self.is_pause else 0
        else:
            self.is_pause = False
            self.pause_ms = 0

        key = self.key.estimate(t)
        tempo = self.tempo.estimate(t)

        self.frame_index += 1
        return {
            "type": "analysis",
            "t": round(t, 3),
            "frame": self.frame_index,
            "rms": round(rms, 5),
            "voiced": voiced,
            "pitchHz": self.pitch_hz,
            "pitchConfidence": self.pitch_conf,
            "midi": round(display, 2) if display is not None else None,
            "note": note,
            "cents": cents,
            "isPause": self.is_pause,
            "pauseMs": self.pause_ms,
            "hasVoiced": self.has_voiced,
            "key": key,
            "bpm": tempo["bpm"] if tempo else None,
            "bpmConfidence": tempo["confidence"] if tempo else 0.0,
            "onset": bool(self.tempo.onset),
        }

    def summary(self) -> dict:
        return {
            "frames": self.frames_total,
            "voicedFrames": self.frames_voiced,
            "key": self.key.estimate(self.frame_index * self.frame_size / self.sr) if self.has_voiced else None,
            "bpm": round(float(self.tempo.bpm), 1) if self.tempo.bpm else None,
        }
