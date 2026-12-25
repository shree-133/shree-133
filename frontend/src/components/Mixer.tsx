import type { Instrument, StyleId } from '../types';
import { INSTRUMENTS, STYLES } from '../types';

interface Props {
  style: StyleId;
  onStyle: (s: StyleId) => void;
  enabled: Record<Instrument, boolean>;
  onEnabled: (inst: Instrument, on: boolean) => void;
  volumes: Record<Instrument, number>;
  onVolume: (inst: Instrument, v: number) => void;
  backingVolume: number;
  onBackingVolume: (v: number) => void;
}

const LABEL: Record<Instrument, string> = {
  piano: 'Piano', guitar: 'Acoustic guitar', bass: 'Bass', strings: 'Strings', drums: 'Drums',
};

export function Mixer({ style, onStyle, enabled, onEnabled, volumes, onVolume, backingVolume, onBackingVolume }: Props) {
  return (
    <section className="card">
      <div className="card-head">
        <h2>The band</h2>
      </div>

      <div className="chips" role="group" aria-label="Style preset">
        {STYLES.map((s) => (
          <button
            key={s.id}
            type="button"
            className={s.id === style ? 'chip active' : 'chip'}
            aria-pressed={s.id === style}
            onClick={() => onStyle(s.id)}
          >
            {s.label}
          </button>
        ))}
      </div>

      <div className="mixer">
        {INSTRUMENTS.map((inst) => (
          <div key={inst} className={enabled[inst] ? 'mixer-row on' : 'mixer-row'}>
            <label className="mixer-name">
              <input
                type="checkbox"
                checked={enabled[inst]}
                onChange={(e) => onEnabled(inst, e.target.checked)}
              />
              <span>{LABEL[inst]}</span>
            </label>
            <input
              type="range"
              min={0}
              max={1}
              step={0.01}
              value={volumes[inst]}
              aria-label={`${LABEL[inst]} volume`}
              onChange={(e) => onVolume(inst, Number(e.target.value))}
            />
          </div>
        ))}
      </div>

      <div className="backing">
        <label htmlFor="backing-volume">Backing track volume</label>
        <div className="backing-row">
          <input
            id="backing-volume"
            type="range"
            min={0}
            max={1}
            step={0.01}
            value={backingVolume}
            onChange={(e) => onBackingVolume(Number(e.target.value))}
          />
          <span className="backing-value">{Math.round(backingVolume * 100)}%</span>
        </div>
      </div>
    </section>
  );
}
