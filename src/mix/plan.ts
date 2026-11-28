import { dbToAmp, type Pcm } from '../audio/pcm';

export const PHRASE_BEATS = 32; // 8 bars of 4/4
export const BEATS_PER_BAR = 4;

export type TransitionStyle = 'smooth' | 'filter' | 'cut';

export interface PlanTrack {
  id: string;
  name: string;
  analysis: {
    bpm: number;
    beatDuration: number;
    firstDownbeat: number;
    duration: number;
    lufs: number;
    energy: number;
    suggestedInBars: number;
    confidence: number;
  };
  inBars: number | null;
  transitionBars: number | null;
  bpmOverride: number | null;
  gridShiftBeats: number;
}

export interface PlanSettings {
  tempo: number | null;
  targetLengthSec: number | null;
  transitionBars: number;
  style: TransitionStyle | 'auto';
}

export interface PlanItem {
  trackId: string;
  index: number;
  mixStart: number;
  mixEnd: number;
  playSeconds: number;
  playBars: number;
  /** Seconds into the source file where this track is mixed in. */
  sourceIn: number;
  sourceOut: number;
  /** Source tempo / mix tempo. 1 means no stretching. */
  rate: number;
  tempoMatched: boolean;
  bpm: number;
  fadeIn: number;
  fadeOut: number;
  inStyle: TransitionStyle | null;
  outStyle: TransitionStyle | null;
  transitionBarsIn: number;
  transitionBarsOut: number;
  trimDb: number;
  autoPlayBars: number;
}

export interface MixPlan {
  tempo: number;
  tempoIsAuto: boolean;
  items: PlanItem[];
  duration: number;
  autoDuration: number;
  warnings: string[];
  /** True when at least one pair could not be beat-matched. */
  hasTempoMismatch: boolean;
  totalBars: number;
}

export const emptyPlan = (): MixPlan => ({
  tempo: 120,
  tempoIsAuto: true,
  items: [],
  duration: 0,
  autoDuration: 0,
  warnings: [],
  hasTempoMismatch: false,
  totalBars: 0,
});

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
const median = (values: number[]) => {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};

/** Moves tempos that were detected an octave away into a mixable range. */
export function normalizeBpm(bpm: number): number {
  let value = bpm;
  while (value < 86) value *= 2;
  while (value > 176) value /= 2;
  return value;
}

/**
 * Playback rate that puts `bpm` on `tempo`, choosing the octave that needs the
 * least stretching: an 87 BPM track beat-matches a 174 BPM one at double time
 * with no processing at all, and a 70 BPM track can follow a 140 BPM one. Tempo
 * detectors report either octave depending on the material, so matching on the
 * raw number leaves obviously compatible tracks unblended.
 */
export function matchTempo(bpm: number, tempo: number): { rate: number; matched: boolean } {
  let rate = tempo / bpm;
  let cost = Math.abs(Math.log2(rate));
  for (const octave of [0.5, 2]) {
    const candidate = tempo / (bpm * octave);
    const candidateCost = Math.abs(Math.log2(candidate));
    if (candidateCost < cost) {
      cost = candidateCost;
      rate = candidate;
    }
  }
  return { rate, matched: rate > 0.84 && rate < 1.19 };
}

/**
 * Picks the mix tempo that beat-matches the most tracks, rather than the plain
 * median. A median splits the difference between, say, a 100 BPM track and a
 * 155 BPM one and matches neither, while either tempo would have matched one of
 * them; and with octave folding the candidate list contains the half/double
 * tempos too, so a 174 BPM set wins for a folder of 87 BPM edits.
 */
function chooseTempo(tracks: PlanTrack[]): number {
  const candidates: number[] = [];
  for (const track of tracks) {
    const bpm = normalizeBpm(track.bpmOverride ?? track.analysis.bpm);
    for (const octave of [0.5, 1, 2]) {
      const value = bpm * octave;
      if (value >= 78 && value <= 186) candidates.push(Math.round(value * 10) / 10);
    }
  }
  if (!candidates.length) return 120;

  let best = candidates[0];
  let bestCovered = -1;
  let bestCost = Infinity;
  let bestPrior = Infinity;
  for (const candidate of candidates) {
    let covered = 0;
    let cost = 0;
    for (const track of tracks) {
      const { rate, matched } = matchTempo(track.bpmOverride ?? track.analysis.bpm, candidate);
      if (matched) {
        covered += 1;
        cost += Math.abs(Math.log2(rate));
      }
    }
    // Tie-break towards the middle of the DJ range (120-130 BPM) so a set of
    // half/double-time edits does not all need the 2x treatment.
    const prior = Math.abs(Math.log2(candidate / 126));
    const better =
      covered > bestCovered ||
      (covered === bestCovered &&
        (cost < bestCost - 1e-9 || (Math.abs(cost - bestCost) < 1e-9 && prior < bestPrior)));
    if (better) {
      best = candidate;
      bestCovered = covered;
      bestCost = cost;
      bestPrior = prior;
    }
  }
  return best;
}

interface Layout {
  track: PlanTrack;
  bpm: number;
  rate: number;
  matched: boolean;
  sourceIn: number;
  availBeats: number;
  minPlayBeats: number;
  energy: number;
  lufs: number;
  autoPlayBeats: number;
  inBars: number;
}

function autoStyle(
  previous: Layout,
  next: Layout,
  isLast: boolean,
  matched: boolean,
): TransitionStyle {
  if (!matched) return 'cut';
  if (isLast) return 'smooth';
  const energyJump = Math.abs(next.energy - previous.energy);
  if (energyJump > 0.16) return 'filter';
  return 'smooth';
}

/**
 * Builds the full timeline: in/out points on each track's phrase grid, tempo
 * matching, transition lengths, fades and per-track level trims.
 */
export function buildPlan(tracks: PlanTrack[], settings: PlanSettings): MixPlan {
  const usable = tracks.filter((t) => t.analysis.bpm > 0 && t.analysis.duration > 0.2);
  if (!usable.length) return emptyPlan();

  const autoTempo = chooseTempo(usable);
  const tempo = settings.tempo !== null ? clamp(settings.tempo, 60, 190) : autoTempo;
  const beatDur = 60 / tempo;
  const warnings: string[] = [];
  const hasTempoMismatch = usable.some(
    (t) => !matchTempo(t.bpmOverride ?? t.analysis.bpm, tempo).matched,
  );

  const layouts: Layout[] = usable.map((track) => {
    const a = track.analysis;
    const declaredBpm = Math.max(40, Math.min(240, track.bpmOverride ?? a.bpm));
    // `rate` is a playback speed factor: a track at `actualBpm` played at speed
    // `rate` *sounds* at actualBpm * rate. Landing on the mix tempo therefore
    // needs tempo / actualBpm — a 126 BPM track is slowed down to 124, not sped
    // up to 128. The analysis keeps a full-precision beat duration; the display
    // BPM is rounded, and a 0.003 BPM error is 20 ms of drift across a track.
    const sourceBeat =
      track.bpmOverride !== null
        ? 60 / declaredBpm
        : Number.isFinite(a.beatDuration) && a.beatDuration > 0
          ? a.beatDuration
          : 60 / declaredBpm;
    const { rate: ratio, matched } = matchTempo(60 / sourceBeat, tempo);
    const rate = matched ? ratio : 1;
    // The tempo this track will actually sound at in the mix (an 87 BPM track
    // matched to 174 at double time reports 174), so `bpm * rate === tempo`.
    const effectiveBpm = matched ? tempo / rate : 60 / sourceBeat;
    const firstDownbeat = Math.max(
      0,
      a.firstDownbeat + (track.gridShiftBeats || 0) * sourceBeat,
    );
    const inBars = clamp(
      track.inBars ?? a.suggestedInBars ?? 8,
      0,
      Math.max(0, Math.floor((a.duration - 8) / (4 * sourceBeat))),
    );
    const sourceIn = firstDownbeat + inBars * BEATS_PER_BAR * sourceBeat;
    const playableOutput = Math.max(0, (a.duration - sourceIn) / rate - 0.12);
    const availBeats = Math.max(4, Math.floor(playableOutput / beatDur / 4) * 4);
    const autoPlayBeats = Math.max(
      PHRASE_BEATS,
      Math.floor((availBeats - PHRASE_BEATS) / PHRASE_BEATS) * PHRASE_BEATS,
    );
    return {
      track,
      bpm: effectiveBpm,
      rate,
      matched,
      sourceIn,
      availBeats,
      minPlayBeats: PHRASE_BEATS,
      energy: a.energy,
      lufs: a.lufs,
      autoPlayBeats: Math.min(autoPlayBeats, availBeats),
      inBars,
    };
  });

  const n = layouts.length;
  const transitionBeats: number[] = [];
  const transitionBars: number[] = [];
  const styleOut: TransitionStyle[] = [];

  for (let i = 0; i < n - 1; i++) {
    const from = layouts[i];
    const to = layouts[i + 1];
    const matched = from.matched && to.matched;
    const isLast = i === n - 2;
    const style =
      settings.style !== 'auto'
        ? settings.style === 'cut'
          ? 'cut'
          : matched
            ? settings.style
            : 'cut'
        : autoStyle(from, to, isLast && n > 2, matched);
    const requestedBars = style === 'cut' ? 1 : clamp(from.track.transitionBars ?? settings.transitionBars, 2, 64);
    // Transitions always start on a 4-bar (16 beat) boundary and normally span
    // whole 8-bar phrases so both tracks are "in phrase" through the blend.
    const beats =
      style === 'cut'
        ? 4
        : Math.max(8, Math.round((requestedBars * BEATS_PER_BAR) / 4) * 4);
    transitionBeats.push(beats);
    transitionBars.push(Math.round((beats / BEATS_PER_BAR) * 10) / 10);
    styleOut.push(style);
  }

  // Give every track enough room before its own fade-out.
  for (let i = 0; i < n; i++) {
    const outBeats = i < n - 1 ? transitionBeats[i] : 0;
    const required = Math.max(PHRASE_BEATS, outBeats + PHRASE_BEATS);
    layouts[i].minPlayBeats = Math.min(layouts[i].availBeats, required);
  }

  const sumTransitions = transitionBeats.reduce((a, b) => a + b, 0);
  let autoPlayBeats = layouts.map((l) => l.autoPlayBeats);
  const autoTotalBeats = autoPlayBeats.reduce((a, b) => a + b, 0) - sumTransitions;
  const autoDuration = Math.max(0, autoTotalBeats * beatDur);

  let play: number[];
  if (settings.targetLengthSec !== null && settings.targetLengthSec > 0) {
    const targetBeats = Math.max(PHRASE_BEATS, (settings.targetLengthSec / beatDur));
    const desiredPlayTotal = targetBeats + sumTransitions;
    play = layouts.map((l) => l.minPlayBeats);
    let cursor = 0;
    // Seed with an even split, snapped to whole phrases, then hand out (or take
    // back) phrase-sized chunks until the requested length is met.
    for (let i = 0; i < n; i++) {
      const share = Math.floor(desiredPlayTotal / n / PHRASE_BEATS) * PHRASE_BEATS;
      play[i] = clamp(share, layouts[i].minPlayBeats, layouts[i].availBeats);
    }
    for (let guard = 0; guard < 4000; guard++) {
      const current = play.reduce((a, b) => a + b, 0);
      const diff = desiredPlayTotal - current;
      if (Math.abs(diff) < PHRASE_BEATS) break;
      const dir = diff > 0 ? 1 : -1;
      let moved = false;
      for (let k = 0; k < n; k++) {
        const i = (cursor + k) % n;
        const next = play[i] + dir * PHRASE_BEATS;
        if (next >= layouts[i].minPlayBeats && next <= layouts[i].availBeats) {
          play[i] = next;
          cursor = (i + 1) % n;
          moved = true;
          break;
        }
      }
      if (!moved) break;
    }
    // Fine-tune to the requested length in half and then quarter phrases. These
    // shorter steps still start and end on bar boundaries.
    for (const step of [PHRASE_BEATS / 2, PHRASE_BEATS / 4]) {
      for (let guard = 0; guard < 2000; guard++) {
        const current = play.reduce((a, b) => a + b, 0);
        const diff = desiredPlayTotal - current;
        if (Math.abs(diff) < step) break;
        const dir = diff > 0 ? 1 : -1;
        let moved = false;
        for (let k = 0; k < n; k++) {
          const i = (cursor + k) % n;
          const next = play[i] + dir * step;
          if (next >= layouts[i].minPlayBeats && next <= layouts[i].availBeats) {
            play[i] = next;
            cursor = (i + 1) % n;
            moved = true;
            break;
          }
        }
        if (!moved) break;
      }
    }
  } else {
    play = autoPlayBeats.map((beats, i) => clamp(beats, layouts[i].minPlayBeats, layouts[i].availBeats));
  }

  // A blend has to start on a phrase boundary of the outgoing track — eight
  // bars from its own downbeat — or the two tracks line up rhythmically but not
  // musically. Nudging the play length by the residue makes
  // (play - transition) a whole phrase, and the incoming track's downbeat then
  // lands exactly on it.
  for (let i = 0; i < n - 1; i++) {
    const trans = transitionBeats[i];
    const residue = (((trans - play[i]) % PHRASE_BEATS) + PHRASE_BEATS) % PHRASE_BEATS;
    if (!trans || residue === 0) continue;
    if (play[i] + residue <= layouts[i].availBeats) {
      play[i] += residue;
    } else if (play[i] + residue - PHRASE_BEATS >= layouts[i].minPlayBeats) {
      play[i] += residue - PHRASE_BEATS;
    } else {
      // Not enough music to shift the whole phrase: shorten the blend instead.
      const shortened = trans - (PHRASE_BEATS - residue);
      if (shortened >= 4) transitionBeats[i] = shortened;
    }
    transitionBars[i] = Math.round((transitionBeats[i] / BEATS_PER_BAR) * 10) / 10;
  }

  const totalPlayBeats = play.reduce((a, b) => a + b, 0);
  const finalTransitions = transitionBeats.reduce((a, b) => a + b, 0);
  const totalBeats = totalPlayBeats - finalTransitions;
  const duration = Math.max(0, totalBeats * beatDur);

  const items: PlanItem[] = [];
  let cursorTime = 0;
  for (let i = 0; i < n; i++) {
    const layout = layouts[i];
    const playSeconds = play[i] * beatDur;
    const mixStart = i === 0 ? 0 : cursorTime - transitionBeats[i - 1] * beatDur;
    const mixEnd = mixStart + playSeconds;
    const inStyle = i > 0 ? styleOut[i - 1] : null;
    const outStyle = i < n - 1 ? styleOut[i] : null;
    const rawFadeIn = i === 0 ? Math.min(2.5, playSeconds * 0.1) : transitionBeats[i - 1] * beatDur;
    const rawFadeOut =
      i === n - 1 ? Math.min(4, playSeconds * 0.18) : transitionBeats[i] * beatDur;
    const cutIn = inStyle === 'cut';
    const cutOut = outStyle === 'cut';
    let fadeIn = cutIn ? Math.min(0.6, rawFadeIn * 0.4) : rawFadeIn;
    let fadeOut = cutOut ? Math.min(0.6, rawFadeOut * 0.4) : rawFadeOut;
    const maxFades = playSeconds * 0.9;
    if (fadeIn + fadeOut > maxFades) {
      const scale = maxFades / (fadeIn + fadeOut);
      fadeIn *= scale;
      fadeOut *= scale;
    }
    items.push({
      trackId: layout.track.id,
      index: i,
      mixStart,
      mixEnd,
      playSeconds,
      playBars: Math.round(play[i] / BEATS_PER_BAR),
      sourceIn: layout.sourceIn,
      sourceOut: Math.min(
        layout.track.analysis.duration,
        layout.sourceIn + (playSeconds * layout.rate) + 0.05,
      ),
      rate: layout.rate,
      tempoMatched: layout.matched,
      bpm: layout.bpm,
      fadeIn,
      fadeOut,
      inStyle,
      outStyle,
      transitionBarsIn: i > 0 ? transitionBars[i - 1] : 0,
      transitionBarsOut: i < n - 1 ? transitionBars[i] : 0,
      trimDb: 0,
      autoPlayBars: Math.round(layout.autoPlayBeats / BEATS_PER_BAR),
    });
    cursorTime = mixEnd;
  }

  // Level-match every track to the median loudness of the set.
  const referenceLufs = median(layouts.map((l) => l.lufs).filter((v) => Number.isFinite(v)));
  items.forEach((item, i) => {
    const lufs = layouts[i].lufs;
    item.trimDb = Number.isFinite(lufs) ? clamp(referenceLufs - lufs, -8, 6) : 0;
  });

  if (n === 1) warnings.push('Load at least two tracks to build a mix with transitions.');
  const mismatched = layouts.filter((l) => !l.matched);
  if (mismatched.length) {
    warnings.push(
      `${mismatched.map((l) => l.track.name).join(', ')} ${mismatched.length === 1 ? 'is' : 'are'} too far from ${tempo.toFixed(1)} BPM to beat-match (max ±16%). ${
        mismatched.length === 1 ? 'It gets' : 'They get'
      } a short blend instead — set a mix tempo closer to them or fix the BPM.`,
    );
  }
  if (settings.targetLengthSec !== null && Math.abs(duration - settings.targetLengthSec) > PHRASE_BEATS * beatDur) {
    warnings.push(
      `The requested length is limited by the music available. This mix is ${Math.round(duration)}s long.`,
    );
  }
  const lowConfidence = layouts.filter((l) => l.track.analysis.confidence < 0.35);
  if (lowConfidence.length) {
    warnings.push(
      `Beat detection is uncertain on ${lowConfidence.map((l) => l.track.name).join(', ')}. Fine-tune the BPM or downbeat in the track settings.`,
    );
  }

  return {
    tempo,
    tempoIsAuto: settings.tempo === null,
    items,
    duration,
    autoDuration,
    warnings,
    hasTempoMismatch,
    totalBars: Math.round(totalBeats / BEATS_PER_BAR),
  };
}

/** Maps a mix position (seconds) to the track that is audible there. */
export function trackAtTime(plan: MixPlan, time: number): PlanItem | null {
  let found: PlanItem | null = null;
  for (const item of plan.items) {
    if (time >= item.mixStart - 1e-6 && time <= item.mixEnd + 1e-6) found = item;
  }
  return found ?? plan.items[plan.items.length - 1] ?? null;
}

export const trimGain = (item: PlanItem): number => dbToAmp(item.trimDb);

export function planSignature(plan: MixPlan): string {
  return plan.items
    .map((i) => `${i.trackId}:${i.sourceIn.toFixed(3)}:${i.sourceOut.toFixed(3)}:${i.rate.toFixed(5)}:${i.mixStart.toFixed(2)}:${i.trimDb.toFixed(2)}`)
    .join('|') + `@${plan.tempo}`;
}

export function totalPeak(pcm: Pcm): number {
  let peak = 0;
  for (const channel of pcm.channels) {
    for (let i = 0; i < pcm.length; i++) {
      const v = channel[i] < 0 ? -channel[i] : channel[i];
      if (v > peak) peak = v;
    }
  }
  return peak;
}
