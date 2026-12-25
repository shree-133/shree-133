# SingSync AI — real-time music accompaniment

Open it on a phone, tap **Start Singing**, and sing without a backing track. SingSync AI listens,
tracks your pitch, key, tempo and pauses, and plays piano / acoustic guitar / bass / strings / drums
that follow you — a quiet, sparse band while you sing, fills in your pauses, and a key that adapts to
your melody.

![SingSync AI playing](docs/screenshot-playing.png)

---

## Quick start

```bash
# 1. backend (Python 3.10+, CPU only, no GPU)
cd backend
pip install -r requirements.txt
python -m uvicorn app.main:app --host 0.0.0.0 --port 8000

# 2. open http://localhost:8000
```

The repository already contains a built frontend (`frontend/dist`), which the backend serves at `/`.
To work on the frontend:

```bash
cd frontend
npm install
npm run dev        # http://localhost:5173, proxies /api and /ws to :8000
npm run build      # writes frontend/dist
```

On a host such as Replit: run `bash start.sh` (it uses `$PORT` when set) and open the forwarded port.
Everything runs on one CPU core; the live analysis costs about 1–2 ms per 64 ms audio frame.

---

## Static build (no server — GitHub Pages)

**Live:** <https://shree-133.github.io/shree-133/> — open it on a phone, tap *Start Singing*, allow the microphone.

The same UI also runs with **no backend at all**: `frontend/src/audio/localAnalyzer.ts` is a
TypeScript port of the Python analysis (YIN pitch, Krumhansl-Schmuckler key, band-energy onset tempo,
pauses), and the accompaniment engine is already client-side.

```bash
cd frontend
VITE_STATIC=1 VITE_BASE=/singsync-ai/ npm run build   # base path = the GitHub Pages sub-path
# publish frontend/dist to a gh-pages branch (or any static host)
```

In this build the app never opens a WebSocket: the header shows “On-device analysis”, live lyrics are
off (there is no transcription server), and studio mode and server-side recording storage are hidden.
Recording, playback, export and the demo melody work as before. Microphone access needs HTTPS —
GitHub Pages provides it.

---

## How it works

```
 microphone ──► AudioWorklet (windowed-sinc low-pass, resample to 16 kHz, 1024-sample blocks)
                    │
                    ├─► AnalyserNode ─► live waveform
                    ├─► WebSocket (binary frames, 4-byte timestamp + int16 PCM)
                    │        │
                    │        ▼  FastAPI  /ws/analyze
                    │     YIN pitch → key (Krumhansl-Schmuckler) → tempo (onset flux + autocorrelation/comb)
                    │     → pause detection → smoothing/hysteresis → JSON result per frame (~15.6/s)
                    │        └─► optional faster-whisper / Sarvam transcription of the trailing 5 s every 3 s
                    │
                    └─► (if the socket is down) on-device YIN in TypeScript
                                   │
                                   ▼
                      Accompaniment engine (Web Audio, lookahead scheduler)
                      chords · bass · drums · piano · guitar · strings  →  compressor → speakers + recorder
```

* **Pitch** — YIN (de Cheveigné & Kawahara) with parabolic interpolation and a confidence value, per
  64 ms frame. It is the lightweight real-time alternative to pYIN (pYIN needs librosa, which is too
  heavy for a CPU-only instance); the interface is the same: `(f0, confidence)` per frame.
* **Key** — Krumhansl-Schmuckler key profiles over an exponentially forgetting chroma histogram
  (8 s half-life). A key is only reported when at least ~3 pitch classes carry weight and the
  correlation is decisive; it has to be stable before it replaces the current key, and a found key is
  held for a few seconds while evidence is thin, so it does not flicker. The accompaniment switches
  key on the next bar line.
* **Tempo** — onset envelope from log band energies (24 log-spaced bands, 80 Hz–4 kHz, slow trend
  removed) over a rolling 12 s window, scored by autocorrelation + a comb fit of the onset times, with
  a prior around 110 BPM. (Bands rather than raw FFT bins: vibrato moves a partial by a couple of Hz,
  which changes single bins but not a whole band.) A consensus over the last 4 s of estimates is used, so a short ambiguous phrase cannot
  flip the tempo; a new tempo must persist ~3 s. The engine glides towards the new BPM at most 2 BPM
  per beat, so the music never jumps.
* **Pauses** — a pause starts after 400 ms without a voiced frame (once singing has begun). The band
  gets fuller and plays a fill (arpeggio + snare/tom fill); when you sing again it drops back to a
  quiet, sparse pattern (ducked to −5 dB, fewer notes).
* **Chords** — each style has a progression; at each bar line the next chord is chosen from the
  progression by how well it covers the recent melody pitch classes, and voice-led to the previous
  chord.
* **Accompaniment** — MIDI-style note events scheduled ahead of time (25 ms timer, 120 ms lookahead)
  and played from a sample bank: FluidR3_GM samples for piano, acoustic guitar, bass and strings
  (pitch-shifted from the nearest recorded note), synthesised kick/snare/hats/toms/crash for drums.
  A compressor and short gain ramps prevent clipping and harsh transitions.
* **Latency** — the UI shows the measured round trip: frame timestamp (in the browser) → WebSocket →
  analysis → result back in the browser. Locally that is 2–5 ms; the 64 ms frame buffering is not
  included in that number (it is the unavoidable analysis window).

## What is in the UI

| Area | What it does |
|---|---|
| Start Singing | Requests the microphone, starts the waveform, Pause/Resume and Stop |
| Try demo melody | Plays an **original** 24.6 s melody (D major, 100 BPM, with pauses) through the same pipeline — no microphone needed |
| Live analysis | Key, tempo, pitch (note + cents + Hz) and latency. Shows “Detecting…” until a value is actually detected — never a placeholder number |
| Live lyrics | Scrolling transcript, uncertain words dimmed and marked `~`, language selector (Auto / English / Hindi / Marathi), on/off switch |
| The band | Style presets (Pop, Acoustic, Romantic, Cinematic, Energetic), per-instrument toggle + volume, backing-track volume |
| Record | Records the mix (voice + backing) → playback player → Export (download) → optional save to the server after ticking consent → delete saved recordings |
| Studio mode | After a take: builds a fuller arrangement from the take's key, tempo, chord timeline and melody |

Error states are explicit: microphone permission denied, no microphone, microphone busy, audio
worklet failing to load, the analysis socket dropping (the app falls back to on-device pitch
detection and says so), the server being unreachable, or a transcription error.

---

## Live lyrics (optional)

Accompaniment works without lyrics — hum, la-la, or sing in any language. Transcription is optional
and needs one of:

| Engine | Requirement | Notes |
|---|---|---|
| `faster-whisper` | `pip install faster-whisper` in `backend/` | Local, CPU, model downloads on first use (`WHISPER_MODEL`, default `small`). Word timestamps + word probabilities: words below 55 % are marked uncertain. Supports English, Hindi, Marathi. |
| Sarvam AI `saaras:v4` | `SARVAM_API_KEY` in the environment | Cloud API (`POST https://api.sarvam.ai/speech-to-text`), `language_code` en-IN / hi-IN / mr-IN. |

If neither is configured the UI says so and explains how to enable it; it never shows invented text.
The backend sends the trailing ~5 s of audio every ~3 s; overlapping words are de-duplicated.

## Studio mode

After you stop, **Build arrangement** sends the take's key, tempo, style, chord timeline and detected
melody to `POST /api/studio/arrange`. The built-in arranger is local, deterministic and CPU-only:
it writes strings, piano, guitar, bass, drums and a counter-melody as note events (playable in the
browser with the same sample bank) and as a Standard MIDI File (download). It is completely separate
from live playback.

A generative music model can be plugged in later: set `STUDIO_MODEL_ENDPOINT` and implement
`generate_with_model()` in `backend/app/studio.py`. The response reports which engine produced the
arrangement (`engine: "local-arranger"`).

---

## Configuration

Copy `backend/.env.example` to `backend/.env` (or export the variables) — nothing secret is
hard-coded.

| Variable | Default | Meaning |
|---|---|---|
| `LYRICS_ENGINE` | `auto` | `auto` \| `whisper` \| `sarvam` \| `off` |
| `WHISPER_MODEL` | `small` | faster-whisper model name |
| `WHISPER_DEVICE` / `WHISPER_COMPUTE_TYPE` | `cpu` / `int8` | CPU friendly defaults |
| `WHISPER_CACHE` | — | where the model is cached |
| `SARVAM_API_KEY` | — | enables Sarvam transcription |
| `LYRICS_WINDOW_S` / `LYRICS_INTERVAL_S` | `5` / `3` | trailing audio window and how often it is transcribed |
| `STUDIO_MODE` | `local` | studio arrangement engine |
| `RECORDINGS_DIR` | `backend/data/recordings` | where consented recordings are stored |
| `FRONTEND_DIST` | `frontend/dist` | built frontend served at `/` |
| `PORT` | `8000` | used by `start.sh` |

## Privacy and consent

* Microphone audio is analysed in the browser and on your own server; it is not sent anywhere else
  unless you configure a cloud transcription engine (Sarvam).
* A recording stays in the browser (blob) until you tick “I consent to saving this recording on the
  server” and press **Save to server**. Every saved recording can be deleted from the UI
  (`DELETE /api/recordings/{id}` or **Delete all**).
* The server rejects a save without `consent=true`.

## Testing

```bash
cd backend
python -m pytest -q          # 27 tests: pitch, key, tempo, pauses, WebSocket flow, lyrics plumbing, studio, recordings
```

What the tests cover:

* YIN accuracy on 110–880 Hz tones and rejection of noise.
* A D-major melody at 100 BPM → key “D major”, tempo 100 ± 4, last note D4; A-minor melody → “A minor”.
* Pause detection after 400 ms of silence; silence and noise never produce a key or BPM (no fake values).
* Tempo from click tracks at 70/90/100/120/140 BPM (within 3 BPM) and from a 100 BPM vibrato melody (within 4 BPM).
* WebSocket round trip: timestamp echo (latency), note, key, tempo, ping/pong, pause.
* Lyrics plumbing with a fake engine: language pass-through, uncertain flag, de-duplication.
* Studio arrangement: events for all instruments, valid MIDI header, defaults flagged when no key/tempo.
* Recordings: consent required, list, download, delete one, delete all.

A browser end-to-end check (headless Chromium, 360×800 phone viewport, fake microphone) is in
`scripts/e2e-check.js`: it runs the demo melody, verifies key/tempo/pitch/latency indicators, pause
and resume, records and exports a take, builds and plays a studio arrangement, checks the microphone
path and confirms there are no console errors and no horizontal overflow at 320 px.

Manual checks worth doing on a real phone (the sandbox has no real microphone):

1. Hum a tune → pitch tracks, key settles, band stays quiet and sparse.
2. Sing slowly, then fast → tempo follows without jumping.
3. Stop for a few seconds → fill plays, volume comes up; resume → the band drops back.
4. Change key halfway (start in C, move to G) → key indicator changes and chords move on the next bar.
5. Deny the microphone in the browser prompt → a clear message is shown and Demo mode still works.

---

## Licensing

The instrument samples in `frontend/public/samples/` come from **FluidR3_GM** (Frank Wen), distributed
through [gleitz/midi-js-soundfonts](https://github.com/gleitz/midi-js-soundfonts) under
**Creative Commons Attribution 3.0** — see [LICENSES.md](LICENSES.md). The drum kit is synthesised in
the browser (`frontend/src/audio/sampler.ts`), as is the fallback instrument set if the samples cannot
be loaded. The demo melody is original.

## Project layout

```
singsync-ai/
├── backend/
│   ├── app/
│   │   ├── main.py          FastAPI app: /api/health, /ws/analyze, /api/studio/arrange, /api/recordings
│   │   ├── analysis.py      YIN pitch, key, tempo, pauses, smoothing
│   │   ├── lyrics.py        faster-whisper / Sarvam transcription (optional)
│   │   ├── studio.py        studio-mode arranger (+ model hook)
│   │   ├── midi.py          Standard MIDI File writer
│   │   ├── recordings.py    consent-gated storage
│   │   └── config.py        environment variables
│   ├── tests/               pytest suite
│   ├── requirements.txt
│   └── .env.example
├── frontend/
│   ├── public/worklet/capture-processor.js   AudioWorklet: 16 kHz blocks
│   ├── public/samples/                       FluidR3_GM samples + manifest.json
│   ├── src/audio/           session, accompaniment engine, sampler, yin, demo melody, studio player
│   ├── src/components/      Waveform, Indicators, LyricsPanel, Mixer
│   ├── src/App.tsx, src/lib/ (music theory, WebSocket client), src/styles.css
│   └── dist/                built app (served by the backend)
├── scripts/e2e-check.js     headless-browser end-to-end check
├── start.sh
├── LICENSES.md
└── README.md
```

## Known limitations

* Pitch is monophonic (one voice at a time) — chords sung together or heavy background noise will
  lower the confidence and the frame is then treated as unvoiced.
* Key and tempo need a few seconds of singing before they are shown; a single repeated note is not a
  key and is reported as “Detecting…”.
* Tempo is estimated from note onsets, so a very slow melody with long notes may take longer to lock;
  half/double-time readings are possible (a 100 BPM feel may be reported as 100, or 50/200).
* Live lyrics need faster-whisper or a Sarvam key (see above); without them the lyrics panel says so.
* Studio mode uses the built-in local arranger; hooking a generative music model is a documented
  extension point, not bundled.
* The sandbox this was built in has no real microphone: microphone behaviour was exercised with
  Chromium's fake capture device and a forced permission denial, not with a real voice.
