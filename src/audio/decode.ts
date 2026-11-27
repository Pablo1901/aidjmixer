import { decodeContainer } from './containers';
import { pcmFromAudioBuffer, type Pcm } from './pcm';

export type SourceFormat = 'mp3' | 'wav' | 'aiff' | 'flac' | 'other';

export interface DecodedFile {
  pcm: Pcm;
  format: SourceFormat;
}

export function formatFromName(name: string): SourceFormat {
  const ext = name.split('.').pop()?.toLowerCase() ?? '';
  if (ext === 'mp3') return 'mp3';
  if (ext === 'wav' || ext === 'wave') return 'wav';
  if (ext === 'aif' || ext === 'aiff' || ext === 'aifc') return 'aiff';
  if (ext === 'flac') return 'flac';
  return 'other';
}

let decodeContext: OfflineAudioContext | null = null;
function getDecodeContext(): OfflineAudioContext {
  if (!decodeContext) decodeContext = new OfflineAudioContext(2, 1, 44100);
  return decodeContext;
}

/**
 * Decodes a user file to PCM. Browsers handle MP3/WAV/FLAC natively; AIFF is
 * parsed here as a fallback because not every browser decodes it.
 */
export async function decodeAudioFile(file: File): Promise<DecodedFile> {
  const format = formatFromName(file.name);
  const bytes = await file.arrayBuffer();
  let pcm: Pcm | null = null;

  try {
    // decodeAudioData detaches its input, so hand it a copy.
    const audioBuffer = await getDecodeContext().decodeAudioData(bytes.slice(0));
    pcm = pcmFromAudioBuffer(audioBuffer);
  } catch {
    pcm = decodeContainer(bytes);
  }

  if (!pcm) {
    if (format === 'aiff') throw new Error('This AIFF file could not be decoded (unsupported compression?).');
    if (format === 'flac') throw new Error('This FLAC file could not be decoded (unsupported FLAC subtype?).');
    throw new Error('Unsupported or corrupted audio file.');
  }

  const seconds = pcm.length / pcm.sampleRate;
  if (seconds < 0.25) throw new Error('Track is too short to mix.');

  return { pcm, format };
}
