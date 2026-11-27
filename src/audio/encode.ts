import { encodePcmContainer } from './containers';
import { toAudioBuffer, type Pcm } from './pcm';

export type ExportFormat = 'wav' | 'aiff' | 'flac' | 'mp3';

export interface ExportRequest {
  format: ExportFormat;
  bitDepth: 16 | 24;
  bitrateKbps: number;
  onProgress?: (message: string) => void;
}

export interface EncodedMix {
  bytes: Uint8Array;
  mime: string;
  extension: string;
}

export const FORMAT_INFO: Record<ExportFormat, { label: string; lossless: boolean; extension: string; mime: string }> = {
  wav: { label: 'WAV', lossless: true, extension: 'wav', mime: 'audio/wav' },
  aiff: { label: 'AIFF', lossless: true, extension: 'aiff', mime: 'audio/aiff' },
  flac: { label: 'FLAC', lossless: true, extension: 'flac', mime: 'audio/flac' },
  mp3: { label: 'MP3', lossless: false, extension: 'mp3', mime: 'audio/mpeg' },
};

const NAMED_FORMATS: Record<ExportFormat, { lossless: boolean; extension: string; mime: string }> = {
  wav: FORMAT_INFO.wav,
  aiff: FORMAT_INFO.aiff,
  flac: FORMAT_INFO.flac,
  mp3: FORMAT_INFO.mp3,
};

async function encodeCompressed(pcm: Pcm, request: ExportRequest): Promise<Uint8Array> {
  const mediabunny = await import('mediabunny');
  const { Output, BufferTarget, AudioBufferSource, Quality, canEncodeAudio } = mediabunny;

  let format;
  let source;
  if (request.format === 'mp3') {
    const { registerMp3Encoder } = await import('@mediabunny/mp3-encoder');
    if (!(await canEncodeAudio('mp3'))) registerMp3Encoder();
    format = new mediabunny.Mp3OutputFormat();
    source = new AudioBufferSource({
      codec: 'mp3',
      quality: new Quality({ bitrate: request.bitrateKbps * 1000 }),
    });
  } else {
    const { registerFlacEncoder } = await import('@mediabunny/flac-encoder');
    if (!(await canEncodeAudio('flac'))) registerFlacEncoder();
    format = new mediabunny.FlacOutputFormat();
    source = new AudioBufferSource({ codec: 'flac' });
  }

  const target = new BufferTarget();
  const output = new Output({ format, target });
  output.addAudioTrack(source);
  await output.start();

  request.onProgress?.('Encoding audio…');
  // Feed the encoder in slices so huge mixes do not balloon in memory.
  const chunkSeconds = 20;
  const chunkSamples = Math.max(1, Math.round(chunkSeconds * pcm.sampleRate));
  for (let start = 0; start < pcm.length; start += chunkSamples) {
    const end = Math.min(pcm.length, start + chunkSamples);
    const slice: Pcm = {
      sampleRate: pcm.sampleRate,
      length: end - start,
      channels: pcm.channels.map((channel) => channel.subarray(start, end)),
    };
    await source.add(toAudioBuffer(slice));
    request.onProgress?.(`Encoding audio… ${Math.round((end / pcm.length) * 100)}%`);
  }
  source.close();
  await output.finalize();
  const buffer = target.buffer;
  if (!buffer) throw new Error('Encoder returned no data.');
  return new Uint8Array(buffer);
}

/** Blob from encoded bytes (copies so the bytes can point at a shared buffer). */
export function bytesToBlob(bytes: Uint8Array, mime: string): Blob {
  const copy = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(copy).set(bytes);
  return new Blob([copy], { type: mime });
}

export async function encodeMix(pcm: Pcm, request: ExportRequest): Promise<EncodedMix> {
  const info = NAMED_FORMATS[request.format];
  let bytes: Uint8Array;
  if (request.format === 'wav' || request.format === 'aiff') {
    request.onProgress?.('Writing file…');
    bytes = encodePcmContainer(pcm, request.format, request.bitDepth);
  } else {
    bytes = await encodeCompressed(pcm, request);
  }
  return { bytes, mime: info.mime, extension: info.extension };
}
