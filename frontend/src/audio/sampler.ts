// Sample-based instrument bank.
//
// Pitched instruments (piano, guitar, bass, strings) use real recorded samples:
// FluidR3_GM (CC BY 3.0) via github.com/gleitz/midi-js-soundfonts, see LICENSES.md.
// Samples are pitch-shifted with playbackRate from the nearest recorded note.
// Drums are synthesised (kick/snare/hat/crash/toms) because the bundled
// soundfont set has no drum kit.
//
// If the sample files cannot be fetched (offline, broken build), every
// instrument falls back to a small synthesised buffer so the app still plays.

import type { Instrument } from '../types';
import { midiToFreq } from '../lib/music';

export interface SampleRef {
  buffer: AudioBuffer;
  rate: number;
}

interface Bank {
  notes: { midi: number; buffer: AudioBuffer }[];
}

const DRUM_CODES = [36, 38, 39, 42, 45, 46, 47, 49];

export class Sampler {
  private ctx: BaseAudioContext;
  private banks = new Map<Instrument, Bank>();
  private drums = new Map<number, AudioBuffer>();
  private procedural = new Map<string, AudioBuffer>();
  loaded = 0;
  total = 0;
  usingSamples = false;
  error: string | null = null;
  license = 'FluidR3_GM — CC BY 3.0';

  constructor(ctx: BaseAudioContext) {
    this.ctx = ctx;
  }

  async load(): Promise<void> {
    try {
      const base = (import.meta.env.BASE_URL || '/').replace(/\/?$/, '/');
      const res = await fetch(`${base}samples/manifest.json`);
      if (!res.ok) throw new Error(`manifest HTTP ${res.status}`);
      const manifest = await res.json() as {
        license?: string;
        instruments?: Record<string, Record<string, string>>;
      };
      const instruments = manifest.instruments || {};
      const jobs: Promise<void>[] = [];
      for (const [name, notes] of Object.entries(instruments)) {
        const inst = name as Instrument;
        const entries = Object.entries(notes);
        this.total += entries.length;
        const bank: Bank = { notes: [] };
        this.banks.set(inst, bank);
        for (const [midiStr, path] of entries) {
          jobs.push(
            (async () => {
              try {
                const r = await fetch(base + path);
                if (!r.ok) throw new Error(`HTTP ${r.status}`);
                const data = await r.arrayBuffer();
                const buffer = await this.ctx.decodeAudioData(data);
                bank.notes.push({ midi: Number(midiStr), buffer });
                this.loaded++;
              } catch {
                this.total--;
              }
            })(),
          );
        }
      }
      await Promise.all(jobs);
      for (const bank of this.banks.values()) bank.notes.sort((a, b) => a.midi - b.midi);
      this.usingSamples = this.loaded > 0;
      if (manifest.license) this.license = manifest.license;
      if (!this.usingSamples) this.error = 'No sample files loaded — using synthesised instruments';
    } catch (err) {
      this.error = `Sample bank unavailable (${String(err)}) — using synthesised instruments`;
      this.usingSamples = false;
    }
  }

  /** Returns a buffer plus the playbackRate needed to reach `midi`. */
  get(instrument: Instrument, midi: number): SampleRef {
    if (instrument === 'drums') {
      return { buffer: this.getDrum(midi), rate: 1 };
    }
    const bank = this.banks.get(instrument);
    if (bank && bank.notes.length > 0) {
      let best = bank.notes[0];
      let bestDist = Math.abs(best.midi - midi);
      for (const n of bank.notes) {
        const dist = Math.abs(n.midi - midi);
        if (dist < bestDist) {
          best = n;
          bestDist = dist;
        }
      }
      const rate = Math.pow(2, (midi - best.midi) / 12);
      if (rate >= 0.5 && rate <= 2.0) return { buffer: best.buffer, rate };
    }
    return { buffer: this.getProcedural(instrument, midi), rate: 1 };
  }

  // -- procedural fallbacks -------------------------------------------------
  private getProcedural(instrument: Instrument, midi: number): AudioBuffer {
    const key = `p:${instrument}:${midi}`;
    const cached = this.procedural.get(key);
    if (cached) return cached;
    const sr = this.ctx.sampleRate;
    const buf = this.ctx.createBuffer(1, Math.floor(sr * 2.4), sr);
    const data = buf.getChannelData(0);
    const f = midiToFreq(midi);
    if (instrument === 'piano') {
      for (let i = 0; i < data.length; i++) {
        const t = i / sr;
        let s = 0;
        for (let k = 1; k <= 6; k++) {
          s += (Math.sin(2 * Math.PI * f * k * t) / Math.pow(k, 1.4)) * Math.exp(-t * (1.6 + 0.9 * k));
        }
        data[i] = s * 0.3 * Math.min(1, t / 0.004) * Math.exp(-t * 1.1);
      }
    } else if (instrument === 'guitar') {
      // Karplus-Strong pluck
      const period = Math.max(2, Math.round(sr / f));
      const ring = new Float32Array(period);
      for (let i = 0; i < period; i++) ring[i] = Math.random() * 2 - 1;
      let idx = 0;
      let prev = 0;
      for (let i = 0; i < data.length; i++) {
        const cur = ring[idx];
        const next = 0.5 * (cur + prev) * 0.995;
        ring[idx] = next;
        prev = cur;
        idx = (idx + 1) % period;
        data[i] = cur * 0.35 * Math.exp(-i / sr * 1.2);
      }
    } else if (instrument === 'bass') {
      for (let i = 0; i < data.length; i++) {
        const t = i / sr;
        data[i] = (Math.sin(2 * Math.PI * f * t) + 0.35 * Math.sin(4 * Math.PI * f * t) + 0.12 * Math.sin(6 * Math.PI * f * t))
          * 0.32 * Math.min(1, t / 0.008) * Math.exp(-t * 2.4);
      }
    } else {
      // strings: three detuned saw-ish voices, slow attack
      for (let i = 0; i < data.length; i++) {
        const t = i / sr;
        let s = 0;
        for (const det of [0.996, 1, 1.004]) {
          for (let k = 1; k <= 8; k++) s += Math.sin(2 * Math.PI * f * det * k * t + k) / k;
        }
        data[i] = s * 0.05 * Math.min(1, t / 0.18) * Math.min(1, Math.max(0, (2.4 - t) / 0.3));
      }
    }
    this.procedural.set(key, buf);
    return buf;
  }

  private getDrum(code: number): AudioBuffer {
    const cached = this.drums.get(code);
    if (cached) return cached;
    const sr = this.ctx.sampleRate;
    const lengths: Record<number, number> = { 36: 0.42, 38: 0.28, 39: 0.3, 42: 0.09, 45: 0.42, 46: 0.4, 47: 0.34, 49: 1.6 };
    const len = Math.floor(sr * (lengths[code] ?? 0.3));
    const buf = this.ctx.createBuffer(1, len, sr);
    const d = buf.getChannelData(0);
    let lp = 0;
    for (let i = 0; i < len; i++) {
      const t = i / sr;
      const n = Math.random() * 2 - 1;
      const hp = n - lp; // crude high-pass
      lp = lp * 0.7 + n * 0.3;
      let s = 0;
      switch (code) {
        case 36: { // kick
          const f = 45 + 115 * Math.exp(-t * 38);
          s = Math.sin(2 * Math.PI * f * t) * Math.exp(-t * 13) * 1.1 + hp * 0.15 * Math.exp(-t * 120);
          break;
        }
        case 38: // snare
          s = (n * 0.55 + Math.sin(2 * Math.PI * 185 * t) * 0.35) * Math.exp(-t * 21);
          break;
        case 39: // clap
          s = n * 0.5 * Math.exp(-t * 18) * (t < 0.03 ? 1 : 0.75);
          break;
        case 42: // closed hat
          s = hp * 0.55 * Math.exp(-t * 75);
          break;
        case 46: // open hat
          s = hp * 0.5 * Math.exp(-t * 13);
          break;
        case 45: { // low tom
          const f = 70 + 75 * Math.exp(-t * 18);
          s = Math.sin(2 * Math.PI * f * t) * Math.exp(-t * 9);
          break;
        }
        case 47: { // high tom
          const f = 110 + 110 * Math.exp(-t * 20);
          s = Math.sin(2 * Math.PI * f * t) * Math.exp(-t * 11);
          break;
        }
        case 49: // crash
          s = hp * 0.45 * Math.exp(-t * 3.2);
          break;
        default:
          s = n * 0.3 * Math.exp(-t * 25);
      }
      d[i] = s;
    }
    this.drums.set(code, buf);
    return buf;
  }
}

export const DRUM_MIDI = { kick: 36, snare: 38, clap: 39, hat: 42, tomLow: 45, openhat: 46, tomHigh: 47, crash: 49 } as const;
export const DRUM_CODES_LIST = DRUM_CODES;
