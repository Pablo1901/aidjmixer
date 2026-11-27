import { useEffect, useState } from 'react';
import { encodeMix, FORMAT_INFO, type ExportFormat } from '../audio/encode';
import { formatClock, pcmViewOfAudioBuffer } from '../audio/pcm';
import type { MixSettings, MixState, TrackEntry } from '../lib/types';
import type { MixPlan } from '../mix/plan';

interface ExportDialogProps {
  open: boolean;
  onClose: () => void;
  mix: MixState | null;
  plan: MixPlan;
  settings: MixSettings;
  tracks: TrackEntry[];
  onDownload: (bytes: Uint8Array, mime: string, fileName: string) => void;
}

const FORMAT_NOTES: Record<ExportFormat, string> = {
  wav: 'Lossless PCM. Plays everywhere.',
  aiff: 'Lossless PCM, Apple-native.',
  flac: 'Lossless, roughly half the size of WAV.',
  mp3: 'Small file, slight lossy compression.',
};

export function ExportDialog({
  open,
  onClose,
  mix,
  plan,
  settings,
  tracks,
  onDownload,
}: ExportDialogProps) {
  const [format, setFormat] = useState<ExportFormat>('wav');
  const [bitDepth, setBitDepth] = useState<16 | 24>(24);
  const [bitrate, setBitrate] = useState(320);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<{ name: string; size: number } | null>(null);

  // Changing what would be encoded invalidates the previous download, so the
  // action goes back to "Export <format>" instead of "Download again".
  useEffect(() => {
    setDone(null);
  }, [format, bitDepth, bitrate]);

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !busy) onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, busy, onClose]);

  if (!open) return null;

  const lossless = FORMAT_INFO[format].lossless;

  const run = async () => {
    if (!mix) return;
    setBusy(true);
    setError(null);
    setDone(null);
    setMessage('Preparing the master…');
    try {
      const pcm = pcmViewOfAudioBuffer(mix.audioBuffer);
      const encoded = await encodeMix(pcm, {
        format,
        bitDepth,
        bitrateKbps: bitrate,
        onProgress: (next) => setMessage(next),
      });
      const stamp = new Date().toISOString().slice(0, 10);
      const name = `mixsmith-set-${stamp}-${Math.round(plan.duration)}s.${encoded.extension}`;
      onDownload(encoded.bytes, encoded.mime, name);
      setDone({ name, size: encoded.bytes.byteLength });
      setMessage('');
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="overlay" onMouseDown={(event) => { if (event.target === event.currentTarget && !busy) onClose(); }}>
      <div className="dialog" role="dialog" aria-modal="true" aria-labelledby="export-title">
        <div className="dialog-head">
          <div>
            <h2 id="export-title">Export the set</h2>
            <p className="muted">
              {formatClock(mix?.duration ?? plan.duration)} · {plan.items.length} tracks ·{' '}
              {plan.tempo.toFixed(1)} BPM
            </p>
          </div>
          <button
            className="icon-btn"
            onClick={onClose}
            disabled={busy}
            aria-label="Close export dialog"
            type="button"
          >
            ✕
          </button>
        </div>

        <div className="master-summary">
          <div>
            <span>Integrated loudness</span>
            <strong>{mix ? `${mix.lufs.toFixed(1)} LUFS` : '—'}</strong>
          </div>
          <div>
            <span>Peak</span>
            <strong>{mix ? `${mix.peakDb.toFixed(1)} dBFS` : '—'}</strong>
          </div>
          <div>
            <span>Level matched</span>
            <strong>{tracks.length} tracks</strong>
          </div>
          <div>
            <span>Sample rate</span>
            <strong>{(settings.sampleRate / 1000).toFixed(1)} kHz</strong>
          </div>
        </div>

        <div className="format-grid">
          {(Object.keys(FORMAT_INFO) as ExportFormat[]).map((key) => (
            <button
              key={key}
              className={`format-card ${format === key ? 'active' : ''}`}
              onClick={() => setFormat(key)}
              type="button"
              aria-pressed={format === key}
            >
              <strong>{FORMAT_INFO[key].label}</strong>
              <span>{FORMAT_NOTES[key]}</span>
            </button>
          ))}
        </div>

        {lossless ? (
          <div className="dialog-row">
            <span>Bit depth</span>
            <div className="segmented">
              {[16, 24].map((depth) => (
                <button
                  key={depth}
                  className={bitDepth === depth ? 'active' : ''}
                  onClick={() => setBitDepth(depth as 16 | 24)}
                  type="button"
                >
                  {depth}-bit
                </button>
              ))}
            </div>
          </div>
        ) : (
          <div className="dialog-row">
            <span>Bitrate</span>
            <div className="segmented">
              {[192, 256, 320].map((rate) => (
                <button
                  key={rate}
                  className={bitrate === rate ? 'active' : ''}
                  onClick={() => setBitrate(rate)}
                  type="button"
                >
                  {rate} kbps
                </button>
              ))}
            </div>
          </div>
        )}

        <p className="hint">
          The rendered mix is level-matched track by track, then normalised toward{' '}
          {settings.loudnessTarget} LUFS with a {settings.ceilingDb} dBFS look-ahead limiter, so the
          whole set stays at one loudness and never clips.
          {mix?.peakLimited &&
            ` This material is too dynamic to reach the target without squashing it, so it carries at ${mix.lufs.toFixed(1)} LUFS instead.`}
        </p>

        {error && <div className="dialog-error">{error}</div>}
        {busy && (
          <div className="dialog-progress">
            <span className="spinner" aria-hidden="true" />
            {message || 'Working…'}
          </div>
        )}
        {done && (
          <div className="dialog-success">
            <strong>{done.name}</strong>
            <span>
              {(done.size / (1024 * 1024)).toFixed(done.size > 100 * 1024 * 1024 ? 0 : 1)} MB downloaded
            </span>
          </div>
        )}

        <div className="dialog-actions">
          <button className="btn ghost" onClick={onClose} disabled={busy} type="button">
            Close
          </button>
          <button className="btn primary" onClick={() => void run()} disabled={busy || !mix} type="button">
            {busy ? 'Encoding…' : done ? 'Download again' : `Export ${FORMAT_INFO[format].label}`}
          </button>
        </div>
      </div>
    </div>
  );
}
