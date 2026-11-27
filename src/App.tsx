import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { analyzePcm } from './audio/analysis';
import { decodeAudioFile } from './audio/decode';
import { envelopeToPlot, formatClock, toAudioBuffer } from './audio/pcm';
import { masterMix } from './audio/loudness';
import { bytesToBlob } from './audio/encode';
import { renderMix } from './audio/render';
import { audioStore } from './lib/audioStore';
import { downloadBlob, downloadText, parseProject, serializeProject } from './lib/project';
import {
  colorForIndex,
  defaultSettings,
  TRACK_ACCEPT,
  uid,
  type MixSettings,
  type MixState,
  type RenderState,
  type TrackEntry,
} from './lib/types';
import { buildPlan, planSignature, type PlanTrack } from './mix/plan';
import { usePlayer } from './hooks/usePlayer';
import { MixControls } from './components/MixControls';
import { MixTimeline } from './components/MixTimeline';
import { TrackList } from './components/TrackList';
import { ExportDialog } from './components/ExportDialog';

const toPlanTrack = (track: TrackEntry): PlanTrack => {
  const analysis = track.analysis!;
  return {
    id: track.id,
    name: track.fileName,
    analysis: {
      bpm: analysis.bpm,
      beatDuration: analysis.beatDuration,
      firstDownbeat: analysis.firstDownbeat,
      duration: track.duration || analysis.beatDuration * 128,
      lufs: analysis.lufs,
      energy: analysis.energy,
      suggestedInBars: analysis.suggestedInBars,
      confidence: analysis.confidence,
    },
    inBars: track.inBars,
    transitionBars: track.transitionBars,
    bpmOverride: track.bpmOverride,
    gridShiftBeats: track.gridShiftBeats,
  };
};

export default function App() {
  const [tracks, setTracks] = useState<TrackEntry[]>([]);
  const [settings, setSettings] = useState<MixSettings>(defaultSettings);
  const [mix, setMix] = useState<MixState | null>(null);
  const [renderState, setRenderState] = useState<RenderState>({ status: 'idle' });
  const [notice, setNotice] = useState<string | null>(null);
  const [exportOpen, setExportOpen] = useState(false);
  const [dragging, setDragging] = useState(false);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const projectInputRef = useRef<HTMLInputElement>(null);
  const relinkInputRef = useRef<HTMLInputElement>(null);
  const mixRef = useRef<MixState | null>(null);
  mixRef.current = mix;

  const player = usePlayer(mix?.audioBuffer ?? null);

  const updateTrack = useCallback((id: string, patch: Partial<TrackEntry>) => {
    setTracks((prev) => prev.map((track) => (track.id === id ? { ...track, ...patch } : track)));
  }, []);

  const addFiles = useCallback(
    async (fileList: FileList | File[] | null) => {
      if (!fileList) return;
      const files = Array.from(fileList).filter((file) => file.size > 0);
      if (!files.length) return;
      setNotice(null);
      for (const file of files) {
        const id = uid();
        setTracks((prev) => [
          ...prev,
          {
            id,
            fileName: file.name,
            fileSize: file.size,
            format: 'other',
            duration: 0,
            sampleRate: 0,
            channels: 0,
            analysis: null,
            status: 'analyzing',
            error: null,
            progress: 0,
            inBars: null,
            transitionBars: null,
            bpmOverride: null,
            gridShiftBeats: 0,
            needsRelink: false,
          },
        ]);
        try {
          const decoded = await decodeAudioFile(file);
          audioStore.set(id, decoded.pcm);
          updateTrack(id, {
            format: decoded.format,
            duration: decoded.pcm.length / decoded.pcm.sampleRate,
            sampleRate: decoded.pcm.sampleRate,
            channels: decoded.pcm.channels.length,
            progress: 0.05,
          });
          const analysis = await analyzePcm(decoded.pcm, (fraction) => {
            updateTrack(id, { progress: 0.05 + fraction * 0.95 });
          });
          updateTrack(id, { analysis, status: 'ready', progress: 1 });
        } catch (error) {
          updateTrack(id, {
            status: 'error',
            error: error instanceof Error ? error.message : String(error),
            progress: 1,
          });
        }
      }
    },
    [updateTrack],
  );

  const relinkFiles = useCallback(
    async (fileList: FileList | null) => {
      if (!fileList) return;
      setNotice(null);
      const pending = tracks.filter((track) => track.needsRelink);
      for (const file of Array.from(fileList)) {
        try {
          const decoded = await decodeAudioFile(file);
          const duration = decoded.pcm.length / decoded.pcm.sampleRate;
          const target =
            pending.find(
              (track) =>
                track.needsRelink && track.fileName.toLowerCase() === file.name.toLowerCase(),
            ) ??
            pending.find(
              (track) => track.needsRelink && Math.abs(track.duration - duration) < 0.4,
            ) ??
            (pending.length === 1 ? pending.find((track) => track.needsRelink) : undefined);
          if (!target) {
            setNotice(`${file.name} does not match any track in this project.`);
            continue;
          }
          audioStore.set(target.id, decoded.pcm);
          updateTrack(target.id, {
            needsRelink: false,
            status: 'ready',
            duration,
            sampleRate: decoded.pcm.sampleRate,
            channels: decoded.pcm.channels.length,
            format: decoded.format,
            fileSize: file.size,
            progress: 1,
          });
          const index = pending.indexOf(target);
          if (index >= 0) pending.splice(index, 1);
        } catch (error) {
          setNotice(
            `Could not read ${file.name}: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
    },
    [tracks, updateTrack],
  );

  const readyTracks = tracks.filter(
    (track) => track.analysis && track.status !== 'error' && track.status !== 'analyzing',
  );

  const plan = useMemo(
    () =>
      buildPlan(readyTracks.map(toPlanTrack), {
        tempo: settings.tempo,
        targetLengthSec: settings.targetLengthSec,
        transitionBars: settings.transitionBars,
        style: settings.style,
      }),
    // readyTracks is derived from tracks, so tracks covers every analysis change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [tracks, settings.tempo, settings.targetLengthSec, settings.transitionBars, settings.style],
  );

  const planRef = useRef(plan);
  planRef.current = plan;

  const anyAnalyzing = tracks.some((track) => track.status === 'analyzing');
  const missingCount = tracks.filter(
    (track) => track.needsRelink || track.status === 'missing',
  ).length;
  const canRender =
    plan.items.length > 0 &&
    !anyAnalyzing &&
    plan.items.every((item) => audioStore.has(item.trackId));

  const signature = useMemo(
    () =>
      `${planSignature(plan)}|${settings.sampleRate}|${settings.loudnessTarget}|${settings.ceilingDb}`,
    [plan, settings.sampleRate, settings.loudnessTarget, settings.ceilingDb],
  );
  const signatureRef = useRef(signature);
  signatureRef.current = signature;

  useEffect(() => {
    if (!canRender) {
      setRenderState({ status: 'idle' });
      setMix((current) => (current ? null : current));
      return;
    }
    if (mixRef.current && mixRef.current.signature === signature) {
      setRenderState({ status: 'ready' });
      return;
    }
    let cancelled = false;
    setRenderState({ status: 'rendering', message: 'Planning the set…' });
    const timer = window.setTimeout(async () => {
      try {
        const raw = await renderMix(planRef.current, audioStore.snapshot(), {
          sampleRate: settings.sampleRate,
          onStatus: (message) => {
            if (!cancelled) setRenderState({ status: 'rendering', message });
          },
        });
        if (cancelled) return;
        setRenderState({
          status: 'rendering',
          message: `Mastering to ${settings.loudnessTarget} LUFS…`,
        });
        const mastered = masterMix(raw, settings.loudnessTarget, settings.ceilingDb);
        if (cancelled) return;
        const peaks = envelopeToPlot(mastered.pcm, 1800);
        const audioBuffer = toAudioBuffer(mastered.pcm);
        setMix({
          audioBuffer,
          lufs: mastered.lufs,
          peakDb: mastered.peakDb,
          gainDb: mastered.gainDb,
          peaks,
          signature: signatureRef.current,
          duration: audioBuffer.duration,
          targetLufs: settings.loudnessTarget,
          peakLimited: mastered.peakLimited,
        });
        setRenderState({ status: 'ready' });
      } catch (error) {
        if (!cancelled) {
          setRenderState({
            status: 'error',
            message: error instanceof Error ? error.message : String(error),
          });
        }
      }
    }, 500);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
    // The signature covers every input that changes the rendered audio.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canRender, signature, settings.sampleRate, settings.loudnessTarget, settings.ceilingDb]);

  const moveTrack = (from: number, to: number) => {
    if (to < 0 || to >= tracks.length || from === to) return;
    setTracks((prev) => {
      const next = [...prev];
      const [item] = next.splice(from, 1);
      next.splice(to, 0, item);
      return next;
    });
  };

  const removeTrack = (id: string) => {
    audioStore.remove(id);
    setTracks((prev) => prev.filter((track) => track.id !== id));
  };

  const clearAll = () => {
    audioStore.clear();
    setTracks([]);
    setMix(null);
    setNotice(null);
  };

  const handleProjectOpen = async (file: File | undefined) => {
    if (!file) return;
    try {
      const loaded = parseProject(await file.text());
      audioStore.clear();
      setTracks(
        loaded.tracks.map((track) =>
          audioStore.has(track.id) ? { ...track, status: 'ready', needsRelink: false } : track,
        ),
      );
      setSettings(loaded.settings);
      setMix(null);
      setNotice(`Opened project with ${loaded.tracks.length} tracks. Reconnect the audio to mix it.`);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : String(error));
    }
  };

  const handleSaveProject = () => {
    if (!tracks.length) return;
    const text = serializeProject(tracks, settings);
    downloadText(
      text,
      `mixsmith-project-${new Date().toISOString().slice(0, 10)}.djmix.json`,
    );
  };

  const colorMap = useMemo(
    () => new Map(tracks.map((track, index) => [track.id, colorForIndex(index)])),
    [tracks],
  );
  const names = useMemo(
    () => new Map(tracks.map((track) => [track.id, track.fileName])),
    [tracks],
  );

  const statusText =
    renderState.status === 'idle' && missingCount > 0
      ? 'Waiting for the audio files to be reconnected.'
      : renderState.status === 'idle' && tracks.length > 0
        ? 'Analysing — the mix appears in a moment.'
        : null;

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">
          <div className="brand-mark" aria-hidden="true">
            <span />
            <span />
            <span />
            <span />
          </div>
          <div className="brand-text">
            <h1>MIXSMITH</h1>
            <p>AI DJ set builder</p>
          </div>
        </div>
        <div className="topbar-actions">
          <button className="btn ghost" onClick={handleSaveProject} disabled={!tracks.length}>
            Save project
          </button>
          <button
            className="btn ghost"
            onClick={() => projectInputRef.current?.click()}
            type="button"
          >
            Open project
          </button>
          <button
            className="btn primary"
            onClick={() => setExportOpen(true)}
            disabled={!mix}
            type="button"
          >
            Export mix
          </button>
        </div>
        <input
          ref={projectInputRef}
          type="file"
          accept=".json,.djmix,application/json"
          hidden
          onChange={(event) => {
            void handleProjectOpen(event.target.files?.[0]);
            event.target.value = '';
          }}
        />
      </header>

      {notice && (
        <div className="notice" role="status">
          <span>{notice}</span>
          <button className="btn tiny ghost" onClick={() => setNotice(null)} type="button">
            Dismiss
          </button>
        </div>
      )}

      <main className="layout">
        <div className="column-main">
          <section
            className={`card tracks-card ${dragging ? 'is-dragging' : ''}`}
            onDragOver={(event) => {
              event.preventDefault();
              setDragging(true);
            }}
            onDragLeave={() => setDragging(false)}
            onDrop={(event) => {
              event.preventDefault();
              setDragging(false);
              if (missingCount > 0) void relinkFiles(event.dataTransfer.files);
              else void addFiles(event.dataTransfer.files);
            }}
          >
            <div className="card-head">
              <div>
                <h2>1 · Your tracks</h2>
                <p className="muted">
                  {tracks.length
                    ? `${tracks.length} track${tracks.length === 1 ? '' : 's'} · analysed for tempo, downbeats and phrases`
                    : 'MP3, WAV, AIFF or FLAC — everything stays in your browser.'}
                </p>
              </div>
              <div className="head-actions">
                {tracks.length > 0 && (
                  <button className="btn tiny ghost" onClick={clearAll} type="button">
                    Clear
                  </button>
                )}
                <button
                  className="btn small"
                  onClick={() => fileInputRef.current?.click()}
                  type="button"
                >
                  Add tracks
                </button>
              </div>
            </div>

            <input
              ref={fileInputRef}
              type="file"
              multiple
              accept={TRACK_ACCEPT}
              hidden
              onChange={(event) => {
                void addFiles(event.target.files);
                event.target.value = '';
              }}
            />

            {missingCount > 0 && (
              <div className="relink">
                <div>
                  <strong>Reconnect the audio</strong>
                  <p className="muted">
                    Project files store the mix and analysis, not the music. Add the matching files
                    to render this set again — {missingCount} of {tracks.length} still need
                    {missingCount === 1 ? 's' : ''} audio.
                  </p>
                </div>
                <button
                  className="btn small"
                  onClick={() => relinkInputRef.current?.click()}
                  type="button"
                >
                  Choose files
                </button>
                <input
                  ref={relinkInputRef}
                  type="file"
                  multiple
                  accept={TRACK_ACCEPT}
                  hidden
                  onChange={(event) => {
                    void relinkFiles(event.target.files);
                    event.target.value = '';
                  }}
                />
              </div>
            )}

            {tracks.length === 0 ? (
              <button
                className="dropzone"
                onClick={() => fileInputRef.current?.click()}
                type="button"
              >
                <div className="dropzone-icon" aria-hidden="true">
                  <span />
                  <span />
                  <span />
                  <span />
                  <span />
                  <span />
                  <span />
                </div>
                <strong>Drop your tracks here</strong>
                <span className="muted">or click to browse · MP3 · WAV · AIFF · FLAC</span>
                <span className="dropzone-hint">
                  MIXSMITH detects BPM, the first downbeat and phrase boundaries, levels each
                  track, then builds beat-matched blends on the grid.
                </span>
              </button>
            ) : (
              <TrackList
                tracks={tracks}
                plan={plan}
                colorMap={colorMap}
                onUpdate={updateTrack}
                onRemove={removeTrack}
                onMove={moveTrack}
                onAdd={() => fileInputRef.current?.click()}
              />
            )}
          </section>

          <section className="card timeline-card">
            <div className="card-head">
              <div>
                <h2>2 · The mix</h2>
                <p className="muted">
                  {plan.items.length
                    ? `${formatClock(plan.duration)} · ${plan.tempo.toFixed(1)} BPM · ${plan.items.length} tracks`
                    : 'Add tracks to build the timeline'}
                </p>
              </div>
              <div className="transport">
                <button
                  className="play-btn"
                  onClick={() => player.toggle()}
                  disabled={!mix}
                  aria-label={player.playing ? 'Pause' : 'Play'}
                  type="button"
                >
                  {player.playing ? (
                    <svg viewBox="0 0 24 24" aria-hidden="true">
                      <rect x="6" y="5" width="4" height="14" rx="1" />
                      <rect x="14" y="5" width="4" height="14" rx="1" />
                    </svg>
                  ) : (
                    <svg viewBox="0 0 24 24" aria-hidden="true">
                      <path d="M8 5.5v13l11-6.5z" />
                    </svg>
                  )}
                </button>
                <div className="timecode">
                  <span>{formatClock(player.position)}</span>
                  <span className="muted">/ {formatClock(mix?.duration ?? plan.duration)}</span>
                </div>
                <div className="volume">
                  <svg viewBox="0 0 24 24" aria-hidden="true">
                    <path d="M4 10v4h3l4 4V6L7 10H4zm11.5-2.5a5.5 5.5 0 010 9M17 4a9 9 0 010 16" />
                  </svg>
                  <input
                    type="range"
                    min={0}
                    max={1}
                    step={0.01}
                    value={player.volume}
                    onChange={(event) => player.setVolume(Number(event.target.value))}
                    aria-label="Preview volume"
                  />
                </div>
              </div>
            </div>

            <MixTimeline
              plan={plan}
              peaks={mix?.peaks ?? []}
              duration={mix?.duration ?? plan.duration}
              position={player.position}
              names={names}
              colorMap={colorMap}
              onSeek={(seconds) => player.seek(seconds)}
            />

            <div className="status-line">
              {renderState.status === 'rendering' && (
                <span className="status working">
                  <span className="spinner" aria-hidden="true" />
                  {renderState.message}
                </span>
              )}
              {renderState.status === 'error' && (
                <span className="status error">Render failed: {renderState.message}</span>
              )}
              {renderState.status === 'ready' && mix && (
                <span className="status ok">
                  Mastered · {mix.lufs.toFixed(1)} LUFS · peak {mix.peakDb.toFixed(1)} dBFS ·{' '}
                  {formatClock(mix.duration)}
                </span>
              )}
              {statusText && <span className="status">{statusText}</span>}
              <span className="muted small-text">
                {plan.totalBars} bars · phrase-aligned
              </span>
            </div>
          </section>
        </div>

        <aside className="column-side">
          <MixControls
            settings={settings}
            plan={plan}
            mix={mix}
            canRender={canRender}
            onChange={(patch) => setSettings((prev) => ({ ...prev, ...patch }))}
            onExport={() => setExportOpen(true)}
            onSave={handleSaveProject}
            onAddTracks={() => fileInputRef.current?.click()}
          />
        </aside>
      </main>

      <footer className="footer">
        <span>
          Decoding, beat detection, mixing and mastering all run locally in your browser. Nothing is
          uploaded.
        </span>
        <span className="muted">WAV · AIFF · FLAC · MP3 · project files</span>
      </footer>

      <ExportDialog
        open={exportOpen}
        onClose={() => setExportOpen(false)}
        mix={mix}
        plan={plan}
        settings={settings}
        tracks={tracks}
        onDownload={(bytes, mime, fileName) => downloadBlob(bytesToBlob(bytes, mime), fileName)}
      />
    </div>
  );
}
