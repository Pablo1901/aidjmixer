/**
 * Generates synthetic, royalty-free WAV loops for the manual browser test.
 *   npx esbuild scripts/makeTestTracks.ts --bundle --platform=node --format=esm \
 *     --outfile=.tmp/make-tracks.mjs && node .tmp/make-tracks.mjs
 */
/// <reference types="node" />

import { mkdirSync, writeFileSync } from 'node:fs';
import { encodeWav } from '../src/audio/containers';
import type { Pcm } from '../src/audio/pcm';

const SR = 44100;

function makeTrack(bpm: number, seconds: number, root: number, name: string) {
  const length = Math.round(seconds * SR);
  const left = new Float32Array(length);
  const right = new Float32Array(length);
  const beat = 60 / bpm;

  const addKick = (time: number, level: number, base = 120) => {
    const start = Math.round(time * SR);
    const dur = Math.round(0.18 * SR);
    for (let i = 0; i < dur && start + i < length; i++) {
      const t = i / SR;
      const frequency = base * Math.exp(-t * 12) + 45;
      const env = Math.exp(-t * 20);
      const value = Math.sin(2 * Math.PI * frequency * t) * env * level;
      left[start + i] += value;
      right[start + i] += value;
    }
  };
  const addNoise = (time: number, level: number, decay: number) => {
    const start = Math.round(time * SR);
    const dur = Math.round(decay * 5 * SR);
    for (let i = 0; i < dur && start + i < length; i++) {
      const env = Math.exp(-(i / SR) / decay) * level;
      const value = (Math.random() * 2 - 1) * env;
      left[start + i] += value;
      right[start + i] += value * 0.7;
    }
  };
  const addBass = (time: number, level: number, frequency: number) => {
    const start = Math.round(time * SR);
    const dur = Math.round(beat * 0.8 * SR);
    for (let i = 0; i < dur && start + i < length; i++) {
      const t = i / SR;
      const env = Math.min(1, t * 60) * Math.exp(-t * 2.4);
      const value = Math.sin(2 * Math.PI * frequency * t) * env * level;
      left[start + i] += value;
      right[start + i] += value;
    }
  };

  const totalBeats = Math.floor(seconds / beat);
  const progression = [1, 1, 1.1892, 1.4983];
  for (let b = 0; b < totalBeats; b++) {
    const time = b * beat;
    const inBar = b % 4;
    const bar = Math.floor(b / 4);
    const chord = progression[Math.floor(bar / 8) % progression.length];
    addKick(time, inBar === 0 ? 0.8 : 0.6);
    if (inBar === 0) addKick(time, 0.5, 70);
    if (inBar === 2) addNoise(time, 0.2, 0.05);
    addNoise(time, 0.05, 0.012);
    addBass(time, 0.16, (root * chord) / 2);
  }

  // Pad.
  for (let bar = 0; bar * beat * 4 < seconds; bar++) {
    const start = Math.round(bar * beat * 4 * SR);
    const end = Math.min(length, Math.round((bar + 1) * beat * 4 * SR));
    for (let i = start; i < end; i++) {
      const t = i / SR;
      let value = 0;
      for (const ratio of [1, 1.1892, 1.4983]) {
        value += Math.sin(2 * Math.PI * root * ratio * 2 * t) * 0.5;
      }
      const env = Math.min(1, (i - start) / (SR * 0.4));
      left[i] += (value / 3) * 0.05 * env;
      right[i] += (value / 3) * 0.05 * env;
    }
  }

  // Simple one-pole high-pass-ish shaping to avoid DC build-up, then normalise.
  for (const channel of [left, right]) {
    let previous = 0;
    for (let i = 0; i < length; i++) {
      const value = channel[i];
      channel[i] = value - previous * 0.999;
      previous = value;
    }
  }

  let peak = 0;
  for (const channel of [left, right]) {
    for (let i = 0; i < length; i++) peak = Math.max(peak, Math.abs(channel[i]));
  }
  const scale = peak > 0 ? 0.89 / peak : 1;
  for (const channel of [left, right]) {
    for (let i = 0; i < length; i++) channel[i] *= scale;
  }

  const pcm: Pcm = { sampleRate: SR, length, channels: [left, right] };
  mkdirSync('.tmp/test-tracks', { recursive: true });
  writeFileSync(`.tmp/test-tracks/${name}`, encodeWav(pcm, 16));
  console.log(`wrote .tmp/test-tracks/${name} — ${bpm} BPM, ${seconds}s`);
}

makeTrack(124, 75, 220, '01-night-shift-124.wav');
makeTrack(126, 70, 233.08, '02-signal-126.wav');
makeTrack(122, 65, 196, '03-afterglow-122.wav');
