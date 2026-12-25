// Demo mode: an original 28-second melody rendered to an AudioBuffer so the
// whole pipeline (pitch, key, tempo, accompaniment, lyrics) can be tested
// without a microphone. D major, ~100 BPM, with pauses between phrases.

type Note = [number | null, number]; // [midi | null, beats]

const MELODY: Note[] = [
  // phrase A (clearly D major: D E F# A B)
  [62, 1], [64, 0.5], [66, 0.5], [69, 1], [71, 1],
  [69, 1], [66, 0.5], [64, 0.5], [62, 2], [null, 2],
  // phrase B
  [71, 1], [69, 0.5], [66, 0.5], [64, 1], [62, 1],
  [64, 1], [66, 0.5], [64, 0.5], [62, 2], [null, 3],
  // phrase C (goes up to D5)
  [74, 1], [73, 0.5], [71, 0.5], [69, 1], [66, 1],
  [67, 1], [66, 0.5], [64, 0.5], [62, 2], [null, 2],
  // phrase A again
  [62, 1], [64, 0.5], [66, 0.5], [69, 1], [71, 1],
  [69, 1], [66, 0.5], [64, 0.5], [62, 2], [null, 2],
];

const midiToFreq = (m: number): number => 440 * Math.pow(2, (m - 69) / 12);

export function createDemoMelody(ctx: BaseAudioContext, bpm = 100): AudioBuffer {
  const sr = ctx.sampleRate;
  const spb = 60 / bpm;
  const totalBeats = MELODY.reduce((s, [, b]) => s + b, 0);
  const buffer = ctx.createBuffer(1, Math.ceil(sr * totalBeats * spb), sr);
  const data = buffer.getChannelData(0);

  let pos = 0;
  for (const [midi, beats] of MELODY) {
    const n = Math.floor(beats * spb * sr);
    if (midi != null) {
      const f0 = midiToFreq(midi);
      for (let i = 0; i < n; i++) {
        const t = i / sr;
        const dur = n / sr;
        // vibrato fades in after 120 ms, small slide in over 30 ms
        const vib = 1 + 0.0035 * Math.min(1, Math.max(0, (t - 0.12) / 0.2)) * Math.sin(2 * Math.PI * 5.5 * t);
        const slide = 1 - 0.02 * Math.exp(-t / 0.03);
        const f = f0 * vib * slide;
        const phase = 2 * Math.PI * f * t;
        let s = Math.sin(phase) + 0.35 * Math.sin(2 * phase) + 0.12 * Math.sin(3 * phase);
        s += (Math.random() * 2 - 1) * 0.012; // breath
        const env = Math.min(1, t / 0.03) * Math.min(1, (dur - t) / 0.07);
        const idx = pos + i;
        if (idx < data.length) data[idx] += s * 0.22 * Math.max(0, env);
      }
    }
    pos += n;
  }
  return buffer;
}

export const DEMO_MELODY_INFO = {
  title: 'Original demo melody',
  key: 'D major',
  bpm: 100,
  beats: MELODY.reduce((s, [, b]) => s + b, 0),
};
