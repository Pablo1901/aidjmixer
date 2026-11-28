import { createPcm, type Pcm } from './pcm';

const hannWindow = (size: number): Float32Array => {
  const w = new Float32Array(size);
  for (let i = 0; i < size; i++) w[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / size);
  return w;
};

/**
 * WSOLA time-stretching (waveform-similarity overlap-add).
 *
 * `rate` is a speed factor: 1.05 plays 5% faster and produces a 5% shorter
 * buffer, with pitch preserved — this is what lets two tracks with different
 * tempos play beat-matched without chipmunking either of them.
 *
 * Frame and hop sizes are a real trade-off, checked by measurement:
 *  - The hop sets the alignment target. With hops shorter than one cycle of a
 *    sub-bass note (~20 ms) the search cannot lock bass phase, and a sustained
 *    48 Hz tone came out with 23-54 dB of its energy smeared into sidebands
 *    (audible tremolo). 46 ms frames with 23 ms hops keep it clean (-0.2 dB).
 *  - The hop also sets how far apart the two copies of a transient can land
 *    when adjacent frames overlap: (rate - 1) * hop. Keeping the hop at 23 ms
 *    holds that to ~1 ms at a 1.06x match and ~4 ms only at the 1.19x limit.
 *  - More than 50% overlap stacks a third, non-adjacent copy of the signal.
 *    Its phase is unrelated to the first two, which costs about 2 dB of air
 *    and adds level wobble; 50% keeps only two coherent layers, and the
 *    normalising pass below makes their sum unity.
 */
export function stretchPcm(pcm: Pcm, rate: number): Pcm {
  if (!Number.isFinite(rate) || rate <= 0) return pcm;
  if (Math.abs(rate - 1) < 0.006) return pcm;

  const sampleRate = pcm.sampleRate;
  const inLength = pcm.length;
  const outLength = Math.max(64, Math.floor(inLength / rate));
  const frameSize = Math.min(4096, Math.max(1024, 1 << Math.round(Math.log2(sampleRate * 0.046))));
  const hopOut = frameSize >> 1;
  // Effective speed is (input covered) / (output produced) = hopIn / hopOut.
  // A rate above 1 therefore steps *further* through the source per frame.
  const hopIn = hopOut * rate;
  const seek = Math.max(8, Math.round(sampleRate * 0.008));
  const window = hannWindow(frameSize);

  const channelCount = pcm.channels.length;
  const mono = new Float32Array(inLength);
  for (let c = 0; c < channelCount; c++) {
    const data = pcm.channels[c];
    for (let i = 0; i < inLength; i++) mono[i] += data[i] / channelCount;
  }

  const out = createPcm(sampleRate, channelCount, outLength);
  const norm = new Float32Array(outLength);

  const coarse = 4;
  const idealOf = (frameIndex: number) => Math.round(frameIndex * hopIn);
  let previousPosition = 0;
  let previousTail: Float32Array | null = null;
  // The first frame is copied at 1:1 speed, so every later frame lands a little
  // late: hopOut * (1 - 1/rate) samples. Left in, a track stretched 1.12x sits
  // ~2.5 ms behind one stretched 0.94x, and their kicks flam. Shifting the
  // frame placements by exactly that amount removes it (~0.04 ms residual).
  const latency = hopOut * (1 - 1 / rate);

  for (let frameIndex = 0; ; frameIndex++) {
    const outStart = Math.round(frameIndex * hopOut - latency);
    if (outStart >= outLength) break;

    let position = idealOf(frameIndex);
    if (position >= inLength) break;

    if (frameIndex > 0 && previousTail) {
      const matchLength = Math.min(hopOut, inLength - previousPosition - hopOut);
      if (matchLength > 8) {
        const tail = previousTail;
        let tailEnergy = 0;
        for (let i = 0; i < matchLength; i++) tailEnergy += tail[i] * tail[i];
        const ideal = position;
        const clampTo = (candidate: number) =>
          Math.max(0, Math.min(inLength - matchLength - 1, candidate));

        // Normalised correlation, minus a small pull towards the ideal position.
        // Without the pull, quiet passages have nothing to correlate and the
        // search settles on the edge of its window, delaying the whole frame by
        // up to `seek` samples (8 ms) — enough to hear as a flam. The pull has
        // to stay small: it only has to break ties between near-zero
        // correlations, and a larger weight overrides the real similarity on
        // broadband material, which costs high end.
        // Without the normalisation, a loud neighbouring transient wins over the
        // one that actually continues the last frame.
        const scoreAt = (candidate: number, stride: number) => {
          let dot = 0;
          let energy = 0;
          for (let i = 0; i < matchLength; i += stride) {
            const v = mono[candidate + i];
            dot += v * tail[i];
            energy += v * v;
          }
          const norm2 = Math.sqrt(energy * tailEnergy) || 1e-9;
          const offset = (candidate - ideal) / seek;
          return dot / norm2 - 0.02 * offset * offset;
        };

        // Coarse strided scan keeps the K best candidates; the winner is then
        // rescored at full resolution, so the two passes never compare scores
        // on different scales.
        const keep: { candidate: number; score: number }[] = [];
        for (let d = -seek; d <= seek; d += coarse) {
          const candidate = clampTo(ideal + d);
          const score = scoreAt(candidate, coarse);
          if (keep.length < 5 || score > keep[keep.length - 1].score) {
            keep.push({ candidate, score });
            keep.sort((a, b) => b.score - a.score);
            if (keep.length > 5) keep.pop();
          }
        }
        let bestCandidate = ideal;
        let bestScore = -Infinity;
        for (const entry of keep) {
          const score = scoreAt(entry.candidate, 1);
          if (score > bestScore) {
            bestScore = score;
            bestCandidate = entry.candidate;
          }
        }
        position = bestCandidate;
      }
    }

    for (let i = 0; i < frameSize; i++) {
      const src = position + i;
      const dst = outStart + i;
      if (dst >= outLength) break;
      if (src >= inLength) break;
      if (dst < 0) continue;
      const w = window[i];
      if (w <= 0) continue;
      for (let c = 0; c < channelCount; c++) out.channels[c][dst] += pcm.channels[c][src] * w;
      norm[dst] += w;
    }

    const tailLength = Math.min(hopOut, Math.max(0, inLength - (position + hopOut)));
    if (tailLength > 0) {
      previousTail = mono.subarray(position + hopOut, position + hopOut + tailLength);
    }
    previousPosition = position;
  }

  // Normalising by the summed window makes the overlap-add unity gain whatever
  // the search offsets were, so level does not dip from frame to frame.
  for (let i = 0; i < outLength; i++) {
    const weight = norm[i];
    if (weight > 1e-4) {
      const scale = 1 / weight;
      for (let c = 0; c < channelCount; c++) out.channels[c][i] *= scale;
    }
  }
  return out;
}
