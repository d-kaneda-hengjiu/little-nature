/**
 * Code-generated weather loops for the spec 06 soundscape (E14, Requirement 12).
 * Pure and deterministic: no Web Audio, `three`, or DOM imports. Imports only
 * `audioMath.ts` and `prng.ts`, so seams, peaks and frequency bounds follow the
 * same rules as the spec 04 noise beds.
 *
 *   - `generateRainLoop`: a 6 s (`LOOP_LEN_S`) seamless stereo loop of band-limited
 *     pink hiss plus sparse damped-sine droplets, built with `buildSeamlessLoop`.
 *   - `generateCricketLoop`: an 8 s stereo loop of 3 synthetic crickets. Every chirp
 *     train repeats an integer number of times per loop and is written at index
 *     `mod L`, so the loop is periodic by construction.
 *
 * Both return two Float32Array channels with every sample finite and |x| <= 0.95.
 */
import {
  buildSeamlessLoop,
  clampFrequency,
  generatePinkNoise,
  LOOP_LEN_S,
  normalizePeak,
  NORM_TARGET,
  seamlessRawLength,
} from './audioMath';
import { mulberry32 } from './prng';

// ---------------------------------------------------------------------------
// Constants (design E14)
// ---------------------------------------------------------------------------

/** Rain hiss band edges (Hz), each passed through `clampFrequency`. */
export const RAIN_HP_HZ = 500;
export const RAIN_LP_HZ = 6_000;
/** Gain of the filtered pink hiss in the raw rain mix. */
export const RAIN_HISS_GAIN = 0.7;
/** Droplet Poisson rate per channel (per second). */
export const RAIN_DROPS_PER_S = 35;
/** Droplet carrier band (Hz). */
export const DROP_FREQ_MIN = 1_800;
export const DROP_FREQ_MAX = 4_800;
/** Droplet decay time constant range (seconds). */
export const DROP_TAU_MIN_S = 0.002;
export const DROP_TAU_MAX_S = 0.006;
/** Droplet amplitude range and gain in the raw rain mix. */
export const DROP_AMP_MIN = 0.2;
export const DROP_AMP_MAX = 1;
export const DROP_GAIN = 0.5;
/** A droplet lasts 5 tau; its envelope is shifted so it reaches exactly 0 there. */
export const DROP_LEN_TAUS = 5;
/** Linear attack of each droplet, so it never starts with a step in slope (seconds). */
export const DROP_ATTACK_S = 0.0005;
/** Seed offset of the right rain channel (design: `seed ^ 0x52a1`). */
export const RAIN_RIGHT_SEED_XOR = 0x52a1;

export const CRICKET_LOOP_S = 8;
export const CRICKET_COUNT = 3;
export const CRICKET_FREQ_MIN = 3_900;
export const CRICKET_FREQ_MAX = 4_700;
export const CRICKET_PULSE_MIN_S = 0.012;
export const CRICKET_PULSE_MAX_S = 0.018;
export const CRICKET_SPACING_MIN_S = 0.03;
export const CRICKET_SPACING_MAX_S = 0.04;
/** Chirps per loop: an integer in [9, 13], so the chirp period is 8 / k s in [0.615, 0.889] s. */
export const CRICKET_CHIRPS_MIN = 9;
export const CRICKET_CHIRPS_MAX = 13;
export const CRICKET_AMP_MIN = 0.5;
export const CRICKET_AMP_MAX = 1;
export const CRICKET_PAN_MAX = 0.6;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function assertSampleRate(sampleRate: number): void {
  if (!Number.isFinite(sampleRate) || !(sampleRate > 0)) {
    throw new RangeError(`sampleRate must be finite and > 0, got ${sampleRate}`);
  }
}

function lerp(a: number, b: number, u: number): number {
  return a + (b - a) * u;
}

/**
 * One rain channel before looping: pink noise through a one-pole highpass and a one-pole
 * lowpass, plus droplets, peak-normalized to NORM_TARGET. Droplets that would cover the raw
 * samples `loopLen - 1` and `loopLen` are skipped: those two samples become the last and first
 * samples of the loop, so the wrap step is one step of the hiss only.
 */
function rainChannelRaw(seed: number, sampleRate: number): Float32Array {
  const n = seamlessRawLength(sampleRate);
  const loopLen = Math.round(LOOP_LEN_S * sampleRate);
  const pink = generatePinkNoise(seed, n);
  const raw = new Float64Array(n);

  // One-pole highpass (RC form) then one-pole lowpass (exponential smoother).
  const hpHz = clampFrequency(RAIN_HP_HZ, sampleRate);
  const lpHz = clampFrequency(RAIN_LP_HZ, sampleRate);
  const hpA = 1 / (1 + (2 * Math.PI * hpHz) / sampleRate);
  const lpB = 1 - Math.exp((-2 * Math.PI * lpHz) / sampleRate);
  let hp = 0;
  let prevX = 0;
  let lp = 0;
  for (let i = 0; i < n; i++) {
    const x = pink[i]!;
    hp = hpA * (hp + x - prevX);
    prevX = x;
    lp += lpB * (hp - lp);
    raw[i] = RAIN_HISS_GAIN * lp;
  }

  // Droplets: Poisson onsets, damped sine with a short linear attack and an envelope that
  // reaches exactly 0 at 5 tau (no truncation click).
  const rng = mulberry32((seed ^ 0x9e3779b9) >>> 0);
  const tail = Math.exp(-DROP_LEN_TAUS);
  let t = 0;
  for (;;) {
    t += -Math.log(1 - rng()) / RAIN_DROPS_PER_S;
    const f = clampFrequency(lerp(DROP_FREQ_MIN, DROP_FREQ_MAX, rng()), sampleRate);
    const tau = lerp(DROP_TAU_MIN_S, DROP_TAU_MAX_S, rng());
    const amp = lerp(DROP_AMP_MIN, DROP_AMP_MAX, rng()) * DROP_GAIN;
    const start = Math.round(t * sampleRate);
    const len = Math.max(1, Math.round(DROP_LEN_TAUS * tau * sampleRate));
    if (start + len > n) break;
    if (start <= loopLen && start + len > loopLen - 1) continue; // keep the seam samples clean
    const w = (2 * Math.PI * f) / sampleRate;
    const attack = Math.max(1, DROP_ATTACK_S * sampleRate);
    const decay = 1 / (tau * sampleRate);
    for (let j = 0; j < len; j++) {
      const env = (Math.exp(-j * decay) - tail) / (1 - tail);
      const ramp = j < attack ? j / attack : 1;
      raw[start + j] = raw[start + j]! + amp * ramp * (env > 0 ? env : 0) * Math.sin(w * j);
    }
  }
  return normalizePeak(raw, NORM_TARGET);
}

// ---------------------------------------------------------------------------
// Rain
// ---------------------------------------------------------------------------

/**
 * 6 s seamless stereo rain loop (Requirement 12.1). Left uses `seed`, right `seed ^ 0x52a1`,
 * so the channels are decorrelated. Each channel is `buildSeamlessLoop` of its normalized raw
 * mix, so the wrap step is one natural hiss step and every sample is within ±0.95.
 * Throws a RangeError for a non-finite or non-positive sample rate.
 */
export function generateRainLoop(seed: number, sampleRate: number): readonly [Float32Array, Float32Array] {
  assertSampleRate(sampleRate);
  const s = seed >>> 0;
  const left = buildSeamlessLoop(rainChannelRaw(s, sampleRate), sampleRate);
  const right = buildSeamlessLoop(rainChannelRaw((s ^ RAIN_RIGHT_SEED_XOR) >>> 0, sampleRate), sampleRate);
  return [left, right];
}

// ---------------------------------------------------------------------------
// Crickets
// ---------------------------------------------------------------------------

/**
 * 8 s stereo cricket loop of 3 crickets (Requirement 12.2). Each cricket has a carrier in
 * [3.9, 4.7] kHz (clamped), chirps of 3 or 4 raised-cosine pulses of 12 to 18 ms at 30 to 40 ms
 * spacing, and k in [9, 13] chirps per loop at onsets `offset + j L / k` for j = 0..k-1. Samples
 * are written at index `mod L`, so the buffer is one exact period of the chirp pattern.
 *
 * A chirp covers at most 3 * 40 + 18 = 138 ms of a period of at least 615 ms, so the 3 crickets
 * together cover under 70 % of the loop and an uncovered (silent) sample always exists. The loop
 * is rotated so it starts at such a sample: a rotation of a periodic buffer stays seamless, and
 * the wrap step is then at most one raised-cosine tail sample instead of a mid-pulse step.
 *
 * Pan uses equal-power channel gains (cos θ, sin θ), θ = (pan + 1) π / 4; carrier phases differ
 * per cricket. Both channels share one peak scale to 0.95. Throws a RangeError for a non-finite
 * or non-positive sample rate.
 */
export function generateCricketLoop(seed: number, sampleRate: number): readonly [Float32Array, Float32Array] {
  assertSampleRate(sampleRate);
  const len = Math.round(CRICKET_LOOP_S * sampleRate);
  if (len < 1) throw new RangeError(`sampleRate ${sampleRate} is too low to build a cricket loop`);
  const rng = mulberry32(seed >>> 0);
  const rawL = new Float64Array(len);
  const rawR = new Float64Array(len);
  const covered = new Uint8Array(len);

  for (let c = 0; c < CRICKET_COUNT; c++) {
    const f = clampFrequency(lerp(CRICKET_FREQ_MIN, CRICKET_FREQ_MAX, rng()), sampleRate);
    const pulseS = lerp(CRICKET_PULSE_MIN_S, CRICKET_PULSE_MAX_S, rng());
    const pulses = rng() < 0.5 ? 3 : 4;
    const spacingS = lerp(CRICKET_SPACING_MIN_S, CRICKET_SPACING_MAX_S, rng());
    const k = CRICKET_CHIRPS_MIN + Math.floor(rng() * (CRICKET_CHIRPS_MAX - CRICKET_CHIRPS_MIN + 1));
    const amp = lerp(CRICKET_AMP_MIN, CRICKET_AMP_MAX, rng());
    const pan = lerp(-CRICKET_PAN_MAX, CRICKET_PAN_MAX, rng());
    const offset = rng() * (len / k);
    const phase0 = rng() * 2 * Math.PI;
    const theta = ((pan + 1) * Math.PI) / 4;
    const gL = amp * Math.cos(theta);
    const gR = amp * Math.sin(theta);
    const w = (2 * Math.PI * f) / sampleRate;
    const pulseLen = Math.max(1, Math.round(pulseS * sampleRate));
    const spacing = Math.round(spacingS * sampleRate);

    for (let j = 0; j < k; j++) {
      const chirp = Math.round(offset + (j * len) / k);
      for (let p = 0; p < pulses; p++) {
        const start = chirp + p * spacing;
        for (let i = 0; i < pulseLen; i++) {
          // Raised cosine: 0 at i = 0 and back to 0 at i = pulseLen.
          const env = 0.5 * (1 - Math.cos((2 * Math.PI * i) / pulseLen));
          const v = env * Math.sin(phase0 + w * (start + i));
          const idx = (((start + i) % len) + len) % len;
          rawL[idx] = rawL[idx]! + gL * v;
          rawR[idx] = rawR[idx]! + gR * v;
          covered[idx] = 1;
        }
      }
    }
  }

  // Start the loop at an uncovered sample (exists by the coverage bound above).
  let rot = 0;
  for (let i = 0; i < len; i++) {
    if (covered[i] === 0) {
      rot = i;
      break;
    }
  }

  let peak = 0;
  for (let i = 0; i < len; i++) {
    const a = Math.max(Math.abs(rawL[i]!), Math.abs(rawR[i]!));
    if (a > peak) peak = a;
  }
  const scale = peak > 0 && Number.isFinite(peak) ? NORM_TARGET / peak : 0;
  const left = new Float32Array(len);
  const right = new Float32Array(len);
  for (let i = 0; i < len; i++) {
    const src = (i + rot) % len;
    const l = rawL[src]! * scale;
    const r = rawR[src]! * scale;
    left[i] = l > NORM_TARGET ? NORM_TARGET : l < -NORM_TARGET ? -NORM_TARGET : l;
    right[i] = r > NORM_TARGET ? NORM_TARGET : r < -NORM_TARGET ? -NORM_TARGET : r;
  }
  return [left, right];
}
