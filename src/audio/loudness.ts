import { ampToDb, clonePcm, type Pcm } from './pcm';

/** ITU-R BS.1770-4 K-weighting coefficients, derived at any sample rate using
 *  the analogue prototype parameters used by libebur128. */
function kWeightingCoefficients(sampleRate: number) {
  // Stage 1: high shelf (+4 dB above ~1.7 kHz)
  const shelfF0 = 1681.974450955533;
  const shelfGainDb = 3.999843853973347;
  const shelfQ = 0.7071752369554196;
  const shelfK = Math.tan((Math.PI * shelfF0) / sampleRate);
  const vh = Math.pow(10, shelfGainDb / 20);
  const vb = Math.pow(vh, 0.4996667741545416);
  const shelfA0 = 1 + shelfK / shelfQ + shelfK * shelfK;
  const shelfB0 = (vh + (vb * shelfK) / shelfQ + shelfK * shelfK) / shelfA0;
  const shelfB1 = (2 * (shelfK * shelfK - vh)) / shelfA0;
  const shelfB2 = (vh - (vb * shelfK) / shelfQ + shelfK * shelfK) / shelfA0;
  const shelfA1 = (2 * (shelfK * shelfK - 1)) / shelfA0;
  const shelfA2 = (1 - shelfK / shelfQ + shelfK * shelfK) / shelfA0;
  // Stage 2: high pass (RLB, ~38 Hz)
  const f0 = 38.13547087602444;
  const q = 0.5003270373238773;
  const k = Math.tan((Math.PI * f0) / sampleRate);
  const a0 = 1 + k / q + k * k;
  const hpB0 = 1;
  const hpB1 = -2;
  const hpB2 = 1;
  const hpA1 = (2 * (k * k - 1)) / a0;
  const hpA2 = (1 - k / q + k * k) / a0;
  return {
    shelf: { b0: shelfB0, b1: shelfB1, b2: shelfB2, a1: shelfA1, a2: shelfA2 },
    highpass: { b0: hpB0, b1: hpB1, b2: hpB2, a1: hpA1, a2: hpA2 },
  };
}

function biquad(data: Float32Array, c: { b0: number; b1: number; b2: number; a1: number; a2: number }) {
  let x1 = 0;
  let x2 = 0;
  let y1 = 0;
  let y2 = 0;
  for (let i = 0; i < data.length; i++) {
    const x = data[i];
    const y = c.b0 * x + c.b1 * x1 + c.b2 * x2 - c.a1 * y1 - c.a2 * y2;
    x2 = x1;
    x1 = x;
    y2 = y1;
    y1 = y;
    data[i] = y;
  }
}

/** Integrated loudness in LUFS with the BS.1770 gating stages. */
export function integratedLoudness(pcm: Pcm): number {
  if (pcm.length === 0) return -Infinity;
  const coeffs = kWeightingCoefficients(pcm.sampleRate);
  const weighted = pcm.channels.map((channel) => {
    const copy = new Float32Array(channel);
    biquad(copy, coeffs.shelf);
    biquad(copy, coeffs.highpass);
    return copy;
  });

  const blockSize = Math.max(1, Math.round(pcm.sampleRate * 0.4));
  const hop = Math.max(1, Math.round(pcm.sampleRate * 0.1));
  const blocks: number[] = [];

  for (let start = 0; start + blockSize <= pcm.length; start += hop) {
    let sum = 0;
    for (const channel of weighted) {
      let channelSum = 0;
      for (let i = start; i < start + blockSize; i++) channelSum += channel[i] * channel[i];
      sum += channelSum / blockSize;
    }
    blocks.push(sum);
  }
  if (blocks.length === 0) {
    let sum = 0;
    for (const channel of weighted) {
      for (let i = 0; i < pcm.length; i++) sum += channel[i] * channel[i];
    }
    const mean = sum / Math.max(1, pcm.length);
    return -0.691 + 10 * Math.log10(Math.max(mean, 1e-12));
  }

  const loudnessOf = (meanSquare: number) => -0.691 + 10 * Math.log10(Math.max(meanSquare, 1e-12));
  let gated = blocks.filter((b) => loudnessOf(b) > -70);
  if (gated.length === 0) gated = blocks;
  const absoluteMean = gated.reduce((a, b) => a + b, 0) / gated.length;
  const relativeThreshold = loudnessOf(absoluteMean) - 10;
  const finalBlocks = gated.filter((b) => loudnessOf(b) > relativeThreshold);
  const mean = (finalBlocks.length ? finalBlocks : gated).reduce((a, b) => a + b, 0) /
    (finalBlocks.length ? finalBlocks.length : gated.length);
  return loudnessOf(mean);
}

/** Sliding-window minimum over [i, i + window - 1] (forward-looking). */
function forwardSlidingMin(values: Float32Array, window: number): Float32Array {
  const n = values.length;
  const out = new Float32Array(n);
  // A backward window on the reversed signal is a forward window on the signal.
  const reversed = new Float32Array(n);
  for (let i = 0; i < n; i++) reversed[i] = values[n - 1 - i];
  const deque = new Int32Array(n + 1);
  let head = 0;
  let tail = 0;
  for (let i = 0; i < n; i++) {
    while (tail > head && reversed[deque[tail - 1]] >= reversed[i]) tail--;
    deque[tail++] = i;
    const limit = i - window;
    while (tail > head && deque[head] <= limit) head++;
    out[n - 1 - i] = reversed[deque[head]];
  }
  return out;
}

export interface MasterResult {
  pcm: Pcm;
  lufs: number;
  peakDb: number;
  gainDb: number;
  limitedAmount: number;
  targetLufs: number;
  /** True when the peak ceiling stopped the mix reaching its loudness target. */
  peakLimited: boolean;
}

/** Applies a look-ahead brickwall limiter at `ceilingDb` (dBFS). */
function limitInPlace(
  pcm: Pcm,
  ceilingDb: number,
  lookaheadMs: number,
  releaseMs: number,
): number {
  const ceiling = Math.pow(10, ceilingDb / 20);
  const peak = new Float32Array(pcm.length);
  for (const channel of pcm.channels) {
    for (let i = 0; i < pcm.length; i++) {
      const v = channel[i] < 0 ? -channel[i] : channel[i];
      if (v > peak[i]) peak[i] = v;
    }
  }
  const desired = new Float32Array(pcm.length);
  for (let i = 0; i < pcm.length; i++) {
    desired[i] = peak[i] > ceiling ? ceiling / peak[i] : 1;
  }
  const lookahead = Math.max(1, Math.round(pcm.sampleRate * (lookaheadMs / 1000)));
  const windowMin = forwardSlidingMin(desired, lookahead);
  const rise = 1 - Math.exp(-1 / Math.max(1, pcm.sampleRate * (releaseMs / 1000)));
  const gain = new Float32Array(pcm.length);
  let env = 1;
  let reductions = 0;
  for (let i = 0; i < pcm.length; i++) {
    const target = windowMin[i];
    env = target < env ? target : env + (1 - env) * rise;
    if (env < 0.999) reductions++;
    gain[i] = env;
  }
  // A short fade-in avoids a step at the very first sample if the mix starts loud.
  const ramp = Math.min(pcm.length, Math.round(pcm.sampleRate * 0.002));
  for (let i = 0; i < ramp; i++) gain[i] *= i / ramp;
  for (const channel of pcm.channels) {
    for (let i = 0; i < pcm.length; i++) {
      const v = channel[i] * gain[i];
      channel[i] = Math.max(-1, Math.min(1, v));
    }
  }
  return pcm.length ? reductions / pcm.length : 0;
}

function applyGain(source: Pcm, gain: number): Pcm {
  const out = clonePcm(source);
  for (const channel of out.channels) {
    for (let i = 0; i < channel.length; i++) channel[i] *= gain;
  }
  return out;
}

function peakOf(pcm: Pcm): number {
  let peak = 0;
  for (const channel of pcm.channels) {
    for (let i = 0; i < pcm.length; i++) {
      const v = channel[i] < 0 ? -channel[i] : channel[i];
      if (v > peak) peak = v;
    }
  }
  return peak;
}

export interface MasterOptions {
  /** Look-ahead for the brickwall limiter, in milliseconds. */
  lookaheadMs?: number;
  /** Limiter gain-release time, in milliseconds. */
  releaseMs?: number;
  maxPasses?: number;
  /**
   * How much limiting the master is allowed to apply to reach its loudness
   * target. Beyond this the mix would be audibly squashed, so the target is
   * reported as peak-limited instead.
   */
  maxLimitingDb?: number;
}

/**
 * Normalises a mix to a target integrated loudness, then brickwall-limits it so
 * the result never clips. Limiting lowers loudness, so the gain is iterated.
 * If the ceiling is reached before the target (very peaky material), the loop
 * stops instead of crushing the mix and the achieved loudness is reported.
 */
export function masterMix(
  pcm: Pcm,
  targetLufs: number,
  ceilingDb = -1,
  options: MasterOptions = {},
): MasterResult {
  const lookaheadMs = options.lookaheadMs ?? 10;
  const releaseMs = options.releaseMs ?? 50;
  const maxPasses = options.maxPasses ?? 6;
  const maxLimitingDb = options.maxLimitingDb ?? 6;
  const startLufs = integratedLoudness(pcm);
  const startPeakDb = ampToDb(peakOf(pcm));

  const render = (gainDb: number) => {
    const candidate = applyGain(pcm, Math.pow(10, gainDb / 20));
    const reduction = limitInPlace(candidate, ceilingDb, lookaheadMs, releaseMs);
    return { candidate, reduction, lufs: integratedLoudness(candidate) };
  };

  // Gain is capped so the limiter never has to work harder than the agreed
  // amount; loudness beyond that is honestly reported as peak-limited.
  const maxGainDb = Number.isFinite(startPeakDb)
    ? ceilingDb - startPeakDb + maxLimitingDb
    : maxLimitingDb;
  const targetGainDb = Number.isFinite(startLufs) ? targetLufs - startLufs : 0;
  let gainDb = Math.min(targetGainDb, maxGainDb);
  if (!Number.isFinite(gainDb)) gainDb = 0;
  let best = render(gainDb);

  for (let pass = 0; pass < maxPasses; pass++) {
    const needed = targetLufs - best.lufs;
    if (!Number.isFinite(needed) || Math.abs(needed) < 0.25) break;
    const allowed = Math.min(needed, maxGainDb - gainDb);
    if (!Number.isFinite(allowed) || Math.abs(allowed) < 0.1) break;
    const candidateGain = gainDb + allowed;
    const candidate = render(candidateGain);
    if (Math.abs(targetLufs - candidate.lufs) >= Math.abs(targetLufs - best.lufs)) break;
    best = candidate;
    gainDb = candidateGain;
  }

  // On very peaky material, limiter reduction can cost more loudness than the
  // added gain provides. Then plain peak normalisation is the better master.
  if (Number.isFinite(startLufs) && best.lufs < startLufs) {
    const peakNormalisedGain = Number.isFinite(startPeakDb)
      ? Math.min(targetGainDb, ceilingDb - startPeakDb)
      : targetGainDb;
    if (Number.isFinite(peakNormalisedGain) && Math.abs(peakNormalisedGain - gainDb) > 0.01) {
      const fallback = render(peakNormalisedGain);
      if (fallback.lufs > best.lufs) {
        best = fallback;
        gainDb = peakNormalisedGain;
      }
    }
  }

  return {
    pcm: best.candidate,
    lufs: best.lufs,
    peakDb: ampToDb(peakOf(best.candidate)),
    gainDb,
    limitedAmount: best.reduction,
    targetLufs,
    peakLimited: Number.isFinite(best.lufs) && best.lufs < targetLufs - 0.3,
  };
}
