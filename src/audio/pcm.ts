/** Plain, context-free PCM. All DSP in this app works on this type so it can
 *  run in a browser, a worker or under Node in tests. */
export interface Pcm {
  sampleRate: number;
  length: number;
  channels: Float32Array[];
}

export function createPcm(sampleRate: number, channelCount: number, length: number): Pcm {
  const channels: Float32Array[] = [];
  for (let c = 0; c < channelCount; c++) channels.push(new Float32Array(length));
  return { sampleRate, length, channels };
}

export function clonePcm(pcm: Pcm): Pcm {
  return {
    sampleRate: pcm.sampleRate,
    length: pcm.length,
    channels: pcm.channels.map((c) => new Float32Array(c)),
  };
}

export function pcmFromAudioBuffer(buffer: AudioBuffer): Pcm {
  const channelCount = Math.min(2, Math.max(1, buffer.numberOfChannels));
  const channels: Float32Array[] = [];
  for (let c = 0; c < channelCount; c++) {
    channels.push(new Float32Array(buffer.getChannelData(c)));
  }
  return { sampleRate: buffer.sampleRate, length: buffer.length, channels };
}

/** Build a Web Audio buffer from PCM. Uses the AudioBuffer constructor so the
 *  buffer keeps the source sample rate and is resampled by the graph if needed. */
export function toAudioBuffer(pcm: Pcm): AudioBuffer {
  const length = Math.max(1, pcm.length);
  const channels = Math.max(1, pcm.channels.length);
  const buffer = new AudioBuffer({ length, numberOfChannels: channels, sampleRate: pcm.sampleRate });
  for (let c = 0; c < channels; c++) {
    const data = pcm.channels[Math.min(c, pcm.channels.length - 1)];
    const channelData = data.length === length ? data : data.subarray(0, length);
    buffer.copyToChannel(channelData as Float32Array<ArrayBuffer>, c);
  }
  return buffer;
}

/** Zero-copy view of an AudioBuffer's channel data (used for export). */
export function pcmViewOfAudioBuffer(buffer: AudioBuffer): Pcm {
  const channels: Float32Array[] = [];
  for (let c = 0; c < buffer.numberOfChannels; c++) channels.push(buffer.getChannelData(c));
  return { sampleRate: buffer.sampleRate, length: buffer.length, channels };
}

export function stereoize(pcm: Pcm): Pcm {
  if (pcm.channels.length === 2) return pcm;
  const left = pcm.channels[0];
  return { sampleRate: pcm.sampleRate, length: pcm.length, channels: [left, new Float32Array(left)] };
}

export function slicePcm(pcm: Pcm, startSec: number, endSec: number): Pcm {
  const start = Math.max(0, Math.min(pcm.length, Math.round(startSec * pcm.sampleRate)));
  const end = Math.max(start + 1, Math.min(pcm.length, Math.round(endSec * pcm.sampleRate)));
  const length = end - start;
  return {
    sampleRate: pcm.sampleRate,
    length,
    channels: pcm.channels.map((data) => data.slice(start, end)),
  };
}

export function monoMix(pcm: Pcm): Float32Array {
  if (pcm.channels.length === 1) return pcm.channels[0];
  const out = new Float32Array(pcm.length);
  const n = pcm.channels.length;
  for (const channel of pcm.channels) {
    for (let i = 0; i < pcm.length; i++) out[i] += channel[i] / n;
  }
  return out;
}

export function durationOf(pcm: Pcm): number {
  return pcm.length / pcm.sampleRate;
}

/** Peak envelope (max |sample| across channels) for drawing waveforms. */
export function peakEnvelope(pcm: Pcm, buckets: number): number[] {
  const out: number[] = [];
  const count = Math.max(1, Math.floor(buckets));
  const size = Math.max(1, Math.floor(pcm.length / count));
  for (let b = 0; b < count; b++) {
    const from = b * size;
    const to = Math.min(pcm.length, from + size);
    let peak = 0;
    for (let c = 0; c < pcm.channels.length; c++) {
      const data = pcm.channels[c];
      for (let i = from; i < to; i++) {
        const v = data[i] < 0 ? -data[i] : data[i];
        if (v > peak) peak = v;
      }
    }
    out.push(peak);
  }
  const max = out.reduce((m, v) => (v > m ? v : m), 0) || 1;
  return out.map((v) => v / max);
}

/** Envelope in dBFS-ish (0..1 => -60..0 dB), nicer for waveform shading. */
export function envelopeToPlot(pcm: Pcm, buckets: number): number[] {
  return peakEnvelope(pcm, buckets).map((v) => {
    const db = 20 * Math.log10(Math.max(v, 1e-6));
    return Math.max(0, Math.min(1, (db + 54) / 54));
  });
}

export function rmsOfRange(pcm: Pcm, fromSample: number, toSample: number): number {
  const from = Math.max(0, fromSample);
  const to = Math.min(pcm.length, toSample);
  if (to <= from) return 0;
  let sum = 0;
  for (const channel of pcm.channels) {
    for (let i = from; i < to; i++) sum += channel[i] * channel[i];
  }
  return Math.sqrt(sum / ((to - from) * pcm.channels.length));
}

export function ampToDb(amp: number): number {
  return 20 * Math.log10(Math.max(amp, 1e-9));
}

export function dbToAmp(db: number): number {
  return Math.pow(10, db / 20);
}

export function peakDbOf(pcm: Pcm): number {
  let peak = 0;
  for (const channel of pcm.channels) {
    for (let i = 0; i < pcm.length; i++) {
      const v = channel[i] < 0 ? -channel[i] : channel[i];
      if (v > peak) peak = v;
    }
  }
  return ampToDb(peak);
}

export function formatClock(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) seconds = 0;
  const total = Math.floor(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${m}:${String(s).padStart(2, '0')}`;
}

export function formatDurationLong(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) seconds = 0;
  const total = Math.round(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h} hr ${m} min`;
  if (m === 0) return `${s} sec`;
  return `${m} min ${String(s).padStart(2, '0')} sec`;
}
