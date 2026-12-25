import { useEffect, useRef } from 'react';
import type { Language, LyricsWord, TranscriptionInfo } from '../types';

interface Props {
  words: LyricsWord[];
  transcription: TranscriptionInfo | null;
  lyricsEnabled: boolean;
  onToggle: (on: boolean) => void;
  language: Language;
  onLanguage: (lang: Language) => void;
  onClear: () => void;
  active: boolean;
  showInstallHint?: boolean;
}

const LANG_LABEL: Record<Language, string> = { auto: 'Auto', en: 'English', hi: 'Hindi', mr: 'Marathi' };

export function LyricsPanel({ words, transcription, lyricsEnabled, onToggle, language, onLanguage, onClear, active, showInstallHint = true }: Props) {
  const scrollRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [words]);

  const available = transcription?.available ?? false;
  const engineLabel = transcription?.engine === 'faster-whisper'
    ? `Whisper (${transcription?.model ?? 'local'})`
    : transcription?.engine === 'sarvam' ? 'Sarvam saaras:v4' : 'none';

  return (
    <section className="card">
      <div className="card-head">
        <h2>Live lyrics</h2>
        <div className="lyrics-controls">
          <select
            aria-label="Lyrics language"
            value={language}
            onChange={(e) => onLanguage(e.target.value as Language)}
          >
            {(Object.keys(LANG_LABEL) as Language[]).map((l) => (
              <option key={l} value={l}>{LANG_LABEL[l]}</option>
            ))}
          </select>
          <label className="switch">
            <input type="checkbox" checked={lyricsEnabled} onChange={(e) => onToggle(e.target.checked)} />
            <span>On</span>
          </label>
        </div>
      </div>

      {!available && (
        <div className="notice">
          <strong>Live lyrics are off.</strong> {transcription?.reason || 'No transcription engine is configured.'}
          <div className="notice-small">
            {showInstallHint ? (
              <>
                Optional: <code>pip install faster-whisper</code> in <code>backend/</code>, or set <code>SARVAM_API_KEY</code>.
                The accompaniment works without lyrics — humming is fine.
              </>
            ) : (
              <>The accompaniment works without lyrics — humming is fine.</>
            )}
          </div>
        </div>
      )}

      {available && !lyricsEnabled && <div className="notice">Lyrics are turned off for this take.</div>}

      {available && lyricsEnabled && (
        <>
          <div className="lyrics-box" ref={scrollRef} aria-live="polite">
            {words.length === 0 ? (
              <span className="lyrics-empty">{active ? 'Listening for words…' : 'Press Start Singing, then sing or hum.'}</span>
            ) : (
              words.map((w, i) => (
                <span
                  key={`${w.start}-${i}`}
                  className={w.uncertain ? 'lyric-word uncertain' : 'lyric-word'}
                  title={w.uncertain ? `Low confidence (${Math.round(w.confidence * 100)}%)` : `Confidence ${Math.round(w.confidence * 100)}%`}
                >
                  {w.uncertain ? '~' : ''}{w.text}{' '}
                </span>
              ))
            )}
          </div>
          <div className="lyrics-foot">
            <span>Engine: {engineLabel} · uncertain words are dimmed and marked ~</span>
            {words.length > 0 && (
              <button type="button" className="link-btn" onClick={onClear}>Clear</button>
            )}
          </div>
        </>
      )}
    </section>
  );
}
