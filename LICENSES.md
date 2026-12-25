# Licences and attribution

## Instrument samples — FluidR3_GM (CC BY 3.0)

Files in `frontend/public/samples/{piano,guitar,bass,strings}/` are MP3 renderings of the
**FluidR3_GM** General MIDI soundfont, taken from
[gleitz/midi-js-soundfonts](https://github.com/gleitz/midi-js-soundfonts) (folder `FluidR3_GM`).

* Soundfont: FluidR3_GM by Frank Wen — <http://www.synthfont.com/SoundFonts/FluidR3_GM.sfArk>
* Rendering / distribution: <https://github.com/gleitz/midi-js-soundfonts>
* Licence: **Creative Commons Attribution 3.0** — <https://creativecommons.org/licenses/by/3.0/us/>

Included instrument programmes (GM numbers):

| Folder | GM instrument | Programme |
|---|---|---|
| `piano` | Acoustic Grand Piano | 1 |
| `guitar` | Acoustic Guitar (nylon) | 25 |
| `bass` | Electric Bass (finger) | 34 |
| `strings` | String Ensemble 1 | 49 |

Only the notes listed in `frontend/public/samples/manifest.json` (51 files, 1.2 MB) are bundled;
the app pitch-shifts from the nearest recorded note.

**Attribution** — if you redistribute this app, keep this notice: *Instrument samples from FluidR3_GM
(Frank Wen), via midi-js-soundfonts, licensed under CC BY 3.0.*

## Synthesised material

* Drums (kick, snare, closed/open hi-hat, clap, toms, crash) are generated in the browser by
  `frontend/src/audio/sampler.ts` — original code, no third-party samples.
* The fallback pitched instruments (used only if the sample files fail to load) are synthesised in
  the same file.
* The demo melody (`frontend/src/audio/demo.ts`) is an original composition written for this project.

## Software

* Backend: FastAPI, Uvicorn, NumPy, httpx, python-multipart — see `backend/requirements.txt`.
* Optional: faster-whisper (MIT) for local transcription; Sarvam AI speech-to-text (cloud, your key).
* Frontend: React, TypeScript, Vite — see `frontend/package.json`.
