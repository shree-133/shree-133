// Live accompaniment engine.
//
// A lookahead sequencer (setInterval + Web Audio scheduling) plays chords,
// bass and drums from the sample bank. It follows the singer:
//   * key      - switches to the detected key at the next bar line
//   * tempo    - glides toward the detected BPM, max 1.2 BPM per beat
//   * chords   - chosen from the style's progression, biased by the melody
//   * dynamics - quieter + sparser while the singer is singing, fills in pauses

import type { AnalysisResult, Instrument, KeyInfo, StyleId } from '../types';
import { clamp, PROGRESSIONS, noteAtOrAbove, triad } from '../lib/music';
import { DRUM_MIDI, Sampler } from './sampler';

export const STEPS_PER_BEAT = 4; // 16th-note grid
export const STEPS_PER_BAR = 16;
export const DEFAULT_BPM = 90;
const LOOKAHEAD_S = 0.12;
const TICK_MS = 25;

interface StyleDef {
  piano: 'arp8' | 'broken' | 'low' | 'chords' | 'none';
  guitar: boolean;
  strings: boolean;
  bass: 'quarter' | 'half' | 'whole' | 'eighth';
  hats: '8th' | '16th' | 'none';
  kick: number[];
  snare: number[];
  crash: boolean;
}

const STYLE_DEFS: Record<StyleId, StyleDef> = {
  pop: { piano: 'arp8', guitar: false, strings: true, bass: 'quarter', hats: '8th', kick: [0, 2], snare: [1, 3], crash: true },
  acoustic: { piano: 'none', guitar: true, strings: false, bass: 'half', hats: '8th', kick: [0, 2], snare: [1, 3], crash: false },
  romantic: { piano: 'broken', guitar: false, strings: true, bass: 'half', hats: 'none', kick: [0], snare: [], crash: false },
  cinematic: { piano: 'low', guitar: false, strings: true, bass: 'whole', hats: 'none', kick: [0, 2.5], snare: [3], crash: true },
  energetic: { piano: 'chords', guitar: false, strings: false, bass: 'eighth', hats: '16th', kick: [0, 1.5, 2, 3.5], snare: [1, 3], crash: true },
};

export interface EngineOptions {
  ctx: AudioContext;
  sampler: Sampler;
  output: AudioNode;
}

export class AccompanimentEngine {
  readonly ctx: AudioContext;
  private sampler: Sampler;
  readonly backingGain: GainNode;
  private duck: GainNode;
  private buses: Record<Instrument, GainNode>;
  private output: AudioNode;

  enabled: Record<Instrument, boolean> = { piano: true, guitar: false, bass: true, strings: false, drums: true };
  volumes: Record<Instrument, number> = { piano: 0.8, guitar: 0.7, bass: 0.8, strings: 0.6, drums: 0.75 };
  backingVolume = 0.7;
  style: StyleId = 'pop';

  bpm = DEFAULT_BPM;
  private targetBpm: number | null = null;
  /** Last key reported by the analyser (null until one is detected). */
  detectedKey: KeyInfo | null = null;
  private pendingKey: KeyInfo | null = null;
  private activeKey: { tonic: number; mode: 'major' | 'minor' } = { tonic: 0, mode: 'major' };

  private timer: number | null = null;
  private nextStepTime = 0;
  private step = 0;
  private chordIdx = 0;
  private playing = false;
  singing = false;
  pausing = false;
  private melodyChroma = new Float32Array(12);
  private lastChromaAt = 0;
  private lastFillAt = -10;

  constructor(opts: EngineOptions) {
    this.ctx = opts.ctx;
    this.sampler = opts.sampler;
    this.output = opts.output;

    this.backingGain = this.ctx.createGain();
    this.backingGain.gain.value = this.backingVolume;
    this.duck = this.ctx.createGain();
    this.duck.gain.value = 1;

    const names: Instrument[] = ['piano', 'guitar', 'bass', 'strings', 'drums'];
    this.buses = {} as Record<Instrument, GainNode>;
    for (const n of names) {
      const g = this.ctx.createGain();
      g.gain.value = this.volumes[n];
      g.connect(this.duck);
      this.buses[n] = g;
    }
    this.duck.connect(this.backingGain);
    this.backingGain.connect(this.output);
  }

  // -- controls -------------------------------------------------------------
  setBackingVolume(v: number): void {
    this.backingVolume = clamp(v, 0, 1);
    this.backingGain.gain.setTargetAtTime(this.backingVolume, this.ctx.currentTime, 0.05);
  }

  setInstrumentEnabled(inst: Instrument, on: boolean): void {
    this.enabled[inst] = on;
  }

  setInstrumentVolume(inst: Instrument, v: number): void {
    this.volumes[inst] = clamp(v, 0, 1);
    this.buses[inst].gain.setTargetAtTime(this.volumes[inst], this.ctx.currentTime, 0.05);
  }

  setStyle(style: StyleId): void {
    this.style = style;
  }

  get isPlaying(): boolean {
    return this.playing;
  }

  start(): void {
    if (this.playing) return;
    this.playing = true;
    this.step = 0;
    this.chordIdx = 0;
    this.nextStepTime = this.ctx.currentTime + 0.1;
    this.timer = window.setInterval(() => this.tick(), TICK_MS);
  }

  stop(): void {
    this.playing = false;
    if (this.timer !== null) {
      window.clearInterval(this.timer);
      this.timer = null;
    }
    this.duck.gain.setTargetAtTime(1, this.ctx.currentTime, 0.05);
  }

  dispose(): void {
    this.stop();
    try {
      this.backingGain.disconnect();
    } catch {
      /* already disconnected */
    }
  }

  // -- input from the analyser ------------------------------------------------
  updateAnalysis(res: AnalysisResult): void {
    if (res.bpm != null && res.bpm >= 45 && res.bpm <= 200) this.targetBpm = res.bpm;

    const singing = res.hasVoiced && !res.isPause;
    if (singing !== this.singing) {
      this.singing = singing;
      const target = singing ? 0.55 : 1.0;
      this.duck.gain.setTargetAtTime(target, this.ctx.currentTime, 0.12);
    }

    if (res.isPause && !this.pausing) {
      this.pausing = true;
      if (this.playing) this.playFill();
    } else if (!res.isPause && this.pausing) {
      this.pausing = false;
    }

    if (res.voiced && res.midi != null) this.noteInput(res.midi, res.t);

    if (res.key && res.key.label !== this.detectedKey?.label) {
      this.detectedKey = res.key;
      this.pendingKey = res.key; // applied at the next bar line
    }
  }

  private noteInput(midi: number, t: number): void {
    const dt = Math.max(0, t - this.lastChromaAt);
    const decay = Math.pow(0.5, dt / 2.5);
    let sum = 0;
    for (let i = 0; i < 12; i++) {
      this.melodyChroma[i] *= decay;
      sum += this.melodyChroma[i];
    }
    this.melodyChroma[((Math.round(midi) % 12) + 12) % 12] += 1;
    sum += 1;
    this.lastChromaAt = t;
    if (sum > 0) for (let i = 0; i < 12; i++) this.melodyChroma[i] /= sum;
  }

  // -- sequencing -------------------------------------------------------------
  private tick(): void {
    if (!this.playing) return;
    const now = this.ctx.currentTime;
    if (this.nextStepTime < now) this.nextStepTime = now + 0.02; // recover after tab throttling
    let guard = 0;
    while (this.nextStepTime < now + LOOKAHEAD_S && guard < 8) {
      guard++;
      this.scheduleStep(this.step, this.nextStepTime);
      this.nextStepTime += 60 / this.bpm / STEPS_PER_BEAT;
      this.step++;
      if (this.step % STEPS_PER_BEAT === 0) this.onBeat();
      if (this.step % STEPS_PER_BAR === 0) this.onBar();
    }
  }

  private onBeat(): void {
    if (this.targetBpm != null) {
      const diff = this.targetBpm - this.bpm;
      // Glide: at most 2 BPM per beat so the tempo follows without jumping.
      this.bpm = clamp(this.bpm + clamp(diff * 0.2, -2.0, 2.0), 45, 200);
    }
  }

  private onBar(): void {
    if (this.pendingKey) {
      this.activeKey = { tonic: this.pendingKey.tonic, mode: this.pendingKey.mode };
      this.pendingKey = null;
    }
    const prog = PROGRESSIONS[this.style][this.activeKey.mode];
    const len = prog.length;
    const options = [
      { idx: (this.chordIdx + 1) % len, bonus: 0.6 },
      { idx: this.chordIdx, bonus: 0.15 },
      { idx: (this.chordIdx + 2) % len, bonus: 0.25 },
    ];
    const score = (o: { idx: number; bonus: number }): number => {
      const shape = prog[o.idx];
      const root = (this.activeKey.tonic + shape.offset) % 12;
      let s = o.bonus;
      for (const pc of triad(root, shape.quality)) s += this.melodyChroma[pc];
      return s;
    };
    let best = options[0];
    for (const o of options) if (score(o) > score(best)) best = o;
    this.chordIdx = best.idx;
  }

  private currentChord(): { root: number; quality: 'major' | 'minor' } {
    const prog = PROGRESSIONS[this.style][this.activeKey.mode];
    const shape = prog[this.chordIdx % prog.length];
    return { root: (this.activeKey.tonic + shape.offset) % 12, quality: shape.quality };
  }

  private scheduleStep(step: number, time: number): void {
    const def = STYLE_DEFS[this.style];
    const stepInBar = step % STEPS_PER_BAR;
    const beatInBar = stepInBar / STEPS_PER_BEAT;
    const sparse = this.singing;
    const stepDur = 60 / this.bpm / STEPS_PER_BEAT;
    const beatDur = 60 / this.bpm;
    const chord = this.currentChord();
    const pcs = triad(chord.root, chord.quality);
    const third = ((pcs[1] - pcs[0]) % 12 + 12) % 12;

    // ---- strings pad ------------------------------------------------------
    if (def.strings && stepInBar === 0) {
      const base = noteAtOrAbove(pcs[0], 48);
      const notes = [base, base + third, base + 7].map((n) => (n >= 72 ? n - 12 : n));
      for (const n of notes) this.playNote('strings', n, time, beatDur * 3.9, sparse ? 0.3 : 0.42);
    }

    // ---- piano ------------------------------------------------------------
    if (def.piano === 'arp8' || def.piano === 'broken') {
      const every = sparse ? 4 : 2; // quarter notes while singing, 8ths otherwise
      if (stepInBar % every === 0) {
        const base = noteAtOrAbove(pcs[0], 60);
        const tones = def.piano === 'broken'
          ? [base, base + third, base + 7, base + 12]
          : [base, base + third, base + 7, base + third];
        const idx = Math.floor(stepInBar / every) % tones.length;
        this.playNote('piano', tones[idx], time, stepDur * every * 0.9, sparse ? 0.38 : 0.5);
      }
    } else if (def.piano === 'low') {
      if (stepInBar === 0 || stepInBar === 8) {
        const base = noteAtOrAbove(pcs[0], 48);
        this.playNote('piano', base, time, beatDur * 1.8, 0.5);
        this.playNote('piano', base + 7, time, beatDur * 1.8, 0.42);
      }
    } else if (def.piano === 'chords') {
      const hits = sparse ? [0, 8] : [0, 6, 8, 14];
      if (hits.includes(stepInBar)) {
        const base = noteAtOrAbove(pcs[0], 60);
        for (const off of [0, third, 7]) this.playNote('piano', base + off, time, stepDur * 1.6, 0.42);
      }
    }

    // ---- acoustic guitar strums ---------------------------------------------
    if (def.guitar) {
      const base = noteAtOrAbove(pcs[0], 52);
      const tones = [base, base + third, base + 7, base + 12];
      if (stepInBar % 4 === 0) {
        tones.forEach((n, k) => this.playNote('guitar', n, time + k * 0.012, stepDur * 3.2, 0.4));
      } else if (!sparse && stepInBar % 4 === 2) {
        tones.forEach((n, k) => this.playNote('guitar', n, time + k * 0.01, stepDur * 1.2, 0.25));
      }
    }

    // ---- bass --------------------------------------------------------------
    const bassRoot = noteAtOrAbove(pcs[0], 36);
    const bassFifth = bassRoot + 7;
    if (def.bass === 'quarter') {
      if (stepInBar % 4 === 0) {
        const beat = stepInBar / 4;
        if (!sparse || beat === 0 || beat === 2) {
          this.playNote('bass', beat === 2 ? bassFifth : bassRoot, time, beatDur * 0.85, 0.6);
        }
      }
    } else if (def.bass === 'half') {
      if (stepInBar === 0 || stepInBar === 8) {
        this.playNote('bass', stepInBar === 0 ? bassRoot : bassFifth, time, beatDur * 1.8, 0.6);
      }
    } else if (def.bass === 'whole') {
      if (stepInBar === 0) this.playNote('bass', bassRoot, time, beatDur * 3.9, 0.62);
    } else if (def.bass === 'eighth') {
      if (stepInBar % 2 === 0 && (!sparse || stepInBar % 4 === 0)) {
        const eighth = stepInBar / 2;
        this.playNote('bass', eighth % 4 === 3 ? bassFifth : bassRoot, time, stepDur * 1.7, 0.58);
      }
    }

    // ---- drums -------------------------------------------------------------
    for (const b of def.kick) {
      if (Math.abs(beatInBar - b) < 1e-6 && (!sparse || b === 0 || b === 2)) this.playDrum('kick', time, 0.85);
    }
    if (!sparse) {
      for (const b of def.snare) {
        if (Math.abs(beatInBar - b) < 1e-6) this.playDrum('snare', time, 0.7);
      }
    }
    if (def.hats === '8th') {
      if (stepInBar % 2 === 0) this.playDrum('hat', time, stepInBar % 4 === 0 ? 0.5 : 0.34);
    } else if (def.hats === '16th') {
      if (!sparse) this.playDrum('hat', time, stepInBar % 2 === 0 ? 0.45 : 0.26);
      else if (stepInBar % 2 === 0) this.playDrum('hat', time, 0.28);
    }
    if (def.crash && stepInBar === 0 && step % (STEPS_PER_BAR * 8) === 0) this.playDrum('crash', time, 0.5);

    // ---- fills during a long pause (every other bar) ------------------------
    if (this.pausing && stepInBar === 0 && step > 0 && (step / STEPS_PER_BAR) % 2 === 0) {
      if (this.ctx.currentTime - this.lastFillAt > 1.5) this.playFill();
    }
  }

  private playFill(): void {
    const now = this.ctx.currentTime;
    this.lastFillAt = now;
    const stepDur = 60 / this.bpm / STEPS_PER_BEAT;
    const chord = this.currentChord();
    const pcs = triad(chord.root, chord.quality);
    const third = ((pcs[1] - pcs[0]) % 12 + 12) % 12;
    const base = noteAtOrAbove(pcs[0], 60);
    const run = [base, base + third, base + 7, base + 12, base + 12 + third, base + 19, base + 24, base + 24 + third];
    const start = now + 0.05;
    for (let i = 0; i < 8; i++) {
      this.playNote('piano', run[i], start + i * stepDur, stepDur * 0.9, 0.44 - i * 0.02);
    }
    this.playDrum('snare', start, 0.35);
    const drums: (keyof typeof DRUM_MIDI)[] = ['snare', 'snare', 'tomHigh', 'tomLow'];
    drums.forEach((d, i) => this.playDrum(d, start + (i + 1) * stepDur, 0.5));
    this.playDrum('crash', start + 5 * stepDur, 0.32);
  }

  // -- note output -------------------------------------------------------------
  playNote(instrument: Instrument, midi: number, when: number, dur: number, velocity: number): void {
    if (!this.enabled[instrument]) return;
    if (instrument !== 'drums' && this.buses[instrument].gain.value < 0.001) return;
    const t = Math.max(when, this.ctx.currentTime + 0.004);
    const { buffer, rate } = this.sampler.get(instrument, midi);
    const src = this.ctx.createBufferSource();
    src.buffer = buffer;
    src.playbackRate.value = rate;
    const g = this.ctx.createGain();
    const attack = 0.012;
    const hold = Math.max(0.04, dur);
    g.gain.setValueAtTime(0.0001, t);
    g.gain.linearRampToValueAtTime(velocity, t + attack);
    g.gain.setValueAtTime(velocity, t + hold);
    g.gain.exponentialRampToValueAtTime(0.0001, t + hold + 0.25);
    src.connect(g);
    g.connect(this.buses[instrument]);
    src.start(t);
    src.stop(t + hold + 0.3);
  }

  private playDrum(name: keyof typeof DRUM_MIDI, when: number, velocity: number): void {
    this.playNote('drums', DRUM_MIDI[name], when, 0.2, velocity);
  }

  /** Snapshot for the studio-mode request. */
  describe(): { style: StyleId; bpm: number; key: { tonic: number; mode: 'major' | 'minor' } } {
    return { style: this.style, bpm: this.bpm, key: this.activeKey };
  }
}
