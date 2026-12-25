// LiveSession: microphone (or demo melody) -> worklet -> WebSocket analysis ->
// accompaniment engine, plus recording of the mixed output.

import type { AnalysisResult, Language, LyricsWord, ReadyMessage, SessionStatus, TranscriptionInfo } from '../types';
import { WsClient, wsUrl } from '../lib/ws';
import { AccompanimentEngine } from './accompaniment';
import { Sampler } from './sampler';
import { LocalAnalyzer } from './localAnalyzer';
import { createDemoMelody } from './demo';

export const TARGET_RATE = 16000;
export const FRAME_SIZE = 1024;

/** Static build (GitHub Pages): no server at all, analysis runs in the browser. */
export const STATIC_MODE = import.meta.env.VITE_STATIC === '1';

export const STATIC_TRANSCRIPTION: TranscriptionInfo = {
  available: false,
  engine: null,
  model: null,
  reason: 'This page runs entirely in your browser, so there is no transcription server: live lyrics are off.',
  languages: ['auto', 'en', 'hi', 'mr'],
  uncertainBelow: 0.55,
};

export interface SessionInfo {
  status: SessionStatus;
  wsConnected: boolean;
  localFallback: boolean;
  latencyMs: number | null;
  transcription: TranscriptionInfo | null;
  samples: { loaded: number; total: number; usingSamples: boolean; error: string | null; license?: string };
}

export interface SessionCallbacks {
  onAnalysis: (res: AnalysisResult) => void;
  onLyrics: (words: LyricsWord[]) => void;
  onInfo: (patch: Partial<SessionInfo>) => void;
  onError: (message: string) => void;
}

function describeMicError(err: unknown): string {
  const e = err as { name?: string; message?: string };
  switch (e?.name) {
    case 'NotAllowedError':
    case 'SecurityError':
      return 'Microphone permission was denied. Allow microphone access for this site in your browser settings and press Start Singing again.';
    case 'NotFoundError':
    case 'OverconstrainedError':
      return 'No microphone was found. Connect a microphone or use Demo mode.';
    case 'NotReadableError':
      return 'The microphone is in use by another app. Close other apps using it and try again.';
    case 'AbortError':
      return 'Microphone access was interrupted. Press Start Singing again.';
    default:
      return `Could not start the microphone (${e?.name || 'error'}: ${e?.message || 'unknown'}). Check browser permissions, or use Demo mode.`;
  }
}

export class LiveSession {
  ctx: AudioContext | null = null;
  sampler: Sampler | null = null;
  engine: AccompanimentEngine | null = null;
  analyser: AnalyserNode | null = null;

  private masterBus: GainNode | null = null;
  private compressor: DynamicsCompressorNode | null = null;
  private mixDest: MediaStreamAudioDestinationNode | null = null;
  private micGain: GainNode | null = null;
  private micStream: MediaStream | null = null;
  private micSource: MediaStreamAudioSourceNode | null = null;
  private worklet: AudioWorkletNode | null = null;
  private workletSink: GainNode | null = null;
  private demoSource: AudioBufferSourceNode | null = null;
  private demoGain: GainNode | null = null;

  private ws: WsClient | null = null;
  private cb: SessionCallbacks;
  private active = false;
  private paused = false;
  private language: Language = 'auto';
  private lyricsEnabled = true;

  private localT = 0;
  private localAnalyzer: LocalAnalyzer | null = null;
  private latencyEma: number | null = null;

  private recorder: MediaRecorder | null = null;
  private recChunks: Blob[] = [];
  recording = false;

  constructor(cb: SessionCallbacks) {
    this.cb = cb;
  }

  // -- setup -----------------------------------------------------------------
  private async ensureAudio(): Promise<AudioContext> {
    if (!this.ctx) {
      const Ctor: typeof AudioContext = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      this.ctx = new Ctor({ latencyHint: 'interactive' });
    }
    if (this.ctx.state === 'suspended') await this.ctx.resume();

    if (!this.masterBus) {
      const ctx = this.ctx;
      this.masterBus = ctx.createGain();
      this.masterBus.gain.value = 0.9;
      this.compressor = ctx.createDynamicsCompressor();
      this.compressor.threshold.value = -14;
      this.compressor.knee.value = 20;
      this.compressor.ratio.value = 6;
      this.compressor.attack.value = 0.003;
      this.compressor.release.value = 0.25;
      this.masterBus.connect(this.compressor);
      this.compressor.connect(ctx.destination);
      this.mixDest = ctx.createMediaStreamDestination();
      this.compressor.connect(this.mixDest);
      this.micGain = ctx.createGain();
      this.micGain.gain.value = 1;
      this.micGain.connect(this.mixDest);
    }

    if (!this.sampler) {
      this.sampler = new Sampler(this.ctx);
      const sampler = this.sampler;
      void sampler.load().then(() => {
        this.cb.onInfo({
          samples: { loaded: sampler.loaded, total: sampler.total, usingSamples: sampler.usingSamples, error: sampler.error, license: sampler.license },
        });
      });
    }
    if (!this.engine) {
      this.engine = new AccompanimentEngine({ ctx: this.ctx, sampler: this.sampler, output: this.masterBus });
    }
    return this.ctx;
  }

  private async ensureWorklet(ctx: AudioContext): Promise<AudioWorkletNode> {
    if (this.worklet) return this.worklet;
    const base = (import.meta.env.BASE_URL || '/').replace(/\/?$/, '/');
    await ctx.audioWorklet.addModule(`${base}worklet/capture-processor.js`);
    const node = new AudioWorkletNode(ctx, 'capture-processor', {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [1],
      channelCount: 1,
      channelCountMode: 'explicit',
      processorOptions: { targetRate: TARGET_RATE, blockSize: FRAME_SIZE },
    });
    // The worklet outputs silence; connect it so the audio graph pulls it.
    this.workletSink = ctx.createGain();
    this.workletSink.gain.value = 0;
    node.connect(this.workletSink);
    this.workletSink.connect(ctx.destination);
    node.port.onmessage = (ev: MessageEvent) => {
      const data = ev.data as { samples: Float32Array; peak: number };
      this.handleFrame(data.samples, data.peak);
    };
    this.worklet = node;
    return node;
  }

  // -- start / pause / stop -----------------------------------------------------
  async start(mode: 'mic' | 'demo'): Promise<void> {
    this.cb.onInfo({ status: 'starting', localFallback: false, latencyMs: null });
    this.active = false;
    this.paused = false;
    this.localT = 0;
    this.localAnalyzer = new LocalAnalyzer();
    this.latencyEma = null;

    let ctx: AudioContext;
    try {
      ctx = await this.ensureAudio();
    } catch (err) {
      this.cb.onInfo({ status: 'error' });
      this.cb.onError(`Audio engine failed to start: ${String(err)}`);
      return;
    }

    let worklet: AudioWorkletNode;
    try {
      worklet = await this.ensureWorklet(ctx);
    } catch (err) {
      this.cb.onInfo({ status: 'error' });
      this.cb.onError(`Audio worklet failed to load: ${String(err)}`);
      return;
    }

    try {
      if (mode === 'mic') {
        if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
          throw Object.assign(new Error('getUserMedia is not available'), { name: 'NotSupportedError' });
        }
        const stream = await navigator.mediaDevices.getUserMedia({
          audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 },
        });
        this.micStream = stream;
        this.micSource = ctx.createMediaStreamSource(stream);
        this.analyser = ctx.createAnalyser();
        this.analyser.fftSize = 1024;
        this.analyser.smoothingTimeConstant = 0.6;
        this.micSource.connect(this.analyser);
        this.micSource.connect(worklet);
        if (this.micGain) this.micSource.connect(this.micGain);
      } else {
        const buffer = createDemoMelody(ctx);
        this.demoSource = ctx.createBufferSource();
        this.demoSource.buffer = buffer;
        this.demoSource.loop = true;
        this.demoGain = ctx.createGain();
        this.demoGain.gain.value = 0.3;
        this.demoSource.connect(this.demoGain);
        this.demoGain.connect(this.masterBus!);
        this.demoSource.connect(worklet);
        this.analyser = ctx.createAnalyser();
        this.analyser.fftSize = 1024;
        this.analyser.smoothingTimeConstant = 0.6;
        this.demoGain.connect(this.analyser);
        this.demoSource.start();
      }
    } catch (err) {
      this.cb.onInfo({ status: 'error' });
      this.cb.onError(describeMicError(err));
      return;
    }

    this.active = true;
    if (STATIC_MODE) {
      this.cb.onInfo({ status: 'listening', wsConnected: false, localFallback: true, transcription: STATIC_TRANSCRIPTION });
    } else {
      this.connectWs();
      this.cb.onInfo({ status: 'listening' });
    }
  }

  private connectWs(): void {
    this.ws?.close();
    this.ws = new WsClient({
      url: wsUrl(`/ws/analyze?lang=${encodeURIComponent(this.language)}&lyrics=${this.lyricsEnabled ? 1 : 0}`),
      onMessage: (msg) => this.handleServerMessage(msg),
      onOpen: () => {
        this.cb.onInfo({ wsConnected: true, localFallback: false });
      },
      onClose: () => {
        this.cb.onInfo({ wsConnected: false, localFallback: this.active });
        if (this.active) this.cb.onError('Connection to the analysis server dropped — using on-device pitch detection while reconnecting. Key and tempo need the server.');
      },
      onError: () => {
        if (this.active && !this.ws?.connected) {
          this.cb.onInfo({ wsConnected: false, localFallback: this.active });
        }
      },
    });
    this.ws.connect();
  }

  pause(): void {
    if (!this.active || this.paused) return;
    this.paused = true;
    this.engine?.stop();
    this.worklet?.port.postMessage({ type: 'pause', value: true });
    this.cb.onInfo({ status: 'paused' });
  }

  resume(): void {
    if (!this.active || !this.paused) return;
    this.paused = false;
    this.worklet?.port.postMessage({ type: 'pause', value: false });
    this.engine?.start();
    this.cb.onInfo({ status: 'listening' });
  }

  stop(): void {
    this.active = false;
    this.paused = false;
    try {
      this.ws?.sendJson({ type: 'stop' });
    } catch {
      /* ignore */
    }
    this.ws?.close();
    this.ws = null;
    this.engine?.stop();
    try {
      this.worklet?.disconnect();
      this.worklet?.port.close();
    } catch {
      /* ignore */
    }
    this.worklet = null;
    try {
      this.workletSink?.disconnect();
    } catch {
      /* ignore */
    }
    this.workletSink = null;
    try {
      this.micSource?.disconnect();
    } catch {
      /* ignore */
    }
    this.micSource = null;
    try {
      this.demoSource?.stop();
      this.demoSource?.disconnect();
      this.demoGain?.disconnect();
    } catch {
      /* ignore */
    }
    this.demoSource = null;
    this.demoGain = null;
    this.micStream?.getTracks().forEach((t) => t.stop());
    this.micStream = null;
    this.analyser = null;
    this.cb.onInfo({ status: 'idle', wsConnected: false, localFallback: false, latencyMs: null });
  }

  // -- controls -------------------------------------------------------------------
  setLanguage(lang: Language): void {
    this.language = lang;
    this.ws?.sendJson({ type: 'language', language: lang });
  }

  setLyricsEnabled(on: boolean): void {
    this.lyricsEnabled = on;
    this.ws?.sendJson({ type: 'lyrics_toggle', enabled: on });
  }

  // -- audio frames ---------------------------------------------------------------
  private handleFrame(samples: Float32Array, _peak: number): void {
    if (!this.active || this.paused) return;
    if (!STATIC_MODE && this.ws && this.ws.connected) {
      const n = samples.length;
      const buf = new ArrayBuffer(4 + n * 2);
      const dv = new DataView(buf);
      const ts = Math.floor(performance.now()) >>> 0;
      dv.setUint32(0, ts, true);
      const i16 = new Int16Array(buf, 4, n);
      for (let i = 0; i < n; i++) {
        let v = samples[i];
        if (v > 1) v = 1;
        else if (v < -1) v = -1;
        i16[i] = Math.round(v * 32767);
      }
      this.ws.sendBinary(buf);
      return;
    }
    this.runLocalAnalysis(samples);
  }

  /** On-device analysis: full pipeline (pitch, key, tempo, pauses) in the browser. */
  private runLocalAnalysis(samples: Float32Array): void {
    const analyzer = this.localAnalyzer;
    if (!analyzer) return;
    const t = this.localT;
    this.localT += samples.length / TARGET_RATE;
    const t0 = performance.now();
    const res = analyzer.process(samples, t);
    const ms = performance.now() - t0;
    this.latencyEma = this.latencyEma == null ? ms : this.latencyEma * 0.85 + ms * 0.15;
    this.cb.onInfo({ latencyMs: Math.round(this.latencyEma) });
    this.handleAnalysis(res);
  }

  // -- server messages ---------------------------------------------------------------
  private handleServerMessage(msg: Record<string, unknown>): void {
    const type = msg.type as string;
    if (type === 'ready') {
      const ready = msg as unknown as ReadyMessage;
      this.cb.onInfo({ wsConnected: true, localFallback: false, transcription: ready.transcription });
      return;
    }
    if (type === 'analysis') {
      const res = msg as unknown as AnalysisResult;
      if (typeof res.ts === 'number' && res.ts > 0) {
        const lat = (performance.now() - res.ts + 2 ** 32) % 2 ** 32;
        if (lat >= 0 && lat < 2000) {
          this.latencyEma = this.latencyEma == null ? lat : this.latencyEma * 0.85 + lat * 0.15;
          this.cb.onInfo({ latencyMs: Math.round(this.latencyEma) });
        }
      }
      this.handleAnalysis(res);
      return;
    }
    if (type === 'lyrics') {
      const words = (msg.words as LyricsWord[]) || [];
      if (words.length) this.cb.onLyrics(words);
      return;
    }
    if (type === 'lyrics_error') {
      this.cb.onError(`Lyrics: ${String(msg.message || 'transcription failed')}`);
      return;
    }
    if (type === 'error') {
      this.cb.onError(String(msg.message || 'Server error'));
    }
  }

  private handleAnalysis(res: AnalysisResult): void {
    if (this.engine) {
      this.engine.updateAnalysis(res);
      if (!this.engine.isPlaying && res.voiced && !this.paused) {
        this.engine.start(); // first voice detected: bring the band in
      }
    }
    this.cb.onAnalysis(res);
  }

  // -- recording ----------------------------------------------------------------------
  startRecording(): boolean {
    if (!this.mixDest || typeof MediaRecorder === 'undefined') return false;
    const candidates = ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus', 'audio/mp4'];
    const mimeType = candidates.find((c) => MediaRecorder.isTypeSupported(c));
    try {
      this.recorder = new MediaRecorder(this.mixDest.stream, mimeType ? { mimeType } : undefined);
    } catch (err) {
      this.cb.onError(`Recording could not start: ${String(err)}`);
      return false;
    }
    this.recChunks = [];
    this.recorder.ondataavailable = (e: BlobEvent) => {
      if (e.data && e.data.size > 0) this.recChunks.push(e.data);
    };
    this.recorder.onerror = () => this.cb.onError('Recording error');
    this.recorder.start(250);
    this.recording = true;
    return true;
  }

  stopRecording(): Promise<Blob | null> {
    return new Promise((resolve) => {
      const rec = this.recorder;
      if (!rec) {
        resolve(null);
        return;
      }
      rec.onstop = () => {
        const blob = new Blob(this.recChunks, { type: rec.mimeType || 'audio/webm' });
        this.recorder = null;
        this.recording = false;
        resolve(blob.size > 0 ? blob : null);
      };
      rec.stop();
    });
  }
}
