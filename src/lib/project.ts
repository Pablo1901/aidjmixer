import type { TrackAnalysis } from '../audio/analysis';
import { defaultSettings, type MixSettings, type TrackEntry } from './types';

const MAGIC = 'mixsmith-dj-set';
const VERSION = 1;

interface StoredTrack {
  id: string;
  fileName: string;
  fileSize: number;
  format: string;
  duration: number;
  sampleRate: number;
  channels: number;
  analysis: TrackAnalysis;
  inBars: number | null;
  transitionBars: number | null;
  bpmOverride: number | null;
  gridShiftBeats: number;
}

interface StoredProject {
  magic: string;
  version: number;
  app: string;
  savedAt: string;
  settings: MixSettings;
  tracks: StoredTrack[];
}

/** Peaks are only used for drawing, so the project file keeps a compact copy. */
function compactPeaks(peaks: number[]): number[] {
  if (peaks.length <= 1200) return peaks.map((v) => Math.round(v * 1000) / 1000);
  const out: number[] = [];
  const bucket = peaks.length / 1200;
  for (let i = 0; i < 1200; i++) {
    const from = Math.floor(i * bucket);
    const to = Math.max(from + 1, Math.floor((i + 1) * bucket));
    let max = 0;
    for (let k = from; k < to && k < peaks.length; k++) if (peaks[k] > max) max = peaks[k];
    out.push(Math.round(max * 1000) / 1000);
  }
  return out;
}

export function serializeProject(tracks: TrackEntry[], settings: MixSettings): string {
  const project: StoredProject = {
    magic: MAGIC,
    version: VERSION,
    app: 'MIXSMITH',
    savedAt: new Date().toISOString(),
    settings,
    tracks: tracks
      .filter((t) => t.analysis)
      .map((t) => ({
        id: t.id,
        fileName: t.fileName,
        fileSize: t.fileSize,
        format: t.format,
        duration: t.duration,
        sampleRate: t.sampleRate,
        channels: t.channels,
        analysis: { ...t.analysis!, peaks: compactPeaks(t.analysis!.peaks) },
        inBars: t.inBars,
        transitionBars: t.transitionBars,
        bpmOverride: t.bpmOverride,
        gridShiftBeats: t.gridShiftBeats,
      })),
  };
  return JSON.stringify(project, null, 2);
}

const isFiniteNumber = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

export interface LoadedProject {
  settings: MixSettings;
  tracks: TrackEntry[];
}

/**
 * Project files reference the audio by name and duration. Opening one restores
 * the mix exactly and asks for the audio files back (they are never uploaded or
 * embedded), which keeps project files small and shareable.
 */
export function parseProject(text: string): LoadedProject {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error('That file is not a MIXSMITH project (invalid JSON).');
  }
  if (!raw || typeof raw !== 'object') throw new Error('That file is not a MIXSMITH project.');
  const data = raw as Partial<StoredProject>;
  if (data.magic !== MAGIC) throw new Error('That file is not a MIXSMITH project.');
  if (!Array.isArray(data.tracks)) throw new Error('Project is missing its track list.');

  const settings: MixSettings = {
    ...defaultSettings,
    ...(data.settings ?? {}),
    targetLengthSec:
      data.settings && isFiniteNumber(data.settings.targetLengthSec) ? data.settings.targetLengthSec : null,
    tempo: data.settings && isFiniteNumber(data.settings.tempo) ? data.settings.tempo : null,
    sampleRate: data.settings?.sampleRate === 48000 ? 48000 : 44100,
    transitionBars: isFiniteNumber(data.settings?.transitionBars) ? data.settings.transitionBars : 8,
    loudnessTarget: isFiniteNumber(data.settings?.loudnessTarget) ? data.settings.loudnessTarget : -14,
    ceilingDb: isFiniteNumber(data.settings?.ceilingDb) ? data.settings.ceilingDb : -1,
    style: data.settings?.style === 'smooth' || data.settings?.style === 'filter' || data.settings?.style === 'cut'
      ? data.settings.style
      : 'auto',
  };

  const tracks: TrackEntry[] = data.tracks.map((track) => {
    const analysis = track.analysis;
    if (!analysis || !isFiniteNumber(analysis.bpm) || !isFiniteNumber(analysis.firstDownbeat)) {
      throw new Error('Project contains a track without valid analysis data.');
    }
    return {
      id: track.id || `${Date.now()}-${Math.random()}`,
      fileName: track.fileName ?? 'Unknown track',
      fileSize: isFiniteNumber(track.fileSize) ? track.fileSize : 0,
      format: (track.format as TrackEntry['format']) ?? 'other',
      duration: isFiniteNumber(track.duration) ? track.duration : 0,
      sampleRate: isFiniteNumber(track.sampleRate) ? track.sampleRate : 44100,
      channels: isFiniteNumber(track.channels) ? track.channels : 2,
      analysis: {
        ...analysis,
        peaks: Array.isArray(analysis.peaks) ? analysis.peaks : [],
        beatsPerBar: 4,
        detection: analysis.detection ?? 'beat-tracked',
        confidence: isFiniteNumber(analysis.confidence) ? analysis.confidence : 0.5,
        energy: isFiniteNumber(analysis.energy) ? analysis.energy : 0.5,
        lufs: isFiniteNumber(analysis.lufs) ? analysis.lufs : -14,
        peakDb: isFiniteNumber(analysis.peakDb) ? analysis.peakDb : -1,
        suggestedInBars: isFiniteNumber(analysis.suggestedInBars) ? analysis.suggestedInBars : 8,
        beatDuration: isFiniteNumber(analysis.beatDuration) ? analysis.beatDuration : 60 / analysis.bpm,
        firstBeat: isFiniteNumber(analysis.firstBeat) ? analysis.firstBeat : analysis.firstDownbeat,
      },
      status: 'missing',
      error: null,
      progress: 0,
      inBars: isFiniteNumber(track.inBars) ? track.inBars : null,
      transitionBars: isFiniteNumber(track.transitionBars) ? track.transitionBars : null,
      bpmOverride: isFiniteNumber(track.bpmOverride) ? track.bpmOverride : null,
      gridShiftBeats: isFiniteNumber(track.gridShiftBeats) ? track.gridShiftBeats : 0,
      needsRelink: true,
    };
  });

  return { settings, tracks };
}

export function downloadBlob(blob: Blob, fileName: string) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = fileName;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

export function downloadText(text: string, fileName: string, mime = 'application/json') {
  downloadBlob(new Blob([text], { type: mime }), fileName);
}
