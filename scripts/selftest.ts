/**
 * Node self-tests for the audio engine. The browser-only parts (Web Audio
 * rendering and the WASM MP3/FLAC encoders) are exercised separately in a
 * browser; everything here is pure DSP and can run under Node.
 *
 *   npm run selftest
 */
import { analyzePcm } from '../src/audio/analysis';
import { decodeContainer, encodeAiff, encodeWav } from '../src/audio/containers';
import { integratedLoudness, masterMix } from '../src/audio/loudness';
import { FFT } from '../src/audio/fft';
import { ampToDb, createPcm, monoMix, peakDbOf, type Pcm } from '../src/audio/pcm';
import { stretchPcm } from '../src/audio/stretch';
import { buildPlan, matchTempo, type PlanTrack } from '../src/mix/plan';
import { parseProject, serializeProject } from '../src/lib/project';
import type { TrackEntry } from '../src/lib/types';

/// <reference types="node" />

let failures = 0;
let checks = 0;

function check(name: string, condition: boolean, detail = '') {
  checks++;
  if (condition) {
    console.log(`  ok   ${name}${detail ? ` — ${detail}` : ''}`);
  } else {
    failures++;
    console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

function checkClose(name: string, actual: number, expected: number, tolerance: number) {
  check(
    name,
    Math.abs(actual - expected) <= tolerance,
    `got ${actual.toFixed(3)}, expected ${expected.toFixed(3)} ±${tolerance}`,
  );
}

const SR = 44100;

function sine(frequency: number, seconds: number, amplitude: number, sampleRate = SR): Pcm {
  const length = Math.round(seconds * sampleRate);
  const channel = new Float32Array(length);
  for (let i = 0; i < length; i++) {
    channel[i] = amplitude * Math.sin((2 * Math.PI * frequency * i) / sampleRate);
  }
  return { sampleRate, length, channels: [channel, new Float32Array(channel)] };
}

function frequencyOf(pcm: Pcm): number {
  // Dominant spectral peak over a middle window (robust to WSOLA phase joins).
  const size = 16384;
  const from = Math.floor((pcm.length - size) / 2);
  const re = new Float32Array(size);
  const im = new Float32Array(size);
  for (let i = 0; i < size; i++) {
    const window = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / size);
    re[i] = (pcm.channels[0][from + i] ?? 0) * window;
  }
  const fft = new FFT(size);
  fft.forward(re, im);
  let bestBin = 1;
  let best = -1;
  for (let bin = 2; bin < size / 2; bin++) {
    const magnitude = re[bin] * re[bin] + im[bin] * im[bin];
    if (magnitude > best) {
      best = magnitude;
      bestBin = bin;
    }
  }
  const magnitudeAt = (bin: number) => Math.sqrt(re[bin] * re[bin] + im[bin] * im[bin]);
  const left = magnitudeAt(bestBin - 1);
  const centre = magnitudeAt(bestBin);
  const right = magnitudeAt(bestBin + 1);
  const denominator = left - 2 * centre + right;
  const offset = Math.abs(denominator) > 1e-9 ? (0.5 * (left - right)) / denominator : 0;
  return ((bestBin + offset) * pcm.sampleRate) / size;
}

/** Position (seconds) of the loudest 20 ms window — used to verify time mapping. */
function loudestPosition(pcm: Pcm): number {
  const window = Math.round(pcm.sampleRate * 0.02);
  let bestStart = 0;
  let best = -1;
  let sum = 0;
  for (let i = 0; i < pcm.length; i++) {
    sum += pcm.channels[0][i] * pcm.channels[0][i];
    if (i >= window) sum -= pcm.channels[0][i - window] * pcm.channels[0][i - window];
    if (i >= window && sum > best) {
      best = sum;
      bestStart = i - window;
    }
  }
  return bestStart / pcm.sampleRate;
}

function clickTrack(seconds: number): Pcm {
  const pcm = sine(440, seconds, 0.05);
  const start = Math.round(seconds * 0.5 * SR);
  for (let i = 0; i < Math.round(0.02 * SR); i++) {
    for (const channel of pcm.channels) {
      channel[start + i] += 0.9 * Math.sin((2 * Math.PI * 2000 * i) / SR);
    }
  }
  return pcm;
}

/** A single short attack (half-cosine, 64 samples) at `at` seconds. */
function impulseAt(at: number, seconds = 3): Pcm {
  const pcm = createPcm(SR, 2, Math.round(seconds * SR));
  const start = Math.round(at * SR);
  for (let i = 0; i < 64 && start + i < pcm.length; i++) {
    const value = 0.95 * Math.cos((Math.PI * i) / 64);
    pcm.channels[0][start + i] += value;
    pcm.channels[1][start + i] += value;
  }
  return pcm;
}

/** Energy centroid (seconds) inside a window: the perceived time of a click
 *  that the overlap-add has split into two copies a few ms apart. */
function energyCentre(pcm: Pcm, near: number, radius = 0.03): number {
  const from = Math.max(0, Math.round((near - radius) * SR));
  const to = Math.min(pcm.length, Math.round((near + radius) * SR));
  let weight = 0;
  let weighted = 0;
  for (let i = from; i < to; i++) {
    const value = pcm.channels[0][i] * pcm.channels[0][i];
    weight += value;
    weighted += value * i;
  }
  return weight > 0 ? weighted / weight / SR : near;
}

/** Time of the sharpest attack inside a ±80 ms window around `near`. */
function peakTimeNear(pcm: Pcm, near: number, radius = 0.08): number {
  const from = Math.max(0, Math.round((near - radius) * SR));
  const to = Math.min(pcm.length, Math.round((near + radius) * SR));
  let best = from;
  let bestValue = 0;
  for (let i = from; i < to; i++) {
    const value = Math.abs(pcm.channels[0][i]);
    if (value > bestValue) {
      bestValue = value;
      best = i;
    }
  }
  return best / SR;
}

/** Beat-long click train with a loud last click, for measuring the grid. */
function clickTrainAt(bpm: number, beats: number): Pcm {
  const beat = 60 / bpm;
  const pcm = createPcm(SR, 2, Math.round((beats * beat + 0.2) * SR));
  for (let b = 0; b < beats; b++) {
    const start = Math.round(b * beat * SR);
    const level = b === beats - 1 ? 0.95 : 0.25;
    for (let i = 0; i < Math.round(0.01 * SR) && start + i < pcm.length; i++) {
      const value = level * Math.sin((2 * Math.PI * 2000 * i) / SR) * Math.exp(-i / (SR * 0.003));
      pcm.channels[0][start + i] += value;
      pcm.channels[1][start + i] += value;
    }
  }
  return pcm;
}

/** Same audio, delayed by `seconds` (zero padded). */
function delayed(pcm: Pcm, seconds: number): Pcm {
  const shift = Math.round(seconds * pcm.sampleRate);
  const channels = pcm.channels.map((channel) => {
    const out = new Float32Array(pcm.length);
    out.set(channel.subarray(0, pcm.length - shift), shift);
    return out;
  });
  return { sampleRate: pcm.sampleRate, length: pcm.length, channels };
}

/** Spread of 20 ms RMS windows in dB: tremolo from mis-aligned overlap shows up here. */
function modulationDb(pcm: Pcm): number {
  const window = Math.round(pcm.sampleRate * 0.02);
  const values: number[] = [];
  for (let start = 0; start + window <= pcm.length; start += window) {
    let sum = 0;
    for (let i = 0; i < window; i++) {
      const v = pcm.channels[0][start + i];
      sum += v * v;
    }
    values.push(20 * Math.log10(Math.sqrt(sum / window) + 1e-9));
  }
  const mean = values.reduce((a, b) => a + b, 0) / Math.max(1, values.length);
  const variance =
    values.reduce((a, b) => a + (b - mean) * (b - mean), 0) / Math.max(1, values.length);
  return Math.sqrt(variance);
}

/** Energy in a band relative to the whole spectrum, in dB. Averaged over the
 *  whole file: a single window lands on a random part of a percussive loop. */
function bandBalanceDb(pcm: Pcm, from: number, to: number): number {
  const size = 4096;
  const fft = new FFT(size);
  const re = new Float32Array(size);
  const im = new Float32Array(size);
  const binHz = pcm.sampleRate / size;
  let band = 0;
  let total = 0;
  let frames = 0;
  for (const channel of pcm.channels) {
    for (let start = 0; start + size <= pcm.length; start += size) {
      for (let i = 0; i < size; i++) {
        re[i] = channel[start + i] * (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / size));
        im[i] = 0;
      }
      fft.forward(re, im);
      for (let bin = 1; bin < size / 2; bin++) {
        const power = re[bin] * re[bin] + im[bin] * im[bin];
        total += power;
        const hz = bin * binHz;
        if (hz >= from && hz <= to) band += power;
      }
      frames++;
    }
  }
  if (!frames) return 0;
  return 10 * Math.log10(band / Math.max(total, 1e-20));
}

function rms(pcm: Pcm): number {
  let sum = 0;
  let count = 0;
  for (const channel of pcm.channels) {
    for (let i = 0; i < pcm.length; i++) {
      sum += channel[i] * channel[i];
      count++;
    }
  }
  return Math.sqrt(sum / count);
}

/* --------------------------------------------------------------------- */
/* A synthetic 124 BPM house-ish loop for beat tracking.                  */
/* --------------------------------------------------------------------- */

function synthTrack(bpm: number, seconds = 42): Pcm {
  const length = Math.round(seconds * SR);
  const left = new Float32Array(length);
  const right = new Float32Array(length);
  const beat = 60 / bpm;

  const addKick = (time: number, level: number, low = 120) => {
    const start = Math.round(time * SR);
    const dur = Math.round(0.16 * SR);
    for (let i = 0; i < dur && start + i < length; i++) {
      const t = i / SR;
      const frequency = low * Math.exp(-t * 14) + 42;
      const env = Math.exp(-t * 22);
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
      left[start + i] += value * 0.9;
      right[start + i] += value * 0.6;
    }
  };

  const totalBeats = Math.floor(seconds / beat);
  for (let b = 0; b < totalBeats; b++) {
    const time = b * beat;
    const inBar = b % 4;
    addKick(time, inBar === 0 ? 0.85 : 0.55);
    if (inBar === 0) addKick(time, 0.6, 75);
    if (inBar === 1 || inBar === 3) addNoise(time, 0.22, 0.045);
    addNoise(time, 0.06, 0.012);
    addNoise(time + beat / 2, 0.045, 0.01);
  }

  // A pad that changes chord every 8 bars, so bars are not all identical.
  const chords = [
    [220, 277.2, 330],
    [196, 246.9, 293.7],
    [174.6, 220, 261.6],
    [196, 261.6, 329.6],
  ];
  const barLength = beat * 4;
  for (let bar = 0; bar * barLength < seconds; bar++) {
    const chord = chords[Math.floor(bar / 8) % chords.length];
    const start = Math.round(bar * barLength * SR);
    const end = Math.min(length, Math.round((bar + 1) * barLength * SR));
    for (let i = start; i < end; i++) {
      const t = i / SR;
      let value = 0;
      for (const frequency of chord) value += Math.sin(2 * Math.PI * frequency * t);
      value = (value / chord.length) * 0.045;
      left[i] += value;
      right[i] += value;
    }
  }

  return { sampleRate: SR, length, channels: [left, right] };
}

async function testAnalysis() {
  console.log('\nAnalysis (tempo / beat grid / downbeat)');
  const pcm = synthTrack(124, 42);
  const analysis = await analyzePcm(pcm);
  checkClose('detects 124 BPM', analysis.bpm, 124, 0.25);
  check('beat-tracked grid', analysis.detection === 'beat-tracked', analysis.detection);
  check('confidence above 0.35', analysis.confidence > 0.35, analysis.confidence.toFixed(2));
  const beat = 60 / analysis.bpm;
  const phase = ((analysis.firstDownbeat % (beat * 4)) + beat * 4) % (beat * 4);
  const offBy = Math.min(phase, beat * 4 - phase);
  check('first downbeat sits on the bar grid', offBy < beat * 0.2, `${offBy.toFixed(3)}s off`);
  check(
    'suggested mix-in lands on a 4-bar boundary',
    analysis.suggestedInBars % 4 === 0 && analysis.suggestedInBars <= 64,
    `${analysis.suggestedInBars} bars`,
  );
  // The grid must follow the audio, not sit at a fixed offset: shifting the
  // whole track later has to move firstDownbeat by the same amount (modulo a
  // bar, because either of the two could be the "first" downbeat).
  const shiftedAnalysis = await analyzePcm(delayed(synthTrack(124, 24), 0.17));
  const shiftError = shiftedAnalysis.firstDownbeat - analysis.firstDownbeat - 0.17;
  const shiftBeats = Math.abs(shiftError - Math.round(shiftError / (beat * 4)) * beat * 4);
  check(
    'the beat grid follows a shifted track',
    shiftBeats < 0.012,
    `${(shiftBeats * 1000).toFixed(1)} ms off after a 170 ms shift`,
  );
  checkClose('loudness measurement is sane', analysis.lufs, integratedLoudness(pcm), 0.01);

  // A silent file must not crash the analyser.
  const silence = createPcm(44100, 2, 44100 * 2);
  const silentAnalysis = await analyzePcm(silence);
  check('silent input still returns a grid', silentAnalysis.bpm > 0, `${silentAnalysis.bpm} BPM`);
}

function testStretch() {
  console.log('\nTime stretching (WSOLA)');
  const source = sine(440, 3, 0.4);
  const sourceRms = rms(source);

  const faster = stretchPcm(source, 1.06);
  checkClose('length for 1.06x speed', faster.length / source.length, 1 / 1.06, 0.02);
  checkClose('pitch preserved when speeding up', frequencyOf(faster), 440, 8);
  checkClose('level preserved when speeding up', 20 * Math.log10(rms(faster) / sourceRms), 0, 1.2);

  const slower = stretchPcm(source, 0.94);
  checkClose('length for 0.94x speed', slower.length / source.length, 1 / 0.94, 0.02);
  checkClose('pitch preserved when slowing down', frequencyOf(slower), 440, 8);
  checkClose('level preserved when slowing down', 20 * Math.log10(rms(slower) / sourceRms), 0, 1.2);

  const same = stretchPcm(source, 1.0001);
  check('near-unity rates are a no-op', same === source);

  // Time mapping: the transient sits at 50% of the source, so it must land at
  // 50% of the stretched output for either direction.
  const clicks = clickTrack(4);
  const sourcePeakTime = loudestPosition(clicks);
  const spedUp = stretchPcm(clicks, 1.1);
  const slowedDown = stretchPcm(clicks, 0.9);
  // WSOLA can pick a frame up to one analysis hop away, so a few milliseconds of
  // local jitter is expected; it never accumulates because positions are absolute.
  checkClose(
    'transient timing when speeding up',
    loudestPosition(spedUp),
    sourcePeakTime / 1.1,
    0.012,
  );
  checkClose(
    'transient timing when slowing down',
    loudestPosition(slowedDown),
    sourcePeakTime / 0.9,
    0.012,
  );
  checkClose('stretched output is exactly 1/rate long', slowedDown.length, Math.floor(clicks.length / 0.9), 2);

  // A transient has to land at t/rate for every rate, not just on average: the
  // stretcher used to run 5-12 ms late depending on the rate (the overlap-add
  // pins the first frame at 1:1 speed), and two tracks stretched by different
  // amounts then flammed against each other by that difference.
  const timingErrors: number[] = [];
  // Every rate the planner will actually ask for (±16 %).
  for (const rate of [0.84, 0.9, 0.95, 1.032, 1.12, 1.19]) {
    const placed = energyCentre(stretchPcm(impulseAt(1), rate), 1 / rate);
    timingErrors.push((placed - 1 / rate) * 1000);
    check(
      `transient lands at 1/rate at ${rate}x`,
      Math.abs(placed - 1 / rate) < 0.004,
      `${((placed - 1 / rate) * 1000).toFixed(1)} ms off`,
    );
  }
  // Two tracks at different rates must not flam against each other: the spread
  // between the fastest and slowest match is what a DJ hears.
  const spread = Math.max(...timingErrors) - Math.min(...timingErrors);
  // A few ms of residual is the two copies of each transient sitting either side
  // of the ideal position; it is well below the ~15 ms where a flam becomes
  // obvious, and much better than the 12 ms of rate-dependent delay there was.
  check('stretch latency does not depend on the rate', spread < 6, `${spread.toFixed(1)} ms spread`);

  // The same thing over a whole bar sequence: a 124 BPM click train stretched to
  // 128 BPM must keep every click on the new grid, not drift against it.
  const train = clickTrainAt(124, 17);
  const trainOut = stretchPcm(train, 128 / 124);
  const lastClick = peakTimeNear(trainOut, (16 * 60) / 124 / (128 / 124), 0.02);
  check(
    'a stretched click train keeps its grid',
    Math.abs(lastClick - (16 * 60) / 124 / (128 / 124)) < 0.004,
    `${(Math.abs(lastClick - (16 * 60) / 124 / (128 / 124)) * 1000).toFixed(1)} ms off after 16 beats`,
  );

  // Sub bass is the hardest content to stretch: if the alignment hop is shorter
  // than one cycle of the note, the overlap-add beats against itself.
  const bass = sine(48, 4, 0.5);
  const bassSourceMod = modulationDb(bass);
  const bassUp = stretchPcm(bass, 1.15);
  const bassDown = stretchPcm(bass, 0.9);
  checkClose(
    'sub bass keeps its level when speeding up',
    20 * Math.log10(rms(bassUp) / rms(bass)),
    0,
    0.5,
  );
  check(
    'sub bass does not wobble when speeding up',
    modulationDb(bassUp) - bassSourceMod < 0.25,
    `${(modulationDb(bassUp) - bassSourceMod).toFixed(2)} dB extra spread`,
  );
  check(
    'sub bass does not wobble when slowing down',
    modulationDb(bassDown) - bassSourceMod < 0.25,
    `${(modulationDb(bassDown) - bassSourceMod).toFixed(2)} dB extra spread`,
  );

  // Whole-loop check: level and high end have to survive a real tempo match.
  const loop = synthTrack(124, 8);
  const stretchedLoop = stretchPcm(loop, 1.12);
  checkClose(
    'loop level preserved through stretching',
    20 * Math.log10(rms(stretchedLoop) / rms(loop)),
    0,
    0.6,
  );
  const airDelta = bandBalanceDb(stretchedLoop, 3000, 16000) - bandBalanceDb(loop, 3000, 16000);
  check(
    'high end survives stretching',
    Math.abs(airDelta) < 2,
    `${airDelta.toFixed(2)} dB vs source`,
  );
}

function testLoudnessAndMastering() {
  console.log('\nLoudness and mastering');
  const tone = sine(1000, 8, 0.1);
  const measured = integratedLoudness(tone);
  // Stereo 1 kHz at 0.1 amplitude is about -20.7 LUFS by BS.1770.
  checkClose('BS.1770 integrated loudness', measured, -20.7, 1.0);

  const quiet = sine(220, 6, 0.01);
  const mastered = masterMix(quiet, -14, -1);
  checkClose('mastered to the target loudness', mastered.lufs, -14, 0.5);
  check('limiter holds the ceiling', mastered.peakDb <= -0.98, `${mastered.peakDb.toFixed(2)} dBFS`);
  check('no clipped samples', peakDbOf(mastered.pcm) < 0, peakDbOf(mastered.pcm).toFixed(3));

  // Quiet bed with loud transients: reaching the target loudness must force the
  // limiter to pull those peaks down instead of clipping them.
  const bed = sine(220, 5, 0.05);
  for (const time of [1.2, 2.6, 3.9]) {
    const start = Math.round(time * SR);
    for (let i = 0; i < SR * 0.02; i++) {
      const value = 0.95 * Math.exp(-i / (SR * 0.006));
      for (const channel of bed.channels) channel[start + i] += value;
    }
  }
  const controlled = masterMix(bed, -12, -1);
  check(
    'transient peaks are held under the ceiling',
    controlled.peakDb <= -0.98,
    `${controlled.peakDb.toFixed(2)} dBFS`,
  );
  check(
    'the limiter actually reduced the transients',
    controlled.limitedAmount > 0.0005,
    `${(controlled.limitedAmount * 100).toFixed(2)}% of samples`, 
  );
  check(
    'never above 0 dBFS',
    controlled.pcm.channels.every((channel) => channel.every((value) => Math.abs(value) <= 1)),
  );
}

function testContainers() {
  console.log('\nWAV / AIFF containers');
  const pcm = sine(440, 0.5, 0.5);
  for (const depth of [16, 24] as const) {
    const wav = encodeWav(pcm, depth);
    const wavHeader = String.fromCharCode(...wav.slice(0, 4)) + String.fromCharCode(...wav.slice(8, 12));
    check(`WAV ${depth}-bit header`, wavHeader === 'RIFFWAVE', wavHeader);
    const decoded = decodeContainer(wav.buffer.slice(0) as ArrayBuffer);
    check(`WAV ${depth}-bit decodes`, !!decoded);
    if (decoded) {
      check(`WAV ${depth}-bit length`, decoded.length === pcm.length, `${decoded.length}`);
      let maxError = 0;
      for (let i = 0; i < pcm.length; i++) {
        maxError = Math.max(maxError, Math.abs(decoded.channels[0][i] - pcm.channels[0][i]));
      }
      check(`WAV ${depth}-bit samples round-trip`, maxError < 0.001, `max error ${maxError.toExponential(2)}`);
      check(`WAV ${depth}-bit sample rate`, decoded.sampleRate === pcm.sampleRate);
    }

    const aiff = encodeAiff(pcm, depth);
    const form = String.fromCharCode(...aiff.slice(0, 4)) + String.fromCharCode(...aiff.slice(8, 12));
    check(`AIFF ${depth}-bit header`, form === 'FORMAIFF', form);
    const decodedAiff = decodeContainer(aiff.buffer.slice(0) as ArrayBuffer);
    check(`AIFF ${depth}-bit decodes`, !!decodedAiff);
    if (decodedAiff) {
      check(`AIFF ${depth}-bit length`, decodedAiff.length === pcm.length, `${decodedAiff.length}`);
      let maxError = 0;
      for (let i = 0; i < pcm.length; i++) {
        maxError = Math.max(maxError, Math.abs(decodedAiff.channels[0][i] - pcm.channels[0][i]));
      }
      check(`AIFF ${depth}-bit samples round-trip`, maxError < 0.001, `max error ${maxError.toExponential(2)}`);
      check(`AIFF ${depth}-bit sample rate`, decodedAiff.sampleRate === pcm.sampleRate);
    }
  }
  check('garbage does not decode', decodeContainer(new ArrayBuffer(64)) === null);
}

function testPlan() {
  console.log('\nMix planning');
  const makeTrack = (id: string, bpm: number, duration = 300): PlanTrack => ({
    id,
    name: `${id}.mp3`,
    analysis: {
      bpm,
      beatDuration: 60 / bpm,
      firstDownbeat: 0.25,
      duration,
      lufs: -14,
      energy: 0.55,
      suggestedInBars: 8,
      confidence: 0.9,
    },
    inBars: null,
    transitionBars: null,
    bpmOverride: null,
    gridShiftBeats: 0,
  });

  const tracks = [makeTrack('a', 124), makeTrack('b', 126), makeTrack('c', 122)];
  const auto = buildPlan(tracks, {
    tempo: null,
    targetLengthSec: null,
    transitionBars: 8,
    style: 'auto',
  });

  check('auto tempo is the median', Math.abs(auto.tempo - 124) < 0.2, `${auto.tempo}`);
  check('three items in the plan', auto.items.length === 3, `${auto.items.length}`);
  check('auto length is set', auto.autoDuration > 120, `${auto.autoDuration.toFixed(0)}s`);
  check('auto length equals the plan length', Math.abs(auto.duration - auto.autoDuration) < 0.01);
  check('tracks are ordered in time', auto.items.every((item, i) => i === 0 || item.mixStart > auto.items[i - 1].mixStart));
  check(
    'each blend overlaps the previous track',
    auto.items.every((item, i) => i === 0 || item.mixStart < auto.items[i - 1].mixEnd - 0.5),
  );
  check(
    'every track keeps room for its own blend',
    auto.items.every((item) => item.playSeconds > item.fadeIn + item.fadeOut - 0.001),
  );
  check(
    'no gaps between tracks',
    auto.items.every((item, i) => i === 0 || Math.abs(item.mixStart - (auto.items[i - 1].mixEnd - auto.items[i - 1].fadeOut)) < 0.05),
  );
  check(
    'blends are at least two bars long',
    auto.items
      .slice(0, -1)
      .every((item) => item.fadeOut * auto.tempo >= 8),
    auto.items.map((item) => `${item.fadeOut.toFixed(1)}s`).join(','),
  );
  check(
    'play lengths are whole phrases',
    auto.items.every((item) => item.playBars % 8 === 0),
    auto.items.map((item) => item.playBars).join(','),
  );
  check(
    'tempo-matched tracks get a stretch factor',
    auto.items.every((item) => item.tempoMatched && Math.abs(item.rate - auto.tempo / item.bpm) < 1e-6),
  );
  check(
    'stretched tracks sound at the mix tempo',
    auto.items.every((item) => Math.abs(item.bpm * item.rate - auto.tempo) < 1e-3),
    auto.items.map((item) => `${(item.bpm * item.rate).toFixed(2)}`).join(','),
  );
  // Beat k of a track lands at mixStart + k * (60 / bpm) / rate in mix time.
  // On a properly beat-matched set each of those is a whole mix beat.
  const gridError = (() => {
    const beat = 60 / auto.tempo;
    let worst = 0;
    for (const item of auto.items) {
      const beats = Math.floor(item.playSeconds / (60 / item.bpm));
      for (let k = 0; k <= beats; k++) {
        const at = item.mixStart + (k * (60 / item.bpm)) / item.rate;
        const phase = (at / beat) % 1;
        const off = Math.min(phase, 1 - phase) * beat;
        if (off > worst) worst = off;
      }
    }
    return worst;
  })();
  check('every beat lands on the mix grid', gridError < 0.005, `${(gridError * 1000).toFixed(1)} ms`);
  check(
    'level trims are applied',
    auto.items.every((item) => Math.abs(item.trimDb) < 8),
  );
  // Blends must start on an 8-bar phrase of the outgoing track, so the incoming
  // downbeat lands on a phrase boundary instead of bar 3 of one.
  const onPhrase = (plan: typeof auto) =>
    plan.items
      .slice(0, -1)
      .every((item) => (item.playBars - item.transitionBarsOut) % 8 === 0);
  check('blends start on an 8-bar phrase', onPhrase(auto));

  // Tempo detectors report either octave, so an 87 BPM track has to be able to
  // follow a 174 BPM one at double time without any stretching at all.
  const halfTime = matchTempo(87, 174);
  check(
    'half/double-time tempos beat-match each other',
    halfTime.matched && Math.abs(halfTime.rate - 1) < 1e-9,
    `rate ${halfTime.rate.toFixed(4)}`,
  );
  check(
    'a 70 BPM track can follow a 140 BPM set',
    matchTempo(70, 140).matched && Math.abs(matchTempo(70, 140).rate - 1) < 1e-9,
  );
  check('a real mismatch is still a mismatch', !matchTempo(96, 128).matched);

  const halfTimePlan = buildPlan([makeTrack('halftime', 87), makeTrack('fast', 174)], {
    tempo: null,
    targetLengthSec: null,
    transitionBars: 8,
    style: 'auto',
  });
  check(
    'a half/double-time set gets a real blend, not a cut',
    halfTimePlan.items.every((item) => item.tempoMatched) && halfTimePlan.items[0].outStyle !== 'cut',
    `${halfTimePlan.tempo} BPM, style ${halfTimePlan.items[0].outStyle}`,
  );
  check('no false tempo-mismatch warning', !halfTimePlan.hasTempoMismatch);

  // A wide library must not land on a tempo that matches nothing: the median of
  // 100 and 155 is 127.5, which is 28 % away from both.
  const wide = buildPlan([makeTrack('slow', 100), makeTrack('mid', 128), makeTrack('fast', 155)], {
    tempo: null,
    targetLengthSec: null,
    transitionBars: 8,
    style: 'auto',
  });
  check(
    'auto tempo beat-matches at least one track',
    wide.items.some((item) => item.tempoMatched),
    `${wide.tempo} BPM: ${wide.items.map((item) => `${item.trackId} ${item.tempoMatched}`).join(', ')}`,
  );

  const target = buildPlan(tracks, {
    tempo: null,
    targetLengthSec: 240,
    transitionBars: 8,
    style: 'auto',
  });
  const tolerance = (32 * 60) / target.tempo + 1;
  checkClose('manual length is honoured', target.duration, 240, tolerance);
  check('manual length keeps every track playable', target.items.every((item) => item.playSeconds > 8));
  check('a user-set length still blends in phrase', onPhrase(target));

  const mismatched = buildPlan([makeTrack('slow', 96), makeTrack('fast', 174)], {
    tempo: 128,
    targetLengthSec: null,
    transitionBars: 8,
    style: 'auto',
  });
  check('tempo mismatch is reported', mismatched.hasTempoMismatch && mismatched.warnings.length > 0);
  check(
    'mismatched pairs fall back to a soft cut',
    mismatched.items[0].outStyle === 'cut',
    String(mismatched.items[0].outStyle),
  );

  const single = buildPlan([makeTrack('solo', 120)], {
    tempo: null,
    targetLengthSec: null,
    transitionBars: 8,
    style: 'auto',
  });
  check('single track still produces a plan', single.items.length === 1 && single.warnings.length > 0);
}

function testProjectFile() {
  console.log('\nProject file');
  const analysis = {
    bpm: 124,
    beatDuration: 60 / 124,
    firstBeat: 0.1,
    firstDownbeat: 0.2,
    beatsPerBar: 4,
    confidence: 0.8,
    detection: 'beat-tracked' as const,
    lufs: -12.4,
    peakDb: -0.2,
    energy: 0.7,
    suggestedInBars: 8,
    peaks: Array.from({ length: 2500 }, (_, i) => i / 2500),
  };
  const track: TrackEntry = {
    id: 't1',
    fileName: 'Tune.mp3',
    fileSize: 1234567,
    format: 'mp3',
    duration: 301.4,
    sampleRate: 44100,
    channels: 2,
    analysis,
    status: 'ready',
    error: null,
    progress: 1,
    inBars: 12,
    transitionBars: 16,
    bpmOverride: 124.5,
    gridShiftBeats: 1,
    needsRelink: false,
  };
  const settings = {
    targetLengthSec: 600,
    tempo: 124,
    transitionBars: 8,
    style: 'filter' as const,
    sampleRate: 48000 as const,
    loudnessTarget: -12,
    ceilingDb: -1,
  };
  const text = serializeProject([track], settings);
  const loaded = parseProject(text);
  check('settings survive the round trip', JSON.stringify(loaded.settings) === JSON.stringify(settings));
  check('track count survives', loaded.tracks.length === 1);
  check('analysis survives', loaded.tracks[0].analysis?.bpm === analysis.bpm);
  check('user overrides survive', loaded.tracks[0].inBars === 12 && loaded.tracks[0].gridShiftBeats === 1);
  check('peaks are compacted on save', (loaded.tracks[0].analysis?.peaks.length ?? 0) <= 1200, `${loaded.tracks[0].analysis?.peaks.length} points`);
  check('loaded tracks wait for audio', loaded.tracks[0].status === 'missing' && loaded.tracks[0].needsRelink);

  let threw = false;
  try {
    parseProject('{"magic":"nope"}');
  } catch {
    threw = true;
  }
  check('foreign JSON is rejected', threw);
}

function testSilenceAndEdges() {
  console.log('\nEdge cases');
  const silence = createPcm(44100, 2, 44100);
  const mastered = masterMix(silence, -14, -1);
  check('mastering silence does not produce NaN', mastered.pcm.channels.every((c) => c.every((v) => Number.isFinite(v))));
  check('silence peak is -inf dBFS', ampToDb(0) <= -170);
  const mono = createPcm(44100, 1, 100);
  check('mono input still measured', Number.isFinite(integratedLoudness(mono)));
  check('mono mix helper works', monoMix(mono).length === 100);
}

async function main() {
  testStretch();
  testLoudnessAndMastering();
  testContainers();
  testPlan();
  testProjectFile();
  testSilenceAndEdges();
  await testAnalysis();

  console.log(`\n${checks - failures}/${checks} checks passed`);
  if (failures) {
    console.error(`${failures} failing check(s)`);
    process.exit(1);
  }
}

void main();
