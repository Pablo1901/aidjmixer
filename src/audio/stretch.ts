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
 */
export function stretchPcm(pcm: Pcm, rate: number): Pcm {
  if (!Number.isFinite(rate) || rate <= 0) return pcm;
  if (Math.abs(rate - 1) < 0.006) return pcm;

  const sampleRate = pcm.sampleRate;
  const inLength = pcm.length;
  const outLength = Math.max(64, Math.floor(inLength / rate));
  const frameSize = Math.min(4096, Math.max(1024, 1 << Math.round(Math.log2(sampleRate * 0.046))));
  // 50% overlap keeps only two window layers coherent with each other. With
  // more layers the non-adjacent copies add out of phase and the level drops.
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

  const coarse = 8;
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
        let best = position;
        let bestCorr = -Infinity;
        const clampTo = (candidate: number) =>
          Math.max(0, Math.min(inLength - matchLength - 1, candidate));

        // Coarse search, then a fine refinement around the winner.
        for (let d = -seek; d <= seek; d += coarse) {
          const candidate = clampTo(position + d);
          let corr = 0;
          for (let i = 0; i < matchLength; i += coarse) {
            corr += mono[candidate + i] * previousTail[i];
          }
          if (corr > bestCorr) {
            bestCorr = corr;
            best = candidate;
          }
        }
        const coarseBest = best;
        for (let d = -coarse; d <= coarse; d++) {
          const candidate = clampTo(coarseBest + d);
          let corr = 0;
          for (let i = 0; i < matchLength; i++) {
            corr += mono[candidate + i] * previousTail[i];
          }
          if (corr > bestCorr) {
            bestCorr = corr;
            best = candidate;
          }
        }
        position = best;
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

  for (let i = 0; i < outLength; i++) {
    const weight = norm[i];
    if (weight > 1e-4) {
      const scale = 1 / weight;
      for (let c = 0; c < channelCount; c++) out.channels[c][i] *= scale;
    }
  }
  return out;
}
