/**
 * Pure DSP math for the Little Nature soundscape (spec 04).
 * No Web Audio, `three`, or DOM imports: everything here is deterministic and
 * property-testable without a browser. Imports only from `src/math/`.
 *
 * Sections:
 *   1. Data types
 *   2. Constants
 *   3. Noise generation and normalization   (task 1.2)
 *   4. Seamless loops                       (task 1.3)
 *   5. Frequency clamps and wind LFO        (task 1.4)
 *   6. Bird planner                         (task 1.5)
 *   7. Creek map, safe mix, ramp helpers    (task 1.6)
 */
// Consumed by the noise generators and bird planner (tasks 1.2, 1.5) and the creek map (task 1.6).
import { mulberry32 } from './prng';
import { cxOf } from './terrainHeight';

// ---------------------------------------------------------------------------
// 1. Data types
// ---------------------------------------------------------------------------

export type SoundLayer = 'wind' | 'creek' | 'birds';
export type SoundscapeStatus = 'locked' | 'starting' | 'running' | 'suspended' | 'muted';

/** Per-layer slider levels in [0, 1]. */
export interface LayerLevels {
  readonly wind: number;
  readonly creek: number;
  readonly birds: number;
}

/** Output of the safe-mix solver: linear node gains, all finite and >= 0. */
export interface SafeMix {
  readonly master: number; // <= 1
  readonly wind: number;
  readonly creek: number;
  readonly birds: number;
}

/** One bird note within a phrase. */
export interface BirdNote {
  readonly startSec: number; // offset from the phrase onset
  readonly durationSec: number;
  readonly freqHz: number; // in [BIRD_FREQ_MIN, BIRD_FREQ_MAX], clamped to the Nyquist margin
  readonly peakGain: number; // in (0, 1]; the envelope starts and ends at 0
}

/** One scheduled bird phrase. */
export interface BirdPhrase {
  readonly onsetSec: number; // absolute offset from planning start; inter-onset in [5, 14] s
  readonly pan: number; // in [-1, 1]
  readonly notes: readonly BirdNote[]; // 2 or 3 notes
}

/** Creek geometry mapped to audio controls. */
export interface CreekControl {
  readonly gainFactor: number; // in [0, 1]
  readonly pan: number; // in [-1, 1]
}

/** Camera pose as plain numbers (no three.js types). */
export interface CameraPose {
  readonly x: number;
  readonly z: number;
  readonly yaw: number; // radians about world Y
}

// ---------------------------------------------------------------------------
// 2. Constants
// ---------------------------------------------------------------------------

// Noise and loops (D1, D2)
export const NORM_TARGET = 0.95;
export const LOOP_LEN_S = 6;
export const CROSSFADE_S = 0.75;

/**
 * Max |last - first| sample step across the loop wrap (Requirement 2.2).
 * Not pinned in the design. With the equal-power crossfade the wrap step is just
 * one adjacent-sample step of the raw noise, so the bound must sit above the
 * largest natural step of NORM_TARGET-normalized pink noise. A scratch probe over
 * 150 seeds and sample rates in [22050, 96000] measured a worst wrap step of
 * ~0.33 (pink) and ~0.10 (brown); 0.5 leaves margin while still rejecting a
 * hard discontinuity (which can reach 2 * NORM_TARGET = 1.9).
 */
export const SEAM_SAMPLE_TOL = 0.5;

/**
 * Total length of the RMS window that straddles the wrap seam (half on each side),
 * compared against the whole-loop RMS for Requirement 2.3. Not pinned in the design;
 * 0.5 s is long enough to average out the natural short-term RMS wander of 1/f noise.
 */
export const SEAM_RMS_WINDOW_S = 0.5;

/**
 * Max absolute difference between the seam-window RMS and the loop-interior RMS
 * (Requirement 2.3). Not pinned in the design. The same probe measured a worst
 * difference of ~0.03 (interior RMS ~0.2) with a SEAM_RMS_WINDOW_S window; a
 * linear-fade dip or an un-faded seam bump is larger, so 0.1 keeps ~3x margin.
 */
export const SEAM_RMS_TOL = 0.1;

// Frequency bounds (D5)
export const FREQ_MIN = 40;
export const FREQ_MAX = 18_000;
export const NYQUIST_MARGIN = 0.45; // usable band is below 0.45 * sampleRate

// Master ceiling and layer budgets (D3)
export const MASTER_CEILING = 0.85;
export const WIND_BUDGET = 0.34;
export const CREEK_BUDGET = 0.26;
export const BIRD_BUDGET = 0.25; // WIND + CREEK + BIRD = 0.85

// Feedback stability (D4)
export const DELAY_FEEDBACK_MAX = 0.45; // 1/(1-0.45) = 1.8182

// Ramps and update rates (D6, D8)
export const RAMP_TAU = 0.25; // setTargetAtTime time constant, seconds
export const MIN_RAMP_S = 0.5; // floor for every control ramp
export const PARAM_UPDATE_HZ = 10;
export const MB_DUCK_TAU = 2.0; // long micro-break duck/restore time constant

// Bird planner
export const BIRD_IOI_MIN_S = 5;
export const BIRD_IOI_MAX_S = 14;
export const BIRD_FREQ_MIN = 2_200;
export const BIRD_FREQ_MAX = 4_200;
export const BIRD_NOTES_MIN = 2;
export const BIRD_NOTES_MAX = 3;
export const BIRD_ATTACK_S = 0.02;
export const BIRD_RELEASE_S = 0.35;

// Wind LFO cutoff breathing
export const WIND_CUTOFF_MIN = 220;
export const WIND_CUTOFF_MAX = 750;
export const WIND_LFO_MIN_S = 12;
export const WIND_LFO_MAX_S = 20;

// Creek proximity: gainFactor reaches its floor by this horizontal distance (world units).
export const CREEK_FAR = 60;

// Default layer levels (biophilic-audio steering)
export const DEFAULT_LEVELS: LayerLevels = Object.freeze({ wind: 0.35, creek: 0.22, birds: 0.18 });

// Per-layer peak bounds used by computeSafeMix (D3). The design pins these values;
// the reasoning: noise beds are normalized to NORM_TARGET (0.95) and pass through
// unity-gain biquads, so 1.0 is a conservative per-layer bound; a bird voice peaks
// at peakGain <= 1; the feedback delay amplifies by at most 1/(1-fb) (D4).
export const WIND_PEAK = 1.0;

/** Max |pan| of the creek (not pinned); a subset of [-1, 1] that avoids a hard-panned bed. */
export const CREEK_PAN_MAX = 0.8;

/**
 * Creek peak bound per output channel, including the StereoPannerNode (accepted design change).
 * For stereo input the Web Audio StereoPanner equal-power law does not just scale channels, it
 * folds one channel into the other. With pan p in [-1, 1]:
 *   p <= 0, x = p + 1:  outL = inL + inR * cos(x * π/2),  outR = inR * sin(x * π/2)
 *   p >  0, x = p:      outL = inL * cos(x * π/2),        outR = inR + inL * sin(x * π/2)
 * Since cos((p + 1) * π/2) = sin(-p * π/2), the louder output channel is bounded by
 * (1 + sin(|p| * π/2)) times the per-channel input peak. Each creek channel is normalized to
 * NORM_TARGET (0.95 <= 1) and passes a unity-gain Butterworth lowpass, and |p| <= CREEK_PAN_MAX,
 * so the bound is 1 + sin(CREEK_PAN_MAX * π/2) ≈ 1.951. Budgets stay unchanged; the creek node
 * gain shrinks by this factor so the creek's worst case still fits CREEK_BUDGET.
 */
export const CREEK_PEAK = 1 + Math.sin((CREEK_PAN_MAX * Math.PI) / 2);
export const BIRD_VOICE_PEAK = 1.0;
export const BIRD_PEAK = BIRD_VOICE_PEAK / (1 - DELAY_FEEDBACK_MAX); // 1.8182

// ---------------------------------------------------------------------------
// 3. Noise generation and normalization (task 1.2)
// ---------------------------------------------------------------------------

/** Brown-noise leaky-integrator pole (per sample). Below 1 so the integrator cannot drift unboundedly. */
export const BROWN_LEAK = 0.995;
/** One-pole DC-removal high-pass coefficient (per sample); ~8 Hz corner at 48 kHz. */
export const BROWN_DC_POLE = 0.999;

/** Validates a buffer length: a finite integer >= 1, else throws a RangeError. */
function assertLength(length: number): void {
  if (!Number.isInteger(length) || length < 1) {
    throw new RangeError(`noise length must be an integer >= 1, got ${length}`);
  }
}

/**
 * Peak-normalizes `raw` (computed in float64) so its absolute peak equals `target`, and
 * returns a Float32Array. An all-zero (or non-finite-peak) signal returns all zeros.
 * Each scaled value is clamped to [-target, target] before Float32 rounding, and
 * Math.fround(0.95) < 0.95, so the stored samples never exceed the target.
 */
export function normalizePeak(raw: ArrayLike<number>, target: number = NORM_TARGET): Float32Array {
  const n = raw.length;
  const out = new Float32Array(n);
  let peak = 0;
  for (let i = 0; i < n; i++) {
    const a = Math.abs(raw[i]!);
    if (a > peak) peak = a;
  }
  if (!(peak > 0) || !Number.isFinite(peak) || !(target > 0)) return out;
  const k = target / peak;
  for (let i = 0; i < n; i++) {
    const v = raw[i]! * k;
    out[i] = v > target ? target : v < -target ? -target : v;
  }
  return out;
}

/**
 * Pink (1/f) noise: Paul Kellet's refined 7-state filter (b0..b6) with 0.11 scaling,
 * driven by white noise in [-1, 1) from `mulberry32(seed)`, then peak-normalized to
 * NORM_TARGET. All poles are below 1 in magnitude, so the states stay finite.
 */
export function generatePinkNoise(seed: number, length: number): Float32Array {
  assertLength(length);
  const rng = mulberry32(seed);
  const raw = new Float64Array(length);
  let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0;
  for (let i = 0; i < length; i++) {
    const w = rng() * 2 - 1;
    b0 = 0.99886 * b0 + w * 0.0555179;
    b1 = 0.99332 * b1 + w * 0.0750759;
    b2 = 0.969 * b2 + w * 0.153852;
    b3 = 0.8665 * b3 + w * 0.3104856;
    b4 = 0.55 * b4 + w * 0.5329522;
    b5 = -0.7616 * b5 - w * 0.016898;
    raw[i] = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + w * 0.5362) * 0.11;
    b6 = w * 0.115926;
  }
  return normalizePeak(raw);
}

/**
 * Brown (1/f^2) noise: a leaky integrator of white noise from `mulberry32(seed)`, followed
 * by a one-pole DC-removal high-pass. The exact residual mean is then subtracted so the
 * buffer mean is zero regardless of length (Requirement 1.6), and the result is
 * peak-normalized to NORM_TARGET (scaling preserves the zero mean).
 */
export function generateBrownNoise(seed: number, length: number): Float32Array {
  assertLength(length);
  const rng = mulberry32(seed);
  const raw = new Float64Array(length);
  let integ = 0;
  let prevInteg = 0;
  let hp = 0;
  let sum = 0;
  for (let i = 0; i < length; i++) {
    const w = rng() * 2 - 1;
    integ = BROWN_LEAK * integ + w;
    hp = BROWN_DC_POLE * (hp + integ - prevInteg);
    prevInteg = integ;
    raw[i] = hp;
    sum += hp;
  }
  const mean = sum / length;
  for (let i = 0; i < length; i++) raw[i] = raw[i]! - mean;
  return normalizePeak(raw);
}

// ---------------------------------------------------------------------------
// 4. Seamless loops (task 1.3)
// ---------------------------------------------------------------------------

/** Raw-noise length that `buildSeamlessLoop` expects: `round((LOOP_LEN_S + CROSSFADE_S) * sampleRate)`. */
export function seamlessRawLength(sampleRate: number): number {
  return Math.round((LOOP_LEN_S + CROSSFADE_S) * sampleRate);
}

/**
 * Builds a click-free `LOOP_LEN_S` loop from raw noise of `seamlessRawLength(sampleRate)`
 * samples (D2). With L = loop samples and F = crossfade samples, the tail `raw[L .. L+F)`
 * is crossfaded onto the head `raw[0 .. F)` with an equal-power pair:
 *
 *   out[i] = raw[i] * sin(θ) + raw[L + i] * cos(θ),  θ = (π/2) * i / F,  for i < F
 *   out[i] = raw[i],                                                     for F <= i < L
 *
 * At i = 0 the output is exactly raw[L], the sample that follows raw[L - 1] = out[L - 1],
 * so the wrap step is one natural adjacent-sample step. At i = F the fade has fully handed
 * over to raw[F]. The two overlapped halves are uncorrelated noise, so their powers add
 * (sin² + cos² = 1) and the level stays flat across the seam; a linear fade would dip.
 *
 * Amplitude: an equal-power sum of two NORM_TARGET-bounded signals can reach
 * √2 * NORM_TARGET ≈ 1.34. If the crossfaded loop peaks above NORM_TARGET, the whole loop
 * is scaled uniformly back to NORM_TARGET (no hard clipping, and a uniform scale keeps the
 * seam continuous). The loop is never boosted. Every output sample is therefore finite and
 * within [-NORM_TARGET, NORM_TARGET] ⊂ [-1, 1].
 *
 * Throws a RangeError if `sampleRate` is not finite and positive, if the loop or fade would
 * be shorter than one sample, or if `raw` is shorter than `seamlessRawLength(sampleRate)`.
 * Extra trailing samples beyond that length are ignored.
 */
export function buildSeamlessLoop(raw: ArrayLike<number>, sampleRate: number): Float32Array {
  if (!Number.isFinite(sampleRate) || !(sampleRate > 0)) {
    throw new RangeError(`sampleRate must be finite and > 0, got ${sampleRate}`);
  }
  const loopLen = Math.round(LOOP_LEN_S * sampleRate);
  const expected = seamlessRawLength(sampleRate);
  const fadeLen = expected - loopLen;
  if (loopLen < 1 || fadeLen < 1) {
    throw new RangeError(`sampleRate ${sampleRate} is too low to build a loop`);
  }
  if (raw.length < expected) {
    throw new RangeError(`raw length must be >= ${expected} at ${sampleRate} Hz, got ${raw.length}`);
  }

  const mixed = new Float64Array(loopLen);
  const halfPi = Math.PI / 2;
  for (let i = 0; i < loopLen; i++) {
    const head = raw[i]!;
    if (i < fadeLen) {
      const theta = (halfPi * i) / fadeLen;
      mixed[i] = head * Math.sin(theta) + raw[loopLen + i]! * Math.cos(theta);
    } else {
      mixed[i] = head;
    }
    // Non-finite input never reaches the output.
    if (!Number.isFinite(mixed[i]!)) mixed[i] = 0;
  }

  let peak = 0;
  for (let i = 0; i < loopLen; i++) {
    const a = Math.abs(mixed[i]!);
    if (a > peak) peak = a;
  }
  if (peak > NORM_TARGET) return normalizePeak(mixed, NORM_TARGET);

  const out = new Float32Array(loopLen);
  for (let i = 0; i < loopLen; i++) {
    const v = mixed[i]!;
    out[i] = v > NORM_TARGET ? NORM_TARGET : v < -NORM_TARGET ? -NORM_TARGET : v;
  }
  return out;
}

// ---------------------------------------------------------------------------
// 5. Frequency clamps and wind LFO (task 1.4)
// ---------------------------------------------------------------------------

/**
 * Upper frequency bound at `sampleRate`: `min(FREQ_MAX, NYQUIST_MARGIN * sampleRate)`,
 * never below FREQ_MIN. A non-finite or non-positive `sampleRate` (not specified by the
 * design) collapses the band to FREQ_MIN, the most conservative valid value, so the
 * clamp stays total and never exceeds an unknown context's Nyquist margin.
 */
export function maxFrequency(sampleRate: number): number {
  if (!Number.isFinite(sampleRate) || !(sampleRate > 0)) return FREQ_MIN;
  const upper = Math.min(FREQ_MAX, NYQUIST_MARGIN * sampleRate);
  return upper > FREQ_MIN ? upper : FREQ_MIN;
}

/**
 * Clamps `hz` into the closed Frequency_Band `[FREQ_MIN, maxFrequency(sampleRate)]` (D5,
 * Requirement 4.1). A non-finite `hz` returns FREQ_MIN. The result is finite and monotonic
 * non-decreasing in `hz`. Every BiquadFilterNode and OscillatorNode frequency in the graph
 * is a result of this function (Requirement 4.5).
 */
export function clampFrequency(hz: number, sampleRate: number): number {
  if (!Number.isFinite(hz)) return FREQ_MIN;
  const upper = maxFrequency(sampleRate);
  return hz < FREQ_MIN ? FREQ_MIN : hz > upper ? upper : hz;
}

/** Which wind filter an LFO drives. Both sweep the same `[WIND_CUTOFF_MIN, WIND_CUTOFF_MAX]` span (design). */
export type WindFilter = 'bandpass' | 'lowpass';

/** Base offset of the wind cutoff sweep: `(WIND_CUTOFF_MAX + WIND_CUTOFF_MIN) / 2` = 485 Hz (Requirement 4.3). */
export const WIND_CUTOFF_BASE = (WIND_CUTOFF_MAX + WIND_CUTOFF_MIN) / 2;
/** Sine depth of the wind cutoff sweep: `(WIND_CUTOFF_MAX - WIND_CUTOFF_MIN) / 2` = 265 Hz (Requirement 4.3). */
export const WIND_CUTOFF_DEPTH = (WIND_CUTOFF_MAX - WIND_CUTOFF_MIN) / 2;

/** Sample rate used by `windCutoff` when none is given; [220, 750] is far below the margin at any supported rate. */
const WIND_DEFAULT_SAMPLE_RATE = 48_000;

/**
 * Web Audio wiring numbers for one wind LFO, so the graph builder uses the same values as
 * `windCutoff`: set `filter.frequency.value = base`, drive it from
 * `OscillatorNode(sine, amplitude 1) -> GainNode(gain = depth)`. The realized cutoff is
 * `base ± depth`, exactly `[WIND_CUTOFF_MIN, WIND_CUTOFF_MAX]`. `base` is a `clampFrequency`
 * result, and `depth` is reduced if needed so `base ± depth` stays inside the band.
 */
export function windLfoWiring(
  _which: WindFilter,
  sampleRate: number = WIND_DEFAULT_SAMPLE_RATE,
): { readonly base: number; readonly depth: number } {
  const lo = clampFrequency(WIND_CUTOFF_MIN, sampleRate);
  const hi = clampFrequency(WIND_CUTOFF_MAX, sampleRate);
  const base = clampFrequency(WIND_CUTOFF_BASE, sampleRate);
  const depth = Math.max(0, Math.min(WIND_CUTOFF_DEPTH, base - lo, hi - base));
  return { base, depth };
}

/**
 * Maps an LFO phase (radians) to the wind filter cutoff:
 * `clampFrequency(WIND_CUTOFF_BASE + WIND_CUTOFF_DEPTH * sin(phase), sampleRate)`, which spans
 * exactly `[WIND_CUTOFF_MIN, WIND_CUTOFF_MAX]` = [220, 750] Hz (Requirements 4.2, 4.3).
 * `which` names the filter (bandpass or lowpass); the design gives both the same span, so it
 * does not change the value. A non-finite `phase` returns the base offset (sweep midpoint)
 * rather than FREQ_MIN, so the result never leaves [220, 750].
 */
export function windCutoff(
  phase: number,
  which: WindFilter,
  sampleRate: number = WIND_DEFAULT_SAMPLE_RATE,
): number {
  const { base, depth } = windLfoWiring(which, sampleRate);
  const s = Number.isFinite(phase) ? Math.sin(phase) : 0;
  return clampFrequency(base + depth * s, sampleRate);
}

// ---------------------------------------------------------------------------
// 6. Bird planner (task 1.5)
// ---------------------------------------------------------------------------
//
// Values below marked "not pinned" are not fixed by the design; they are chosen for a
// sparse, soft, natural feel and documented here so tests and the scheduler share them.

/** Lowest sample rate the soundscape supports (design: sample rates in [22050, 96000]). */
export const MIN_SUPPORTED_SAMPLE_RATE = 22_050;

/**
 * Note duration bounds in seconds (not pinned). The lower bound exceeds
 * BIRD_ATTACK_S + BIRD_RELEASE_S = 0.37 s, so the attack and release never overlap
 * and every envelope reaches its peak before falling back to 0.
 */
export const BIRD_NOTE_MIN_S = 0.4;
export const BIRD_NOTE_MAX_S = 0.7;
/** Silent gap between consecutive notes of a phrase, in seconds (not pinned). Notes never overlap. */
export const BIRD_GAP_MIN_S = 0.05;
export const BIRD_GAP_MAX_S = 0.18;
/** Per-note peak gain bounds (not pinned); a subset of the required (0, 1]. */
export const BIRD_PEAK_GAIN_MIN = 0.55;
export const BIRD_PEAK_GAIN_MAX = 1;
/** Max |pan| of a phrase (not pinned); a subset of [-1, 1] that avoids hard-panned voices. */
export const BIRD_PAN_MAX = 0.75;
/** Max ratio between consecutive note pitches in a phrase (not pinned); gives a gentle contour. */
export const BIRD_STEP_RATIO = 1.18;

/**
 * Longest horizon the planner will cover (24 h). With a minimum inter-onset of 5 s this caps a
 * single call at 17,280 phrases, so even an oversized request stays cheap and bounded.
 */
export const BIRD_PLAN_MAX_HORIZON_S = 86_400;

/** One breakpoint of a note's gain envelope; `timeSec` is an offset from the phrase onset. */
export interface EnvelopePoint {
  readonly timeSec: number;
  readonly gain: number;
}

/** Uniform draw in [lo, hi) from the planner's PRNG stream. */
function uniform(rng: () => number, lo: number, hi: number): number {
  return lo + (hi - lo) * rng();
}

/** Clamps a pitch into [BIRD_FREQ_MIN, BIRD_FREQ_MAX] and then into the frequency band. */
function birdFrequency(hz: number): number {
  const inRange = hz < BIRD_FREQ_MIN ? BIRD_FREQ_MIN : hz > BIRD_FREQ_MAX ? BIRD_FREQ_MAX : hz;
  // The design's signature has no sampleRate, so the clamp uses the lowest supported rate.
  // Its margin (0.45 * 22050 = 9922.5 Hz) is the tightest of every supported rate, so the
  // result is below the Nyquist margin at any rate in [22050, 96000] (Requirement 4.4).
  // Since BIRD_FREQ_MAX = 4200 < 9922.5, this never changes an in-range value.
  return clampFrequency(inRange, MIN_SUPPORTED_SAMPLE_RATE);
}

/**
 * Deterministic bird-phrase planner (Requirements 4.4, 5.1-5.5).
 *
 * One `mulberry32(seed)` stream is consumed strictly in phrase order. Per phrase it draws the
 * inter-onset interval first (uniform in [BIRD_IOI_MIN_S, BIRD_IOI_MAX_S]); planning stops as
 * soon as the next onset would pass `horizonSec`. The first onset is therefore one interval
 * after time 0, i.e. in [5, 14] s. Then it draws the note count (2 or 3), the pan, a base
 * pitch, and per note a pitch step, duration, gap, and peak gain.
 *
 * Prefix determinism: because the stopping test happens before any later draws, planning to
 * a horizon H2 > H1 returns exactly the phrases of H1 followed by more. The soundscape can
 * plan once up to a long horizon (or re-plan to a longer one) and only advance a cursor
 * (Requirement 5.6).
 *
 * Envelopes: each note's gain is 0 at `startSec`, rises linearly to `peakGain` over
 * BIRD_ATTACK_S, holds, and falls to 0 over BIRD_RELEASE_S ending at `startSec + durationSec`
 * (see `birdNoteEnvelope`). `durationSec >= BIRD_NOTE_MIN_S > BIRD_ATTACK_S + BIRD_RELEASE_S`.
 *
 * Horizon handling: a NaN, infinite, or negative `horizonSec` returns `[]` (no phrases
 * scheduled for an undefined window). A finite horizon above BIRD_PLAN_MAX_HORIZON_S is
 * clamped to it.
 */
export function planBirdPhrases(seed: number, horizonSec: number): BirdPhrase[] {
  if (!Number.isFinite(horizonSec) || horizonSec < 0) return [];
  const horizon = Math.min(horizonSec, BIRD_PLAN_MAX_HORIZON_S);
  const rng = mulberry32(seed);
  const phrases: BirdPhrase[] = [];
  let onset = 0;

  for (;;) {
    onset += uniform(rng, BIRD_IOI_MIN_S, BIRD_IOI_MAX_S);
    if (onset > horizon) break;

    const count = BIRD_NOTES_MIN + Math.floor(rng() * (BIRD_NOTES_MAX - BIRD_NOTES_MIN + 1));
    const pan = uniform(rng, -BIRD_PAN_MAX, BIRD_PAN_MAX);
    let pitch = uniform(rng, BIRD_FREQ_MIN, BIRD_FREQ_MAX);
    let start = 0;
    const notes: BirdNote[] = [];
    for (let k = 0; k < count; k++) {
      if (k > 0) {
        // Gentle up/down step in [1/ratio, ratio], kept inside the bird range.
        pitch = birdFrequency(pitch * Math.pow(BIRD_STEP_RATIO, uniform(rng, -1, 1)));
      }
      const durationSec = uniform(rng, BIRD_NOTE_MIN_S, BIRD_NOTE_MAX_S);
      const peakGain = uniform(rng, BIRD_PEAK_GAIN_MIN, BIRD_PEAK_GAIN_MAX);
      notes.push({ startSec: start, durationSec, freqHz: birdFrequency(pitch), peakGain });
      start += durationSec + uniform(rng, BIRD_GAP_MIN_S, BIRD_GAP_MAX_S);
    }
    phrases.push({ onsetSec: onset, pan, notes });
  }
  return phrases;
}

/**
 * Gain envelope breakpoints of one note as offsets from the phrase onset, for linear ramps:
 * `0 -> peakGain` over BIRD_ATTACK_S, hold, `peakGain -> 0` over BIRD_RELEASE_S. The first
 * and last points always have gain 0 (Requirement 5.3). If a note were shorter than
 * attack + release, the attack and release are scaled down proportionally so the points stay
 * ordered; planner notes are always long enough that this never happens.
 */
export function birdNoteEnvelope(note: BirdNote): readonly EnvelopePoint[] {
  const start = note.startSec;
  const dur = Math.max(0, note.durationSec);
  const scale = Math.min(1, dur / (BIRD_ATTACK_S + BIRD_RELEASE_S));
  const attack = BIRD_ATTACK_S * scale;
  const release = BIRD_RELEASE_S * scale;
  return [
    { timeSec: start, gain: 0 },
    { timeSec: start + attack, gain: note.peakGain },
    { timeSec: start + dur - release, gain: note.peakGain },
    { timeSec: start + dur, gain: 0 },
  ];
}

// ---------------------------------------------------------------------------
// 7. Creek map, safe mix, ramp helpers (task 1.6)
// ---------------------------------------------------------------------------

// ---- Creek proximity and pan (Requirements 8.1-8.4) ----

/**
 * gainFactor at and beyond CREEK_FAR (not pinned by the design). A faint murmur stays audible
 * from anywhere in the clearing, so the water never vanishes abruptly, while the near-creek
 * level is ~6.7x louder (about +16.5 dB) than the far floor.
 */
export const CREEK_GAIN_FLOOR = 0.15;
/**
 * Horizontal distance scale of the pan (not pinned): |pan| grows like d / hypot(d, R), so it is
 * 0 on the centerline and reaches ~0.71 of its maximum at d = R. About two creek widths
 * (WATER_HALF_WIDTH = 2.2), so the water sits clearly on one side once the camera is on a bank.
 */
export const CREEK_PAN_RADIUS = 4;
// CREEK_PAN_MAX (max |pan| of the creek, 0.8) is declared with the peak bounds in section 2,
// because CREEK_PEAK depends on it.

/** Hermite smoothstep of t clamped to [0, 1]; C1, monotone non-decreasing. */
function smoothstep01(t: number): number {
  const u = t <= 0 ? 0 : t >= 1 ? 1 : t;
  return u * u * (3 - 2 * u);
}

/** Clamps v to [lo, hi]; NaN maps to lo. */
function clampTo(v: number, lo: number, hi: number): number {
  return v > hi ? hi : v >= lo ? v : lo;
}

/**
 * Maps the camera pose to the creek gain factor and stereo pan (D8 geometry, Requirement 8).
 *
 * Distance: d = |pose.x - cxOf(pose.z)|, the horizontal offset to the creek centerline at the
 * camera's depth. gainFactor = 1 - (1 - CREEK_GAIN_FLOOR) * smoothstep(d / CREEK_FAR): exactly 1
 * at d = 0, monotone non-increasing in d, and exactly CREEK_GAIN_FLOOR (0.15) for d >= CREEK_FAR.
 *
 * Pan convention (three.js YXZ camera, see rigMath.ts): yaw 0 looks toward -Z and positive yaw
 * turns left toward -X, so forward = (-sin yaw, 0, -cos yaw) and the camera's right vector is
 * (cos yaw, 0, -sin yaw). The creek point (cxOf(z), z) relative to the camera is (dx, 0) with
 * dx = cxOf(z) - x, so its right-hand component is dx * cos(yaw). Right maps to +pan:
 *
 *   pan = CREEK_PAN_MAX * cos(yaw) * dx / hypot(dx, CREEK_PAN_RADIUS)
 *
 * The factor dx / hypot(dx, R) is smooth and 0 at dx = 0, so pan does not jump when the camera
 * crosses the centerline, and it is continuous in x, z (through the smooth cxOf) and yaw.
 * Sanity example: camera at x = cxOf(z) - 10 looking -Z (yaw 0): dx = +10, the creek is on the
 * right, pan = 0.8 * 10 / hypot(10, 4) ≈ +0.74. Turning around (yaw = π) gives ≈ -0.74; looking
 * along +X straight at the creek (yaw = -π/2) gives 0.
 *
 * Non-finite input: if x or z is non-finite the distance is undefined and gainFactor is the
 * floor; if any component is non-finite, pan is 0 (Requirement 8.4).
 */
export function creekControl(pose: CameraPose): CreekControl {
  const { x, z, yaw } = pose;
  if (!Number.isFinite(x) || !Number.isFinite(z)) {
    return { gainFactor: CREEK_GAIN_FLOOR, pan: 0 };
  }
  const dx = cxOf(z) - x;
  const d = Math.abs(dx);
  const gainFactor = !(d < CREEK_FAR) // also catches a non-finite d
    ? CREEK_GAIN_FLOOR
    : clampTo(1 - (1 - CREEK_GAIN_FLOOR) * smoothstep01(d / CREEK_FAR), CREEK_GAIN_FLOOR, 1);
  if (!Number.isFinite(yaw) || !Number.isFinite(dx)) return { gainFactor, pan: 0 };
  // Math.hypot avoids overflow for huge |dx|; the ratio stays in [-1, 1].
  const side = dx / Math.hypot(dx, CREEK_PAN_RADIUS);
  const pan = clampTo(CREEK_PAN_MAX * Math.cos(yaw) * side, -1, 1);
  return { gainFactor, pan: pan === 0 ? 0 : pan }; // normalize -0 to 0
}

// ---- Feedback stability (Requirements 6.1, 6.2) ----

/** Clamps a delay feedback gain to [0, DELAY_FEEDBACK_MAX] (strictly below 1); non-finite maps to 0. */
export function clampDelayFeedback(fb: number): number {
  return Number.isFinite(fb) ? clampTo(fb, 0, DELAY_FEEDBACK_MAX) : 0;
}

/** Steady-state amplification `1 / (1 - fb)` of the feedback delay, after `clampDelayFeedback`. */
export function delaySteadyGain(fb: number): number {
  return 1 / (1 - clampDelayFeedback(fb));
}

// ---- Safe mix (Requirements 3.1-3.4, 9.3) ----

/**
 * Clamps a layer slider level to [0, 1] (Requirement 9.3). NaN maps to 0 (silent is the safe
 * default); +Infinity maps to 1 and -Infinity to 0, like any out-of-range value.
 */
export function clampLevel(level: number): number {
  return clampTo(level, 0, 1);
}

/**
 * Worst-case total amplitude of a mix (Requirement 3.3):
 * `master * (wind * WIND_PEAK + creek * CREEK_PEAK + birds * BIRD_PEAK)`, where BIRD_PEAK folds
 * in the feedback delay's steady gain (Requirement 3.4). Shared by the solver, tests, and the
 * headless verifier so all use one definition.
 */
export function worstCaseAmplitude(mix: SafeMix): number {
  return mix.master * (mix.wind * WIND_PEAK + mix.creek * CREEK_PEAK + mix.birds * BIRD_PEAK);
}

const SILENT_MIX: SafeMix = Object.freeze({ master: 0, wind: 0, creek: 0, birds: 0 });

/**
 * Budgeted safe-mix solver (D3). Muted returns all zeros (master 0). Otherwise master = 1 and
 *
 *   wind  = clampLevel(levels.wind)  * WIND_BUDGET  / WIND_PEAK
 *   creek = clampLevel(levels.creek) * CREEK_BUDGET / CREEK_PEAK
 *   birds = clampLevel(levels.birds) * BIRD_BUDGET  / BIRD_PEAK
 *
 * so each layer's worst-case contribution is at most its budget and the total is at most
 * WIND_BUDGET + CREEK_BUDGET + BIRD_BUDGET = MASTER_CEILING (0.85), reached only when every
 * level is 1. Floating-point rounding (for example birds / BIRD_PEAK * BIRD_PEAK) can overshoot
 * the ceiling by an ulp; in that case the layer gains are scaled down uniformly until the
 * computed worst case is at or below MASTER_CEILING, so the bound holds exactly as evaluated.
 * Every field is finite and >= 0 for any input, including non-finite levels.
 */
export function computeSafeMix(levels: LayerLevels, muted: boolean): SafeMix {
  if (muted) return SILENT_MIX;
  let wind = (clampLevel(levels.wind) * WIND_BUDGET) / WIND_PEAK;
  let creek = (clampLevel(levels.creek) * CREEK_BUDGET) / CREEK_PEAK;
  let birds = (clampLevel(levels.birds) * BIRD_BUDGET) / BIRD_PEAK;
  const master = 1;
  let worst = worstCaseAmplitude({ master, wind, creek, birds });
  if (worst > MASTER_CEILING) {
    let k = MASTER_CEILING / worst;
    for (let i = 0; i < 16 && worst > MASTER_CEILING; i++) {
      wind *= k;
      creek *= k;
      birds *= k;
      worst = worstCaseAmplitude({ master, wind, creek, birds });
      k = 1 - Number.EPSILON * 4; // later passes only nudge by a few ulps
    }
  }
  return { master, wind, creek, birds };
}

// ---- Ramp helpers (Requirements 7.1, 7.2) ----

/**
 * Time constants a `setTargetAtTime` ramp needs to cover 95% of a change: -ln(0.05) ≈ 3.0.
 * With RAMP_TAU = 0.25 s a control change takes ~0.75 s, above the MIN_RAMP_S = 0.5 s floor.
 */
export const RAMP_SETTLE_FACTOR = -Math.log(0.05);
/** Smallest time constant whose 95% settle time meets MIN_RAMP_S (≈ 0.167 s). */
export const MIN_RAMP_TAU = MIN_RAMP_S / RAMP_SETTLE_FACTOR;

/**
 * True iff a control change of size `targetDeltaAbs` spread over `elapsedSec` respects the ramp
 * floor: `elapsedSec >= MIN_RAMP_S`, or the change is exactly 0. A NaN or negative `elapsedSec` with a non-zero change returns false.
 */
export function rampDurationOk(targetDeltaAbs: number, elapsedSec: number): boolean {
  return targetDeltaAbs === 0 || elapsedSec >= MIN_RAMP_S;
}

/** 95% settle time of a `setTargetAtTime` ramp with time constant `tau` (seconds). */
export function rampSettleSeconds(tau: number): number {
  return tau * RAMP_SETTLE_FACTOR;
}

/**
 * Time constant to pass to `setTargetAtTime`: `tau` raised to at least MIN_RAMP_TAU so the ramp
 * never settles faster than MIN_RAMP_S; non-finite or non-positive input returns RAMP_TAU.
 */
export function safeRampTau(tau: number): number {
  if (!Number.isFinite(tau) || !(tau > 0)) return RAMP_TAU;
  return tau < MIN_RAMP_TAU ? MIN_RAMP_TAU : tau;
}
