import type { StyleId } from '../types';

export const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];

export function midiToFreq(m: number): number {
  return 440 * Math.pow(2, (m - 69) / 12);
}

export function midiToName(m: number): string {
  const r = Math.round(m);
  return `${NOTE_NAMES[((r % 12) + 12) % 12]}${Math.floor(r / 12) - 1}`;
}

export function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

export type Quality = 'major' | 'minor';
export interface ChordShape {
  offset: number; // semitones above the tonic
  quality: Quality;
}

// Chord progressions as scale-degree offsets from the detected tonic.
export const PROGRESSIONS: Record<StyleId, Record<'major' | 'minor', ChordShape[]>> = {
  pop: {
    major: [{ offset: 0, quality: 'major' }, { offset: 7, quality: 'major' }, { offset: 9, quality: 'minor' }, { offset: 5, quality: 'major' }],
    minor: [{ offset: 0, quality: 'minor' }, { offset: 8, quality: 'major' }, { offset: 3, quality: 'major' }, { offset: 10, quality: 'major' }],
  },
  acoustic: {
    major: [{ offset: 0, quality: 'major' }, { offset: 5, quality: 'major' }, { offset: 9, quality: 'minor' }, { offset: 7, quality: 'major' }],
    minor: [{ offset: 0, quality: 'minor' }, { offset: 5, quality: 'minor' }, { offset: 8, quality: 'major' }, { offset: 10, quality: 'major' }],
  },
  romantic: {
    major: [{ offset: 9, quality: 'minor' }, { offset: 5, quality: 'major' }, { offset: 0, quality: 'major' }, { offset: 7, quality: 'major' }],
    minor: [{ offset: 0, quality: 'minor' }, { offset: 8, quality: 'major' }, { offset: 3, quality: 'major' }, { offset: 7, quality: 'minor' }],
  },
  cinematic: {
    major: [{ offset: 0, quality: 'major' }, { offset: 8, quality: 'major' }, { offset: 5, quality: 'major' }, { offset: 7, quality: 'major' }],
    minor: [{ offset: 0, quality: 'minor' }, { offset: 8, quality: 'major' }, { offset: 3, quality: 'major' }, { offset: 10, quality: 'major' }],
  },
  energetic: {
    major: [{ offset: 0, quality: 'major' }, { offset: 5, quality: 'major' }, { offset: 7, quality: 'major' }, { offset: 9, quality: 'minor' }],
    minor: [{ offset: 0, quality: 'minor' }, { offset: 10, quality: 'major' }, { offset: 8, quality: 'major' }, { offset: 7, quality: 'minor' }],
  },
};

/** Triad pitch classes for a chord rooted at `root` (pitch class). */
export function triad(root: number, quality: Quality): number[] {
  const third = quality === 'major' ? 4 : 3;
  return [((root % 12) + 12) % 12, (((root + third) % 12) + 12) % 12, (((root + 7) % 12) + 12) % 12];
}

/** Smallest MIDI note >= low with the given pitch class. */
export function noteAtOrAbove(pc: number, low: number): number {
  return low + ((((pc - low) % 12) + 12) % 12);
}

export function scalePitchClasses(tonic: number, mode: 'major' | 'minor'): number[] {
  const steps = mode === 'major' ? [0, 2, 4, 5, 7, 9, 11] : [0, 2, 3, 5, 7, 8, 10];
  return steps.map((s) => (tonic + s) % 12);
}
