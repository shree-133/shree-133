// Plays a studio-mode arrangement through the same sample bank, separately
// from the live engine.

import type { Instrument, StudioResult } from '../types';
import type { Sampler } from './sampler';

export class StudioPlayer {
  private ctx: AudioContext;
  private sampler: Sampler;
  private out: GainNode;
  private sources: AudioBufferSourceNode[] = [];
  private endTimer: number | null = null;
  playing = false;
  onEnd: (() => void) | null = null;

  constructor(ctx: AudioContext, sampler: Sampler) {
    this.ctx = ctx;
    this.sampler = sampler;
    this.out = ctx.createGain();
    this.out.gain.value = 0.8;
    this.out.connect(ctx.destination);
  }

  play(result: StudioResult, enabled: Record<Instrument, boolean>): void {
    this.stop();
    const t0 = this.ctx.currentTime + 0.15;
    for (const ev of result.events) {
      if (enabled[ev.instrument] === false) continue;
      const { buffer, rate } = this.sampler.get(ev.instrument, ev.midi);
      const src = this.ctx.createBufferSource();
      src.buffer = buffer;
      src.playbackRate.value = rate;
      const g = this.ctx.createGain();
      const t = t0 + ev.start;
      const hold = Math.max(0.04, ev.dur);
      g.gain.setValueAtTime(0.0001, t);
      g.gain.linearRampToValueAtTime(Math.max(0.02, ev.velocity), t + 0.012);
      g.gain.setValueAtTime(Math.max(0.02, ev.velocity), t + hold);
      g.gain.exponentialRampToValueAtTime(0.0001, t + hold + 0.25);
      src.connect(g);
      g.connect(this.out);
      src.start(t);
      src.stop(t + hold + 0.3);
      this.sources.push(src);
    }
    this.playing = true;
    const ms = Math.max(0, (t0 + result.duration - this.ctx.currentTime) * 1000) + 300;
    this.endTimer = window.setTimeout(() => {
      this.playing = false;
      this.onEnd?.();
    }, ms);
  }

  stop(): void {
    if (this.endTimer !== null) {
      window.clearTimeout(this.endTimer);
      this.endTimer = null;
    }
    for (const s of this.sources) {
      try {
        s.stop();
      } catch {
        /* already stopped */
      }
    }
    this.sources = [];
    this.playing = false;
  }
}
