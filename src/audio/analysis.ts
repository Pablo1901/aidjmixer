import { FFT } from './fft';
import { integratedLoudness } from './loudness';
import { ampToDb, monoMix, peakEnvelope, rmsOfRange, type Pcm } from './pcm';

export const BEATS_PER_BAR = 4;

export interface TrackAnalysis {
  /** Detected tempo, in BPM, of the source audio. */
  bpm: number;
  /** Seconds per beat in the source audio. */
  beatDuration: number;
  /** Time of a beat close to the start of the track. */
  firstBeat: number;
  /** Time of the first detected bar (downbeat). */
  firstDownbeat: number;
  beatsPerBar: number;
  /** 0..1 confidence in the tempo/beat grid. */
  confidence: number;
  /** 'beat-tracked' when a beat grid was found, 'estimated' for sparse material. */
  detection: 'beat-tracked' | 'estimated';
  lufs: number;
  peakDb: number;
  /** 0..1 relative energy used to pick transition styles. */
  energy: number;
  /** Suggested number of bars to skip before mixing in. */
  suggestedInBars: number;
  /** Waveform peaks for drawing, ~50 per second. */
  peaks: number[];
}

const yieldToUi = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/** Downmix + decimate to roughly 11 kHz for fast onset analysis. */
function analysisSignal(pcm: Pcm): { data: Float32Array; sampleRate: number } {
  const mono = monoMix(pcm);
  const factor = Math.max(1, Math.round(pcm.sampleRate / 11025));
  if (factor === 1) return { data: mono, sampleRate: pcm.sampleRate };
  const length = Math.floor(mono.length / factor);
  const out = new Float32Array(length);
  for (let i = 0; i < length; i++) {
    let sum = 0;
    const start = i * factor;
    for (let k = 0; k < factor; k++) sum += mono[start + k];
    out[i] = sum / factor;
  }
  return { data: out, sampleRate: pcm.sampleRate / factor };
}

interface OnsetEnvelope {
  full: Float32Array;
  low: Float32Array;
  /** Low-band energy per frame (not flux): which beats carry the fullest kick. */
  lowEnergy: Float32Array;
  fps: number;
  frameSize: number;
  hop: number;
}

async function onsetEnvelope(
  pcm: Pcm,
  onProgress?: (fraction: number) => void,
): Promise<OnsetEnvelope> {
  const { data, sampleRate } = analysisSignal(pcm);
  const frameSize = 512;
  const hop = 128;
  const fft = new FFT(frameSize);
  const window = new Float32Array(frameSize);
  for (let i = 0; i < frameSize; i++) window[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / frameSize);

  const frames = Math.max(1, Math.floor((data.length - frameSize) / hop) + 1);
  const bins = frameSize / 2;
  const binHz = sampleRate / frameSize;
  const lowBins = Math.max(2, Math.min(bins - 1, Math.round(260 / binHz)));

  const full = new Float32Array(frames);
  const low = new Float32Array(frames);
  const lowEnergy = new Float32Array(frames);
  const prev = new Float32Array(bins);
  const re = new Float32Array(frameSize);
  const im = new Float32Array(frameSize);
  const logMag = new Float32Array(bins);

  for (let f = 0; f < frames; f++) {
    const start = f * hop;
    for (let i = 0; i < frameSize; i++) {
      re[i] = (data[start + i] ?? 0) * window[i];
      im[i] = 0;
    }
    fft.forward(re, im);
    let flux = 0;
    let lowFlux = 0;
    for (let b = 1; b < bins; b++) {
      const mag = Math.sqrt(re[b] * re[b] + im[b] * im[b]);
      // Log compression keeps quiet details visible while taming transients.
      const lm = Math.log1p(mag * 220);
      logMag[b] = lm;
      const diff = lm - prev[b];
      if (diff > 0) {
        flux += diff;
        if (b <= lowBins) lowFlux += diff;
      }
      prev[b] = lm;
    }
    full[f] = flux;
    low[f] = lowFlux;
    for (let b = 1; b <= lowBins; b++) lowEnergy[f] += re[b] * re[b] + im[b] * im[b];
    if (f % 400 === 0) {
      onProgress?.((f / frames) * 0.7);
      await yieldToUi();
    }
  }

  // Remove the slowly varying part of the envelope, rectify, normalise.
  const smooth = (input: Float32Array, radius: number): Float32Array => {
    const out = new Float32Array(input.length);
    for (let i = 0; i < input.length; i++) {
      let sum = 0;
      let count = 0;
      for (let j = Math.max(0, i - radius); j <= Math.min(input.length - 1, i + radius); j++) {
        sum += input[j];
        count++;
      }
      out[i] = sum / count;
    }
    return out;
  };

  const fullMean = smooth(full, 16);
  const fullNorm = new Float32Array(frames);
  let maxFull = 0;
  for (let i = 0; i < frames; i++) {
    const v = Math.max(0, full[i] - fullMean[i]);
    fullNorm[i] = v;
    if (v > maxFull) maxFull = v;
  }
  const lowMean = smooth(low, 16);
  const lowNorm = new Float32Array(frames);
  let maxLow = 0;
  for (let i = 0; i < frames; i++) {
    const v = Math.max(0, low[i] - lowMean[i]);
    lowNorm[i] = v;
    if (v > maxLow) maxLow = v;
  }
  if (maxFull > 0) for (let i = 0; i < frames; i++) fullNorm[i] /= maxFull;
  if (maxLow > 0) for (let i = 0; i < frames; i++) lowNorm[i] /= maxLow;
  let maxEnergy = 0;
  for (let i = 0; i < frames; i++) maxEnergy = Math.max(maxEnergy, lowEnergy[i]);
  if (maxEnergy > 0) for (let i = 0; i < frames; i++) lowEnergy[i] /= maxEnergy;

  return { full: fullNorm, low: lowNorm, lowEnergy, fps: sampleRate / hop, frameSize, hop };
}

interface TempoEstimate {
  bpm: number;
  confidence: number;
}

function estimateTempo(env: Float32Array, fps: number): TempoEstimate {
  const minLag = Math.max(2, Math.floor((60 / 200) * fps));
  const maxLag = Math.min(env.length - 2, Math.ceil((60 / 55) * fps));
  if (maxLag <= minLag) return { bpm: 120, confidence: 0 };

  let mean = 0;
  for (let i = 0; i < env.length; i++) mean += env[i];
  mean /= env.length;
  const centered = new Float32Array(env.length);
  let energy = 0;
  for (let i = 0; i < env.length; i++) {
    centered[i] = env[i] - mean;
    energy += centered[i] * centered[i];
  }
  if (energy <= 0) return { bpm: 120, confidence: 0 };

  let bestLag = minLag;
  let bestScore = -Infinity;
  const scores: number[] = [];
  for (let lag = minLag; lag <= maxLag; lag++) {
    let sum = 0;
    for (let i = 0; i + lag < centered.length; i++) sum += centered[i] * centered[i + lag];
    const bpm = (60 * fps) / lag;
    // Prefer tempos near 120 BPM (log-normal prior, as in typical beat trackers).
    const prior = Math.exp(-0.5 * Math.pow(Math.log2(bpm / 120) / 0.9, 2));
    const score = (sum / energy) * prior;
    scores.push(score);
    if (score > bestScore) {
      bestScore = score;
      bestLag = lag;
    }
  }

  // Parabolic interpolation around the winning lag for a fractional period.
  let lag = bestLag;
  const index = bestLag - minLag;
  if (index > 0 && index < scores.length - 1) {
    const a = scores[index - 1];
    const b = scores[index];
    const c = scores[index + 1];
    const denom = a - 2 * b + c;
    if (Math.abs(denom) > 1e-9) {
      const shift = (0.5 * (a - c)) / denom;
      if (Math.abs(shift) < 1) lag = bestLag + shift;
    }
  }

  let bpm = (60 * fps) / lag;
  while (bpm < 70) bpm *= 2;
  while (bpm > 190) bpm /= 2;

  // Confidence from how dominant the peak is among its harmonic neighbours.
  const sorted = [...scores].sort((a, b) => b - a);
  const top = sorted[0] ?? 0;
  const second = sorted[1] ?? 0;
  const dominance = top > 0 ? Math.max(0, 1 - second / top) : 0;
  const magnitude = Math.max(0, Math.min(1, top / 0.35));
  return { bpm, confidence: Math.max(0, Math.min(1, 0.35 + dominance * 0.4 + magnitude * 0.25)) };
}

interface BeatGrid {
  beats: number[]; // frame indices
  bpm: number;
  phase: number;
  /** Regression intercept: predicted frame of beat index 0. */
  intercept: number;
}

function trackBeats(env: Float32Array, fps: number, tempo: TempoEstimate): BeatGrid {
  const period = (60 / tempo.bpm) * fps;
  const score = new Float32Array(env.length);
  const back = new Int32Array(env.length).fill(-1);
  const tightness = 60;
  const minLag = Math.max(2, Math.round(period * 0.72));
  const maxLag = Math.max(minLag + 1, Math.round(period * 1.4));

  for (let t = 0; t < env.length; t++) {
    let best = -Infinity;
    let bestLag = -1;
    for (let lag = minLag; lag <= maxLag; lag++) {
      const prev = t - lag;
      if (prev < 0) break;
      const penalty = tightness * Math.pow(Math.log(lag / period), 2);
      const candidate = score[prev] - penalty;
      if (candidate > best) {
        best = candidate;
        bestLag = lag;
      }
    }
    if (bestLag >= 0) {
      score[t] = env[t] + best;
      back[t] = bestLag;
    } else {
      score[t] = env[t];
    }
  }

  // Start the traceback from the strongest score near the end of the track so
  // the grid covers the whole track rather than stopping early.
  const searchFrom = Math.max(0, Math.floor(env.length * 0.75));
  let end = searchFrom;
  for (let t = searchFrom; t < env.length; t++) if (score[t] > score[end]) end = t;
  const beats: number[] = [];
  let cursor = end;
  while (cursor >= 0) {
    beats.push(cursor);
    const lag = back[cursor];
    if (lag <= 0) break;
    cursor -= lag;
  }
  beats.reverse();
  if (beats.length < 2) {
    // Fallback: a uniform grid at the estimated tempo.
    const fallback: number[] = [];
    for (let t = 0; t < env.length; t += Math.max(1, Math.round(period))) fallback.push(t);
    return { beats: fallback, bpm: tempo.bpm, phase: 0, intercept: 0 };
  }

  // Least-squares fit of beat time against beat number. Fitting every beat (not
  // a single interval) averages out frame quantisation and gives a tempo that is
  // accurate enough to stay locked through long blends.
  const count = beats.length;
  let sumX = 0;
  let sumY = 0;
  let sumXX = 0;
  let sumXY = 0;
  for (let i = 0; i < count; i++) {
    sumX += i;
    sumY += beats[i];
    sumXX += i * i;
    sumXY += i * beats[i];
  }
  const denominator = count * sumXX - sumX * sumX;
  let slope = denominator !== 0 ? (count * sumXY - sumX * sumY) / denominator : period;
  if (!Number.isFinite(slope) || slope <= 0) slope = period;
  const intercept = (sumY - slope * sumX) / count;
  const bpm = (60 * fps) / slope;
  if (!Number.isFinite(bpm) || bpm < 40 || bpm > 240) {
    return { beats, bpm: tempo.bpm, phase: 0, intercept };
  }
  return { beats, bpm, phase: 0, intercept };
}

/**
 * Mean onset strength at the beats of a grid, sampled with linear
 * interpolation so the grid can sit between analysis frames. This is the only
 * thing that decides *where* the beats are: the DP tracker above finds the
 * tempo, but it happily locks on to offbeat hats or snares because their
 * spectral flux is as strong as a kick's. A comb over the kick-weighted
 * envelope puts the grid back on the drums.
 */
function gridScore(env: Float32Array, period: number, offset: number): number {
  let sum = 0;
  let count = 0;
  for (let at = offset; at < env.length - 1; at += period) {
    const i = at | 0;
    const frac = at - i;
    sum += env[i] * (1 - frac) + env[i + 1] * frac;
    count++;
  }
  return count >= 4 ? sum / count : 0;
}

interface RefinedGrid {
  bpm: number;
  /** Beats per analysis frame. */
  periodFrames: number;
  /** Time of the first beat at or after 0, in frames. */
  phaseFrames: number;
  /** Score relative to the envelope mean: how clearly the grid hits onsets. */
  contrast: number;
}

/**
 * Refines the tempo/phase pair from the tracker by scanning a comb against the
 * onset envelope. The DP estimate is usually within 0.05 BPM, but its phase is
 * only as good as the beats it happened to chain together, and a phase error of
 * 10 ms is a flam between two tracks; the comb finds the offset that actually
 * hits the drums, at sub-frame precision.
 */
function refineGrid(env: Float32Array, fps: number, bpmGuess: number): RefinedGrid {
  const periodGuess = (60 / bpmGuess) * fps;
  let mean = 0;
  for (let i = 0; i < env.length; i++) mean += env[i];
  mean = Math.max(mean / Math.max(1, env.length), 1e-9);

  let bestPeriod = periodGuess;
  let bestOffset = 0;
  let bestScore = -Infinity;
  // The DP tempo can be off by a few tenths of a BPM on a long track; search
  // ±0.5 % and let the comb pick the period whose beats stay on the drums from
  // the first bar to the last.
  for (let step = -6; step <= 6; step++) {
    const period = periodGuess * (1 + step * 0.0008);
    for (let offset = 0; offset < period; offset += 0.5) {
      const score = gridScore(env, period, offset);
      if (score > bestScore) {
        bestScore = score;
        bestPeriod = period;
        bestOffset = offset;
      }
    }
  }

  // Sub-frame refinement of the phase: 0.02 frames is ~0.2 ms at 11 kHz.
  let refined = bestOffset;
  let refinedScore = -Infinity;
  for (let d = -0.75; d <= 0.7501; d += 0.02) {
    const score = gridScore(env, bestPeriod, bestOffset + d);
    if (score > refinedScore) {
      refinedScore = score;
      refined = bestOffset + d;
    }
  }
  const wrap = (v: number, m: number) => ((v % m) + m) % m;
  return {
    bpm: (60 * fps) / bestPeriod,
    periodFrames: bestPeriod,
    phaseFrames: wrap(refined, bestPeriod),
    contrast: refinedScore / mean,
  };
}

/**
 * Picks which of the four beats in a bar is the downbeat. It scores the low-band
 * *energy* at each candidate, not onset flux: every beat has an attack, but the
 * downbeat is the one with the fullest kick, and flux cannot tell those apart.
 * Getting this wrong is subtle and bad — every beat still lines up, but the two
 * tracks' phrases are a beat apart.
 */
function findDownbeat(
  lowEnergy: Float32Array,
  periodFrames: number,
  phaseFrames: number,
): number {
  let bestPhase = 0;
  let bestScore = -Infinity;
  for (let phase = 0; phase < 4; phase++) {
    const score = gridScore(lowEnergy, periodFrames * 4, phaseFrames + phase * periodFrames);
    if (score > bestScore) {
      bestScore = score;
      bestPhase = phase;
    }
  }
  return bestPhase;
}

/** Suggests where to mix in: the first 8-bar window that is close to full level. */
function suggestInBars(pcm: Pcm, firstDownbeat: number, beatDuration: number): number {
  const barDuration = beatDuration * BEATS_PER_BAR;
  const phrase = barDuration * 8;
  if (pcm.length / pcm.sampleRate < phrase * 2) return 0;
  const windows: number[] = [];
  for (let bar = 0; bar < 64; bar++) {
    const start = firstDownbeat + bar * barDuration;
    if (start + phrase > pcm.length / pcm.sampleRate) break;
    windows.push(rmsOfRange(pcm, Math.round(start * pcm.sampleRate), Math.round((start + phrase) * pcm.sampleRate)));
  }
  if (!windows.length) return 0;
  const max = Math.max(...windows);
  if (max <= 0) return 8;
  const threshold = max * 0.5; // -6 dB of the loudest phrase
  for (let i = 0; i < windows.length; i++) {
    if (windows[i] >= threshold) return Math.min(64, Math.ceil(i / 4) * 4);
  }
  return 8;
}

export async function analyzePcm(pcm: Pcm, onProgress?: (fraction: number) => void): Promise<TrackAnalysis> {
  const lufs = integratedLoudness(pcm);
  let peak = 0;
  for (const channel of pcm.channels) {
    for (let i = 0; i < pcm.length; i++) {
      const v = channel[i] < 0 ? -channel[i] : channel[i];
      if (v > peak) peak = v;
    }
  }

  const env = await onsetEnvelope(pcm, onProgress);
  onProgress?.(0.75);
  await yieldToUi();

  const tempo = estimateTempo(env.full, env.fps);
  const grid = trackBeats(env.full, env.fps, tempo);
  // Kicks define the beat in dance music, but a track with no low end still has
  // attacks, so blend the low band with the broadband flux instead of trusting
  // either one alone.
  const beatEnv = new Float32Array(env.full.length);
  for (let i = 0; i < beatEnv.length; i++) beatEnv[i] = 0.7 * env.low[i] + 0.3 * env.full[i];
  const refined = refineGrid(beatEnv, env.fps, grid.bpm);
  const phase = findDownbeat(env.lowEnergy, refined.periodFrames, refined.phaseFrames);
  const beatDuration = 60 / refined.bpm;
  // Flux frame f describes the analysis window that *starts* at f*hop, while a
  // transient is best localised at that window's centre. Without this half
  // window every grid sits ~23 ms ahead of the drums (measured); two tracks still
  // line up with each other, but the downbeat the app reports — and the point a
  // user taps out — would not match what they hear.
  const centreFrames = env.frameSize / 2 / env.hop;
  const wrapped = (value: number, modulo: number) => ((value % modulo) + modulo) % modulo;
  const firstBeat = wrapped(
    (refined.phaseFrames + centreFrames) / env.fps,
    beatDuration,
  );
  let firstDownbeat = Math.max(0, firstBeat + phase * beatDuration);

  let onsetDensity = 0;
  for (let i = 0; i < env.full.length; i++) onsetDensity += env.full[i];
  onsetDensity = onsetDensity / Math.max(1, env.full.length) / env.fps;

  // Energy blends loudness with percussive density so a loud ambient track and a
  // dense banger are comparable when picking transitions.
  const loudnessTerm = Math.max(0, Math.min(1, (lufs + 32) / 24));
  const densityTerm = Math.max(0, Math.min(1, onsetDensity / 2.2));
  const energy = Math.max(0, Math.min(1, 0.65 * loudnessTerm + 0.35 * densityTerm));

  const durationSeconds = pcm.length / pcm.sampleRate;
  if (firstDownbeat < 0 || firstDownbeat > durationSeconds * 0.25) firstDownbeat = Math.max(0, firstBeat);

  const suggestedInBars = suggestInBars(pcm, firstDownbeat, beatDuration);
  const peaks = peakEnvelope(pcm, Math.max(64, Math.round(durationSeconds * 50)));

  onProgress?.(1);
  return {
    bpm: Math.round(refined.bpm * 100) / 100,
    // Full precision: the planner positions every in/out point from this, and
    // the rounded display value would drift a few ms across a long track.
    beatDuration,
    firstBeat,
    firstDownbeat,
    beatsPerBar: BEATS_PER_BAR,
    confidence: tempo.confidence,
    detection: grid.beats.length > 16 ? 'beat-tracked' : 'estimated',
    lufs,
    peakDb: ampToDb(peak),
    energy,
    suggestedInBars,
    peaks,
  };
}
