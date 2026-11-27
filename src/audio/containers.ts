import { createPcm, type Pcm } from './pcm';

/* ------------------------------------------------------------------ */
/* Reading                                                             */
/* ------------------------------------------------------------------ */

function readAscii(view: DataView, offset: number, length: number): string {
  let out = '';
  for (let i = 0; i < length; i++) out += String.fromCharCode(view.getUint8(offset + i));
  return out;
}

function decodeWav(buffer: ArrayBuffer): Pcm | null {
  const view = new DataView(buffer);
  if (buffer.byteLength < 44) return null;
  if (readAscii(view, 0, 4) !== 'RIFF' || readAscii(view, 8, 4) !== 'WAVE') return null;

  let fmt: {
    format: number;
    channels: number;
    sampleRate: number;
    bits: number;
  } | null = null;
  let dataOffset = 0;
  let dataLength = 0;

  let offset = 12;
  while (offset + 8 <= buffer.byteLength) {
    const id = readAscii(view, offset, 4);
    const size = view.getUint32(offset + 4, true);
    const body = offset + 8;
    if (id === 'fmt ' && body + 16 <= buffer.byteLength) {
      let format = view.getUint16(body, true);
      const channels = view.getUint16(body + 2, true);
      const sampleRate = view.getUint32(body + 4, true);
      const bits = view.getUint16(body + 14, true);
      if (format === 0xfffe && body + 26 <= buffer.byteLength) {
        format = view.getUint16(body + 24, true);
      }
      fmt = { format, channels, sampleRate, bits };
    } else if (id === 'data') {
      dataOffset = body;
      dataLength = Math.min(size, buffer.byteLength - body);
      if (fmt) break;
    }
    offset = body + size + (size % 2);
  }
  if (!fmt || !dataOffset || fmt.channels < 1) return null;

  const { format, channels, sampleRate, bits } = fmt;
  const bytesPerSample = bits / 8;
  const frames = Math.floor(dataLength / (bytesPerSample * channels));
  const pcm = createPcm(sampleRate, Math.min(2, channels), frames);
  const channelCount = pcm.channels.length;

  for (let frame = 0; frame < frames; frame++) {
    for (let c = 0; c < channelCount; c++) {
      const pos = dataOffset + (frame * channels + c) * bytesPerSample;
      let value = 0;
      if (format === 3 && bits === 32) {
        value = view.getFloat32(pos, true);
      } else if (format === 3 && bits === 64) {
        value = view.getFloat64(pos, true);
      } else if (bits === 8) {
        value = (view.getUint8(pos) - 128) / 128;
      } else if (bits === 16) {
        value = view.getInt16(pos, true) / 32768;
      } else if (bits === 24) {
        const b0 = view.getUint8(pos);
        const b1 = view.getUint8(pos + 1);
        const b2 = view.getUint8(pos + 2);
        let v = (b2 << 16) | (b1 << 8) | b0;
        if (v & 0x800000) v -= 0x1000000;
        value = v / 8388608;
      } else if (bits === 32) {
        value = view.getInt32(pos, true) / 2147483648;
      }
      pcm.channels[c][frame] = value;
    }
  }
  return pcm;
}

function readExtended80(view: DataView, offset: number): number {
  const exponent = view.getUint16(offset) & 0x7fff;
  const hi = view.getUint32(offset + 2);
  const lo = view.getUint32(offset + 6);
  if (exponent === 0 && hi === 0 && lo === 0) return 0;
  const sign = view.getUint16(offset) & 0x8000 ? -1 : 1;
  const mantissa = hi * 4294967296 + lo;
  return sign * mantissa * Math.pow(2, exponent - 16383 - 63);
}

function decodeAiff(buffer: ArrayBuffer): Pcm | null {
  const view = new DataView(buffer);
  if (buffer.byteLength < 54) return null;
  const form = readAscii(view, 0, 4);
  if (form !== 'FORM') return null;
  const type = readAscii(view, 8, 4);
  if (type !== 'AIFF' && type !== 'AIFC') return null;

  let channels = 0;
  let frames = 0;
  let bits = 16;
  let sampleRate = 44100;
  let littleEndian = false;
  let float = false;
  let dataOffset = 0;
  let dataLength = 0;

  let offset = 12;
  while (offset + 8 <= buffer.byteLength) {
    const id = readAscii(view, offset, 4);
    const size = view.getUint32(offset + 4, false);
    const body = offset + 8;
    if (id === 'COMM') {
      channels = view.getUint16(body, false);
      frames = view.getUint32(body + 2, false);
      bits = view.getUint16(body + 6, false);
      sampleRate = readExtended80(view, body + 8);
      if (type === 'AIFC' && body + 22 <= buffer.byteLength) {
        const compression = readAscii(view, body + 18, 4);
        if (compression === 'sowt' || compression === 'in24' || compression === 'in32') littleEndian = true;
        if (compression === 'fl32' || compression === 'FL32' || compression === 'fl64' || compression === 'FL64') {
          float = true;
        }
      }
    } else if (id === 'SSND') {
      const dataStartOffset = view.getUint32(body, false);
      dataOffset = body + 8 + dataStartOffset;
      dataLength = Math.min(size - 8 - dataStartOffset, buffer.byteLength - dataOffset);
      if (channels) break;
    }
    offset = body + size + (size % 2);
  }
  if (!channels || !frames || !sampleRate) return null;

  const bytesPerSample = Math.max(1, bits / 8);
  const available = Math.floor(dataLength / (bytesPerSample * channels));
  const frameCount = Math.min(frames, available);
  const pcm = createPcm(Math.round(sampleRate), Math.min(2, channels), frameCount);
  const channelCount = pcm.channels.length;

  for (let frame = 0; frame < frameCount; frame++) {
    for (let c = 0; c < channelCount; c++) {
      const pos = dataOffset + (frame * channels + c) * bytesPerSample;
      let value = 0;
      if (float && bits === 32) value = view.getFloat32(pos, littleEndian);
      else if (float && bits === 64) value = view.getFloat64(pos, littleEndian);
      else if (bits === 8) value = view.getInt8(pos) / 128;
      else if (bits === 16) value = view.getInt16(pos, littleEndian) / 32768;
      else if (bits === 24) {
        const b0 = view.getUint8(littleEndian ? pos + 2 : pos);
        const b1 = view.getUint8(pos + 1);
        const b2 = view.getUint8(littleEndian ? pos : pos + 2);
        let v = (b0 << 16) | (b1 << 8) | b2;
        if (v & 0x800000) v -= 0x1000000;
        value = v / 8388608;
      } else if (bits === 32) value = view.getInt32(pos, littleEndian) / 2147483648;
      pcm.channels[c][frame] = value;
    }
  }
  return pcm;
}

/** Falls back to a hand-written parser for containers the browser may refuse to
 *  decode (AIFF in particular is not supported by every browser's decoder). */
export function decodeContainer(buffer: ArrayBuffer): Pcm | null {
  return decodeWav(buffer) ?? decodeAiff(buffer);
}

/* ------------------------------------------------------------------ */
/* Writing                                                             */
/* ------------------------------------------------------------------ */

export type PcmFormat = 'wav' | 'aiff';

export function encodePcmContainer(pcm: Pcm, format: PcmFormat, bitDepth: 16 | 24 = 24): Uint8Array {
  return format === 'wav' ? encodeWav(pcm, bitDepth) : encodeAiff(pcm, bitDepth);
}

function writePcmSamples(pcm: Pcm, bitDepth: 16 | 24, write: (channel: number, index: number, value: number) => void) {
  const scale = bitDepth === 16 ? 32767 : 8388607;
  for (let i = 0; i < pcm.length; i++) {
    for (let c = 0; c < pcm.channels.length; c++) {
      const v = Math.max(-1, Math.min(1, pcm.channels[c][i]));
      write(c, i, Math.round(v * scale));
    }
  }
}

export function encodeWav(pcm: Pcm, bitDepth: 16 | 24 = 24): Uint8Array {
  const channelCount = pcm.channels.length;
  const bytesPerSample = bitDepth / 8;
  const blockAlign = channelCount * bytesPerSample;
  const dataSize = pcm.length * blockAlign;
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);

  const writeAscii = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i));
  };

  writeAscii(0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  writeAscii(8, 'WAVE');
  writeAscii(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, channelCount, true);
  view.setUint32(24, pcm.sampleRate, true);
  view.setUint32(28, pcm.sampleRate * blockAlign, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bitDepth, true);
  writeAscii(36, 'data');
  view.setUint32(40, dataSize, true);

  const bytes = new Uint8Array(buffer);
  writePcmSamples(pcm, bitDepth, (c, i, value) => {
    const pos = 44 + (i * channelCount + c) * bytesPerSample;
    if (bitDepth === 16) {
      view.setInt16(pos, value, true);
    } else {
      bytes[pos] = value & 0xff;
      bytes[pos + 1] = (value >> 8) & 0xff;
      bytes[pos + 2] = (value >> 16) & 0xff;
    }
  });
  return bytes;
}

function writeExtended80(view: DataView, offset: number, value: number) {
  if (!Number.isFinite(value) || value <= 0) {
    for (let i = 0; i < 10; i++) view.setUint8(offset + i, 0);
    return;
  }
  const exponent = Math.floor(Math.log2(value));
  const mantissa = value / Math.pow(2, exponent); // [1, 2)
  view.setUint16(offset, 16383 + exponent);
  const scaled = Math.round(mantissa * Math.pow(2, 63));
  const big = BigInt(scaled);
  view.setUint32(offset + 2, Number((big >> 32n) & 0xffffffffn));
  view.setUint32(offset + 6, Number(big & 0xffffffffn));
}

export function encodeAiff(pcm: Pcm, bitDepth: 16 | 24 = 24): Uint8Array {
  const channelCount = pcm.channels.length;
  const bytesPerSample = bitDepth / 8;
  const blockAlign = channelCount * bytesPerSample;
  const dataSize = pcm.length * blockAlign;
  const commSize = 18;
  const ssndSize = 8 + dataSize;
  const totalSize = 4 + (8 + commSize) + (8 + ssndSize);

  const buffer = new ArrayBuffer(8 + totalSize);
  const view = new DataView(buffer);
  const bytes = new Uint8Array(buffer);
  const writeAscii = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i));
  };

  writeAscii(0, 'FORM');
  view.setUint32(4, totalSize, false);
  writeAscii(8, 'AIFF');
  writeAscii(12, 'COMM');
  view.setUint32(16, commSize, false);
  view.setUint16(20, channelCount, false);
  view.setUint32(22, pcm.length, false);
  view.setUint16(26, bitDepth, false);
  writeExtended80(view, 28, pcm.sampleRate);
  writeAscii(38, 'SSND');
  view.setUint32(42, ssndSize, false);
  view.setUint32(46, 0, false);
  view.setUint32(50, 0, false);

  const dataStart = 54;
  writePcmSamples(pcm, bitDepth, (c, i, value) => {
    const pos = dataStart + (i * channelCount + c) * bytesPerSample;
    if (bitDepth === 16) {
      view.setInt16(pos, value, false);
    } else {
      bytes[pos] = (value >> 16) & 0xff;
      bytes[pos + 1] = (value >> 8) & 0xff;
      bytes[pos + 2] = value & 0xff;
    }
  });
  return bytes;
}
