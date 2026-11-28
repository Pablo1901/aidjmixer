# MIXSMITH — an AI DJ set builder that runs in your browser

Load a handful of tracks and it builds a DJ set: every blend is beat-matched, on the grid,
in phrase, EQ'd and faded, the set length is planned automatically and then fully overridable,
and the finished mix is mastered to one loudness and exported as **WAV, AIFF, FLAC or MP3**.
A project file keeps the tracklist, order, analysis and settings so a set can be reopened later.

Everything runs locally: decoding, beat detection, stretching, mixing and mastering are all
JavaScript/WASM in the page. No audio is ever uploaded, and there is no backend.

```
npm install
npm run dev        # http://localhost:3000
npm run selftest   # 73 DSP/container/project checks in Node
npm run build      # typecheck + production bundle
```

---

## The pipeline

```
file → decode → analyse → plan → prepare (stretch) → render (EQ + fades) → master → encode
```

### 1. Decoding

`src/audio/decode.ts` tries the browser's own `decodeAudioData` first, through an
`OfflineAudioContext` running at the project's working rate, so MP3/WAV/FLAC are decoded and
resampled in one step. If the browser refuses the file — most commonly AIFF — it falls back to
`containers.ts`, which parses WAV (`fmt `/`data`, PCM 16/24/32-bit and float) and AIFF
(`COMM`/`SSND`, including the 80-bit extended sample rate) by hand.
Everything is normalised into a plain `Pcm` object — `{ sampleRate, length, channels }` — the
context-free type the whole DSP layer works on, which is why the self-tests can run it under Node.
(`mediabunny` is only used on the way out, for the FLAC and MP3 encoders.)

### 2. Analysis (per track)

`src/audio/analysis.ts`

1. **Onset envelope** — STFT with a Hann window, spectral flux in two bands (full mix and a
   low band for kick detection), yielding a per-frame onset signal.
2. **Tempo** — prior-weighted autocorrelation with octave correction, so a 174 BPM drum & bass
   track does not come back as 87.
3. **Beat grid** — dynamic-programming beat tracking over the onset envelope finds the beats,
   then a least-squares regression over their positions gives a beat duration accurate to
   ~0.01 BPM. The DP path is a good tempo estimate but a poor *phase* estimate: its beats can
   sit on offbeat hats or snares, because spectral flux cannot tell a hat from a kick.
4. **Phase** — the tempo and phase are then re-fitted together by scanning a comb of candidate
   grids against a kick-weighted onset envelope (`0.7 × low band + 0.3 × full band`). Periods
   within ±0.5 % and offsets at 0.2 ms resolution are both searched, so the grid ends up on the
   drums rather than on whatever the DP happened to chain together. Getting this wrong is the
   difference between a tight blend and a 200 ms flam.
5. **Downbeat** — each of the four beats in a bar is scored by the low-band *energy* at its bar
   starts (not flux: every beat has an attack, but the downbeat has the fullest kick), and the
   winner anchors the bar grid. Flux frame times are corrected by half an analysis window,
   because a frame indexed by its start describes audio centred 23 ms later.
6. **Mix-in point** — the first 8-bar window whose RMS is within 6 dB of the loudest phrase,
   rounded to a 4-bar boundary, so the mix rarely starts in a breakdown.
7. **Loudness and character** — BS.1770 integrated LUFS, sample peak, and an energy figure
   used later to choose a blend style.

Measured on the three-track test set: 124.000 / 126.000 / 122.000 BPM with 73 %, 77 % and
70 % of the grid landing on detected onsets. Two synthetic tracks at 124 and 128 BPM with
different first downbeats, run through the planner and the stretcher, line up to a mean 0.3 ms
(1.2 ms worst) across a 32-beat blend; before the phase re-fit and the stretcher latency fix
the same pair was 21 ms out on average and 53 ms at worst.

### 3. Planning

`src/mix/plan.ts` — the part that decides what "musical" means here.

- **Grid** — 4/4, one bar is 4 beats, one phrase is 8 bars (32 beats).
- **Tempo** — the mix tempo is the tempo that beat-matches the *most* tracks, not the median:
  the median of 100 and 155 BPM is 127.5, which is 28 % away from both and leaves the whole set
  as cuts, while either real tempo would have matched one of them. Ties go to the tempo that
  needs the least stretching, then to the middle of the range.
- **Tempo matching** — each track is tried at its own tempo, half time and double time, and the
  octave needing the least stretch wins. An 87 BPM track therefore follows a 174 BPM set at
  double time with *no processing at all*, which matters because detectors report either octave
  depending on the material. Each track gets a stretch factor of `mixTempo / trackBpm`, which
  is a *playback speed*: a 126 BPM track is slowed to 0.984× so it sounds at 124, and a 122 BPM
  track is sped up to 1.016×. Getting that ratio the wrong way round is the classic
  beatmatching bug — it makes a 126 into a 128 and drags the blend half a beat off the grid
  within one phrase.
- **Tempo range** — the best-octave ratio still has to fall inside `0.84 … 1.19` (±16 %);
  outside that the track is played at its own tempo with a short cut instead, and the UI says
  which one and why.
- **In and out points** — mix-in points sit on downbeats at whole bars, and every play length is
  nudged by at most a phrase so that `play − transition` is a whole phrase: the blend starts on
  an 8-bar phrase boundary of the outgoing track, and the incoming track's downbeat lands
  exactly on it. Both tracks are in phrase for the whole blend, not merely in time. Positions
  are computed from the analysis' full-precision beat duration rather than the rounded display
  BPM, which would otherwise drift ~20 ms across a long track.
- **Automatic length** — each track contributes as many whole phrases as it can, minus the
  overlaps the transitions consume.
- **User length** — the requested duration is solved by seeding an even phrase split and then
  handing out or taking back phrase chunks round-robin, followed by half- and quarter-phrase
  steps for precision. Everything stays on bar boundaries, so the set still ends musically;
  if the music cannot stretch that far you get a warning rather than a padded silence.
- **Level matching** — every track is trimmed toward the median LUFS of the set (clamped to
  −8 / +6 dB) before the master stage, so the loudness stays flat across the whole set.
- **Style** — `auto` picks a quick cut when the tempos cannot be matched, a filter sweep when
  the energy jump between two tracks is larger than 0.16, and a smooth EQ swap otherwise.

### 4. Preparing each track

`src/audio/stretch.ts` — WSOLA (waveform-similarity overlap-add): 46 ms Hann frames, 50 %
overlap, and each frame is nudged by up to ±8 ms to the position that best continues the
previous frame's tail. Pitch is preserved, so 126 → 124 BPM sounds like a slower record, not a
lower one.

The frame and hop sizes were chosen by measurement, not taste:

- **50 % overlap.** At 75 % a third, non-adjacent copy of the signal stacks up. Its phase is
  unrelated to the first two, which costs ~2 dB of air and makes the level wobble.
- **23 ms hop.** The hop is also the alignment target, and it has to span at least one cycle of
  the lowest note in the track. With 512-sample hops a sustained 48 Hz tone lost 23–54 dB of its
  energy into sidebands — audible tremolo. At 23 ms hops it holds within 0.2 dB with no wobble.
- **Normalised correlation.** Each candidate is scored by cosine similarity with the previous
  frame's tail, not by a raw dot product: a raw sum prefers whichever candidate happens to be
  loudest, which pulls frames onto neighbouring transients. The search keeps the five best
  coarse candidates and rescores them at full resolution, so the two passes never compare
  scores on different scales (comparing them directly was an earlier bug that silently disabled
  the refinement).
- **Tie-breaking pull.** A small penalty (2 % of full scale at the edge of the search window)
  pulls the search towards the nominal position. In quiet passages there is nothing to
  correlate, and without it the search settles on the edge of its window — shifting the whole
  frame by up to 8 ms.
- **Latency compensation.** The first frame is copied at 1:1 speed, so every later frame lands
  `hop × (1 − 1/rate)` samples late: a track stretched 1.12× ran ~2.5 ms behind one stretched
  0.94×, and their kicks flammed. Frame placements are shifted by exactly that amount, which
  takes the residual from 5–12 ms down to under 2 ms and the spread across the whole ±16 %
  range to ~5 ms.
- **Unity-gain overlap-add.** Dividing by the summed window keeps level flat whatever offsets
  the search picked.

Measured on a full-band loop, a 1.12× stretch stays within 0.03 dB of the source level, keeps
the sub bass steady (≤0.25 dB of extra level spread at 0.9×) and loses about 1.7 dB of
3–16 kHz. A 124 → 128 BPM click train stays on the new grid to 0.2 ms after 16 beats, and a
transient lands within 2.3 ms of `t/rate` at every rate the planner uses. The residue is
transient doubling: adjacent frames overlap by one hop and carry source moments
`(rate − 1) × hop` apart, so a drum hit can land twice — under 1 ms at a 1.03× match and ~4 ms
only at the 1.19× limit.

### 5. Rendering

`src/audio/render.ts` — an `OfflineAudioContext` renders the whole set in one pass. Per track
the chain is:

```
buffer → lowshelf 200 Hz → peaking 1 kHz (Q 0.9) → highshelf 4.2 kHz
       → [lowpass, filter-style blends only] → highpass 20 Hz → gain → master bus
```

- **Fades** — equal-power (`sin`/`cos` quarter-wave) in and out, scaled by each track's trim.
- **Smooth EQ swap** — the incoming track runs its bass at −30 dB until 40 % of the blend and
  comes up by 62 %; the outgoing track keeps its bass until 50 % and hands it over by 72 %.
  The highs swap later than the lows. This is the classic "one bassline at a time" crossover —
  letting both ride together cost 4–5 dB of low end to phase cancellation.
- **Filter style** — a low-pass sweep on the incoming track (420 Hz → 16 kHz) and an
  outbound sweep (16 kHz → 320 Hz), plus complementary shelf moves.
- **Sample-aligned scheduling** — every time passed to the audio graph is snapped to the
  sample grid. Chrome resamples a buffer source started on a fractional sample, and in testing
  that smeared whole blends and cost ~5.6 dB; snapped starts are bit-exact.

### 6. Mastering

`src/audio/loudness.ts` — BS.1770-4 integrated loudness with gating, then:

1. Gain toward the target (default −14 LUFS, selectable −16 … −9).
2. A look-ahead limiter (10 ms look-ahead, 50 ms release, −1 dBFS ceiling by default).
   Limiting lowers loudness, so the gain is iterated up to six passes.
3. A cap of 6 dB of limiting. If the ceiling is reached before the target — dense material
   with a high crest factor cannot be made both loud and clean — the master stops there,
   falls back to peak normalisation if that is louder, and reports the loudness it actually
   achieved plus a `peak-limited` flag. The UI and the export dialog state it plainly instead
   of quietly squashing the mix.

### 7. Export

`src/audio/encode.ts`, `containers.ts` — WAV and AIFF are written by hand (16- or 24-bit PCM,
with the AIFF sample rate as an 80-bit extended float); FLAC and MP3 use the
`@mediabunny/flac-encoder` and `@mediabunny/mp3-encoder` WASM encoders, loaded on demand and
fed in 20-second chunks so a long set does not balloon memory. Exported files are verified by
header: `RIFF/WAVE`, `FORM/AIFF` with a 44.1 kHz `COMM`, `fLaC` + STREAMINFO, and an MPEG-1
Layer III frame sync.

### 8. Project files

`src/lib/project.ts` — `*.djmix.json` contains a magic string, a version, the settings, and per
track: filename, size, format, duration, full analysis (with the drawing waveform compacted to
1200 points) and your overrides. It deliberately contains **no audio**. Loading one restores
the set and marks every track as waiting for audio; you point it at the files and it relinks
them by filename, size and duration. Foreign JSON is rejected. Since the analysis is stored,
reopening a project is instant — only the mix has to be rendered again.

---

## What it assumes, and where it stops

- **4/4 at 8-bar phrases.** That is what DJ software assumes too, but odd-meter, rubato or
  heavily syncopated material will be gridded wrongly — fix the BPM or the grid shift per track
  if a track sounds off.
- **±16 % tempo range.** Wider than that the pitch shift of a stretch becomes audible, so the
  planner cuts instead.
- **No "AI model".** The automation is deterministic DSP heuristics — tempo, energy, loudness,
  phrase position — not a generative model. The same tracks and settings always give the same
  set, and every automatic decision is exposed as a control you can override.
- **Stretching is good, not free.** WSOLA keeps pitch, level and sub bass and holds the beat
grid to a couple of ms, but loses ~1.7 dB above 3 kHz, and at the widest tempo match (1.19×) a
  drum hit can double a few ms apart. Normal ±5 % matches stay under ~1 ms. Tracks played at
  their own tempo are untouched.
- **Loudness cannot beat crest factor.** See Mastering above: the app reports what it achieved.
- **Analysis takes a few seconds per track** and runs on the main thread in slices, so the UI
  stays responsive.

---

## Layout

```
src/
  App.tsx                  state, analysis queue, debounced render, layout
  audio/
    pcm.ts                 the plain Pcm type and helpers
    fft.ts                 radix-2 FFT
    analysis.ts            onsets, tempo, beat tracking, downbeat, suggestion, LUFS
    stretch.ts             WSOLA time-stretch
    render.ts              offline mix render: EQ, fades, transitions
    loudness.ts            BS.1770 loudness, limiter, mastering
    containers.ts          WAV/AIFF read + write
    decode.ts              format detection and decoding
    encode.ts              export dispatch (WAV/AIFF/FLAC/MP3)
  mix/plan.ts              phrase grid, tempo match, length solver, trims, styles
  components/              track list, timeline, controls, export dialog
  hooks/usePlayer.ts       preview transport with a looking-ahead position
  lib/                     types, in-memory audio registry, project file
scripts/
  selftest.ts              80 checks: FFT, stretch, containers, plan, mastering, project
  makeTestTracks.ts        generates the synthetic test WAVs used above
```

## Tests

`npm run selftest` bundles `scripts/selftest.ts` with esbuild and runs it in Node — 97 checks
in seven groups:

- **Time stretching** — output length is exactly `1/rate`, pitch stays at 440 Hz, level stays
  within 0.01 dB, a transient lands within 4 ms of `t/rate` at six rates from 0.84× to 1.19×
  and the latency spread across them stays under 6 ms, a 124 → 128 BPM click train keeps its
  grid after 16 beats, a sustained 48 Hz tone keeps its level and does not wobble at 1.15× or
  0.9×, and a synthetic loop holds its level and its 3–16 kHz balance.
- **Loudness and mastering** — BS.1770 measurement, reaching the target, the limiter holding
  its ceiling and never clipping, and silence not producing NaN.
- **WAV / AIFF containers** — headers, decoding, lengths, sample rates and round-trip error at
  16 and 24 bits, plus rejecting garbage input.
- **Mix planning** — tempo choice, phrase-length plays, blends starting on an 8-bar phrase
  (both automatic and user-set lengths), overlapping blends, no gaps, trims, half/double-time
  matching (87 and 174 BPM in one set, with no false mismatch warning), the manual length
  solver, tempo-mismatch reporting, and the single-track edge case.
- **Project file** — settings, analysis and overrides surviving a round trip, peak compaction,
  loaded tracks waiting for audio, and foreign JSON being refused.
- **Analysis** — tempo, beat-tracked grid, downbeat alignment, the grid following a track that
  is shifted 170 ms, the suggested mix-in landing on a 4-bar boundary, and loudness on
  generated material.

The Web Audio side — the render graph, EQ automation and the actual file a browser exports —
can't run in Node, so it was verified separately in a real browser against the same synthetic
tracks: upload, analyse, plan, render, master, then WAV/MP3/FLAC/AIFF exports checked by their
headers.
