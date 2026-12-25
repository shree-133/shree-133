import { useCallback, useEffect, useRef, useState } from 'react';
import { Waveform } from './components/Waveform';
import { Indicators } from './components/Indicators';
import { LyricsPanel } from './components/LyricsPanel';
import { Mixer } from './components/Mixer';
import { LiveSession, STATIC_MODE, STATIC_TRANSCRIPTION, type SessionInfo } from './audio/session';
import { StudioPlayer } from './audio/studioPlayer';
import { INSTRUMENTS } from './types';
import type {
  AnalysisResult,
  Instrument,
  Language,
  LyricsWord,
  SessionStatus,
  StudioResult,
  StyleId,
} from './types';

const DEFAULT_INFO: SessionInfo = {
  status: 'idle',
  wsConnected: false,
  localFallback: false,
  latencyMs: null,
  transcription: null,
  samples: { loaded: 0, total: 0, usingSamples: false, error: null },
};

const STATUS_LABEL: Record<SessionStatus, string> = {
  idle: 'Idle',
  starting: 'Starting…',
  listening: 'Listening',
  paused: 'Paused',
  error: 'Error',
};

interface SavedRecording {
  id: string;
  filename: string;
  sizeBytes: number;
  durationSeconds: number;
  createdAt: number;
}

interface ChordSegment {
  start: number;
  end: number;
  root: number;
  quality: 'major' | 'minor';
}

interface NoteSegment {
  start: number;
  end: number;
  midi: number;
}

export default function App() {
  const sessionRef = useRef<LiveSession | null>(null);
  const studioPlayerRef = useRef<StudioPlayer | null>(null);

  const [info, setInfo] = useState<SessionInfo>(DEFAULT_INFO);
  const [analysis, setAnalysis] = useState<AnalysisResult | null>(null);
  const [lyrics, setLyrics] = useState<LyricsWord[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [serverOnline, setServerOnline] = useState<boolean | null>(null);
  const [activeMode, setActiveMode] = useState<'mic' | 'demo'>('mic');

  const [style, setStyle] = useState<StyleId>('pop');
  const [enabled, setEnabled] = useState<Record<Instrument, boolean>>({
    piano: true, guitar: false, bass: true, strings: false, drums: true,
  });
  const [volumes, setVolumes] = useState<Record<Instrument, number>>({
    piano: 0.8, guitar: 0.7, bass: 0.8, strings: 0.6, drums: 0.75,
  });
  const [backingVolume, setBackingVolume] = useState(0.7);

  const [language, setLanguage] = useState<Language>('auto');
  const [lyricsEnabled, setLyricsEnabled] = useState(true);

  const [recording, setRecording] = useState(false);
  const [recordingBlob, setRecordingBlob] = useState<Blob | null>(null);
  const [recordingUrl, setRecordingUrl] = useState<string | null>(null);
  const [consent, setConsent] = useState(false);
  const [saved, setSaved] = useState<SavedRecording[]>([]);

  const [studio, setStudio] = useState<StudioResult | null>(null);
  const [studioBusy, setStudioBusy] = useState(false);
  const [studioPlaying, setStudioPlaying] = useState(false);

  const analysisRef = useRef<AnalysisResult | null>(null);
  const analysisLogRef = useRef<
    { t: number; note: string | null; midi: number | null; key: string | null; bpm: number | null; voiced: boolean; pause: boolean; conf: number }[]
  >([]);
  const chordSegmentsRef = useRef<ChordSegment[]>([]);
  const noteSegmentsRef = useRef<NoteSegment[]>([]);
  const curNoteRef = useRef<{ start: number; midi: number } | null>(null);
  const curKeyLabelRef = useRef<string | null>(null);
  const settingsRef = useRef({ style, enabled, volumes, backingVolume });
  settingsRef.current = { style, enabled, volumes, backingVolume };

  // -- session wiring ---------------------------------------------------------
  useEffect(() => {
    const s = new LiveSession({
      onAnalysis: (res) => {
        analysisRef.current = res;
        setAnalysis(res);
        const log = analysisLogRef.current;
        log.push({
          t: res.t, note: res.note, midi: res.midi, key: res.key?.label ?? null,
          bpm: res.bpm, voiced: res.voiced, pause: res.isPause, conf: res.pitchConfidence,
        });
        if (log.length > 600) log.splice(0, log.length - 600);

        if (res.key && res.key.label !== curKeyLabelRef.current) {
          const segs = chordSegmentsRef.current;
          if (segs.length && segs[segs.length - 1].end === 0) segs[segs.length - 1].end = res.t;
          segs.push({
            start: res.t,
            end: 0,
            root: res.key.tonic,
            quality: res.key.mode === 'major' ? 'major' : 'minor',
          });
          curKeyLabelRef.current = res.key.label;
        }

        const cur = curNoteRef.current;
        if (res.voiced && res.midi != null) {
          if (!cur || Math.abs(cur.midi - res.midi) > 0.7) {
            if (cur) noteSegmentsRef.current.push({ start: cur.start, end: res.t, midi: Math.round(cur.midi) });
            curNoteRef.current = { start: res.t, midi: res.midi };
          }
        } else if (cur && res.isPause) {
          noteSegmentsRef.current.push({ start: cur.start, end: res.t, midi: Math.round(cur.midi) });
          curNoteRef.current = null;
        }
      },
      onLyrics: (words) => setLyrics((prev) => [...prev, ...words]),
      onInfo: (patch) => setInfo((prev) => ({ ...prev, ...patch })),
      onError: (message) => setError(message),
    });
    sessionRef.current = s;
    return () => {
      s.stop();
    };
  }, []);

  // -- health + saved recordings -----------------------------------------------
  const refreshSaved = useCallback(() => {
    fetch('/api/recordings')
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
      .then((data: { recordings: SavedRecording[] }) => setSaved(data.recordings))
      .catch(() => setSaved([]));
  }, []);

  useEffect(() => {
    if (STATIC_MODE) {
      setInfo((prev) => ({ ...prev, transcription: STATIC_TRANSCRIPTION }));
      return;
    }
    fetch('/api/health')
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((h) => {
        setServerOnline(true);
        setInfo((prev) => ({ ...prev, transcription: h.features?.transcription ?? prev.transcription }));
      })
      .catch(() => setServerOnline(false));
    refreshSaved();
  }, [refreshSaved]);

  // -- diagnostics hook (used by the end-to-end test and for field debugging) --
  useEffect(() => {
    (window as unknown as { __singsyncDebug?: unknown }).__singsyncDebug = (n = 40) => {
      const s = sessionRef.current;
      const e = s?.engine;
      return {
        status: info.status,
        enginePlaying: e?.isPlaying ?? false,
        engineBpm: e ? Math.round(e.bpm) : null,
        detectedKey: e?.detectedKey?.label ?? null,
        singing: e?.singing ?? false,
        pausing: e?.pausing ?? false,
        style: e?.style ?? null,
        enabled: e?.enabled ?? null,
        samples: s?.sampler
          ? { loaded: s.sampler.loaded, total: s.sampler.total, usingSamples: s.sampler.usingSamples, error: s.sampler.error }
          : null,
        analyser: !!s?.analyser,
        ctxState: s?.ctx?.state ?? null,
        log: analysisLogRef.current.slice(-n),
      };
    };
  }, [info.status]);

  // -- push settings into the engine ----------------------------------------------
  const applySettings = useCallback(() => {
    const e = sessionRef.current?.engine;
    if (!e) return;
    const cur = settingsRef.current;
    e.setStyle(cur.style);
    for (const inst of INSTRUMENTS) {
      e.setInstrumentEnabled(inst, cur.enabled[inst]);
      e.setInstrumentVolume(inst, cur.volumes[inst]);
    }
    e.setBackingVolume(cur.backingVolume);
  }, []);

  useEffect(() => {
    applySettings();
  }, [style, enabled, volumes, backingVolume, applySettings]);

  // -- transport -------------------------------------------------------------------
  const startSession = async (mode: 'mic' | 'demo') => {
    const s = sessionRef.current;
    if (!s) return;
    setError(null);
    setLyrics([]);
    setAnalysis(null);
    analysisRef.current = null;
    chordSegmentsRef.current = [];
    noteSegmentsRef.current = [];
    curNoteRef.current = null;
    curKeyLabelRef.current = null;
    setStudio(null);
    setActiveMode(mode);
    await s.start(mode);
    applySettings();
    s.setLanguage(language);
    s.setLyricsEnabled(lyricsEnabled);
  };

  const setRecordedBlob = (blob: Blob) => {
    setRecordingBlob(blob);
    setRecordingUrl((prev) => {
      if (prev) URL.revokeObjectURL(prev);
      return URL.createObjectURL(blob);
    });
  };

  const stopSession = async () => {
    const s = sessionRef.current;
    if (!s) return;
    if (s.recording) {
      const blob = await s.stopRecording();
      setRecording(false);
      if (blob) setRecordedBlob(blob);
    }
    s.stop();
    const lastT = analysisRef.current?.t ?? 0;
    const segs = chordSegmentsRef.current;
    if (segs.length && segs[segs.length - 1].end === 0) segs[segs.length - 1].end = lastT;
    const cur = curNoteRef.current;
    if (cur) {
      noteSegmentsRef.current.push({ start: cur.start, end: lastT, midi: Math.round(cur.midi) });
      curNoteRef.current = null;
    }
  };

  const togglePause = () => {
    const s = sessionRef.current;
    if (!s) return;
    if (info.status === 'listening') s.pause();
    else if (info.status === 'paused') s.resume();
  };

  // -- recording ---------------------------------------------------------------------
  const handleRecord = () => {
    const s = sessionRef.current;
    if (!s) return;
    if (info.status !== 'listening' && info.status !== 'paused') {
      setError('Press Start Singing first, then Record.');
      return;
    }
    if (s.startRecording()) setRecording(true);
  };

  const handleStopRecord = async () => {
    const s = sessionRef.current;
    if (!s) return;
    const blob = await s.stopRecording();
    setRecording(false);
    if (blob) setRecordedBlob(blob);
  };

  const saveRecording = async () => {
    if (!recordingBlob) return;
    if (!consent) {
      setError('Tick the consent box before saving the recording on the server.');
      return;
    }
    const fd = new FormData();
    const ext = recordingBlob.type.includes('ogg') ? 'ogg' : recordingBlob.type.includes('mp4') ? 'm4a' : 'webm';
    fd.append('file', recordingBlob, `singsync-take.${ext}`);
    fd.append('consent', 'true');
    fd.append('duration_s', String(analysisRef.current?.t ?? 0));
    try {
      const r = await fetch('/api/recordings', { method: 'POST', body: fd });
      if (!r.ok) throw new Error(`HTTP ${r.status}: ${(await r.json().catch(() => ({}))).detail ?? ''}`);
      setError(null);
      refreshSaved();
    } catch (err) {
      setError(`Could not save the recording: ${String(err)}`);
    }
  };

  const deleteSaved = async (id?: string) => {
    try {
      const r = await fetch(id ? `/api/recordings/${id}` : '/api/recordings', { method: 'DELETE' });
      if (!r.ok && r.status !== 404) throw new Error(`HTTP ${r.status}`);
      refreshSaved();
    } catch (err) {
      setError(`Could not delete: ${String(err)}`);
    }
  };

  // -- studio mode -------------------------------------------------------------------
  const buildStudio = async () => {
    const lastT = analysisRef.current?.t ?? 0;
    setStudioBusy(true);
    setError(null);
    try {
      const chords = chordSegmentsRef.current
        .map((c) => ({ start: c.start, end: c.end || lastT, root: c.root, quality: c.quality }))
        .filter((c) => c.end > c.start);
      const notes = noteSegmentsRef.current
        .map((n) => ({ start: n.start, end: n.end, midi: n.midi }))
        .filter((n) => n.end > n.start);
      const r = await fetch('/api/studio/arrange', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          key: analysis?.key ? { tonic: analysis.key.tonic, mode: analysis.key.mode } : null,
          bpm: analysis?.bpm ?? null,
          style,
          duration: Math.max(lastT, 8),
          chords,
          notes,
        }),
      });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const data: StudioResult = await r.json();
      setStudio(data);
    } catch (err) {
      setError(`Studio mode failed: ${String(err)}`);
    } finally {
      setStudioBusy(false);
    }
  };

  const playStudio = () => {
    const s = sessionRef.current;
    if (!s?.ctx || !s.sampler || !studio) return;
    if (!studioPlayerRef.current) {
      studioPlayerRef.current = new StudioPlayer(s.ctx, s.sampler);
      studioPlayerRef.current.onEnd = () => setStudioPlaying(false);
    }
    if (studioPlaying) {
      studioPlayerRef.current.stop();
      setStudioPlaying(false);
      return;
    }
    studioPlayerRef.current.play(studio, enabled);
    setStudioPlaying(true);
  };

  const downloadMidi = () => {
    if (!studio) return;
    const bin = atob(studio.midiBase64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const blob = new Blob([bytes], { type: 'audio/midi' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `singsync-studio-${style}.mid`;
    a.click();
    URL.revokeObjectURL(url);
  };

  // -- render ------------------------------------------------------------------------
  const status = info.status;
  const live = status === 'listening';
  const trans = info.transcription;
  const buildStamp = typeof __BUILD_STAMP__ === 'string' ? __BUILD_STAMP__ : 'dev';

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">
          SingSync <span>AI</span>
        </div>
        <div className="top-right">
          {info.localFallback && (
            <span className="tag warn">{STATIC_MODE ? 'On-device analysis' : 'On-device fallback'}</span>
          )}
          {trans?.available && <span className="tag">Lyrics: {trans.engine}</span>}
          <span className={`status-pill ${status}`}>
            <span className={`dot ${live ? 'live' : ''}`} />
            {STATUS_LABEL[status]}
          </span>
        </div>
      </header>

      {error && (
        <div className="banner" role="alert">
          <span>{error}</span>
          <button type="button" className="link-btn" onClick={() => setError(null)} aria-label="Dismiss message">
            Dismiss
          </button>
        </div>
      )}

      {!STATIC_MODE && serverOnline === false && (
        <div className="banner soft">
          <span>
            Analysis server not reachable. Pitch detection runs on-device; key and tempo need the server
            (<code>uvicorn app.main:app</code> in <code>backend/</code>).
          </span>
        </div>
      )}

      <main className="grid">
        <div className="col">
          <section className="card stage">
            <Waveform analyser={sessionRef.current?.analyser ?? null} active={live} />

            {status === 'idle' || status === 'error' ? (
              <>
                <button type="button" className="big-btn" onClick={() => startSession('mic')}>
                  Start Singing
                </button>
                <button type="button" className="ghost-btn" onClick={() => startSession('demo')}>
                  Try demo melody (no microphone)
                </button>
                <p className="hint">
                  Wear headphones so the backing music is not picked up by your microphone. Your voice never leaves
                  your device unless you save a recording.
                </p>
              </>
            ) : status === 'starting' ? (
              <button type="button" className="big-btn" disabled>
                Starting…
              </button>
            ) : (
              <div className="transport">
                <button type="button" className="big-btn half" onClick={togglePause}>
                  {status === 'paused' ? 'Resume' : 'Pause'}
                </button>
                <button type="button" className="big-btn half stop" onClick={stopSession}>
                  Stop
                </button>
                <p className="hint">
                  {activeMode === 'demo'
                    ? 'Demo mode: an original melody is playing instead of a microphone.'
                    : 'Singing live from your microphone. Headphones recommended.'}
                </p>
              </div>
            )}
          </section>

          <section className="card">
            <div className="card-head">
              <h2>Live analysis</h2>
            </div>
            <Indicators analysis={analysis} info={info} status={status} />
            <p className="hint small">
              {info.samples.error
                ? info.samples.error
                : info.samples.usingSamples
                  ? `Sample bank: ${info.samples.loaded} notes loaded (${info.samples.license ?? 'FluidR3_GM, CC BY 3.0'}).`
                  : info.samples.loaded > 0
                    ? `Loading samples… ${info.samples.loaded}/${info.samples.total}`
                    : 'Instrument samples load when you start.'}
            </p>
          </section>

          <LyricsPanel
            words={lyrics}
            transcription={trans}
            lyricsEnabled={lyricsEnabled}
            onToggle={(on) => {
              setLyricsEnabled(on);
              sessionRef.current?.setLyricsEnabled(on);
            }}
            language={language}
            onLanguage={(lang) => {
              setLanguage(lang);
              sessionRef.current?.setLanguage(lang);
            }}
            onClear={() => setLyrics([])}
            active={live}
            showInstallHint={!STATIC_MODE}
          />
        </div>

        <div className="col">
          <Mixer
            style={style}
            onStyle={setStyle}
            enabled={enabled}
            onEnabled={(inst, on) => setEnabled((prev) => ({ ...prev, [inst]: on }))}
            volumes={volumes}
            onVolume={(inst, v) => setVolumes((prev) => ({ ...prev, [inst]: v }))}
            backingVolume={backingVolume}
            onBackingVolume={setBackingVolume}
          />

          <section className="card">
            <div className="card-head">
              <h2>Record</h2>
            </div>
            <div className="row-btns">
              {!recording ? (
                <button type="button" className="btn" onClick={handleRecord} disabled={status !== 'listening' && status !== 'paused'}>
                  ● Record
                </button>
              ) : (
                <button type="button" className="btn recording" onClick={handleStopRecord}>
                  ■ Stop recording
                </button>
              )}
              {recordingUrl && (
                <a className="btn ghost" href={recordingUrl} download={`singsync-take.${recordingBlob?.type.includes('ogg') ? 'ogg' : 'webm'}`}>
                  Export
                </a>
              )}
            </div>

            {recordingUrl && (
              <audio className="player" controls src={recordingUrl} />
            )}

            {recordingBlob && !STATIC_MODE && (
              <div className="save-box">
                <label className="check">
                  <input type="checkbox" checked={consent} onChange={(e) => setConsent(e.target.checked)} />
                  <span>I consent to saving this recording on the server.</span>
                </label>
                <div className="row-btns">
                  <button type="button" className="btn small" onClick={saveRecording} disabled={!consent}>
                    Save to server
                  </button>
                  <button
                    type="button"
                    className="btn small ghost"
                    onClick={() => {
                      setRecordingBlob(null);
                      setRecordingUrl((prev) => {
                        if (prev) URL.revokeObjectURL(prev);
                        return null;
                      });
                    }}
                  >
                    Discard
                  </button>
                </div>
              </div>
            )}

            {!STATIC_MODE && saved.length > 0 && (
              <div className="saved">
                <div className="saved-head">
                  <span>Saved recordings ({saved.length})</span>
                  <button type="button" className="link-btn" onClick={() => deleteSaved()}>
                    Delete all
                  </button>
                </div>
                <ul>
                  {saved.map((r) => (
                    <li key={r.id}>
                      <a href={`/api/recordings/${r.id}/audio`} target="_blank" rel="noreferrer">
                        {new Date(r.createdAt * 1000).toLocaleString()} · {Math.round(r.durationSeconds)}s
                      </a>
                      <button type="button" className="link-btn" onClick={() => deleteSaved(r.id)}>
                        Delete
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </section>

          {!STATIC_MODE && (
          <section className="card">
            <div className="card-head">
              <h2>Studio mode</h2>
              <span className="tag">after recording</span>
            </div>
            <p className="hint small">
              Turns this take into a fuller arrangement (strings, guitar, bass, drums, counter-melody). Runs locally
              on the server — separate from live playback.
            </p>
            <div className="row-btns">
              <button type="button" className="btn" onClick={buildStudio} disabled={studioBusy}>
                {studioBusy ? 'Arranging…' : 'Build arrangement'}
              </button>
              {studio && (
                <>
                  <button type="button" className="btn" onClick={playStudio}>
                    {studioPlaying ? '■ Stop' : '▶ Play'}
                  </button>
                  <button type="button" className="btn ghost" onClick={downloadMidi}>
                    Download MIDI
                  </button>
                </>
              )}
            </div>
            {studio && (
              <div className="studio-out">
                <p className="hint small">
                  {studio.summary}
                  {studio.keyWasDefault || studio.bpmWasDefault ? ' (defaults used)' : ''}
                </p>
              </div>
            )}
          </section>
          )}
        </div>
      </main>

      <footer className="footer">
        <span>SingSync AI · build {buildStamp}</span>
        <span>Pitch: YIN · Key: Krumhansl-Schmuckler · Tempo: onset autocorrelation</span>
      </footer>
    </div>
  );
}
