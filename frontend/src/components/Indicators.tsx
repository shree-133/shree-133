import type { AnalysisResult, SessionStatus } from '../types';
import { STATIC_MODE, type SessionInfo } from '../audio/session';

interface Props {
  analysis: AnalysisResult | null;
  info: SessionInfo;
  status: SessionStatus;
}

export function Indicators({ analysis, info, status }: Props) {
  const key = analysis?.key ?? null;
  const bpm = analysis?.bpm ?? null;
  const listening = status === 'listening';

  let pitchValue = '—';
  let pitchSub = 'not singing';
  if (listening) {
    if (analysis?.note && analysis.pitchHz) {
      const cents = analysis.cents ?? 0;
      pitchValue = analysis.note;
      pitchSub = `${cents > 0 ? '+' : ''}${cents}¢ · ${Math.round(analysis.pitchHz)} Hz`;
    } else if (analysis?.hasVoiced) {
      pitchValue = '—';
      pitchSub = analysis.isPause ? 'paused' : 'silence';
    } else {
      pitchSub = 'waiting for voice';
    }
  } else if (status === 'paused') {
    pitchSub = 'paused';
  }

  return (
    <div className="indicators">
      <div className="indicator">
        <span className="ind-label">Key</span>
        <span className="ind-value">{key ? key.label : 'Detecting…'}</span>
        <span className="ind-sub">
          {key ? `${Math.round(key.confidence * 100)}% confidence` : 'C major until a key is found'}
        </span>
      </div>
      <div className="indicator">
        <span className="ind-label">Tempo</span>
        <span className="ind-value">{bpm ? `${Math.round(bpm)} BPM` : 'Detecting…'}</span>
        <span className="ind-sub">
          {bpm ? `${Math.round((analysis?.bpmConfidence ?? 0) * 100)}% confidence` : 'engine runs at 90 BPM until then'}
        </span>
      </div>
      <div className="indicator">
        <span className="ind-label">Pitch</span>
        <span className="ind-value">{pitchValue}</span>
        <span className="ind-sub">{pitchSub}</span>
      </div>
      <div className="indicator">
        <span className="ind-label">Latency</span>
        <span className="ind-value">{info.latencyMs != null ? `${info.latencyMs} ms` : '—'}</span>
        <span className="ind-sub">
          {info.localFallback ? (STATIC_MODE ? 'on-device analysis' : 'on-device fallback') : 'analysis round trip'}
        </span>
      </div>
    </div>
  );
}
