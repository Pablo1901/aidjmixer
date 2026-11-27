import type { TrackAnalysis } from '../audio/analysis';
import type { SourceFormat } from '../audio/decode';
import type { TransitionStyle } from '../mix/plan';

export type TrackStatus = 'analyzing' | 'ready' | 'error' | 'missing';

export interface TrackEntry {
  id: string;
  fileName: string;
  fileSize: number;
  format: SourceFormat;
  duration: number;
  sampleRate: number;
  channels: number;
  analysis: TrackAnalysis | null;
  status: TrackStatus;
  error: string | null;
  progress: number;
  /** Bars of intro to skip before mixing in. null = use the suggestion. */
  inBars: number | null;
  /** Bars of transition after this track. null = use the default. */
  transitionBars: number | null;
  bpmOverride: number | null;
  gridShiftBeats: number;
  /** True when this entry came from a project file and has no audio yet. */
  needsRelink: boolean;
}

export interface MixSettings {
  targetLengthSec: number | null;
  tempo: number | null;
  transitionBars: number;
  style: TransitionStyle | 'auto';
  sampleRate: 44100 | 48000;
  loudnessTarget: number;
  ceilingDb: number;
}

export const defaultSettings: MixSettings = {
  targetLengthSec: null,
  tempo: null,
  transitionBars: 8,
  style: 'auto',
  sampleRate: 44100,
  loudnessTarget: -14,
  ceilingDb: -1,
};

export interface MixState {
  audioBuffer: AudioBuffer;
  lufs: number;
  peakDb: number;
  gainDb: number;
  peaks: number[];
  signature: string;
  duration: number;
  targetLufs: number;
  /** The peak ceiling stopped the mix reaching its loudness target. */
  peakLimited: boolean;
}

export type RenderState =
  | { status: 'idle' }
  | { status: 'rendering'; message: string }
  | { status: 'ready' }
  | { status: 'error'; message: string };

export const TRACK_COLORS = [
  '#c8ff4d',
  '#5ee8ff',
  '#ff8a5c',
  '#c58bff',
  '#ffd166',
  '#4ade80',
  '#ff6b9d',
  '#8bd3ff',
];

export const colorForIndex = (index: number) => TRACK_COLORS[index % TRACK_COLORS.length];

export const uid = () =>
  `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 9)}`;

export const TRACK_ACCEPT =
  '.mp3,.wav,.wave,.aif,.aiff,.aifc,.flac,audio/mpeg,audio/wav,audio/aiff,audio/flac,audio/x-wav';

export function describeFormat(format: SourceFormat): string {
  switch (format) {
    case 'aiff':
      return 'AIFF';
    case 'flac':
      return 'FLAC';
    case 'mp3':
      return 'MP3';
    case 'wav':
      return 'WAV';
    default:
      return 'AUDIO';
  }
}
