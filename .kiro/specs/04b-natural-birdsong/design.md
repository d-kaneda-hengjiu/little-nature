# Design Document: 04b-natural-birdsong

## Overview

This spec rebuilds the bird layer of spec 04 so it sounds natural instead of electronic. The wind and creek layers do not change. All synthesis stays code-only: no audio files, no `ScriptProcessorNode`, no `AudioWorklet`.

The change has three parts:

1. **Pure song math** in a new module `src/math/birdSong.ts`: syllable contours, trills, flutter, envelopes sampled into curves, four seeded voice templates, a deterministic event planner with call-and-response, a bird-activity parameter, a distance map (dry gain, reverb send, air cutoff), a one-pole air filter coefficient, and a procedural reverb impulse.
2. **Graph and scheduler changes** in `src/audio/soundscape.ts`: the feedback echo is replaced by a `ConvolverNode` reverb; each song is played by one or two oscillators whose frequency and gain follow precomputed curves (`setValueCurveAtTime`); a per-song `IIRFilterNode` models air absorption; the scheduler plans `BirdEvent`s per activity; `setBirdActivity` and `getBirdActivity` are added to the Soundscape_API.
3. **Bound and verification updates**: `BIRD_PEAK` in `src/math/audioMath.ts` is recomputed to include the harmonic and the reverb, and `scripts/verify-audio.mjs` adds a spectral sanity check of the bird solo.

### Causes confirmed in the committed code

| Cause | Where | Value today |
|---|---|---|
| Pure sine voice, one oscillator per note | `scheduleBirdPhrase` | `osc.type = 'sine'` |
| Small monotone glide | `BIRD_GLIDE_RATIO` | 1.06 exponential ramp over the note |
| Long notes | `BIRD_NOTE_MIN_S`, `BIRD_NOTE_MAX_S` | 0.4 to 0.7 s |
| Identical envelope shape | `BIRD_ATTACK_S`, `BIRD_RELEASE_S` | 20 ms linear attack, 350 ms linear release |
| No FM, AM, or harmonics | `scheduleBirdPhrase` | none |
| Short, even phrases | `BIRD_NOTES_MIN/MAX`, `BIRD_GAP_MIN/MAX_S` | 2 to 3 notes, 50 to 180 ms gaps |
| Narrow pitch band | `BIRD_FREQ_MIN/MAX` | 2200 to 4200 Hz |
| Same distance for every bird | `scheduleBirdPhrase` | pan only |
| Plain echo | `buildAudioGraph` | `DelayNode` 0.27 s, feedback 0.35, wet = feedback |

### Resolved decisions

| # | Decision | Value / consequence |
|---|---|---|
| N1 | **Curves instead of modulator oscillators.** Trill FM and flutter AM are baked into the frequency and gain curves in pure math and applied with `AudioParam.setValueCurveAtTime`. A 15 to 40 Hz modulator `OscillatorNode` would violate the spec 04 rule that every oscillator frequency is a `clampFrequency` result (at least 40 Hz). Curves also make every instantaneous frequency directly testable. | `CURVE_RATE_HZ = 1000` (1 ms, 25 points per cycle of a 40 Hz trill), at least `CURVE_MIN_POINTS = 16` points per syllable. |
| N2 | **One oscillator per song, not per syllable.** A song's syllables are non-overlapping curve segments on the same oscillator; between syllables the gain curve is 0. | 1 fundamental oscillator plus 1 optional harmonic oscillator per song. |
| N3 | **One song at a time.** The planner keeps every song, including call and response, strictly sequential. This keeps the peak bound simple and provable. Real dawn choruses overlap; that is traded for the proof. | Event gap `BIRD_EVENT_GAP_S = 0.3` s after every event. |
| N4 | **Reverb replaces the echo.** A `ConvolverNode` (`normalize = false`) with a procedurally generated stereo impulse (early reflections plus a decaying velvet-noise tail). The convolver output is bounded by the impulse L1 norm times the input peak, so each channel is normalized to `REVERB_L1 = 1`. A dense noise impulse would need a large L1 norm to be audible; sparse velvet noise plus a few early taps gives an audible wet level (about -15 dB per unit send) at L1 = 1. | `DelayNode`, feedback, wet, and bus nodes are removed. |
| N5 | **Air absorption as a one-pole lowpass.** `IIRFilterNode` with feedforward `[1 - p]` and feedback `[1, -p]`, `p = exp(-2π fc / sr)`. Its impulse response `(1 - p) p^n` is non-negative and sums to exactly 1, so its peak gain is exactly 1 (a biquad lowpass would overshoot by about 9%). Its gentle 6 dB per octave slope also suits air absorption. | Cutoff from `clampFrequency`. |
| N6 | **Reverb send taken before the panner.** The mono voice feeds the convolver, whose two decorrelated impulse channels produce a diffuse stereo tail. The dry path goes through the `StereoPannerNode`, whose mono-input gain per channel is at most 1. | Diffuse, centered space; per-song pan only on the dry path. |
| N7 | **Activity is planned, not ramped.** Activity changes the planner's profile (rate, template weights, gain scale, distance range). No control gain changes, so no ramp is needed and no spike is possible. | `day` keeps the 5 to 14 s spacing. |
| N8 | **Spectral check in `verify:audio`: yes.** The unit tests use a fake context, so they cannot show that the curves reach a real engine. A short FFT pass over the 4 s offline bird solo (which `verify:audio` already renders) catches a regression to steady tones for almost no run time. | Thresholds in Requirement 8.2; calibrated once against the seeded render with at least 1.5x margin. |
| N9 | **Old planner removed.** `planBirdPhrases`, `birdNoteEnvelope`, `BirdNote`, `BirdPhrase`, the old `BIRD_*` note constants, `BIRD_GLIDE_RATIO`, `DELAY_FEEDBACK_MAX`, `clampDelayFeedback`, `delaySteadyGain`, and `completionCuePhrase` are deleted once nothing uses them. `BIRD_IOI_MIN_S = 5` and `BIRD_IOI_MAX_S = 14` stay and define the `day` profile. | No dead code in the bundle. |

### Budgets

- **Bundle:** estimated +6 to +9 KB minified for `birdSong.ts` and the scheduler changes, minus about 1.5 KB of removed code. `dist/index.html` is 635,426 bytes today, so it stays near 643 KB, far below 1,048,576.
- **Memory:** the reverb impulse is 2 channels x 1.2 s: 57,600 Float32 samples per channel at 48 kHz, about 461 KB (922 KB at 96 kHz). The engine keeps FFT partitions of it, so expect about 1 to 2 MB in total. It is freed on `dispose()`. Song curves are transient: at most 10 syllables x 2 curves x 251 points per song, under 25 KB.
- **CPU:** one always-running convolver with a 1.2 s stereo impulse and mono input. Chromium and WebKit use partitioned FFT convolution with the tail on a background thread; the expected cost is well under 1% of one laptop core (estimate, not measured). At most 2 bird oscillators run at a time. Impulse generation is O(samples), under 2 ms, inside `unlock()`.
- **Nodes per song:** 1 or 2 oscillators, 1 envelope gain, 1 harmonic gain, 1 `IIRFilterNode`, 1 panner, 1 dry gain, 1 send gain. All are disconnected when the song ends.

## Architecture

```mermaid
graph TD
    main[src/main.ts] -->|unchanged| ss[audio/soundscape.ts]
    spec06[spec 06 environment, later] -.->|setBirdActivity| ss
    ss --> bs[math/birdSong.ts]
    ss --> am[math/audioMath.ts]
    bs --> am
    bs --> prng[math/prng.ts]
    verify[scripts/verify-audio.mjs] -->|OfflineAudioContext| ss
```

Bird path per song (wind, creek, master, and compressor are unchanged):

```mermaid
graph LR
    osc[Osc fundamental, freq curve] --> env[Gain envelope curve]
    h[Osc harmonic, 2x freq curve] --> hg[Gain harmonic level] --> env
    env --> air[IIRFilter one-pole air]
    air --> pan[StereoPanner] --> dry[Gain dry] --> birdGain[GainNode bird layer]
    air --> send[Gain send] --> conv[ConvolverNode normalize=false]
    conv --> birdGain
    birdGain --> master[GainNode master]
```

## Components and Interfaces

### Component 1: `src/math/birdSong.ts` (new, pure)

Imports only `src/math/prng.ts` and `src/math/audioMath.ts` (for `clampFrequency`, `maxFrequency`, `MIN_SUPPORTED_SAMPLE_RATE`, `BIRD_IOI_MIN_S`, `BIRD_IOI_MAX_S`, `BIRD_PAN_MAX`, `BIRD_PLAN_MAX_HORIZON_S`, `HARMONIC_MAX_GAIN`, `BIRD_SEND_MAX`, `REVERB_L1`).

```typescript
export type BirdActivity = 'dawn' | 'day' | 'dusk' | 'night';
export type BirdTemplateId = 'warbler' | 'thrush' | 'whistle' | 'chip';
export type ContourShape = 'up' | 'down' | 'chevron' | 'flat';

export interface BirdSyllable {
  readonly startSec: number;     // offset from the song onset
  readonly durationSec: number;  // [0.02, 0.25]
  readonly shape: ContourShape;
  readonly startHz: number;
  readonly endHz: number;
  readonly peakHz: number;       // chevron apex; equals max(startHz, endHz) otherwise
  readonly peakAt: number;       // chevron apex position in [0.3, 0.7] of the duration
  readonly curve: number;        // contour exponent in [0.5, 2] for up/down/flat bend
  readonly trillHz: number;      // 0 or [15, 40]
  readonly trillDepth: number;   // 0 or (0, 0.08], relative to the contour
  readonly flutterHz: number;    // 0 or [10, 30]
  readonly flutterDepth: number; // 0 or (0, 0.35]
  readonly peakGain: number;     // (0, 1]
  readonly attackSec: number;    // >= 0.003, raised cosine
  readonly releaseSec: number;   // >= 0.005, raised cosine; attack + release <= 0.9 * duration
}

export interface BirdSong {
  readonly onsetSec: number;     // offset from the event onset (0 for the call)
  readonly template: BirdTemplateId;
  readonly singer: 0 | 1;        // which of the template's two birds
  readonly pan: number;          // |pan| in [0.2, 0.75] for planned songs
  readonly distanceM: number;    // [8, 60]
  readonly harmonicGain: number; // [0, HARMONIC_MAX_GAIN]
  readonly syllables: readonly BirdSyllable[]; // 3..10, sequential, gaps >= 15 ms
  readonly durationSec: number;  // end of the last syllable, <= 2.0
}

export interface BirdEvent {
  readonly onsetSec: number;     // absolute offset from planning start
  readonly songs: readonly BirdSong[]; // [call] or [call, response]
  readonly endSec: number;       // onsetSec + end of the last song
}

export interface ActivityProfile {
  readonly ioiMinS: number;
  readonly ioiMaxS: number;
  readonly responseProb: number;
  readonly weights: Readonly<Record<BirdTemplateId, number>>; // sum 1
  readonly gainScale: number;    // (0, 1]
  readonly distMinM: number;
  readonly distMaxM: number;
}

export interface SyllableCurves {
  readonly freq: Float32Array;   // fundamental instantaneous frequency, Hz
  readonly gain: Float32Array;   // envelope incl. flutter; first and last exactly 0
}

export interface DistanceControl {
  readonly dryGain: number;      // (0, 1]
  readonly sendGain: number;     // [0.35, 0.6]
  readonly cutoffHz: number;     // before the sample-rate clamp
}

export function isBirdActivity(v: unknown): v is BirdActivity;
export function syllableFrequencyAt(s: BirdSyllable, tSec: number): number; // contour + trill
export function syllableGainAt(s: BirdSyllable, tSec: number): number;      // envelope x flutter
export function syllableCurves(s: BirdSyllable): SyllableCurves;
export function carsonBounds(s: BirdSyllable): { readonly lo: number; readonly hi: number };
export function songCarsonBounds(song: BirdSong): { readonly lo: number; readonly hi: number };
export function harmonicAllowed(song: BirdSong, sampleRate: number): boolean;
export function birdDistanceControl(distanceM: number): DistanceControl;
export function onePoleCoefficient(cutoffHz: number, sampleRate: number): number; // p in [0, 1)
export function generateReverbImpulse(seed: number, sampleRate: number): readonly [Float32Array, Float32Array];
export function planBirdEvents(seed: number, horizonSec: number, activity: BirdActivity): BirdEvent[];
export function completionCueSong(seed: number, index: number): BirdSong;
```

### Component 2: `src/math/audioMath.ts` (bound update only)

Adds `HARMONIC_MAX_GAIN`, `BIRD_DRY_MAX`, `BIRD_SEND_MAX`, `REVERB_L1`; redefines `BIRD_VOICE_PEAK` and `BIRD_PEAK`. `computeSafeMix` and `worstCaseAmplitude` keep their code and use the new `BIRD_PEAK`. The old bird planner and delay helpers are removed in the cleanup task (N9).

### Component 3: `src/audio/soundscape.ts` (graph, scheduler, API)

- `LoopBuffers` gains `reverb: AudioBuffer` (2 channels), filled by `createLoopBuffers` from `generateReverbImpulse(seed ^ REVERB_SEED_SALT, ctx.sampleRate)`.
- `buildAudioGraph` creates `birds.gain` (layer) and `birds.reverb` (`ConvolverNode`, `normalize = false` set before `buffer`), connects `reverb -> birds.gain -> master`, and drops `delay`, `feedback`, `wet`, `bus`, `feedbackGain`, and the `delayFeedback`/`delayTimeSec` config fields.
- `scheduleBirdSong(graph, song, startTime): number | null` and `scheduleBirdEvent(graph, event, startTime): number | null` replace `scheduleBirdPhrase`; both return the context time at which the last syllable ends.
- The scheduler plans with `planBirdEvents(chunkSeed, BIRD_PLAN_CHUNK_S, activity)`; `setBirdActivity` and `getBirdActivity` are added to `SoundscapeApi`.
- The completion cue uses `completionCueSong(seed, cueCount)` with the existing `CUE_DELAY_S` and `CUE_GAP_S` logic.

### Component 4: `scripts/verify-audio.mjs`

Uses `planBirdEvents(seed, 600, 'day')` and `scheduleBirdEvent` for the full-mix and bird-solo renders, and adds the spectral check of Requirement 8.2.

## Data Models

### Constants (`src/math/birdSong.ts`)

```typescript
export const SYLLABLE_MIN_S = 0.02;
export const SYLLABLE_MAX_S = 0.25;
export const SYLLABLE_GAP_MIN_S = 0.015;
export const ATTACK_MIN_S = 0.003;
export const RELEASE_MIN_S = 0.005;
export const EDGE_MAX_FRACTION = 0.9;        // attack + release <= 0.9 * duration
export const SWEEP_RATIO_MAX = 2.0;           // max/min contour frequency within a syllable
export const TRILL_RATE_MIN = 15, TRILL_RATE_MAX = 40, TRILL_DEPTH_MAX = 0.08;
export const FLUTTER_RATE_MIN = 10, FLUTTER_RATE_MAX = 30, FLUTTER_DEPTH_MAX = 0.35;
export const BIRD_SYL_FREQ_MIN = 1500;        // Carson-inclusive band of every fundamental
export const BIRD_SYL_FREQ_MAX = 7000;        // < 0.45 * 22050 = 9922.5 at every supported rate
export const CURVE_RATE_HZ = 1000;
export const CURVE_MIN_POINTS = 16;
export const PHRASE_SYLLABLES_MIN = 3, PHRASE_SYLLABLES_MAX = 10;
export const PHRASE_MAX_S = 2.0;
export const PHRASE_PITCH_JITTER = 0.04;      // per-phrase pitch factor in [0.96, 1.04]
export const PHRASE_TEMPO_JITTER = 0.08;      // per-phrase tempo factor in [0.92, 1.08]
export const SINGER_PITCH_RANGE = [0.92, 1.08] as const;
export const SINGER_TEMPO_RANGE = [0.87, 1.15] as const;
export const SINGER_PAN_MIN = 0.2;            // |pan| in [0.2, BIRD_PAN_MAX = 0.75]
export const SINGER_DIST_SEPARATION_M = 6;
export const RESPONSE_GAP_MIN_S = 0.35, RESPONSE_GAP_MAX_S = 0.9;
export const BIRD_EVENT_GAP_S = 0.3;
export const BIRD_EVENT_MAX_S = 2 * PHRASE_MAX_S + RESPONSE_GAP_MAX_S; // 4.9
export const BIRD_DIST_MIN_M = 8, BIRD_DIST_MAX_M = 60;
export const DIST_GAIN_EXPONENT = 0.35;       // dry = (8 / d)^0.35, 0.494 at 60 m (-6.1 dB); softened (user decision) so the average bird level drops only ~1-2 dB
export const SEND_NEAR = 0.35;                // send at 8 m; BIRD_SEND_MAX = 0.6 at 60 m
export const AIR_CUTOFF_NEAR_HZ = 12_000;
export const AIR_CUTOFF_EXPONENT = 0.5;       // cutoff = 12000 * (8 / d)^0.5, 4382 Hz at 60 m
export const REVERB_LEN_S = 1.2;
export const REVERB_T60_S = 0.9;
export const REVERB_PREDELAY_S = 0.007;
export const REVERB_EARLY_TAPS = 8;           // per channel, in [0.007, 0.06] s
export const REVERB_EARLY_SHARE = 0.4;        // share of the L1 budget in early taps
export const REVERB_VELVET_DENSITY = 250;     // pulses per second per channel, from 0.02 s
export const REVERB_END_FADE_S = 0.05;
export const CUE_GAIN_SCALE = 0.6, CUE_TIME_SCALE = 1.3, CUE_PAN_SCALE = 0.5, CUE_DISTANCE_M = 20;
```

### Constants (`src/math/audioMath.ts`)

```typescript
export const HARMONIC_MAX_GAIN = 0.12;        // -18.4 dB relative to the fundamental
export const BIRD_VOICE_PEAK = 1 + HARMONIC_MAX_GAIN;   // 1.12
export const BIRD_DRY_MAX = 1;
export const BIRD_SEND_MAX = 0.6;
export const REVERB_L1 = 1;
export const BIRD_PEAK = BIRD_VOICE_PEAK * (BIRD_DRY_MAX + BIRD_SEND_MAX * REVERB_L1); // 1.792
```

`BIRD_PEAK` drops from 1.8182 to 1.792, so the bird node gain at full slider rises from 0.1375 to 0.1395 (+0.13 dB). The provable ceiling is unchanged.

### Templates

All frequencies are the contour centre before singer and phrase pitch factors. Each template's draws are then fitted into the Carson-inclusive band `[1500, 7000]` by a uniform per-syllable scale (see `fitSyllable`).

| Template | Syllables | Syllable (ms) | Gap (ms) | Centre (Hz) | Contours | Trill p / rate / depth | Flutter p / rate / depth | Harmonic | Phrase shape |
|---|---|---|---|---|---|---|---|---|---|
| `warbler` | 6-10 | 25-70 | 15-45 | 3800-5600 | up, down | 0.7 / 25-40 / 0.03-0.07 | 0.2 / 15-30 / 0.05-0.25 | 0.03-0.08 | step ratio per syllable in [0.97, 1.03] (a rising or falling series) |
| `thrush` | 3-6 | 120-250 | 60-180 | 1800-3600 | chevron, flat, up | 0.25 / 15-25 / 0.02-0.04 | 0.5 / 10-20 / 0.10-0.35 | 0.06-0.12 | step ratio per syllable in [0.84, 1.19] (about +/-3 semitones) |
| `whistle` | 3-4 | 150-250 | 120-260 | 2600-4000 | flat (bend <= 3%) | none | 0.15 / 10-15 / 0.05-0.15 | 0.02-0.05 | alternating high/low ("fee-bee"), low = high x [0.80, 0.90] |
| `chip` | 3-6 | 20-45 | 120-300 | 4200-5600 (start) | down, end/start in [0.6, 0.8] | none | none | 0.05-0.10 | near-constant pitch, ratio per chip in [0.98, 1.02] |

Envelope per syllable: attack fraction in `[0.08, 0.35]`, release fraction in `[0.20, 0.60]`, then `attackSec = max(ATTACK_MIN_S, frac * dur)`, `releaseSec = max(RELEASE_MIN_S, frac * dur)`, and both are scaled down together if their sum exceeds `0.9 * dur`. Peak gain per syllable is drawn in `[0.6, 1]` and multiplied by the activity `gainScale`.

Truncation: after singer and phrase tempo factors, each syllable duration is clamped into `[0.02, 0.25]` s and each gap to at least 15 ms. Trailing syllables are then dropped while the song is longer than `PHRASE_MAX_S` and has more than 3 syllables. The longest 3-syllable song (thrush, 3 x 0.25 + 2 x 0.18 x 1.242 tempo) is 1.20 s, so 3 syllables always fit.

### Activity profiles

| Activity | IOI (s) | Response p | Weights warbler / thrush / whistle / chip | Gain scale | Distance (m) |
|---|---|---|---|---|---|
| `dawn` | 2.5-7 | 0.35 | 0.35 / 0.35 / 0.15 / 0.15 | 1.0 | 8-45 |
| `day` (default) | 5-14 | 0.20 | 0.30 / 0.25 / 0.25 / 0.20 | 1.0 | 8-50 |
| `dusk` | 7-18 | 0.15 | 0.15 / 0.50 / 0.20 / 0.15 | 0.85 | 10-55 |
| `night` | 45-120 | 0 | 0 / 0 / 0.60 / 0.40 | 0.5 | 30-60 |

Mean IOI rises strictly from dawn (4.75 s) to day (9.5 s) to dusk (12.5 s) to night (82.5 s). Night is nearly silent: about one soft, distant whistle or chip every 1.4 minutes. Crickets and other night sounds are spec 06.

## Key Functions with Formal Specifications

### `syllableFrequencyAt(s, t)` and `syllableCurves(s)`

With `u = t / s.durationSec` clamped to `[0, 1]`, the contour `C(u)` is:

- `up` / `down`: `startHz * (endHz / startHz) ^ (u ^ curve)` (exponential sweep with a power-law time warp).
- `chevron`: rise from `startHz` to `peakHz` over `[0, peakAt]` and fall to `endHz` over `[peakAt, 1]`, each segment an exponential interpolation driven by the cubic smoothstep `3v² - 2v³`.
- `flat`: `startHz * (endHz / startHz) ^ u` with `endHz / startHz` within `[0.97, 1.03]`.

`syllableFrequencyAt(s, t) = C(u) * (1 + trillDepth * sin(2π trillHz t))`.

`syllableGainAt(s, t) = peakGain * edge(t) * (1 - flutterDepth * (1 - cos(2π flutterHz t)) / 2)`, where `edge` is a raised-cosine rise over `attackSec`, 1 in between, and a raised-cosine fall over `releaseSec`. `edge(0) = edge(dur) = 0` exactly.

`syllableCurves(s)` samples both functions at `n = max(CURVE_MIN_POINTS, ceil(dur * CURVE_RATE_HZ) + 1)` evenly spaced points from `t = 0` to `t = dur` inclusive, and writes exactly `0` into the first and last gain points.

- **Postconditions**: `freq.length === gain.length === n`; `gain[0] === 0`, `gain[n-1] === 0`; every `gain[i]` in `[0, peakGain]`; every `freq[i]` within `carsonBounds(s)`; all finite.

### `carsonBounds(s)`, `songCarsonBounds(song)`, and `fitSyllable` (internal)

`carsonBounds(s) = { lo: min(C) * (1 - trillDepth) - trillHz, hi: max(C) * (1 + trillDepth) + trillHz }`, with `min(C)` and `max(C)` taken over `startHz`, `endHz`, and `peakHz` (the contour is monotone between those points). The planner's `fitSyllable` scales a syllable's three contour frequencies by one factor so `lo >= 1500` and `hi <= 7000` (a uniform scale keeps the contour shape). Because `SWEEP_RATIO_MAX = 2.0`, `TRILL_DEPTH_MAX = 0.08`, and the band ratio is 4.67, a fitting factor always exists.

### `harmonicAllowed(song, sampleRate)`

True iff `song.harmonicGain > 0` and `2 * songCarsonBounds(song).hi <= maxFrequency(sampleRate)`. At 22,050 Hz (`maxFrequency` 9922.5) songs above 4961 Hz drop the harmonic; at 44.1 and 48 kHz every planned song keeps it (`2 * 7000 = 14000 <= 18000`).

### `birdDistanceControl(d)`

With `d` clamped to `[8, 60]` (non-finite maps to 60) and `u = (d - 8) / 52`:

- `dryGain = (8 / d) ^ 0.35`: 1 at 8 m, 0.494 at 60 m.
- `sendGain = 0.35 + (0.6 - 0.35) * u`: 0.35 at 8 m, 0.6 at 60 m.
- `cutoffHz = 12000 * (8 / d) ^ 0.5`: 12000 Hz at 8 m, 4382 Hz at 60 m.

All three are continuous and monotone in `d`.

### `onePoleCoefficient(fc, sr)`

`p = exp(-2π * clampFrequency(fc, sr) / sr)`. A non-finite or non-positive `sr` returns 0 (pass-through). Postcondition: `p` in `[0, 1)`, so the filter `y[n] = (1 - p) x[n] + p y[n-1]` is stable, its impulse response is non-negative, and its L1 norm is exactly 1.

### `generateReverbImpulse(seed, sr)`

Builds two channels of `round(1.2 * sr)` samples from `mulberry32(seed)` and `mulberry32(seed ^ 0x5157)`:

1. Early reflections: 8 taps per channel at times uniform in `[0.007, 0.06]` s, random sign, amplitude `exp(-6.91 t / T60)` times a uniform factor in `[0.5, 1]`.
2. Velvet tail: from 0.02 s, one pulse per `1 / 250` s grid cell at a uniform position in the cell, random sign, amplitude `exp(-6.91 t / T60)`.
3. A raised-cosine fade over the last 50 ms.
4. Early taps are scaled so their L1 is `REVERB_EARLY_SHARE * REVERB_L1` and the tail so its L1 is the rest. The channel is then scaled once more by `(1 - 1e-6)` and stored as Float32; a final pass re-checks the Float32 L1 and rescales if needed.

- **Postconditions**: each channel L1 `<= REVERB_L1 = 1`; all samples finite; sample 0 is 0 (pre-delay); deterministic per seed and sample rate.
- **Expected wet level**: early part RMS about 0.16 and tail RMS about 0.08 per unit L1, so about -15 dB relative to a unit dry signal. A far bird (dry 0.49, send 0.6) has a wet-to-dry ratio of about -13 dB; a near bird (dry 1, send 0.35) about -24 dB.

### `planBirdEvents(seed, horizonSec, activity)`

1. A non-finite or negative horizon returns `[]`; a horizon above `BIRD_PLAN_MAX_HORIZON_S` is clamped. An invalid `activity` is treated as `day`.
2. Singers: for each template in fixed order, draw two birds from the stream. Bird 0 gets a pan sign `s = ±1` and `|pan|` in `[0.2, 0.75]`; bird 1 gets sign `-s`. Distances are drawn in the profile range; bird 1's distance is redrawn up to 8 times to be at least 6 m from bird 0, then shifted by 6 m toward the far side of the range if still too close. Each bird also gets a pitch factor and a tempo factor.
3. Events: `onset = 0`, `prevEnd = -Infinity`. Loop: draw `ioi` in the profile range; `onset = max(onset + ioi, prevEnd + BIRD_EVENT_GAP_S)`; stop if `onset > horizon`. Draw a template by weight, a singer (0 or 1), and build the call song. With `responseProb`, build a response song from the other singer of the same template at `call.durationSec + gap`, gap in `[0.35, 0.9]`. Set `prevEnd = onset + last song end`.
4. Prefix stability: the stop test happens before any draw for that event, so a longer horizon returns the same events plus more.

Because `BIRD_EVENT_MAX_S + BIRD_EVENT_GAP_S = 5.2` s, for `day` the `max` only matters when an event exceeds 4.7 s, and then the interval is at most 5.2 s, still inside `[5, 14]`. For `dawn` it can lengthen an interval beyond the drawn value, so dawn intervals lie in `[2.5, 7]` or are exactly `prevEnd + 0.3 - prevOnset`, which is at most 5.2 s. The property is therefore stated as: interval `>= ioiMin`, interval `<= max(ioiMax, BIRD_EVENT_MAX_S + BIRD_EVENT_GAP_S)`, and next onset `>= prevEnd + 0.3`.

### `completionCueSong(seed, index)`

Deterministic per `(seed, index)`: a separate stream `mulberry32((seed ^ 0xc0ffee) + index * 0x9e3779b1)` picks `thrush` or `whistle`, builds one song with trill disabled, multiplies every gap and syllable duration by `CUE_TIME_SCALE = 1.3` (durations clamped to 0.25 s, total still `<= 2.0` s), multiplies every peak gain by `CUE_GAIN_SCALE = 0.6`, uses pan `±0.75 * CUE_PAN_SCALE` at most (so `|pan| <= 0.375`), `distanceM = 20`, and `onsetSec = 0`.

### `scheduleBirdSong(graph, song, startTime)`

1. Return `null` if the graph is disposed or the song has no syllables. `t0 = max(startTime, ctx.currentTime)`.
2. Compute `birdDistanceControl(song.distanceM)` and `p = onePoleCoefficient(cutoffHz, sr)`. Create the `IIRFilterNode([1 - p], [1, -p])`, the panner (`pan` clamped to `[-1, 1]`), the dry gain (`dryGain`), and the send gain (`sendGain`). Wire `env -> air -> panner -> dry -> birds.gain` and `air -> send -> birds.reverb`.
3. Create the fundamental sine oscillator. Set `frequency.value` to the first syllable's first clamped curve value and `env.gain.value = 0`. For each syllable, call `frequency.setValueCurveAtTime(clamped freq curve, t0 + startSec, durationSec)` and `env.gain.setValueCurveAtTime(gain curve, t0 + startSec, durationSec)`. Every frequency value goes through `clampFrequency(v, sr)`.
4. If `harmonicAllowed(song, sr)`, create a second sine oscillator with the doubled clamped curves through a gain of `harmonicGain` into `env`.
5. Start the oscillators at `t0`, stop them `BIRD_STOP_PAD_S` after the last syllable ends; on `ended` disconnect every node of the song. Track oscillators in the graph's voice set so `dispose()` stops them.
6. Return `t0 + song.durationSec`.

`scheduleBirdEvent(graph, event, startTime)` calls `scheduleBirdSong` for each song at `startTime + song.onsetSec` and returns the last end time.

Curve segments never overlap because consecutive syllables have a gap of at least 15 ms, which `setValueCurveAtTime` requires.

### Soundscape scheduler and activity

- State: `activity: BirdActivity = 'day'`, recorded while locked.
- `planChunk(epoch)` calls `planBirdEvents(chunkSeed, BIRD_PLAN_CHUNK_S, activity)`. `tickBirds` is unchanged in structure; it uses `event.onsetSec`, `scheduleBirdEvent`, and `birdBusyUntil`. A planned event whose onset is before `birdBusyUntil` is dropped, as today.
- `setBirdActivity(a)`: ignore if `!isBirdActivity(a)` or `a === activity` or disposed. Otherwise set `activity`; if the scheduler is running, replace the plan with `planChunk(max(ctx.currentTime, birdBusyUntil + BIRD_EVENT_GAP_S))`. Events already handed to the engine (the 1 s look-ahead) stay.
- `getBirdActivity()` returns `activity`.
- The completion cue keeps `at = max(now + CUE_DELAY_S, birdBusyUntil + CUE_GAP_S)` and updates `birdBusyUntil`, so it never overlaps a song.

## Error Handling

- **Invalid activity**: `setBirdActivity` ignores it; the planner treats it as `day`. No warning, because spec 06 may pass values from user state.
- **Missing `IIRFilterNode`, `ConvolverNode`, or `setValueCurveAtTime`** (very old engines): `buildAudioGraph` throws inside `unlock()`, which already tears down and stays locked with one warning (spec 04 path). All target browsers (Chromium, Firefox, Safari 14.1+) support these.
- **`setValueCurveAtTime` overlap error**: prevented by the gap invariant; `scheduleBirdSong` wraps the scheduling in `try`, and on an exception disconnects the song's nodes and returns `null`, so a bad song is skipped.
- **Non-finite numbers**: distance, cutoff, sample rate, and pan are clamped or replaced with safe defaults by the pure helpers.

## Correctness Properties

*A property is a characteristic or behavior that should hold true across all valid executions of a system-essentially, a formal statement about what the system should do. Properties serve as the bridge between human-readable specifications and machine-verifiable correctness guarantees.*

### Property 1: Planned syllables are in spec

For any seed, any Bird_Activity, and any horizon in `[0, 3600]` s, every syllable of every planned song has a duration in `[0.02, 0.25]` s, a valid contour shape with max/min contour frequency `<= 2.0`, a trill that is either off or has rate in `[15, 40]` Hz and depth in `(0, 0.08]`, a flutter that is either off or has rate in `[10, 30]` Hz and depth in `(0, 0.35]`, a peak gain in `(0, 1]`, and a Carson bound within `[1500, 7000]` Hz; every song's harmonic gain is in `[0, 0.12]`.

**Validates: Requirements 1.1, 1.2, 1.3, 1.4, 1.5, 5.1**

### Property 2: Envelope curves start and end at zero and stay bounded

For any syllable with in-range fields (generated directly, not only from the planner), `syllableCurves` returns frequency and gain arrays of equal length `max(16, ceil(dur * 1000) + 1)`, the gain is exactly 0 at the first and last point, every gain value is in `[0, peakGain]`, the attack is at least 3 ms and the release at least 5 ms, and every value is finite.

**Validates: Requirements 1.6, 1.7, 1.8**

### Property 3: Every instantaneous frequency is in band at every sample rate

For any planned song and any sample rate in `[22050, 96000]`, every value of every fundamental frequency curve lies within the syllable's Carson bound and within `[40, min(18000, 0.45 * sampleRate)]`; and `harmonicAllowed(song, sampleRate)` is true only when twice the song's upper Carson bound is at most `min(18000, 0.45 * sampleRate)`, so every doubled curve value is also in band.

**Validates: Requirements 5.1, 5.2, 5.3**

### Property 4: Songs and events are well formed

For any seed, Bird_Activity, and horizon, every song has 3 to 10 sequential syllables with gaps of at least 15 ms and a total duration of at most 2.0 s, a distance in the profile range within `[8, 60]` m, and a template that has non-zero weight in the profile; every song's syllable durations, gaps, centre pitches, and modulation ranges lie within its template's ranges widened by the singer and phrase factors; every response song uses the same template and the other singer, starts 0.35 to 0.9 s after the call ends; and the two singers of each template have opposite pan signs, `|pan|` in `[0.2, 0.75]`, and distances at least 6 m apart.

**Validates: Requirements 2.1, 2.2, 2.4, 2.5, 3.1**

### Property 5: Event timing follows the activity and songs never overlap

For any seed, Bird_Activity, and horizon, event onsets are increasing, the first onset is in `[ioiMin, ioiMax]`, every inter-onset interval is at least `ioiMin` and at most `max(ioiMax, 5.2)` (exactly within `[5, 14]` for `day`), every event starts at least 0.3 s after the previous event ends, every onset is at most the horizon, and across the whole plan no two songs overlap in time. The profile mean intervals are strictly increasing from dawn to day to dusk to night.

**Validates: Requirements 4.1, 4.2, 6.3**

### Property 6: Planning is deterministic and prefix-stable

For any seed, Bird_Activity, and horizons `h1 <= h2`, `planBirdEvents(seed, h1, a)` deep-equals itself on a second call and equals the first `planBirdEvents(seed, h1, a).length` events of `planBirdEvents(seed, h2, a)`.

**Validates: Requirements 2.6**

### Property 7: Distance and air filter are monotone and gain-bounded

For any distances `d1 <= d2` (including non-finite and out-of-range values, which are clamped), `birdDistanceControl` gives `dryGain(d1) >= dryGain(d2)` with `dryGain` in `(0, 1]` and equal to 1 at 8 m, `sendGain(d1) <= sendGain(d2)` with `sendGain` in `[0.35, 0.6]`, and `cutoffHz(d1) >= cutoffHz(d2)` in `[4382, 12000]` Hz (within 1 Hz); and for any cutoff and any sample rate in `[22050, 96000]`, `onePoleCoefficient` returns `p` in `[0, 1)`, so the one-pole impulse response `(1 - p) p^n` is non-negative with an L1 norm of 1 (checked numerically to within `1e-9` over a truncated sum).

**Validates: Requirements 3.2, 3.3, 5.4**

### Property 8: The reverb impulse is bounded and deterministic

For any seed and any sample rate in `[22050, 96000]`, `generateReverbImpulse` returns two channels of `round(1.2 * sampleRate)` finite samples, sample 0 of each channel is 0, each channel's L1 norm is at most 1, the two channels differ, and a second call with the same arguments returns identical arrays.

**Validates: Requirements 3.5**

### Property 9: The bird peak bound holds and the ceiling is unchanged

For any planned song, every syllable's voice amplitude bound `max(gain curve) * (1 + harmonicGain)` is at most `BIRD_VOICE_PEAK = 1.12`; for any distance, `dryGain + sendGain * REVERB_L1 <= BIRD_DRY_MAX + BIRD_SEND_MAX * REVERB_L1 = 1.6`; `BIRD_PEAK` equals `1.12 * 1.6 = 1.792`; and for any layer levels (including non-finite) and mute flag, `worstCaseAmplitude(computeSafeMix(levels, muted)) <= 0.85`.

**Validates: Requirements 6.1, 6.2**

### Property 10: The completion cue is soft and in spec

For any seed and cue index in `[0, 1000]`, `completionCueSong` is deterministic, uses the `thrush` or `whistle` template, has every trill off, `|pan| <= 0.375`, distance 20 m, onset 0, 3 to 10 syllables with durations in `[0.02, 0.25]` s and a total of at most 2.0 s, a Carson bound within `[1500, 7000]` Hz, and every syllable peak gain at most `0.6`.

**Validates: Requirements 7.5, 7.6**

### Property 11: Activity validation is total

For any JavaScript value, `isBirdActivity` returns true exactly for the four strings `dawn`, `day`, `dusk`, and `night`.

**Validates: Requirements 4.6**

## Testing Strategy

### Property-based tests (fast-check, at least 100 runs each)

Each test is tagged `Feature: 04b-natural-birdsong, Property N: <title>`. Seeds are 32-bit integers, sample rates are drawn from `[22050, 96000]`, activities from the four values, horizons from `[0, 3600]` s (plans are cheap: about 400 day events per hour).

- `tests/pbt/birdSyllable.pbt.test.ts`: Properties 1, 2, 3.
- `tests/pbt/birdSong.pbt.test.ts`: Properties 4, 5, 6, 10, 11.
- `tests/pbt/birdSpace.pbt.test.ts`: Properties 7, 8, 9. Reverb runs use reduced run counts at 96 kHz only if needed for time, never below 100 in total.
- Existing spec 04 tests: `audio.pbt.test.ts` Property 1 (safe mix) keeps running; its Property 6 (feedback) is replaced by Property 9; the bird parts of `audioBirdCreek.pbt.test.ts` (Property 5) and `audioFreq.pbt.test.ts` (bird note band) are replaced by Properties 1, 3, 5, and 6. Creek and wind properties stay untouched.

### Unit tests

`tests/unit/birdSong.test.ts` (examples): the template and activity tables match the design; `day` is `[5, 14]`; `BIRD_PEAK` is 1.792; `birdSong.ts` imports nothing outside `src/math/`; a fixed-seed day plan over 3600 s has a response fraction within `[0.12, 0.28]` (expected 0.20).

`tests/unit/soundscape.test.ts` (fake `BaseAudioContext`, extended with `createConvolver`, `createIIRFilter`, and `setValueCurveAtTime` recording):

- The graph has a `ConvolverNode` with `normalize === false` set before `buffer`, a 2-channel 1.2 s impulse, `reverb -> birds.gain`; it has no `DelayNode`; node types are only the allowed list.
- `scheduleBirdSong` creates 1 or 2 oscillators, one `IIRFilterNode` with coefficients `[1 - p]` and `[1, -p]`, uses `setValueCurveAtTime` for frequency and gain with non-overlapping segments, never calls `setValueCurveAtTime` with a frequency outside the band, and disconnects everything on `ended`.
- The harmonic oscillator is omitted at 22,050 Hz for a song whose upper Carson bound exceeds 4961 Hz.
- `setBirdActivity`: default `day`; locked call is recorded and used at unlock; invalid values are ignored; a change while running re-plans after `birdBusyUntil + 0.3` and keeps already scheduled events; `getBirdActivity` reflects it.
- Micro-break duck still ramps `birds.gain` to 0.2x (the reverb return is downstream, so it ducks too); the completion cue does not overlap a scheduled song; `dispose()` stops bird oscillators and disconnects the convolver.
- Existing wind, creek, lifecycle, ramp, and compressor tests keep passing unchanged.

### Headless verification

`scripts/verify-audio.mjs` keeps its checks (no context before the gesture, running after it, offline peak `<= 0.87`, no NaN, every solo non-silent) with the new event scheduling, and adds the spectral check of Requirement 8.2 on the `solo-birds` render: 1024-point Hann-windowed FFT frames with hop 512 at 48 kHz, voiced when frame RMS `>= 0.005`, dominant bin in 1 to 8 kHz. The thresholds (20 voiced frames, 600 Hz p10-p90 spread, 25% of voiced pairs moving by at least 2 bins, about 94 Hz) are set at about two thirds of the values measured on the seeded render; the measured values are printed on every run. A steady 3 kHz tone gives a spread near 0 and a moving fraction near 0, so it fails.

## Dependencies

- Web Audio API: `ConvolverNode`, `IIRFilterNode`, `AudioParam.setValueCurveAtTime` (all in the current Web Audio spec and in Chromium, Firefox, and Safari 14.1+).
- `src/math/prng.ts` (`mulberry32`) and `src/math/audioMath.ts` (`clampFrequency`, `maxFrequency`, bounds).
- fast-check and Vitest (already present). No new runtime dependency.