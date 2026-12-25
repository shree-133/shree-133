// On-device analysis: a TypeScript port of backend/app/analysis.py, used when the
// page runs without the Python server (the static / GitHub Pages build).
//
// Same pipeline and the same rules:
//   pitch  - YIN (see yin.ts), 64 ms frames at 16 kHz
//   key    - Krumhansl-Schmuckler over an exponentially forgetting chroma,
//            with hysteresis and a short hold so it does not flicker
//   tempo  - onset envelope from 24 log-spaced band energies (80 Hz - 4 kHz),
//            slow trend removed, autocorrelation + comb fit of onset times,
//            consensus over the last 4 s, hysteresis
//   pauses - 400 ms without a voiced frame, once singing has started

import type { AnalysisResult, KeyInfo } from '../types';
import { clamp, midiToName } from '../lib/music';
import { yinPitch } from './yin';
import { rfftMagnitude } from './fft';

const SR = 16000;
const FRAME = 1024;
const FPS = SR / FRAME;
const SILENCE_RMS = 0.006;
const VOICED_CONF = 0.4;
const PAUSE_HOLD_S = 0.4;

const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const KS_MAJOR = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
const KS_MINOR = [6.33, 2.68, 3.52, 5.38, 2.6, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];

interface Key { tonic: number; mode: 'major' | 'minor' }

function sameKey(a: Key | null, b: Key | null): boolean {
  return !!a && !!b && a.tonic === b.tonic && a.mode === b.mode;
}

class KeyEstimator {
  private chroma = new Float64Array(12);
  private weight = 0;
  private current: Key | null = null;
  private confidence = 0;
  private candidate: Key | null = null;
  private candidateSince = 0;
  private lastT: number | null = null;
  private lastEvidenceT: number | null = null;
  private readonly halfLifeS = 8;
  private readonly holdS = 1.5;
  private readonly minWeight = 12;

  add(pitchClass: number, w: number, t: number): void {
    if (this.lastT !== null) {
      const dt = Math.max(0, t - this.lastT);
      const decay = Math.pow(0.5, dt / this.halfLifeS);
      for (let i = 0; i < 12; i++) this.chroma[i] *= decay;
      this.weight *= decay;
    }
    this.lastT = t;
    this.chroma[((pitchClass % 12) + 12) % 12] += w;
    this.weight += w;
  }

  private best(): { r: number; tonic: number; mode: 'major' | 'minor'; second: number } | null {
    if (this.weight < this.minWeight) return null;
    let total = 0;
    for (let i = 0; i < 12; i++) total += this.chroma[i];
    if (total <= 0) return null;
    // one or two repeated notes are not a key: require ~3 pitch classes
    let sumsq = 0;
    for (let i = 0; i < 12; i++) {
      const p = this.chroma[i] / total;
      sumsq += p * p;
    }
    if (1 / sumsq < 2.5) return null;

    const mean = total / 12;
    const c = new Float64Array(12);
    let norm = 0;
    for (let i = 0; i < 12; i++) {
      c[i] = this.chroma[i] - mean;
      norm += c[i] * c[i];
    }
    norm = Math.sqrt(norm);
    if (norm < 1e-6) return null;

    const scores: { r: number; tonic: number; mode: 'major' | 'minor' }[] = [];
    for (let tonic = 0; tonic < 12; tonic++) {
      for (const [mode, prof] of [['major', KS_MAJOR], ['minor', KS_MINOR]] as [('major' | 'minor'), number[]][]) {
        const p = new Float64Array(12);
        let pMean = 0;
        for (let i = 0; i < 12; i++) {
          p[i] = prof[(i - tonic + 12) % 12];
          pMean += p[i];
        }
        pMean /= 12;
        let dot = 0;
        let pNorm = 0;
        for (let i = 0; i < 12; i++) {
          p[i] -= pMean;
          dot += c[i] * p[i];
          pNorm += p[i] * p[i];
        }
        scores.push({ r: dot / (norm * Math.sqrt(pNorm)), tonic, mode });
      }
    }
    scores.sort((a, b) => b.r - a.r);
    return { r: scores[0].r, tonic: scores[0].tonic, mode: scores[0].mode, second: scores[1].r };
  }

  private hold(t: number): KeyInfo | null {
    if (this.current && this.lastEvidenceT !== null && t - this.lastEvidenceT <= 8) {
      this.confidence *= 0.985;
      return {
        tonic: this.current.tonic,
        mode: this.current.mode,
        label: `${NOTE_NAMES[this.current.tonic]} ${this.current.mode}`,
        confidence: Math.round(this.confidence * 1000) / 1000,
      };
    }
    this.current = null;
    this.confidence = 0;
    return null;
  }

  estimate(t: number): KeyInfo | null {
    const res = this.best();
    if (!res) return this.hold(t);
    if (res.r < 0.55) return this.hold(t);
    const conf = clamp((res.r - res.second) / 0.12, 0, 1) * clamp((res.r - 0.5) / 0.25, 0, 1);
    if (!this.current && conf < 0.1) return this.hold(t);

    const cand: Key = { tonic: res.tonic, mode: res.mode };
    if (!this.current) {
      if (!sameKey(this.candidate, cand)) {
        this.candidate = cand;
        this.candidateSince = t;
      } else if (t - this.candidateSince >= this.holdS * 0.5) {
        this.current = cand;
      }
    } else if (sameKey(cand, this.current)) {
      this.candidate = null;
    } else if (!sameKey(this.candidate, cand)) {
      this.candidate = cand;
      this.candidateSince = t;
    } else if (t - this.candidateSince >= this.holdS) {
      this.current = cand;
      this.candidate = null;
    }

    if (!this.current) return null;
    this.lastEvidenceT = t;
    if (sameKey(cand, this.current)) {
      this.confidence = this.confidence ? 0.7 * this.confidence + 0.3 * conf : conf;
    }
    return {
      tonic: this.current.tonic,
      mode: this.current.mode,
      label: `${NOTE_NAMES[this.current.tonic]} ${this.current.mode}`,
      confidence: Math.round(this.confidence * 1000) / 1000,
    };
  }
}

class TempoEstimator {
  private flux: number[] = [];
  private rms: number[] = [];
  private maxLen: number;
  private prevBand: Float64Array | null = null;
  private bpm: number | null = null;
  private confidence = 0;
  private candidate: number | null = null;
  private candidateSince = 0;
  private lastEvidenceT: number | null = null;
  private estHist: { t: number; est: number; conf: number }[] = [];
  private fluxMean = 0;
  private fluxVar = 1e-6;
  private window: Float64Array;
  private bands: [number, number][];
  private kmax: number;
  private bpmMin = 50;
  private bpmMax = 180;
  private holdS = 3;
  onset = false;

  constructor() {
    this.maxLen = Math.round(12 * FPS);
    this.window = new Float64Array(FRAME);
    for (let i = 0; i < FRAME; i++) this.window[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (FRAME - 1));
    this.kmax = Math.max(8, Math.floor(4000 / FPS) + 1);
    // 24 log-spaced bands between 80 Hz and 4 kHz
    const edges: number[] = [];
    for (let i = 0; i <= 24; i++) edges.push(80 * Math.pow(4000 / 80, i / 24));
    this.bands = [];
    for (let i = 0; i < 24; i++) {
      this.bands.push([Math.max(1, Math.floor(edges[i] / FPS)), Math.max(2, Math.floor(edges[i + 1] / FPS) + 1)]);
    }
  }

  addFrame(frame: Float32Array, _t: number): void {
    let rms = 0;
    const x = new Float64Array(FRAME);
    for (let i = 0; i < FRAME; i++) {
      x[i] = frame[i];
      rms += x[i] * x[i];
    }
    rms = Math.sqrt(rms / FRAME);

    const w = new Float64Array(FRAME);
    for (let i = 0; i < FRAME; i++) w[i] = x[i] * this.window[i];
    const mag = rfftMagnitude(w, FRAME);

    const lm = new Float64Array(24);
    for (let b = 0; b < 24; b++) {
      let s = 0;
      const [a, e] = this.bands[b];
      for (let k = a; k < Math.min(e, this.kmax); k++) s += mag[k];
      lm[b] = Math.log1p(10 * s);
    }
    let flux = 0;
    if (this.prevBand) {
      for (let b = 0; b < 24; b++) flux += Math.max(0, lm[b] - this.prevBand[b]);
    }
    this.prevBand = lm;

    this.fluxMean = 0.98 * this.fluxMean + 0.02 * flux;
    this.fluxVar = 0.98 * this.fluxVar + 0.02 * (flux - this.fluxMean) ** 2;
    this.onset = flux > this.fluxMean + 1.5 * Math.sqrt(this.fluxVar) && flux > 1.0;

    this.flux.push(flux);
    this.rms.push(rms);
    if (this.flux.length > this.maxLen) {
      this.flux.shift();
      this.rms.shift();
    }
  }

  private hold(t: number): { bpm: number; confidence: number } | null {
    if (this.bpm !== null && this.lastEvidenceT !== null && t - this.lastEvidenceT <= 8) {
      this.confidence *= 0.985;
      return { bpm: Math.round(this.bpm * 10) / 10, confidence: Math.round(this.confidence * 1000) / 1000 };
    }
    this.bpm = null;
    this.confidence = 0;
    return null;
  }

  estimate(t: number): { bpm: number; confidence: number } | null {
    const n = this.flux.length;
    if (n < Math.floor(3 * FPS)) return this.hold(t);
    let rmsMax = 0;
    let fluxMax = 0;
    for (let i = 0; i < n; i++) {
      if (this.rms[i] > rmsMax) rmsMax = this.rms[i];
      if (this.flux[i] > fluxMax) fluxMax = this.flux[i];
    }
    if (rmsMax < SILENCE_RMS) return this.hold(t);
    if (fluxMax < 1.0) return this.hold(t);

    // env = flux minus its trailing 8-frame mean (0.5 s), clipped at 0
    const env = new Float64Array(n);
    let peakVal = 0;
    for (let i = 0; i < n; i++) {
      let s = 0;
      let c = 0;
      for (let j = Math.max(0, i - 7); j <= i; j++) {
        s += this.flux[j];
        c++;
      }
      env[i] = Math.max(0, this.flux[i] - s / c);
      if (env[i] > peakVal) peakVal = env[i];
    }
    if (peakVal < 1e-6) return this.hold(t);

    // onset peaks with parabolic refinement
    const times: number[] = [];
    for (let i = 1; i < n - 1; i++) {
      if (env[i] > env[i - 1] && env[i] >= env[i + 1] && env[i] > 0.25 * peakVal) {
        const a = env[i - 1];
        const b = env[i];
        const c = env[i + 1];
        const den = a - 2 * b + c;
        let shift = Math.abs(den) > 1e-12 ? (0.5 * (a - c)) / den : 0;
        shift = Math.max(-0.5, Math.min(0.5, shift));
        times.push((i + shift) / FPS);
      }
    }

    // (A) autocorrelation of the 4x-upsampled envelope
    const up = 4;
    const m = (n - 1) * up + 1;
    const e = new Float64Array(m);
    for (let i = 0; i < m; i++) {
      const x = i / up;
      const i0 = Math.floor(x);
      const f = x - i0;
      e[i] = i0 + 1 < n ? env[i0] * (1 - f) + env[i0 + 1] * f : env[n - 1];
    }
    let mean = 0;
    for (let i = 0; i < m; i++) mean += e[i];
    mean /= m;
    let denom = 0;
    for (let i = 0; i < m; i++) {
      e[i] -= mean;
      denom += e[i] * e[i];
    }
    if (denom < 1e-12) return this.hold(t);

    const fpsUp = FPS * up;
    const nBpm = Math.round((this.bpmMax - this.bpmMin) / 0.5) + 1;
    const bpms = new Float64Array(nBpm);
    const lags = new Int32Array(nBpm);
    let maxLag = 0;
    for (let i = 0; i < nBpm; i++) {
      const bpm = this.bpmMin + i * 0.5;
      bpms[i] = bpm;
      const lag = Math.max(1, Math.min(m - 1, Math.round((fpsUp * 60) / bpm)));
      lags[i] = lag;
      if (3 * lag > maxLag) maxLag = 3 * lag;
    }
    const acf = new Float64Array(maxLag + 1);
    for (let lag = 1; lag <= maxLag; lag++) {
      let s = 0;
      for (let j = 0; j + lag < m; j++) s += e[j] * e[j + lag];
      acf[lag] = s / denom;
    }
    const raw = new Float64Array(nBpm);
    let rawMax = 1e-12;
    for (let i = 0; i < nBpm; i++) {
      const l = lags[i];
      const v = acf[l] + 0.5 * acf[Math.min(2 * l, maxLag)] + 0.33 * acf[Math.min(3 * l, maxLag)];
      raw[i] = v;
      if (v > rawMax) rawMax = v;
    }

    // (B) comb fit: how well a regular grid at each tempo fits the onset times
    const fit = new Float64Array(nBpm);
    if (times.length >= 3) {
      for (let i = 0; i < nBpm; i++) {
        const P = 60 / bpms[i];
        let sr = 0;
        let si = 0;
        for (const tt of times) {
          const ph = (2 * Math.PI * tt) / P;
          sr += Math.cos(ph);
          si += Math.sin(ph);
        }
        const ang = Math.atan2(si, sr);
        const sigma = 0.035 * P;
        let acc = 0;
        for (const tt of times) {
          const ph = (2 * Math.PI * tt) / P - ang;
          const dev = Math.abs(Math.atan2(Math.sin(ph), Math.cos(ph))) * (P / (2 * Math.PI));
          acc += Math.exp(-0.5 * (dev / sigma) ** 2);
        }
        fit[i] = acc / times.length;
      }
    }

    let bestI = 0;
    let bestScore = -1;
    for (let i = 0; i < nBpm; i++) {
      const prior = Math.exp(-0.5 * (Math.log2(bpms[i] / 110) / 0.9) ** 2);
      const score = (0.5 * Math.min(1, raw[i] / rawMax) + 0.5 * fit[i]) * prior;
      if (score > bestScore) {
        bestScore = score;
        bestI = i;
      }
    }
    let est = bpms[bestI];
    if (bestI > 0 && bestI < nBpm - 1) {
      const scoreOf = (i: number) => {
        const prior = Math.exp(-0.5 * (Math.log2(bpms[i] / 110) / 0.9) ** 2);
        return (0.5 * Math.min(1, raw[i] / rawMax) + 0.5 * fit[i]) * prior;
      };
      const a = scoreOf(bestI - 1);
      const b = bestScore;
      const c = scoreOf(bestI + 1);
      const den = a - 2 * b + c;
      if (Math.abs(den) > 1e-12) {
        const shift = (0.5 * (a - c)) / den;
        if (Math.abs(shift) < 1) est += shift * 0.5;
      }
    }
    const acfConf = clamp(acf[lags[bestI]], 0, 1);
    const fitConf = fit[bestI];
    if (acfConf < 0.08 && fitConf < 0.5) return this.hold(t);
    const conf = clamp(0.5 * acfConf + 0.5 * fitConf, 0, 1);

    // consensus over the last 4 s of estimates
    this.estHist.push({ t, est, conf });
    while (this.estHist.length && t - this.estHist[0].t > 4) this.estHist.shift();
    const clusters: { sum: number; weight: number }[] = [];
    for (const h of this.estHist) {
      const w = 0.5 + h.conf;
      const cl = clusters.find((c) => Math.abs(c.sum / c.weight - h.est) <= 0.04 * h.est);
      if (cl) {
        cl.sum += h.est * w;
        cl.weight += w;
      } else {
        clusters.push({ sum: h.est * w, weight: w });
      }
    }
    let top = clusters[0];
    for (const cl of clusters) if (cl.weight > top.weight) top = cl;
    const consensus = top.sum / top.weight;

    // hysteresis
    if (this.bpm === null) {
      if (this.candidate === null || Math.abs(consensus - this.candidate) > 0.05 * consensus) {
        this.candidate = consensus;
        this.candidateSince = t;
      } else if (t - this.candidateSince >= 1.0) {
        this.bpm = consensus;
        this.candidate = null;
      }
    } else if (Math.abs(consensus - this.bpm) <= 0.06 * this.bpm) {
      this.bpm = 0.85 * this.bpm + 0.15 * consensus;
      this.candidate = null;
    } else if (this.candidate === null || Math.abs(consensus - this.candidate) > 0.05 * consensus) {
      this.candidate = consensus;
      this.candidateSince = t;
    } else if (t - this.candidateSince >= this.holdS) {
      this.bpm = 0.7 * this.bpm + 0.3 * consensus;
      this.candidate = null;
    }

    if (this.bpm === null) return null;
    this.lastEvidenceT = t;
    this.confidence = 0.7 * this.confidence + 0.3 * conf;
    return { bpm: Math.round(this.bpm * 10) / 10, confidence: Math.round(this.confidence * 1000) / 1000 };
  }
}

export class LocalAnalyzer {
  private key = new KeyEstimator();
  private tempo = new TempoEstimator();
  private pitchWindow: { midi: number; w: number }[] = [];
  private displayMidi: number | null = null;
  private displayCount = 0;
  private lastVoicedT: number | null = null;
  private hasVoiced = false;
  private isPause = false;
  private pauseMs = 0;
  private frameIndex = 0;

  private smoothedPitch(): number | null {
    if (this.pitchWindow.length === 0) return null;
    const items = [...this.pitchWindow].sort((a, b) => a.midi - b.midi);
    let total = 0;
    for (const it of items) total += it.w;
    let acc = 0;
    for (const it of items) {
      acc += it.w;
      if (acc >= total * 0.5) return it.midi;
    }
    return items[items.length - 1].midi;
  }

  private updateDisplayNote(midiSmooth: number): number {
    if (this.displayMidi === null) {
      this.displayMidi = midiSmooth;
      return this.displayMidi;
    }
    if (Math.abs(midiSmooth - this.displayMidi) > 0.65) {
      this.displayCount++;
      if (this.displayCount >= 2) {
        this.displayMidi = midiSmooth;
        this.displayCount = 0;
      }
    } else {
      this.displayCount = 0;
      this.displayMidi = 0.7 * this.displayMidi + 0.3 * midiSmooth;
    }
    return this.displayMidi;
  }

  process(frame: Float32Array, t: number): AnalysisResult {
    let rms = 0;
    for (let i = 0; i < frame.length; i++) rms += frame[i] * frame[i];
    rms = Math.sqrt(rms / Math.max(1, frame.length));

    const { hz, confidence } = yinPitch(frame, SR);
    this.tempo.addFrame(frame, t);

    const voiced = hz !== null && confidence >= VOICED_CONF && rms >= SILENCE_RMS;
    let note: string | null = null;
    let midiOut: number | null = null;
    let cents: number | null = null;
    let pitchHz: number | null = null;

    if (voiced && hz !== null) {
      const midi = 69 + 12 * Math.log2(hz / 440);
      this.pitchWindow.push({ midi, w: confidence });
      if (this.pitchWindow.length > 5) this.pitchWindow.shift();
      const smooth = this.smoothedPitch()!;
      pitchHz = Math.round(440 * Math.pow(2, (smooth - 69) / 12) * 100) / 100;
      this.lastVoicedT = t;
      this.hasVoiced = true;
      this.key.add(Math.round(midi) % 12, confidence, t);
      const display = this.updateDisplayNote(smooth);
      cents = Math.round((smooth - Math.round(display)) * 100);
      note = midiToName(Math.round(display));
      midiOut = Math.round(display * 100) / 100;
    } else {
      this.pitchWindow = [];
    }

    if (this.hasVoiced && this.lastVoicedT !== null) {
      const gap = t - this.lastVoicedT;
      this.isPause = gap > PAUSE_HOLD_S;
      this.pauseMs = this.isPause ? Math.round(gap * 1000) : 0;
    } else {
      this.isPause = false;
      this.pauseMs = 0;
    }

    const key = this.key.estimate(t);
    const tempo = this.tempo.estimate(t);
    this.frameIndex++;

    return {
      type: 'analysis',
      t: Math.round(t * 1000) / 1000,
      frame: this.frameIndex,
      ts: 0,
      rms: Math.round(rms * 100000) / 100000,
      voiced,
      pitchHz,
      pitchConfidence: Math.round(confidence * 1000) / 1000,
      midi: midiOut,
      note,
      cents,
      isPause: this.isPause,
      pauseMs: this.pauseMs,
      hasVoiced: this.hasVoiced,
      key,
      bpm: tempo ? tempo.bpm : null,
      bpmConfidence: tempo ? tempo.confidence : 0,
      onset: this.tempo.onset,
    };
  }
}
