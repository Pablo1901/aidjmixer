import { formatClock, formatDurationLong } from '../audio/pcm';
import type { MixState, MixSettings } from '../lib/types';
import type { MixPlan } from '../mix/plan';
import { LengthInput, NumberInput } from './controls';

interface MixControlsProps {
  settings: MixSettings;
  plan: MixPlan;
  mix: MixState | null;
  canRender: boolean;
  onChange: (patch: Partial<MixSettings>) => void;
  onExport: () => void;
  onSave: () => void;
  onAddTracks: () => void;
}

export function MixControls({
  settings,
  plan,
  mix,
  canRender,
  onChange,
  onExport,
  onSave,
  onAddTracks,
}: MixControlsProps) {
  const manualLength = settings.targetLengthSec !== null;

  return (
    <div className="side-stack">
      <section className="card controls-card">
        <div className="card-head compact">
          <div>
            <h2>Set builder</h2>
            <p className="muted">MIXSMITH plans this automatically — override anything.</p>
          </div>
        </div>

        <div className="control-row">
          <div className="control-label">
            <span>Mix length</span>
            <span className="muted small-text">
              auto {formatClock(plan.autoDuration)} · now {formatClock(plan.duration)}
            </span>
          </div>
          <div className="control-inputs">
            <LengthInput
              value={settings.targetLengthSec}
              onChange={(value) => onChange({ targetLengthSec: value })}
              placeholder={formatClock(plan.autoDuration) || '—'}
              disabled={!plan.items.length}
            />
            <button
              className={`chip ${manualLength ? '' : 'active'}`}
              onClick={() => onChange({ targetLengthSec: null })}
              type="button"
              aria-pressed={!manualLength}
            >
              Auto
            </button>
          </div>
        </div>

        <div className="control-row">
          <div className="control-label">
            <span>Mix tempo</span>
            <span className="muted small-text">
              {plan.tempoIsAuto ? 'median of your tracks' : 'manual'}
            </span>
          </div>
          <div className="control-inputs">
            <NumberInput
              value={settings.tempo ?? Math.round(plan.tempo * 10) / 10}
              onChange={(value) => onChange({ tempo: value })}
              min={60}
              max={190}
              step={0.1}
              label="Mix tempo in BPM"
              disabled={!plan.items.length}
            />
            <button
              className={`chip ${settings.tempo === null ? 'active' : ''}`}
              onClick={() => onChange({ tempo: null })}
              type="button"
              aria-pressed={settings.tempo === null}
            >
              Auto
            </button>
          </div>
        </div>

        <div className="control-row">
          <div className="control-label">
            <span>Blend length</span>
            <span className="muted small-text">bars per transition</span>
          </div>
          <select
            className="select"
            value={settings.transitionBars}
            onChange={(event) => onChange({ transitionBars: Number(event.target.value) })}
            aria-label="Default transition length in bars"
          >
            {[4, 8, 12, 16, 24, 32].map((bars) => (
              <option key={bars} value={bars}>
                {bars} bars
              </option>
            ))}
          </select>
        </div>

        <div className="control-row">
          <div className="control-label">
            <span>Blend style</span>
            <span className="muted small-text">EQ and filter behaviour</span>
          </div>
          <select
            className="select"
            value={settings.style}
            onChange={(event) =>
              onChange({ style: event.target.value as MixSettings['style'] })
            }
            aria-label="Transition style"
          >
            <option value="auto">Auto (by energy)</option>
            <option value="smooth">Smooth EQ swap</option>
            <option value="filter">Filter sweep</option>
            <option value="cut">Quick cut</option>
          </select>
        </div>

        <div className="stat-grid">
          <div>
            <span>Tracks</span>
            <strong>{plan.items.length}</strong>
          </div>
          <div>
            <span>Tempo</span>
            <strong>{plan.tempo.toFixed(1)}</strong>
          </div>
          <div>
            <span>Bars</span>
            <strong>{plan.totalBars}</strong>
          </div>
          <div>
            <span>Blends</span>
            <strong>{Math.max(0, plan.items.length - 1)}</strong>
          </div>
        </div>

        {plan.warnings.length > 0 && (
          <div className="warnings">
            {plan.warnings.map((warning) => (
              <p key={warning}>{warning}</p>
            ))}
          </div>
        )}

        {!plan.items.length && (
          <button className="btn wide" onClick={onAddTracks} type="button">
            Add your first tracks
          </button>
        )}
      </section>

      <section className="card controls-card">
        <div className="card-head compact">
          <div>
            <h2>Master &amp; export</h2>
            <p className="muted">Consistent loudness, limited peaks.</p>
          </div>
        </div>

        <div className="control-row">
          <div className="control-label">
            <span>Target loudness</span>
            <span className="muted small-text">integrated, BS.1770</span>
          </div>
          <select
            className="select"
            value={settings.loudnessTarget}
            onChange={(event) => onChange({ loudnessTarget: Number(event.target.value) })}
            aria-label="Target integrated loudness"
          >
            <option value={-16}>-16 LUFS · quiet</option>
            <option value={-14}>-14 LUFS · streaming</option>
            <option value={-12}>-12 LUFS · loud</option>
            <option value={-10}>-10 LUFS · club</option>
            <option value={-9}>-9 LUFS · maximum</option>
          </select>
        </div>

        <div className="control-row">
          <div className="control-label">
            <span>Sample rate</span>
            <span className="muted small-text">mix render quality</span>
          </div>
          <select
            className="select"
            value={settings.sampleRate}
            onChange={(event) =>
              onChange({ sampleRate: Number(event.target.value) === 48000 ? 48000 : 44100 })
            }
            aria-label="Mix sample rate"
          >
            <option value={44100}>44.1 kHz</option>
            <option value={48000}>48 kHz</option>
          </select>
        </div>

        <div className="control-row">
          <div className="control-label">
            <span>Limiter ceiling</span>
            <span className="muted small-text">peak safety</span>
          </div>
          <select
            className="select"
            value={settings.ceilingDb}
            onChange={(event) => onChange({ ceilingDb: Number(event.target.value) })}
            aria-label="Limiter ceiling"
            title="Higher ceilings allow a louder master on dynamic material"
          >
            <option value={-2}>-2.0 dBFS</option>
            <option value={-1}>-1.0 dBFS</option>
            <option value={-0.3}>-0.3 dBFS</option>
          </select>
        </div>

        <div className="master-readout">
          <div>
            <span>Integrated</span>
            <strong>{mix ? `${mix.lufs.toFixed(1)} LUFS` : '—'}</strong>
          </div>
          <div>
            <span>Peak</span>
            <strong>{mix ? `${mix.peakDb.toFixed(1)} dBFS` : '—'}</strong>
          </div>
          <div>
            <span>Master gain</span>
            <strong>
              {mix ? `${mix.gainDb >= 0 ? '+' : ''}${mix.gainDb.toFixed(1)} dB` : '—'}
            </strong>
          </div>
        </div>

        {mix?.peakLimited && (
          <p className="hint warn-hint">
            Peak-limited: this music is too dynamic to reach {mix.targetLufs} LUFS without
            squashing it, so the master settles at {mix.lufs.toFixed(1)} LUFS with peaks at{' '}
            {mix.peakDb.toFixed(1)} dBFS. Raise the limiter ceiling or pick a quieter target.
          </p>
        )}

        <button className="btn primary wide" onClick={onExport} disabled={!mix || !canRender} type="button">
          Export mix…
        </button>
        <p className="hint">
          WAV, AIFF, FLAC or MP3. {mix ? `Current set: ${formatDurationLong(mix.duration)}.` : ''}
        </p>

        <button className="btn ghost wide" onClick={onSave} disabled={!plan.items.length} type="button">
          Save project file
        </button>
        <p className="hint">
          Project files keep the tracklist, order, analysis and settings. Loading one asks for the
          audio files again — your music never leaves this browser.
        </p>
      </section>
    </div>
  );
}
