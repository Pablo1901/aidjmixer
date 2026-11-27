import { dbToAmp, pcmFromAudioBuffer, slicePcm, type Pcm } from './pcm';
import { stretchPcm } from './stretch';
import type { MixPlan, PlanItem, TransitionStyle } from '../mix/plan';

const prepCache = new Map<string, Pcm>();
const CACHE_LIMIT = 24;

function prepareSource(item: PlanItem, source: Pcm): Pcm {
  const key = `${item.trackId}|${item.rate.toFixed(6)}|${item.sourceIn.toFixed(4)}|${item.sourceOut.toFixed(4)}`;
  const cached = prepCache.get(key);
  if (cached) return cached;
  let pcm = slicePcm(source, item.sourceIn, item.sourceOut);
  pcm = ensureStereo(pcm);
  if (Math.abs(item.rate - 1) > 0.006) pcm = stretchPcm(pcm, item.rate);
  if (prepCache.size > CACHE_LIMIT) prepCache.clear();
  prepCache.set(key, pcm);
  return pcm;
}

function ensureStereo(pcm: Pcm): Pcm {
  if (pcm.channels.length === 2) return pcm;
  const left = pcm.channels[0];
  return { sampleRate: pcm.sampleRate, length: pcm.length, channels: [left, new Float32Array(left)] };
}

export function clearRenderCache() {
  prepCache.clear();
}

export interface RenderOptions {
  sampleRate: number;
  onStatus?: (message: string) => void;
}

/** Builds the crossfade curve: equal-power in and out, scaled by track trim. */
function fadeCurve(trim: number, rising: boolean, steps = 64): Float32Array {
  const curve = new Float32Array(steps + 1);
  for (let i = 0; i <= steps; i++) {
    const p = i / steps;
    curve[i] = trim * (rising ? Math.sin((p * Math.PI) / 2) : Math.cos((p * Math.PI) / 2));
  }
  return curve;
}

type Quantize = (time: number) => number;

/**
 * Incoming track EQ: the low end stays out of the way until the outgoing track
 * hands it over, then rises to full. Highs come in slightly later so the blend
 * does not get bright and muddy at the same time.
 */
function applyIncomingEq(
  low: BiquadFilterNode,
  high: BiquadFilterNode,
  lowpass: BiquadFilterNode | null,
  start: number,
  dur: number,
  style: TransitionStyle,
  q: Quantize,
) {
  if (dur < 0.05) return;
  if (style === 'smooth') {
    // The new track stays out of the bass range until the old one is ready to
    // hand over, so the two basslines never sit on top of each other.
    low.gain.setValueAtTime(-30, q(start));
    low.gain.setValueAtTime(-30, q(start + dur * 0.4));
    low.gain.linearRampToValueAtTime(0, q(start + dur * 0.62));
    high.gain.setValueAtTime(-8, q(start));
    high.gain.setValueAtTime(-8, q(start + dur * 0.35));
    high.gain.linearRampToValueAtTime(0, q(start + dur * 0.7));
  } else if (style === 'filter' && lowpass) {
    low.gain.setValueAtTime(-12, q(start));
    low.gain.linearRampToValueAtTime(0, q(start + dur * 0.8));
    lowpass.frequency.setValueAtTime(420, q(start));
    lowpass.frequency.exponentialRampToValueAtTime(16000, q(start + dur * 0.95));
    high.gain.setValueAtTime(-4, q(start));
    high.gain.linearRampToValueAtTime(0, q(start + dur));
  }
}

/** Outgoing track EQ: keeps its bass until the middle of the blend, then hands
 *  the low end over and thins the top so the two tracks do not fight. */
function applyOutgoingEq(
  low: BiquadFilterNode,
  high: BiquadFilterNode,
  lowpass: BiquadFilterNode | null,
  start: number,
  dur: number,
  style: TransitionStyle,
  q: Quantize,
) {
  if (dur < 0.05) return;
  if (style === 'smooth') {
    low.gain.setValueAtTime(0, q(start));
    low.gain.setValueAtTime(0, q(start + dur * 0.5));
    low.gain.linearRampToValueAtTime(-30, q(start + dur * 0.72));
    high.gain.setValueAtTime(0, q(start + dur * 0.6));
    high.gain.linearRampToValueAtTime(-10, q(start + dur * 0.9));
  } else if (style === 'filter' && lowpass) {
    lowpass.frequency.setValueAtTime(16000, q(start));
    lowpass.frequency.exponentialRampToValueAtTime(320, q(start + dur * 0.95));
    low.gain.setValueAtTime(0, q(start));
    low.gain.linearRampToValueAtTime(-10, q(start + dur));
    high.gain.setValueAtTime(0, q(start + dur * 0.3));
    high.gain.linearRampToValueAtTime(-8, q(start + dur));
  }
}

/**
 * Renders the whole set offline: beat-matched sources through a 3-band EQ and
 * filter, with equal-power fades at every transition, summed to one bus.
 */
export async function renderMix(
  plan: MixPlan,
  pcmById: Map<string, Pcm>,
  options: RenderOptions,
): Promise<Pcm> {
  if (!plan.items.length) throw new Error('Nothing to render yet — add tracks first.');
  const sampleRate = options.sampleRate;
  const length = Math.max(1, Math.ceil((plan.duration + 0.05) * sampleRate));
  const context = new OfflineAudioContext({
    numberOfChannels: 2,
    length,
    sampleRate,
  });
  const master = context.createGain();
  master.gain.value = 1;
  master.connect(context.destination);
  // Chrome resamples (and badly smears) a buffer source started on a fractional
  // sample, so every scheduled time is snapped to the sample grid first.
  const q: Quantize = (time) => Math.round(time * sampleRate) / sampleRate;

  for (const item of plan.items) {
    const source = pcmById.get(item.trackId);
    if (!source) continue;
    options.onStatus?.(`Preparing ${item.index + 1}/${plan.items.length}`);
    const prepared = prepareSource(item, source);

    const buffer = context.createBuffer(2, Math.max(1, prepared.length), prepared.sampleRate);
    buffer.copyToChannel(prepared.channels[0] as Float32Array<ArrayBuffer>, 0);
    buffer.copyToChannel(
      (prepared.channels[1] ?? prepared.channels[0]) as Float32Array<ArrayBuffer>,
      1,
    );

    const node = context.createBufferSource();
    node.buffer = buffer;

    const low = context.createBiquadFilter();
    low.type = 'lowshelf';
    low.frequency.value = 200;
    const mid = context.createBiquadFilter();
    mid.type = 'peaking';
    mid.frequency.value = 1000;
    mid.Q.value = 0.9;
    const high = context.createBiquadFilter();
    high.type = 'highshelf';
    high.frequency.value = 4200;
    // Only a filter-style blend needs the low-pass; keeping it out of the chain
    // otherwise avoids the passband overshoot a near-Nyquist cutoff adds.
    const usesFilter = item.inStyle === 'filter' || item.outStyle === 'filter';
    const filter = usesFilter ? context.createBiquadFilter() : null;
    if (filter) {
      filter.type = 'lowpass';
      filter.frequency.value = 16000;
      filter.Q.value = 0.7071;
    }
    const hp = context.createBiquadFilter();
    hp.type = 'highpass';
    hp.frequency.value = 20;

    const gain = context.createGain();
    const trim = dbToAmp(item.trimDb);
    const t0 = q(item.mixStart);
    const t1 = q(item.mixEnd);
    const fadeIn = Math.max(1 / sampleRate, Math.min(q(item.fadeIn), item.playSeconds * 0.95));
    const fadeOut = Math.max(1 / sampleRate, Math.min(q(item.fadeOut), item.playSeconds * 0.95));
    const inEnd = q(t0 + fadeIn);
    const outStart = q(t1 - fadeOut);

    gain.gain.setValueAtTime(0, 0);
    gain.gain.setValueAtTime(0, t0);
    gain.gain.setValueCurveAtTime(fadeCurve(trim, true), t0, inEnd - t0);
    gain.gain.setValueAtTime(trim, Math.max(inEnd, outStart));
    gain.gain.setValueCurveAtTime(fadeCurve(trim, false), outStart, t1 - outStart);

    if (item.inStyle) applyIncomingEq(low, high, filter, t0, inEnd - t0, item.inStyle, q);
    if (item.outStyle) applyOutgoingEq(low, high, filter, outStart, t1 - outStart, item.outStyle, q);

    node.connect(low);
    low.connect(mid);
    mid.connect(high);
    if (filter) {
      high.connect(filter);
      filter.connect(hp);
    } else {
      high.connect(hp);
    }
    hp.connect(gain);
    gain.connect(master);

    node.start(t0);
    node.stop(q(t1 + 0.02));
  }

  options.onStatus?.('Rendering the set');
  const rendered = await context.startRendering();
  return pcmFromAudioBuffer(rendered);
}
