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
  let previousPosition = 0;
  let previousTail: Float32Array | null = null;

  for (let frameIndex = 0; ; frameIndex++) {
    const outStart = frameIndex * hopOut;
    if (outStart >= outLength) break;

    let position = Math.round(frameIndex * hopIn);
    if (position >= inLength) break;

    if (frameIndex > 0 && previousTail) {
      const matchLength = Math.min(hopOut, inLength - previousPosition - hopOut);
      if (matchLength > 8) {
        const tail = previousTail;
        let best = position;
        let bestScore = -Infinity;
        const clampTo = (candidate: number) =>
          Math.max(0, Math.min(inLength - matchLength - 1, candidate));

        // Coarse search on a strided copy, then a fine search at full rate.
        for (let d = -seek; d <= seek; d += coarse) {
          const candidate = clampTo(position + d);
          let corr = 0;
          for (let i = 0; i < matchLength; i += coarse) {
            corr += mono[candidate + i] * tail[i];
          }
          if (corr > bestScore) {
            bestScore = corr;
            best = candidate;
          }
        }

        // The coarse score sums every `coarse`-th sample, so it is a different
        // scale from the full-resolution score. Rescoring the coarse winner at
        // full resolution is what makes the fine pass below able to improve on
        // it; comparing the two scales directly silently disabled refinement
        // and left blends a few milliseconds off.
        const fullScore = (candidate: number) => {
          let corr = 0;
          for (let i = 0; i < matchLength; i++) corr += mono[candidate + i] * tail[i];
          return corr;
        };
        let bestFull = best;
        let bestFullScore = fullScore(best);
        for (let d = -coarse; d <= coarse; d++) {
          const candidate = clampTo(best + d);
          const score = fullScore(candidate);
          if (score > bestFullScore) {
            bestFullScore = score;
            bestFull = candidate;
          }
        }
        position = bestFull;
      }
    }

    for (let i = 0; i < frameSize; i++) {
      const src = position + i;
      const dst = outStart + i;
      if (dst >= outLength) break;
      if (src >= inLength) break;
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
