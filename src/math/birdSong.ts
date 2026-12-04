/**
 * Pure bird-song math for the Little Nature soundscape (spec 04b-natural-birdsong).
 * No Web Audio, `three`, or DOM imports: everything here is deterministic and
 * property-testable without a browser. Imports only from `src/math/`.
 *
 * Sections:
 *   1. Data types
 *   2. Constants
 *   3. Templates and activity profiles       (task 1.2)
 *   4. Syllable contour, envelope, curves     (task 1.2)
 *   5. Carson bounds and harmonic gate        (task 1.2)
 *   6. Distance, air filter, reverb impulse   (task 1.3)
 *   7. Event planner and completion cue       (task 1.4)
 */
import {
  BIRD_IOI_MAX_S,
  BIRD_IOI_MIN_S,
  BIRD_PAN_MAX,
  BIRD_PLAN_MAX_HORIZON_S,
  BIRD_SEND_MAX,
  FREQ_MIN,
  HARMONIC_MAX_GAIN,
  MIN_SUPPORTED_SAMPLE_RATE,
  REVERB_L1,
  clampFrequency,
  maxFrequency,
} from './audioMath';
import { mulberry32 } from './prng';

// ---------------------------------------------------------------------------
// 1. Data types
// ---------------------------------------------------------------------------

export type BirdActivity = 'dawn' | 'day' | 'dusk' | 'night';
export type BirdTemplateId = 'warbler' | 'thrush' | 'whistle' | 'chip';
export type ContourShape = 'up' | 'down' | 'chevron' | 'flat';

/** One continuous bird sound. Times are seconds, frequencies Hz. */
export interface BirdSyllable {
  readonly startSec: number; // offset from the song onset
  readonly durationSec: number; // [0.02, 0.25]
  readonly shape: ContourShape;
  readonly startHz: number;
  readonly endHz: number;
  readonly peakHz: number; // chevron apex; equals max(startHz, endHz) otherwise
  readonly peakAt: number; // chevron apex position in [0.3, 0.7] of the duration
  readonly curve: number; // contour exponent in [0.5, 2] for up/down bend
  readonly trillHz: number; // 0 or [15, 40]
  readonly trillDepth: number; // 0 or (0, 0.08], relative to the contour
  readonly flutterHz: number; // 0 or [10, 30]
  readonly flutterDepth: number; // 0 or (0, 0.35]
  readonly peakGain: number; // (0, 1]
  readonly attackSec: number; // >= 0.003, raised cosine
  readonly releaseSec: number; // >= 0.005, raised cosine; attack + release <= 0.9 * duration
}

/** One phrase of 3 to 10 syllables sung by one bird. */
export interface BirdSong {
  readonly onsetSec: number; // offset from the event onset (0 for the call)
  readonly template: BirdTemplateId;
  readonly singer: 0 | 1; // which of the template's two birds
  readonly pan: number; // |pan| in [0.2, 0.75] for planned songs
  readonly distanceM: number; // [8, 60]
  readonly harmonicGain: number; // [0, HARMONIC_MAX_GAIN]
  readonly syllables: readonly BirdSyllable[]; // 3..10, sequential, gaps >= 15 ms
  readonly durationSec: number; // end of the last syllable, <= 2.0
}

/** One planned onset: a call song and an optional response song. */
export interface BirdEvent {
  readonly onsetSec: number; // absolute offset from planning start
  readonly songs: readonly BirdSong[]; // [call] or [call, response]
  readonly endSec: number; // onsetSec + end of the last song
}

export interface ActivityProfile {
  readonly ioiMinS: number;
  readonly ioiMaxS: number;
  readonly responseProb: number;
  readonly weights: Readonly<Record<BirdTemplateId, number>>; // sum 1
  readonly gainScale: number; // (0, 1]
  readonly distMinM: number;
  readonly distMaxM: number;
}

export interface SyllableCurves {
  readonly freq: Float32Array; // fundamental instantaneous frequency, Hz
  readonly gain: Float32Array; // envelope incl. flutter; first and last exactly 0
}

export interface DistanceControl {
  readonly dryGain: number; // (0, 1]
  readonly sendGain: number; // [0.35, 0.6]
  readonly cutoffHz: number; // before the sample-rate clamp
}

/** Closed numeric range `[min, max]`. */
export type Range = readonly [number, number];

/** Probability and rate/depth ranges of one modulation (trill or flutter); `prob = 0` means never. */
export interface ModulationSpec {
  readonly prob: number;
  readonly rateHz: Range;
  readonly depth: Range;
}

/**
 * Drawing ranges of one voice Template (design "Templates" table). Centre pitches are before
 * the singer and phrase pitch factors; durations and gaps are before the tempo factors.
 */
export interface TemplateSpec {
  readonly syllables: Range; // syllable count, integers
  readonly syllableS: Range; // syllable duration, seconds
  readonly gapS: Range; // silent gap between syllables, seconds
  readonly centreHz: Range; // contour centre (chip: start frequency)
  readonly contours: readonly ContourShape[];
  /**
   * Contour max/min frequency ratio within one syllable. Design-pinned for `whistle`
   * (bend <= 3%) and `chip` (end/start in [0.6, 0.8], so max/min in [1.25, 1/0.6]);
   * not pinned for `warbler` and `thrush`, chosen here inside SWEEP_RATIO_MAX = 2.0.
   */
  readonly sweepRatio: Range;
  readonly trill: ModulationSpec;
  readonly flutter: ModulationSpec;
  readonly harmonic: Range; // per-song harmonic gain
  /**
   * Phrase shape. `step`: per-syllable pitch step ratio (warbler, thrush, chip).
   * `alternate`: high/low alternation with low = high x ratio (whistle, "fee-bee").
   */
  readonly phrase: { readonly kind: 'step' | 'alternate'; readonly ratio: Range };
}

// ---------------------------------------------------------------------------
// 2. Constants
// ---------------------------------------------------------------------------

// Syllables
export const SYLLABLE_MIN_S = 0.02;
export const SYLLABLE_MAX_S = 0.25;
export const SYLLABLE_GAP_MIN_S = 0.015;
export const ATTACK_MIN_S = 0.003;
export const RELEASE_MIN_S = 0.005;
/** attack + release <= EDGE_MAX_FRACTION * duration. */
export const EDGE_MAX_FRACTION = 0.9;
/** Drawn attack and release fractions of the syllable duration (design "Envelope per syllable"). */
export const ATTACK_FRACTION_RANGE: Range = Object.freeze([0.08, 0.35] as const);
export const RELEASE_FRACTION_RANGE: Range = Object.freeze([0.2, 0.6] as const);
/** Drawn per-syllable peak gain, before the activity gain scale. */
export const SYLLABLE_PEAK_GAIN_RANGE: Range = Object.freeze([0.6, 1] as const);
/** Max/min contour frequency within a syllable. */
export const SWEEP_RATIO_MAX = 2.0;
/** `flat` contours keep endHz / startHz within [1 / 1.03, 1.03] (design: bend <= 3%), whatever the template. */
export const FLAT_BEND_MAX = 1.03;
/** Chevron apex position as a fraction of the duration. */
export const CHEVRON_PEAK_AT_RANGE: Range = Object.freeze([0.3, 0.7] as const);
/** Contour time-warp exponent for up/down sweeps. */
export const CONTOUR_CURVE_RANGE: Range = Object.freeze([0.5, 2] as const);

// Modulation
export const TRILL_RATE_MIN = 15;
export const TRILL_RATE_MAX = 40;
export const TRILL_DEPTH_MAX = 0.08;
export const FLUTTER_RATE_MIN = 10;
export const FLUTTER_RATE_MAX = 30;
export const FLUTTER_DEPTH_MAX = 0.35;

// Frequency band of every fundamental, Carson-inclusive.
export const BIRD_SYL_FREQ_MIN = 1500;
/** < 0.45 * 22050 = 9922.5, so in band at every supported sample rate. */
export const BIRD_SYL_FREQ_MAX = 7000;

// Curves
export const CURVE_RATE_HZ = 1000;
export const CURVE_MIN_POINTS = 16;

// Phrases
export const PHRASE_SYLLABLES_MIN = 3;
export const PHRASE_SYLLABLES_MAX = 10;
export const PHRASE_MAX_S = 2.0;
/** Per-phrase pitch factor in [1 - 0.04, 1 + 0.04]. */
export const PHRASE_PITCH_JITTER = 0.04;
/** Per-phrase tempo factor in [1 - 0.08, 1 + 0.08]. */
export const PHRASE_TEMPO_JITTER = 0.08;

// Singers
export const SINGER_PITCH_RANGE: Range = Object.freeze([0.92, 1.08] as const);
export const SINGER_TEMPO_RANGE: Range = Object.freeze([0.87, 1.15] as const);
/** |pan| in [SINGER_PAN_MIN, BIRD_PAN_MAX = 0.75]. */
export const SINGER_PAN_MIN = 0.2;
export const SINGER_DIST_SEPARATION_M = 6;

// Call and response, events
export const RESPONSE_GAP_MIN_S = 0.35;
export const RESPONSE_GAP_MAX_S = 0.9;
export const BIRD_EVENT_GAP_S = 0.3;
export const BIRD_EVENT_MAX_S = 2 * PHRASE_MAX_S + RESPONSE_GAP_MAX_S; // 4.9

// Distance
export const BIRD_DIST_MIN_M = 8;
export const BIRD_DIST_MAX_M = 60;
/** dry = (8 / d)^0.35: 0.494 at 60 m (-6.1 dB). Softened by user decision from the original draft. */
export const DIST_GAIN_EXPONENT = 0.35;
/** Send gain at 8 m; rises linearly to BIRD_SEND_MAX = 0.6 at 60 m. */
export const SEND_NEAR = 0.35;
export const AIR_CUTOFF_NEAR_HZ = 12_000;
/** cutoff = 12000 * (8 / d)^0.5: 4382 Hz at 60 m. */
export const AIR_CUTOFF_EXPONENT = 0.5;

// Reverb
export const REVERB_LEN_S = 1.2;
export const REVERB_T60_S = 0.9;
export const REVERB_PREDELAY_S = 0.007;
/** Early taps per channel, at times in [REVERB_PREDELAY_S, 0.06] s. */
export const REVERB_EARLY_TAPS = 8;
export const REVERB_EARLY_MAX_S = 0.06;
/** Share of the L1 budget in the early taps; the tail gets the rest. */
export const REVERB_EARLY_SHARE = 0.4;
/** Velvet-noise pulses per second per channel, starting at REVERB_TAIL_START_S. */
export const REVERB_VELVET_DENSITY = 250;
export const REVERB_TAIL_START_S = 0.02;
export const REVERB_END_FADE_S = 0.05;

// Completion cue
export const CUE_GAIN_SCALE = 0.6;
export const CUE_TIME_SCALE = 1.3;
export const CUE_PAN_SCALE = 0.5;
export const CUE_DISTANCE_M = 20;

/**
 * Upper value of every sampled frequency curve: the band limit at the lowest supported
 * sample rate (9922.5 Hz), so a curve is in band at every supported rate without knowing it.
 */
const CURVE_FREQ_CEIL = maxFrequency(MIN_SUPPORTED_SAMPLE_RATE);

// ---------------------------------------------------------------------------
// 3. Templates and activity profiles
// ---------------------------------------------------------------------------

function spec(t: TemplateSpec): TemplateSpec {
  return Object.freeze({
    ...t,
    syllables: Object.freeze(t.syllables),
    syllableS: Object.freeze(t.syllableS),
    gapS: Object.freeze(t.gapS),
    centreHz: Object.freeze(t.centreHz),
    contours: Object.freeze([...t.contours]),
    sweepRatio: Object.freeze(t.sweepRatio),
    trill: Object.freeze({ ...t.trill, rateHz: Object.freeze(t.trill.rateHz), depth: Object.freeze(t.trill.depth) }),
    flutter: Object.freeze({
      ...t.flutter,
      rateHz: Object.freeze(t.flutter.rateHz),
      depth: Object.freeze(t.flutter.depth),
    }),
    harmonic: Object.freeze(t.harmonic),
    phrase: Object.freeze({ ...t.phrase, ratio: Object.freeze(t.phrase.ratio) }),
  }) as TemplateSpec;
}

const NO_MOD: ModulationSpec = { prob: 0, rateHz: [0, 0], depth: [0, 0] };

/** The four voice templates (design "Templates" table). Deeply frozen. */
export const TEMPLATES: Readonly<Record<BirdTemplateId, TemplateSpec>> = Object.freeze({
  warbler: spec({
    syllables: [6, 10],
    syllableS: [0.025, 0.07],
    gapS: [0.015, 0.045],
    centreHz: [3800, 5600],
    contours: ['up', 'down'],
    sweepRatio: [1.1, 1.5],
    trill: { prob: 0.7, rateHz: [25, 40], depth: [0.03, 0.07] },
    flutter: { prob: 0.2, rateHz: [15, 30], depth: [0.05, 0.25] },
    harmonic: [0.03, 0.08],
    phrase: { kind: 'step', ratio: [0.97, 1.03] },
  }),
  thrush: spec({
    syllables: [3, 6],
    syllableS: [0.12, 0.25],
    gapS: [0.06, 0.18],
    centreHz: [1800, 3600],
    contours: ['chevron', 'flat', 'up'],
    sweepRatio: [1.05, 1.6],
    trill: { prob: 0.25, rateHz: [15, 25], depth: [0.02, 0.04] },
    flutter: { prob: 0.5, rateHz: [10, 20], depth: [0.1, 0.35] },
    harmonic: [0.06, 0.12],
    phrase: { kind: 'step', ratio: [0.84, 1.19] },
  }),
  whistle: spec({
    syllables: [3, 4],
    syllableS: [0.15, 0.25],
    gapS: [0.12, 0.26],
    centreHz: [2600, 4000],
    contours: ['flat'],
    sweepRatio: [1, 1.03],
    trill: NO_MOD,
    flutter: { prob: 0.15, rateHz: [10, 15], depth: [0.05, 0.15] },
    harmonic: [0.02, 0.05],
    phrase: { kind: 'alternate', ratio: [0.8, 0.9] },
  }),
  chip: spec({
    syllables: [3, 6],
    syllableS: [0.02, 0.045],
    gapS: [0.12, 0.3],
    centreHz: [4200, 5600],
    contours: ['down'],
    sweepRatio: [1 / 0.8, 1 / 0.6],
    trill: NO_MOD,
    flutter: NO_MOD,
    harmonic: [0.05, 0.1],
    phrase: { kind: 'step', ratio: [0.98, 1.02] },
  }),
});

/** Fixed template order, used wherever iteration order must be deterministic. */
export const TEMPLATE_IDS: readonly BirdTemplateId[] = Object.freeze(['warbler', 'thrush', 'whistle', 'chip']);

/** Activity order from busiest to quietest. */
export const BIRD_ACTIVITIES: readonly BirdActivity[] = Object.freeze(['dawn', 'day', 'dusk', 'night']);

function profile(p: ActivityProfile): ActivityProfile {
  return Object.freeze({ ...p, weights: Object.freeze({ ...p.weights }) });
}

/** Per-activity planning profiles (design "Activity profiles" table). Deeply frozen. */
export const ACTIVITY_PROFILES: Readonly<Record<BirdActivity, ActivityProfile>> = Object.freeze({
  dawn: profile({
    ioiMinS: 2.5,
    ioiMaxS: 7,
    responseProb: 0.35,
    weights: { warbler: 0.35, thrush: 0.35, whistle: 0.15, chip: 0.15 },
    gainScale: 1,
    distMinM: 8,
    distMaxM: 45,
  }),
  day: profile({
    ioiMinS: BIRD_IOI_MIN_S, // 5
    ioiMaxS: BIRD_IOI_MAX_S, // 14
    responseProb: 0.2,
    weights: { warbler: 0.3, thrush: 0.25, whistle: 0.25, chip: 0.2 },
    gainScale: 1,
    distMinM: 8,
    distMaxM: 50,
  }),
  dusk: profile({
    ioiMinS: 7,
    ioiMaxS: 18,
    responseProb: 0.15,
    weights: { warbler: 0.15, thrush: 0.5, whistle: 0.2, chip: 0.15 },
    gainScale: 0.85,
    distMinM: 10,
    distMaxM: 55,
  }),
  night: profile({
    ioiMinS: 45,
    ioiMaxS: 120,
    responseProb: 0,
    weights: { warbler: 0, thrush: 0, whistle: 0.6, chip: 0.4 },
    gainScale: 0.5,
    distMinM: 30,
    distMaxM: 60,
  }),
});

/** True exactly for the four Bird_Activity strings (Requirement 4.6). Total over any value. */
export function isBirdActivity(v: unknown): v is BirdActivity {
  return v === 'dawn' || v === 'day' || v === 'dusk' || v === 'night';
}

// ---------------------------------------------------------------------------
// 4. Syllable contour, envelope, and sampled curves
// ---------------------------------------------------------------------------

const TWO_PI = 2 * Math.PI;

/** Finite non-negative duration, or 0. */
function safeDuration(s: BirdSyllable): number {
  const d = s.durationSec;
  return Number.isFinite(d) && d > 0 ? d : 0;
}

/** Finite number in [lo, hi], else `fallback`. */
function finiteIn(v: number, lo: number, hi: number, fallback: number): number {
  if (!Number.isFinite(v)) return fallback;
  return v < lo ? lo : v > hi ? hi : v;
}

/** Exponential interpolation `a * (b / a)^w`; finite for positive finite `a`, `b`. */
function expLerp(a: number, b: number, w: number): number {
  return a * Math.pow(b / a, w);
}

function smoothstep(v: number): number {
  const x = v < 0 ? 0 : v > 1 ? 1 : v;
  return x * x * (3 - 2 * x);
}

/**
 * Contour frequency at normalized time `u` in [0, 1]. Every shape is monotone between its
 * breakpoints (`startHz`, `peakHz` for chevron, `endHz`), so it stays within their min and max.
 */
function contourAt(s: BirdSyllable, u: number): number {
  switch (s.shape) {
    case 'up':
    case 'down': {
      const curve = finiteIn(s.curve, CONTOUR_CURVE_RANGE[0], CONTOUR_CURVE_RANGE[1], 1);
      return expLerp(s.startHz, s.endHz, Math.pow(u, curve));
    }
    case 'chevron': {
      const at = finiteIn(s.peakAt, CHEVRON_PEAK_AT_RANGE[0], CHEVRON_PEAK_AT_RANGE[1], 0.5);
      return u <= at
        ? expLerp(s.startHz, s.peakHz, smoothstep(u / at))
        : expLerp(s.peakHz, s.endHz, smoothstep((u - at) / (1 - at)));
    }
    case 'flat':
    default:
      return expLerp(s.startHz, s.endHz, u);
  }
}

/**
 * Instantaneous fundamental frequency at `tSec` from the syllable start: the contour times
 * `1 + trillDepth * sin(2π trillHz t)`. `t` is clamped to the syllable. Not band-clamped;
 * `syllableCurves` applies the band clamp.
 */
export function syllableFrequencyAt(s: BirdSyllable, tSec: number): number {
  const dur = safeDuration(s);
  const t = finiteIn(tSec, 0, dur, 0);
  const u = dur > 0 ? t / dur : 0;
  const trill = s.trillHz > 0 && s.trillDepth > 0 ? s.trillDepth * Math.sin(TWO_PI * s.trillHz * t) : 0;
  return contourAt(s, u) * (1 + trill);
}

/** Raised-cosine edge: 0 at both ends, 1 between attack and release. */
function edgeAt(s: BirdSyllable, t: number, dur: number): number {
  const a = s.attackSec;
  const r = s.releaseSec;
  if (t <= 0 || t >= dur) return 0;
  if (Number.isFinite(a) && a > 0 && t < a) return 0.5 * (1 - Math.cos((Math.PI * t) / a));
  const left = dur - t;
  if (Number.isFinite(r) && r > 0 && left < r) return 0.5 * (1 - Math.cos((Math.PI * left) / r));
  return 1;
}

/**
 * Envelope gain at `tSec`: `peakGain * edge(t) * (1 - flutterDepth * (1 - cos(2π flutterHz t)) / 2)`.
 * The result is finite, exactly 0 at `t <= 0` and `t >= duration`, and within `[0, min(1, peakGain)]`.
 */
export function syllableGainAt(s: BirdSyllable, tSec: number): number {
  const dur = safeDuration(s);
  if (!Number.isFinite(tSec)) return 0;
  const peak = finiteIn(s.peakGain, 0, 1, 0);
  if (peak === 0) return 0;
  const edge = edgeAt(s, tSec, dur);
  if (edge === 0) return 0;
  const depth = finiteIn(s.flutterDepth, 0, 1, 0);
  const flutter =
    s.flutterHz > 0 && depth > 0 ? 1 - (depth * (1 - Math.cos(TWO_PI * s.flutterHz * tSec))) / 2 : 1;
  const g = peak * edge * flutter;
  return g < 0 ? 0 : g > peak ? peak : g;
}

/** Number of curve points for a duration: `max(16, ceil(dur * 1000) + 1)`. */
export function curvePointCount(durationSec: number): number {
  const d = Number.isFinite(durationSec) && durationSec > 0 ? durationSec : 0;
  return Math.max(CURVE_MIN_POINTS, Math.ceil(d * CURVE_RATE_HZ) + 1);
}

/**
 * Samples the syllable's frequency and gain at `n = curvePointCount(duration)` evenly spaced
 * points from `t = 0` to `t = duration` inclusive (Requirement 1.8).
 *
 * Every frequency value is finite and clamped to the syllable's Carson bound intersected with
 * `[FREQ_MIN, 0.45 * 22050]`, so it is valid for `setValueCurveAtTime` at every supported sample
 * rate (the scheduler still applies `clampFrequency` at the actual rate). Every gain value is
 * finite and within `[0, min(1, peakGain)]`, and the first and last gain points are exactly 0.
 */
export function syllableCurves(s: BirdSyllable): SyllableCurves {
  const dur = safeDuration(s);
  const n = curvePointCount(dur);
  const freq = new Float32Array(n);
  const gain = new Float32Array(n);
  const cb = carsonBounds(s);
  let lo = FREQ_MIN;
  let hi = CURVE_FREQ_CEIL;
  if (Number.isFinite(cb.lo) && Number.isFinite(cb.hi) && cb.lo <= cb.hi) {
    lo = Math.min(Math.max(lo, cb.lo), hi);
    hi = Math.max(Math.min(hi, cb.hi), lo);
  }
  // Float32 storage may round a value just past an edge; tighten the edge by one ulp-scale step
  // (1e-7 relative exceeds the 6e-8 worst-case round-to-nearest error) so stored values stay inside.
  const lo32 = Math.fround(lo) < lo ? lo * (1 + 1e-7) : lo;
  const hi32 = Math.fround(hi) > hi ? hi * (1 - 1e-7) : hi;
  const peak = finiteIn(s.peakGain, 0, 1, 0);
  const peak32 = Math.fround(peak) > peak ? peak * (1 - 1e-7) : peak;
  const step = n > 1 ? dur / (n - 1) : 0;
  for (let i = 0; i < n; i++) {
    const t = i === n - 1 ? dur : i * step;
    const f = syllableFrequencyAt(s, t);
    freq[i] = !Number.isFinite(f) ? lo32 : f < lo32 ? lo32 : f > hi32 ? hi32 : f;
    const g = syllableGainAt(s, t);
    gain[i] = g > peak32 ? peak32 : g;
  }
  gain[0] = 0;
  gain[n - 1] = 0;
  return { freq, gain };
}

// ---------------------------------------------------------------------------
// 5. Carson bounds and harmonic gate
// ---------------------------------------------------------------------------

/**
 * Carson_Bound of a syllable: `[min(C) * (1 - trillDepth) - trillHz, max(C) * (1 + trillDepth) + trillHz]`,
 * where `min(C)` and `max(C)` are taken over `startHz`, `endHz`, and (for chevrons) `peakHz`.
 * With no trill both terms vanish. Contains every instantaneous frequency of the syllable.
 */
export function carsonBounds(s: BirdSyllable): { readonly lo: number; readonly hi: number } {
  let cMin = Math.min(s.startHz, s.endHz);
  let cMax = Math.max(s.startHz, s.endHz);
  if (s.shape === 'chevron') {
    cMin = Math.min(cMin, s.peakHz);
    cMax = Math.max(cMax, s.peakHz);
  }
  const trillOn = s.trillHz > 0 && s.trillDepth > 0;
  const depth = trillOn ? s.trillDepth : 0;
  const rate = trillOn ? s.trillHz : 0;
  return { lo: cMin * (1 - depth) - rate, hi: cMax * (1 + depth) + rate };
}

/** Union of the Carson bounds of a song's syllables; `{ lo: 0, hi: 0 }` for an empty song. */
export function songCarsonBounds(song: BirdSong): { readonly lo: number; readonly hi: number } {
  if (song.syllables.length === 0) return { lo: 0, hi: 0 };
  let lo = Infinity;
  let hi = -Infinity;
  for (const syl of song.syllables) {
    const b = carsonBounds(syl);
    if (b.lo < lo) lo = b.lo;
    if (b.hi > hi) hi = b.hi;
  }
  return { lo, hi };
}

/**
 * True iff the song has a positive harmonic gain, at least one syllable, and twice its upper
 * Carson bound is at most `min(18000, 0.45 * sampleRate)` (Requirement 5.3).
 */
export function harmonicAllowed(song: BirdSong, sampleRate: number): boolean {
  if (!(Number.isFinite(song.harmonicGain) && song.harmonicGain > 0)) return false;
  if (song.syllables.length === 0) return false;
  const { hi } = songCarsonBounds(song);
  return Number.isFinite(hi) && 2 * hi <= maxFrequency(sampleRate);
}

// ---------------------------------------------------------------------------
// 6. Distance, air filter, and reverb impulse
// ---------------------------------------------------------------------------

/**
 * Distance_Control for a bird at `distanceM` (Requirement 3.2). The distance is clamped to
 * `[8, 60]` m; a non-finite distance maps to 60 m (the quietest, safest setting). With
 * `u = (d - 8) / 52`:
 *
 * - `dryGain  = (8 / d)^0.35`: 1 at 8 m, 0.494 at 60 m (-6.1 dB), strictly decreasing.
 * - `sendGain = 0.35 + (0.6 - 0.35) * u`: linear in distance, 0.35 at 8 m, 0.6 at 60 m,
 *   strictly increasing, so far birds sound more reverberant.
 * - `cutoffHz = 12000 * (8 / d)^0.5`: 12000 Hz at 8 m, 4382 Hz at 60 m, strictly decreasing.
 *   This is before the sample-rate clamp; the scheduler passes it through `onePoleCoefficient`,
 *   which applies `clampFrequency`.
 *
 * `dryGain <= BIRD_DRY_MAX = 1` and `sendGain <= BIRD_SEND_MAX = 0.6` for every input, which is
 * what the `BIRD_PEAK` bound in `audioMath.ts` assumes.
 */
export function birdDistanceControl(distanceM: number): DistanceControl {
  const d = Number.isFinite(distanceM)
    ? Math.min(BIRD_DIST_MAX_M, Math.max(BIRD_DIST_MIN_M, distanceM))
    : BIRD_DIST_MAX_M;
  const ratio = BIRD_DIST_MIN_M / d; // (0, 1]
  const u = (d - BIRD_DIST_MIN_M) / (BIRD_DIST_MAX_M - BIRD_DIST_MIN_M); // [0, 1]
  return {
    dryGain: Math.pow(ratio, DIST_GAIN_EXPONENT),
    sendGain: SEND_NEAR + (BIRD_SEND_MAX - SEND_NEAR) * u,
    cutoffHz: AIR_CUTOFF_NEAR_HZ * Math.pow(ratio, AIR_CUTOFF_EXPONENT),
  };
}

/**
 * Feedback coefficient `p = exp(-2π * clampFrequency(cutoffHz, sampleRate) / sampleRate)` of the
 * one-pole lowpass Air_Filter `y[n] = (1 - p) x[n] + p y[n-1]` (IIRFilterNode feedforward
 * `[1 - p]`, feedback `[1, -p]`). Requirements 3.3 and 5.4.
 *
 * The result is in `[0, 1)`, so the filter is stable. Its impulse response `(1 - p) p^n` is
 * non-negative and sums to exactly 1: the DC gain is exactly 1, and because the impulse
 * response never changes sign, its L1 norm is also 1, so the output peak never exceeds the
 * input peak (no overshoot, peak gain 1). A biquad lowpass would ring and overshoot.
 *
 * A non-finite or non-positive sample rate returns 0 (a pass-through filter).
 */
export function onePoleCoefficient(cutoffHz: number, sampleRate: number): number {
  if (!Number.isFinite(sampleRate) || !(sampleRate > 0)) return 0;
  const fc = clampFrequency(cutoffHz, sampleRate); // >= FREQ_MIN > 0
  const p = Math.exp((-TWO_PI * fc) / sampleRate);
  // exp of a negative finite number is in (0, 1]; it only rounds to 1 at absurd sample rates.
  if (!(p >= 0)) return 0;
  return p < 1 ? p : 1 - Number.EPSILON;
}

/** -60 dB decay factor: ln(1000) = 6.9078, so exp(-6.91 * t / T60) is -60 dB at t = T60. */
const DECAY_60DB = 6.91;
/** Rescale factor applied before Float32 storage, and per step if rounding still exceeds the budget. */
const L1_SAFETY = 1 - 1e-6;
/** Fallback rate for a non-finite or non-positive sample rate (never used by a real context). */
const REVERB_FALLBACK_RATE = 48_000;

interface Pulse {
  readonly index: number;
  readonly amp: number; // signed
}

/** Sum of absolute amplitudes of a pulse list. */
function pulsesL1(pulses: readonly Pulse[]): number {
  let s = 0;
  for (const p of pulses) s += Math.abs(p.amp);
  return s;
}

/**
 * One channel of the impulse. Early reflections and the velvet tail are drawn as sparse pulse
 * lists, each normalized to its share of the L1 budget, then summed into a Float64 accumulator.
 * By the triangle inequality the sum has L1 <= REVERB_L1 even where pulses share a sample.
 */
function reverbChannel(rand: () => number, sampleRate: number, n: number): Float32Array {
  const decay = (t: number): number => Math.exp((-DECAY_60DB * t) / REVERB_T60_S);
  const sign = (): number => (rand() < 0.5 ? -1 : 1);
  const indexOf = (t: number): number => Math.min(n - 1, Math.max(1, Math.round(t * sampleRate)));

  // 1. Early reflections: 8 taps in [7, 60] ms, random sign, decaying amplitude x [0.5, 1].
  const early: Pulse[] = [];
  for (let k = 0; k < REVERB_EARLY_TAPS; k++) {
    const t = REVERB_PREDELAY_S + rand() * (REVERB_EARLY_MAX_S - REVERB_PREDELAY_S);
    const amp = sign() * decay(t) * (0.5 + 0.5 * rand());
    early.push({ index: indexOf(t), amp });
  }

  // 2. Velvet-noise tail: one pulse per 4 ms grid cell from 20 ms, at a uniform position in the
  //    cell, random sign, exponential decay with T60 = 0.9 s.
  // 3. Raised-cosine fade over the last 50 ms, so the impulse ends without a step.
  const lenS = n / sampleRate;
  const cellS = 1 / REVERB_VELVET_DENSITY;
  const fadeStartS = lenS - REVERB_END_FADE_S;
  const tail: Pulse[] = [];
  for (let k = 0; ; k++) {
    const cell0 = REVERB_TAIL_START_S + k * cellS;
    if (cell0 >= lenS) break;
    const t = cell0 + rand() * cellS;
    const s = sign();
    if (t >= lenS) continue;
    let amp = s * decay(t);
    if (t > fadeStartS) amp *= 0.5 * (1 + Math.cos((Math.PI * (t - fadeStartS)) / REVERB_END_FADE_S));
    tail.push({ index: indexOf(t), amp });
  }

  // 4. Normalize each part to its L1 share (40% early, 60% tail), with a tiny safety margin.
  const acc = new Float64Array(n);
  const earlyL1 = pulsesL1(early);
  const tailL1 = pulsesL1(tail);
  const earlyScale = earlyL1 > 0 ? (REVERB_EARLY_SHARE * REVERB_L1 * L1_SAFETY) / earlyL1 : 0;
  const tailScale = tailL1 > 0 ? ((1 - REVERB_EARLY_SHARE) * REVERB_L1 * L1_SAFETY) / tailL1 : 0;
  for (const p of early) acc[p.index] = (acc[p.index] ?? 0) + p.amp * earlyScale;
  for (const p of tail) acc[p.index] = (acc[p.index] ?? 0) + p.amp * tailScale;

  // Float32 storage rounds each sample by up to 6e-8 relative, which the 1e-6 margin covers;
  // re-check the stored L1 anyway and shrink until it fits (as computeSafeMix does).
  const out = new Float32Array(n);
  let scale = 1;
  for (let attempt = 0; attempt < 64; attempt++) {
    let l1 = 0;
    for (let i = 0; i < n; i++) {
      const v = Math.fround((acc[i] ?? 0) * scale); // the value Float32 storage will hold
      out[i] = v;
      l1 += Math.abs(v);
    }
    if (l1 <= REVERB_L1) break;
    scale *= L1_SAFETY * (REVERB_L1 / l1);
  }
  out[0] = 0; // pre-delay: the impulse has no direct-sound sample
  return out;
}

/**
 * Procedural stereo Reverb impulse (Requirement 3.5): two decorrelated channels of
 * `round(1.2 * sampleRate)` samples. Channel 0 uses `mulberry32(seed)`, channel 1
 * `mulberry32(seed ^ 0x5157)`. Each channel has 8 early reflections in `[0.007, 0.06]` s
 * (40% of the L1 budget) and a velvet-noise tail from 0.02 s at 250 pulses/s with T60 = 0.9 s
 * and a 50 ms raised-cosine end fade (60%).
 *
 * Postconditions: every sample is finite; sample 0 of each channel is 0; each channel's L1
 * norm, computed from the stored Float32 values, is at most `REVERB_L1 = 1`, so a
 * `ConvolverNode` with `normalize = false` never raises the peak above its input peak;
 * the output is deterministic per seed and sample rate.
 */
export function generateReverbImpulse(seed: number, sampleRate: number): readonly [Float32Array, Float32Array] {
  const sr = Number.isFinite(sampleRate) && sampleRate > 0 ? sampleRate : REVERB_FALLBACK_RATE;
  const n = Math.max(2, Math.round(REVERB_LEN_S * sr));
  const s = Number.isFinite(seed) ? seed >>> 0 : 0;
  const left = reverbChannel(mulberry32(s), sr, n);
  const right = reverbChannel(mulberry32((s ^ 0x5157) >>> 0), sr, n);
  return [left, right];
}

// ---------------------------------------------------------------------------
// 7. Planner and completion cue
// ---------------------------------------------------------------------------

/**
 * Small safety margins so that bounds recomputed by a caller (for example `next.startSec -
 * prevEnd` or a recomputed Carson bound) still meet the pinned limits after floating-point
 * rounding. They are many orders of magnitude below anything audible.
 */
const TIME_EPS_S = 1e-9;
const FIT_EPS = 1e-9;

/** Gap floor actually used between syllables: 15 ms plus a rounding margin. */
const GAP_FLOOR_S = SYLLABLE_GAP_MIN_S + TIME_EPS_S;

/** One of a template's two birds, fixed for a whole plan. */
interface Singer {
  readonly pan: number; // signed, |pan| in [0.2, 0.75] (times CUE_PAN_SCALE for the cue)
  readonly distanceM: number;
  readonly pitch: number; // in SINGER_PITCH_RANGE
  readonly tempo: number; // in SINGER_TEMPO_RANGE; multiplies durations and gaps
}

/** Options of one song build. */
interface SongOptions {
  readonly gainScale: number; // multiplies every drawn peak gain
  readonly timeScale: number; // extra factor on durations and gaps (1, or CUE_TIME_SCALE)
  readonly trill: boolean; // false disables every trill (completion cue)
  readonly onsetSec: number;
}

function lerp(r: Range, u: number): number {
  return r[0] + (r[1] - r[0]) * u;
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

/** Integer uniform in `[r[0], r[1]]` inclusive. */
function intIn(rand: () => number, r: Range): number {
  const n = Math.floor(r[0] + rand() * (r[1] - r[0] + 1));
  return n > r[1] ? r[1] : n;
}

function drawSinger(rand: () => number, sign: number, distM: number, panScale: number): Singer {
  const absPan = lerp([SINGER_PAN_MIN, BIRD_PAN_MAX], rand()) * panScale;
  const pitch = lerp(SINGER_PITCH_RANGE, rand());
  const tempo = lerp(SINGER_TEMPO_RANGE, rand());
  return { pan: sign * absPan, distanceM: distM, pitch, tempo };
}

/**
 * The two singers of one template (Requirement 2.5): opposite pan signs, `|pan|` in
 * `[0.2, 0.75]`, distances in the profile range and at least 6 m apart. Bird 1's distance is
 * redrawn up to 8 times; if it is still too close it is placed 6 m from bird 0 on the side with
 * more room. Every profile range is at least 30 m wide, so that side always has room.
 */
function drawSingerPair(rand: () => number, p: ActivityProfile): readonly [Singer, Singer] {
  const dist: Range = [p.distMinM, p.distMaxM];
  const sign = rand() < 0.5 ? -1 : 1;
  const d0 = lerp(dist, rand());
  const s0 = drawSinger(rand, sign, d0, 1);
  let d1 = lerp(dist, rand());
  for (let k = 0; k < 8 && Math.abs(d1 - d0) < SINGER_DIST_SEPARATION_M; k++) d1 = lerp(dist, rand());
  if (Math.abs(d1 - d0) < SINGER_DIST_SEPARATION_M) {
    const shift = SINGER_DIST_SEPARATION_M + TIME_EPS_S;
    d1 = p.distMaxM - d0 >= d0 - p.distMinM ? d0 + shift : d0 - shift;
  }
  const s1 = drawSinger(rand, -sign, d1, 1);
  return [s0, s1];
}

/** Mutable syllable draft before layout. */
interface Draft {
  dur: number;
  gap: number; // gap after this syllable (unused for the last)
  shape: ContourShape;
  startHz: number;
  endHz: number;
  peakHz: number;
  peakAt: number;
  curve: number;
  trillHz: number;
  trillDepth: number;
  flutterHz: number;
  flutterDepth: number;
  peakGain: number;
  attackSec: number;
  releaseSec: number;
}

/**
 * Scales a draft's three contour frequencies by one factor so its Carson bound lies within
 * `[BIRD_SYL_FREQ_MIN, BIRD_SYL_FREQ_MAX]` (Requirement 5.1). A uniform scale keeps the contour
 * shape and sweep ratio. A factor always exists: with sweep ratio <= 2, trill depth <= 0.08 and
 * trill rate <= 40 Hz, the needed span 2 * 1.08 / 0.92 * 1540 = 3616 Hz is below 7000 - 40.
 */
function fitSyllable(d: Draft): void {
  const cMin = Math.min(d.startHz, d.endHz, d.peakHz);
  const cMax = Math.max(d.startHz, d.endHz, d.peakHz);
  const depth = d.trillHz > 0 && d.trillDepth > 0 ? d.trillDepth : 0;
  const rate = depth > 0 ? d.trillHz : 0;
  const lo = cMin * (1 - depth) - rate;
  const hi = cMax * (1 + depth) + rate;
  let k = 1;
  if (lo < BIRD_SYL_FREQ_MIN) k = ((BIRD_SYL_FREQ_MIN + rate) / (cMin * (1 - depth))) * (1 + FIT_EPS);
  else if (hi > BIRD_SYL_FREQ_MAX) k = ((BIRD_SYL_FREQ_MAX - rate) / (cMax * (1 + depth))) * (1 - FIT_EPS);
  if (k !== 1) {
    d.startHz *= k;
    d.endHz *= k;
    d.peakHz *= k;
  }
}

/**
 * Contour breakpoints for a syllable with geometric centre `c` (chip: start frequency `c`)
 * and max/min ratio `ratio`. `flip` picks the direction of a flat bend.
 */
function contourFrom(
  shape: ContourShape,
  c: number,
  ratio: number,
  isChip: boolean,
  endShare: number,
  flip: boolean,
): { startHz: number; endHz: number; peakHz: number } {
  const half = Math.sqrt(ratio);
  switch (shape) {
    case 'up':
      return { startHz: c / half, endHz: c * half, peakHz: c * half };
    case 'down':
      if (isChip) return { startHz: c, endHz: c / ratio, peakHz: c };
      return { startHz: c * half, endHz: c / half, peakHz: c * half };
    case 'chevron': {
      // Apex at c * sqrt(R); start at the floor apex / R; end between apex / R and apex / R^0.4.
      const peak = c * half;
      const end = peak / Math.pow(ratio, 0.4 + 0.6 * endShare);
      return { startHz: peak / ratio, endHz: end, peakHz: peak };
    }
    case 'flat':
    default: {
      const a = c / half;
      const b = c * half;
      return flip ? { startHz: b, endHz: a, peakHz: b } : { startHz: a, endHz: b, peakHz: b };
    }
  }
}

/**
 * Builds one song of template `id` sung by `singer`. Draw order per syllable is fixed, so the
 * output depends only on the stream state. Rules:
 *
 * - Per-phrase pitch factor in `[0.96, 1.04]` and tempo factor in `[0.92, 1.08]` on top of the
 *   singer's factors (Requirement 2.3). Durations and gaps are multiplied by the combined tempo
 *   and `timeScale`, then each duration is clamped into `[0.02, 0.25]` s and each gap to at
 *   least 15 ms.
 * - Pitch: the phrase centre walks within the template centre range times the pitch factor.
 *   `step` templates multiply by a ratio (warbler: one ratio per song, a rising or falling
 *   series; thrush and chip: one per syllable) and reflect the step if it would leave the range.
 *   `alternate` (whistle) alternates a high note and a low note `high x [0.8, 0.9]`, with the
 *   high note drawn so the low note stays in range.
 * - `flat` contours bend at most FLAT_BEND_MAX = 1.03, whatever the template sweep range.
 * - Every syllable is fitted into the Carson band `[1500, 7000]` Hz by `fitSyllable`.
 * - Truncation: trailing syllables are dropped while the song is longer than 2.0 s and has more
 *   than 3 syllables. If 3 syllables still exceed 2.0 s (not reachable with the current tables:
 *   the longest is 1.72 s for the cue), all gaps are shrunk by one common factor so the song
 *   ends at 2.0 s; durations stay as drawn, and the gaps stay above 15 ms because three
 *   durations total at most 0.75 s.
 */
function buildSong(
  rand: () => number,
  id: BirdTemplateId,
  singerIdx: 0 | 1,
  singer: Singer,
  opts: SongOptions,
): BirdSong {
  const t = TEMPLATES[id];
  const pitch = singer.pitch * (1 + (2 * rand() - 1) * PHRASE_PITCH_JITTER);
  const tempo = singer.tempo * (1 + (2 * rand() - 1) * PHRASE_TEMPO_JITTER) * opts.timeScale;
  const count = intIn(rand, t.syllables);
  const harmonicGain = clamp(lerp(t.harmonic, rand()), 0, HARMONIC_MAX_GAIN);
  const isChip = id === 'chip';
  const cLo = t.centreHz[0] * pitch;
  const cHi = t.centreHz[1] * pitch;

  // Phrase pitch plan.
  const alternate = t.phrase.kind === 'alternate';
  const altRatio = alternate ? lerp(t.phrase.ratio, rand()) : 1;
  let centre = alternate ? lerp([Math.min(cHi, cLo / altRatio), cHi], rand()) : lerp([cLo, cHi], rand());
  const high = centre;
  const seriesRatio = id === 'warbler' ? lerp(t.phrase.ratio, rand()) : 1;

  const flatMax = Math.min(t.sweepRatio[1], FLAT_BEND_MAX);
  const drafts: Draft[] = [];
  for (let i = 0; i < count; i++) {
    // Pitch walk (fixed draw count per syllable: one step draw).
    const stepDraw = rand();
    if (alternate) {
      centre = i % 2 === 0 ? high : high * altRatio;
    } else if (i > 0) {
      const ratio = id === 'warbler' ? seriesRatio : lerp(t.phrase.ratio, stepDraw);
      let next = centre * ratio;
      if (next < cLo || next > cHi) next = centre / ratio;
      centre = clamp(next, cLo, cHi);
    }

    const shape = t.contours[Math.min(t.contours.length - 1, Math.floor(rand() * t.contours.length))] as ContourShape;
    const sweepU = rand();
    const ratio = shape === 'flat' ? lerp([1, flatMax], sweepU) : clamp(lerp(t.sweepRatio, sweepU), 1, SWEEP_RATIO_MAX);
    const endShare = rand();
    const flip = rand() < 0.5;
    const peakAtDraw = rand(); // drawn for every shape to keep the draw count fixed
    const peakAt = shape === 'chevron' ? lerp(CHEVRON_PEAK_AT_RANGE, peakAtDraw) : 0.5;
    const curve = lerp(CONTOUR_CURVE_RANGE, rand());
    const c = contourFrom(shape, centre, ratio, isChip, endShare, flip);

    const trillOn = rand() < t.trill.prob && opts.trill; // the draw happens even when disabled
    const trillRate = lerp(t.trill.rateHz, rand());
    const trillDepth = lerp(t.trill.depth, rand());
    const flutterOn = rand() < t.flutter.prob;
    const flutterRate = lerp(t.flutter.rateHz, rand());
    const flutterDepth = lerp(t.flutter.depth, rand());

    const dur = clamp(lerp(t.syllableS, rand()) * tempo, SYLLABLE_MIN_S, SYLLABLE_MAX_S);
    const gap = Math.max(GAP_FLOOR_S, lerp(t.gapS, rand()) * tempo);

    let attack = Math.max(ATTACK_MIN_S, lerp(ATTACK_FRACTION_RANGE, rand()) * dur);
    let release = Math.max(RELEASE_MIN_S, lerp(RELEASE_FRACTION_RANGE, rand()) * dur);
    const edgeMax = EDGE_MAX_FRACTION * dur;
    if (attack + release > edgeMax) {
      // Scale both together; at dur >= 20 ms the factor is >= 0.9 / 0.95, so both stay above
      // their 3 ms and 5 ms floors. The tiny margin keeps the sum <= 0.9 * dur after rounding.
      const k = (edgeMax / (attack + release)) * (1 - 1e-12);
      attack *= k;
      release *= k;
    }
    const peakGain = clamp(lerp(SYLLABLE_PEAK_GAIN_RANGE, rand()) * opts.gainScale, Number.MIN_VALUE, 1);

    const d: Draft = {
      dur,
      gap,
      shape,
      startHz: c.startHz,
      endHz: c.endHz,
      peakHz: shape === 'chevron' ? c.peakHz : Math.max(c.startHz, c.endHz),
      peakAt,
      curve,
      trillHz: trillOn ? trillRate : 0,
      trillDepth: trillOn ? trillDepth : 0,
      flutterHz: flutterOn ? flutterRate : 0,
      flutterDepth: flutterOn ? flutterDepth : 0,
      peakGain,
      attackSec: attack,
      releaseSec: release,
    };
    fitSyllable(d);
    drafts.push(d);
  }

  // Truncation to PHRASE_MAX_S with at least 3 syllables.
  const total = (ds: readonly Draft[]): number => {
    let s = 0;
    for (let i = 0; i < ds.length; i++) s += (ds[i] as Draft).dur + (i < ds.length - 1 ? (ds[i] as Draft).gap : 0);
    return s;
  };
  while (drafts.length > PHRASE_SYLLABLES_MIN && total(drafts) > PHRASE_MAX_S) drafts.pop();
  if (total(drafts) > PHRASE_MAX_S) {
    let durs = 0;
    let gaps = 0;
    for (let i = 0; i < drafts.length; i++) {
      durs += (drafts[i] as Draft).dur;
      if (i < drafts.length - 1) gaps += (drafts[i] as Draft).gap;
    }
    const k = ((PHRASE_MAX_S - durs) / gaps) * (1 - 1e-9);
    for (let i = 0; i < drafts.length - 1; i++) (drafts[i] as Draft).gap = Math.max(GAP_FLOOR_S, (drafts[i] as Draft).gap * k);
  }

  // Layout.
  const syllables: BirdSyllable[] = [];
  let tSec = 0;
  for (let i = 0; i < drafts.length; i++) {
    const d = drafts[i] as Draft;
    syllables.push(
      Object.freeze({
        startSec: tSec,
        durationSec: d.dur,
        shape: d.shape,
        startHz: d.startHz,
        endHz: d.endHz,
        peakHz: d.shape === 'chevron' ? d.peakHz : Math.max(d.startHz, d.endHz),
        peakAt: d.peakAt,
        curve: d.curve,
        trillHz: d.trillHz,
        trillDepth: d.trillDepth,
        flutterHz: d.flutterHz,
        flutterDepth: d.flutterDepth,
        peakGain: d.peakGain,
        attackSec: d.attackSec,
        releaseSec: d.releaseSec,
      }),
    );
    tSec += d.dur;
    if (i < drafts.length - 1) tSec += d.gap;
  }
  const last = syllables[syllables.length - 1] as BirdSyllable;
  return Object.freeze({
    onsetSec: opts.onsetSec,
    template: id,
    singer: singerIdx,
    pan: singer.pan,
    distanceM: singer.distanceM,
    harmonicGain,
    syllables: Object.freeze(syllables),
    durationSec: last.startSec + last.durationSec,
  });
}

/** Weighted template choice; zero-weight templates are never chosen. */
function pickTemplate(u: number, weights: Readonly<Record<BirdTemplateId, number>>): BirdTemplateId {
  let acc = 0;
  let lastNonZero: BirdTemplateId = 'whistle';
  for (const id of TEMPLATE_IDS) {
    const w = weights[id];
    if (!(w > 0)) continue;
    lastNonZero = id;
    acc += w;
    if (u < acc) return id;
  }
  return lastNonZero;
}

/**
 * Plans Bird_Events from `0` to `horizonSec` for one Bird_Activity (Requirements 2, 3.1, 4.2,
 * 6.3). Deterministic per `(seed, horizon, activity)`; an invalid activity plans as `day`.
 *
 * 1. A non-finite or negative horizon returns `[]`; a horizon above BIRD_PLAN_MAX_HORIZON_S is
 *    clamped to it.
 * 2. Singers: for each template in TEMPLATE_IDS order, two birds (see `drawSingerPair`).
 * 3. Events: draw `ioi` in the profile range; `onset = max(onset + ioi, prevEnd + 0.3)`; stop
 *    if `onset > horizon`. Then draw a template by weight and a singer, build the call, and with
 *    the profile response probability a response from the other singer of the same template
 *    starting 0.35 to 0.9 s after the call ends. Songs never overlap.
 * 4. Prefix stability: the horizon only enters the stop test, which runs after the `ioi` draw
 *    and before any other draw of that event, so a longer horizon returns the same events
 *    followed by more.
 */
export function planBirdEvents(seed: number, horizonSec: number, activity: BirdActivity): BirdEvent[] {
  if (!Number.isFinite(horizonSec) || horizonSec < 0) return [];
  const horizon = Math.min(horizonSec, BIRD_PLAN_MAX_HORIZON_S);
  const p = ACTIVITY_PROFILES[isBirdActivity(activity) ? activity : 'day'];
  const rand = mulberry32(Number.isFinite(seed) ? seed >>> 0 : 0);

  const singers = {} as Record<BirdTemplateId, readonly [Singer, Singer]>;
  for (const id of TEMPLATE_IDS) singers[id] = drawSingerPair(rand, p);

  const ioiRange: Range = [p.ioiMinS, p.ioiMaxS];
  const callOpts: SongOptions = { gainScale: p.gainScale, timeScale: 1, trill: true, onsetSec: 0 };
  const events: BirdEvent[] = [];
  let onset = 0;
  let prevEnd = -Infinity;
  for (;;) {
    const ioi = lerp(ioiRange, rand());
    onset = Math.max(onset + ioi, prevEnd + BIRD_EVENT_GAP_S);
    if (onset > horizon) break;

    const id = pickTemplate(rand(), p.weights);
    const who: 0 | 1 = rand() < 0.5 ? 0 : 1;
    const pair = singers[id];
    const call = buildSong(rand, id, who, pair[who], callOpts);
    const songs: BirdSong[] = [call];
    const respond = rand() < p.responseProb;
    const gapU = rand();
    if (respond) {
      const other: 0 | 1 = who === 0 ? 1 : 0;
      const gap = lerp([RESPONSE_GAP_MIN_S + TIME_EPS_S, RESPONSE_GAP_MAX_S - TIME_EPS_S], gapU);
      songs.push(buildSong(rand, id, other, pair[other], { ...callOpts, onsetSec: call.durationSec + gap }));
    }
    const last = songs[songs.length - 1] as BirdSong;
    const endSec = onset + last.onsetSec + last.durationSec;
    events.push(Object.freeze({ onsetSec: onset, songs: Object.freeze(songs), endSec }));
    prevEnd = endSec;
  }
  return events;
}

/**
 * The single soft Completion_Cue song (Requirements 7.5, 7.6). Deterministic per
 * `(seed, index)` from its own stream `mulberry32((seed ^ 0xc0ffee) + index * 0x9e3779b1)`:
 * template `thrush` or `whistle`, every trill off, durations and gaps x1.3 (durations still
 * clamped to 0.25 s, total <= 2.0 s), peak gains x0.6, `|pan|` in `[0.1, 0.375]`, distance
 * 20 m, onset 0, and no response.
 */
export function completionCueSong(seed: number, index: number): BirdSong {
  const s = Number.isFinite(seed) ? seed >>> 0 : 0;
  const i = Number.isFinite(index) ? Math.max(0, Math.floor(index)) >>> 0 : 0;
  const rand = mulberry32((((s ^ 0xc0ffee) >>> 0) + i * 0x9e3779b1) >>> 0);
  const id: BirdTemplateId = rand() < 0.5 ? 'thrush' : 'whistle';
  const sign = rand() < 0.5 ? -1 : 1;
  const singer = drawSinger(rand, sign, CUE_DISTANCE_M, CUE_PAN_SCALE);
  return buildSong(rand, id, 0, singer, {
    gainScale: CUE_GAIN_SCALE,
    timeScale: CUE_TIME_SCALE,
    trill: false,
    onsetSec: 0,
  });
}
