import { useEffect, useRef, useState } from 'react';
import { formatClock } from '../audio/pcm';
import { colorForIndex, describeFormat, type TrackEntry } from '../lib/types';
import type { MixPlan } from '../mix/plan';
import { NumberInput } from './controls';

function Sparkline({ peaks, color }: { peaks: number[]; color: string }) {
  const ref = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const width = 128;
    const height = 26;
    canvas.width = width * dpr;
    canvas.height = height * dpr;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);
    if (!peaks.length) return;
    const bars = 64;
    ctx.fillStyle = color;
    for (let i = 0; i < bars; i++) {
      const value = peaks[Math.min(peaks.length - 1, Math.floor((i / bars) * peaks.length))] ?? 0;
      const amp = Math.max(0.6, value * (height / 2 - 1));
      const barWidth = width / bars;
      ctx.globalAlpha = 0.85;
      ctx.fillRect(i * barWidth, height / 2 - amp, Math.max(1, barWidth - 0.8), amp * 2);
    }
    ctx.globalAlpha = 1;
  }, [peaks, color]);

  return <canvas ref={ref} className="sparkline" style={{ width: 128, height: 26 }} />;
}

const baseName = (fileName: string) => fileName.replace(/\.[^.]+$/, '');

interface TrackListProps {
  tracks: TrackEntry[];
  plan: MixPlan;
  colorMap: Map<string, string>;
  onUpdate: (id: string, patch: Partial<TrackEntry>) => void;
  onRemove: (id: string) => void;
  onMove: (from: number, to: number) => void;
  onAdd: () => void;
}

export function TrackList({ tracks, plan, colorMap, onUpdate, onRemove, onMove, onAdd }: TrackListProps) {
  const [dragIndex, setDragIndex] = useState<number | null>(null);
  const [overIndex, setOverIndex] = useState<number | null>(null);
  const [expandedId, setExpandedId] = useState<string | null>(null);

  const planByTrack = new Map(plan.items.map((item) => [item.trackId, item]));

  return (
    <div className="track-list">
      <div className="track-list-head">
        <span className="col-handle" />
        <span className="col-index">#</span>
        <span>Track</span>
        <span className="col-wave">Shape</span>
        <span className="col-bpm">BPM</span>
        <span className="col-mix">In the mix</span>
        <span className="col-actions" />
      </div>

      {tracks.map((track, index) => {
        const analysis = track.analysis;
        const item = planByTrack.get(track.id);
        const color = colorMap.get(track.id) ?? colorForIndex(index);
        const expanded = expandedId === track.id;
        const isDragging = dragIndex === index;
        const isOver = overIndex === index && dragIndex !== null && dragIndex !== index;

        return (
          <div
            key={track.id}
            className={`track-item ${isDragging ? 'dragging' : ''} ${isOver ? 'drop-target' : ''}`}
            draggable
            onDragStart={(event) => {
              setDragIndex(index);
              event.dataTransfer.effectAllowed = 'move';
              event.dataTransfer.setData('text/plain', track.id);
            }}
            onDragEnd={() => {
              setDragIndex(null);
              setOverIndex(null);
            }}
            onDragOver={(event) => {
              event.preventDefault();
              event.stopPropagation();
              setOverIndex(index);
            }}
            onDrop={(event) => {
              event.preventDefault();
              event.stopPropagation();
              if (dragIndex !== null) onMove(dragIndex, index);
              setDragIndex(null);
              setOverIndex(null);
            }}
          >
            <div className="track-row">
              <span className="col-handle" aria-hidden="true">
                <span className="grip" />
                <span className="grip" />
                <span className="grip" />
              </span>
              <span className="col-index" style={{ color }}>
                {String(index + 1).padStart(2, '0')}
              </span>

              <div className="track-main">
                <div className="track-title" title={track.fileName}>
                  {baseName(track.fileName)}
                  {track.bpmOverride !== null && analysis && Math.abs(track.bpmOverride - analysis.bpm) > 0.05 && (
                    <span className="tag">BPM set</span>
                  )}
                </div>
                <div className="track-meta">
                  {track.status === 'error' ? (
                    <span className="error-text">{track.error ?? 'Could not decode this file'}</span>
                  ) : track.status === 'missing' ? (
                    <span className="warn-text">Audio not reconnected</span>
                  ) : !analysis ? (
                    <span>Analysing…</span>
                  ) : (
                    <>
                      <span>{describeFormat(track.format)}</span>
                      <span className="dot">·</span>
                      <span>{formatClock(track.duration)}</span>
                      <span className="dot">·</span>
                      <span>{analysis.lufs.toFixed(1)} LUFS</span>
                      <span className="dot">·</span>
                      <span>
                        {Math.round(analysis.confidence * 100)}% grid
                      </span>
                      {item && !item.tempoMatched && (
                        <>
                          <span className="dot">·</span>
                          <span className="warn-text">no beatmatch</span>
                        </>
                      )}
                    </>
                  )}
                </div>
                {track.status === 'analyzing' && (
                  <div className="mini-progress">
                    <span style={{ width: `${Math.round(Math.max(4, track.progress * 100))}%` }} />
                  </div>
                )}
              </div>

              <div className="col-wave">
                <Sparkline peaks={analysis?.peaks ?? []} color={color} />
              </div>

              <div className="col-bpm track-cell">
                {analysis ? (
                  <>
                    <NumberInput
                      value={track.bpmOverride ?? analysis.bpm}
                      onChange={(value) => onUpdate(track.id, { bpmOverride: value })}
                      min={40}
                      max={240}
                      step={0.1}
                      label={`BPM for ${track.fileName}`}
                    />
                    <span className="unit">BPM</span>
                  </>
                ) : (
                  <span className="muted">—</span>
                )}
              </div>

              <div className="col-mix track-cell">
                {item ? (
                  <>
                    <span className="strong">{item.playBars} bars</span>
                    <span className="muted small-text">
                      {item.index < plan.items.length - 1
                        ? `${item.transitionBarsOut} bar blend`
                        : 'fade out'}
                    </span>
                  </>
                ) : (
                  <span className="muted">—</span>
                )}
              </div>

              <div className="col-actions track-actions">
                <button
                  className="icon-btn"
                  onClick={() => onMove(index, index - 1)}
                  disabled={index === 0}
                  aria-label="Move track earlier"
                  type="button"
                >
                  ↑
                </button>
                <button
                  className="icon-btn"
                  onClick={() => onMove(index, index + 1)}
                  disabled={index === tracks.length - 1}
                  aria-label="Move track later"
                  type="button"
                >
                  ↓
                </button>
                <button
                  className={`icon-btn ${expanded ? 'active' : ''}`}
                  onClick={() => setExpandedId(expanded ? null : track.id)}
                  aria-label="Track mix settings"
                  aria-expanded={expanded}
                  type="button"
                >
                  ⋯
                </button>
                <button
                  className="icon-btn danger"
                  onClick={() => onRemove(track.id)}
                  aria-label="Remove track"
                  type="button"
                >
                  ✕
                </button>
              </div>
            </div>

            {expanded && (
              <div className="track-detail">
                <label className="field">
                  <span>Mix in (bars)</span>
                  <NumberInput
                    value={track.inBars}
                    onChange={(value) => onUpdate(track.id, { inBars: value })}
                    min={0}
                    max={64}
                    placeholder={String(analysis?.suggestedInBars ?? 8)}
                    label="Bars of intro to skip"
                  />
                </label>
                <label className="field">
                  <span>Blend out (bars)</span>
                  <NumberInput
                    value={track.transitionBars}
                    onChange={(value) => onUpdate(track.id, { transitionBars: value })}
                    min={2}
                    max={64}
                    placeholder="8"
                    label="Transition length in bars"
                  />
                </label>
                <label className="field">
                  <span>Downbeat shift</span>
                  <NumberInput
                    value={track.gridShiftBeats}
                    onChange={(value) => onUpdate(track.id, { gridShiftBeats: value ?? 0 })}
                    min={-4}
                    max={4}
                    label="Shift the bar grid in beats"
                  />
                </label>
                <div className="detail-stats">
                  <div>
                    <span>Detected</span>
                    <strong>{analysis ? `${analysis.bpm.toFixed(2)} BPM` : '—'}</strong>
                  </div>
                  <div>
                    <span>First downbeat</span>
                    <strong>{analysis ? `${analysis.firstDownbeat.toFixed(2)}s` : '—'}</strong>
                  </div>
                  <div>
                    <span>Mix in point</span>
                    <strong>{item ? formatClock(item.sourceIn) : '—'}</strong>
                  </div>
                  <div>
                    <span>Tempo match</span>
                    <strong>
                      {item
                        ? Math.abs(item.rate - 1) < 0.001
                          ? 'locked'
                          : `${item.rate < 1 ? 'slower' : 'faster'} · ${(item.bpm * item.rate).toFixed(1)} BPM`
                        : '—'}
                    </strong>
                  </div>
                </div>
                <div className="detail-actions">
                  <button
                    className="btn tiny ghost"
                    type="button"
                    onClick={() =>
                      onUpdate(track.id, {
                        inBars: null,
                        transitionBars: null,
                        bpmOverride: null,
                        gridShiftBeats: 0,
                      })
                    }
                  >
                    Reset to auto
                  </button>
                  <button className="btn tiny ghost" type="button" onClick={onAdd}>
                    Add more tracks
                  </button>
                </div>
              </div>
            )}
          </div>
        );
      })}

      <div className="track-list-foot">
        <span className="muted small-text">
          Drag rows (or use ↑ ↓) to reorder. Every blend starts on a downbeat and ends on a
          phrase boundary.
        </span>
        <button className="btn tiny" type="button" onClick={onAdd}>
          + Add tracks
        </button>
      </div>
    </div>
  );
}
