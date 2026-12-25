export type Instrument = 'piano' | 'guitar' | 'bass' | 'strings' | 'drums';
export type StyleId = 'pop' | 'acoustic' | 'romantic' | 'cinematic' | 'energetic';
export type Language = 'auto' | 'en' | 'hi' | 'mr';

export const INSTRUMENTS: Instrument[] = ['piano', 'guitar', 'bass', 'strings', 'drums'];
export const STYLES: { id: StyleId; label: string }[] = [
  { id: 'pop', label: 'Pop' },
  { id: 'acoustic', label: 'Acoustic' },
  { id: 'romantic', label: 'Romantic' },
  { id: 'cinematic', label: 'Cinematic' },
  { id: 'energetic', label: 'Energetic' },
];

export interface KeyInfo {
  tonic: number;
  mode: 'major' | 'minor';
  label: string;
  confidence: number;
}

export interface AnalysisResult {
  type: 'analysis';
  t: number;
  frame: number;
  ts: number;
  rms: number;
  voiced: boolean;
  pitchHz: number | null;
  pitchConfidence: number;
  midi: number | null;
  note: string | null;
  cents: number | null;
  isPause: boolean;
  pauseMs: number;
  hasVoiced: boolean;
  key: KeyInfo | null;
  bpm: number | null;
  bpmConfidence: number;
  onset: boolean;
}

export interface LyricsWord {
  text: string;
  start: number;
  end: number;
  confidence: number;
  uncertain: boolean;
}

export interface TranscriptionInfo {
  available: boolean;
  engine: string | null;
  model: string | null;
  reason: string;
  languages: string[];
  uncertainBelow: number;
}

export interface ReadyMessage {
  type: 'ready';
  version: string;
  sampleRate: number;
  frameSize: number;
  transcription: TranscriptionInfo;
  language: string;
  lyricsEnabled: boolean;
}

export interface StudioEvent {
  instrument: Instrument;
  start: number;
  dur: number;
  midi: number;
  velocity: number;
}

export interface StudioResult {
  engine: string;
  style: StyleId;
  bpm: number;
  bpmWasDefault: boolean;
  key: { tonic: number; mode: 'major' | 'minor'; label: string };
  keyWasDefault: boolean;
  bars: number;
  duration: number;
  events: StudioEvent[];
  midiBase64: string;
  summary: string;
}

export type SessionStatus = 'idle' | 'starting' | 'listening' | 'paused' | 'error';
