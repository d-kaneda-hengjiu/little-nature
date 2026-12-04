import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import {
  BIRD_BUDGET,
  BIRD_DRY_MAX,
  BIRD_PEAK,
  BIRD_SEND_MAX,
  BIRD_VOICE_PEAK,
  CREEK_BUDGET,
  CREEK_PEAK,
  CROSSFADE_S,
  DEFAULT_ENV_AUDIO,
  HARMONIC_MAX_GAIN,
  LOOP_LEN_S,
  REVERB_L1,
  MASTER_CEILING,
  MB_DUCK_TAU,
  MIN_RAMP_S,
  MIN_RAMP_TAU,
  NORM_TARGET,
  RAMP_TAU,
  SEAM_RMS_TOL,
  SEAM_RMS_WINDOW_S,
  SEAM_SAMPLE_TOL,
  WIND_BUDGET,
  WIND_PEAK,
  buildSeamlessLoop,
  clampLevel,
  computeSafeMix,
  generateBrownNoise,
  generatePinkNoise,
  normalizePeak,
  rampDurationOk,
  rampSettleSeconds,
  safeRampTau,
  seamlessRawLength,
  worstCaseAmplitude,
  type LayerLevels,
  type SafeMix,
} from '../../src/math/audioMath';

// ---------------------------------------------------------------------------
// Shared generators
// ---------------------------------------------------------------------------

const seedArb = fc.integer({ min: 0, max: 0xffffffff });

/** Any real-ish number: in-range, out-of-range, and non-finite values. */
const anyNumber = fc.oneof(
  fc.double({ min: 0, max: 1, noNaN: true }),
  fc.double(), // includes NaN, ±Infinity, -0, huge magnitudes
  fc.constantFrom(NaN, Infinity, -Infinity, -0, 0, 1, -1e-9, 1 + 1e-9, -5, 5, 1e300, -1e300),
);

const anyLevels: fc.Arbitrary<LayerLevels> = fc.record({
  wind: anyNumber,
  creek: anyNumber,
  birds: anyNumber,
});

const inRangeLevels: fc.Arbitrary<LayerLevels> = fc.record({
  wind: fc.double({ min: 0, max: 1, noNaN: true }),
  creek: fc.double({ min: 0, max: 1, noNaN: true }),
  birds: fc.double({ min: 0, max: 1, noNaN: true }),
});

const FIELDS: readonly (keyof SafeMix)[] = ['master', 'wind', 'creek', 'birds', 'rain', 'crickets'];

/**
 * Reference oracle: the spec 04 (pre spec 06) solver, copied verbatim, so the widened solver can
 * be checked bit for bit against it on the default environment.
 */
function legacySafeMix(levels: LayerLevels): { wind: number; creek: number; birds: number } {
  let wind = (clampLevel(levels.wind) * WIND_BUDGET) / WIND_PEAK;
  let creek = (clampLevel(levels.creek) * CREEK_BUDGET) / CREEK_PEAK;
  let birds = (clampLevel(levels.birds) * BIRD_BUDGET) / BIRD_PEAK;
  const worstOf = () => wind * WIND_PEAK + creek * CREEK_PEAK + birds * BIRD_PEAK;
  let worst = worstOf();
  if (worst > MASTER_CEILING) {
    let k = MASTER_CEILING / worst;
    for (let i = 0; i < 16 && worst > MASTER_CEILING; i++) {
      wind *= k;
      creek *= k;
      birds *= k;
      worst = worstOf();
      k = 1 - Number.EPSILON * 4;
    }
  }
  return { wind, creek, birds };
}
const NORM_TARGET_F32 = Math.fround(NORM_TARGET);
/** Full-length buffer tests take a few seconds; allow headroom over the 5 s default. */
const HEAVY_TIMEOUT_MS = 60_000;

function absPeak(buf: ArrayLike<number>): number {
  let p = 0;
  for (let i = 0; i < buf.length; i++) p = Math.max(p, Math.abs(buf[i]!));
  return p;
}

function rms(buf: ArrayLike<number>, from: number, to: number): number {
  let s = 0;
  for (let i = from; i < to; i++) s += buf[i]! * buf[i]!;
  return Math.sqrt(s / (to - from));
}

// ---------------------------------------------------------------------------
// Property 1
// ---------------------------------------------------------------------------

describe('Feature: 04-procedural-soundscape, Property 1: Safe mix is bounded and well formed', () => {
  // **Validates: Requirements 3.1, 3.2, 3.3**
  it('returns finite non-negative gains, zeros when muted, and worst case <= MASTER_CEILING', () => {
    fc.assert(
      fc.property(anyLevels, fc.boolean(), (levels, muted) => {
        const mix = computeSafeMix(levels, muted);
        for (const f of FIELDS) {
          expect(Number.isFinite(mix[f])).toBe(true);
          expect(mix[f]).toBeGreaterThanOrEqual(0);
        }
        expect(mix.master).toBeLessThanOrEqual(1);
        if (muted) {
          for (const f of FIELDS) expect(mix[f]).toBe(0);
        }
        expect(worstCaseAmplitude(mix)).toBeLessThanOrEqual(MASTER_CEILING);
      }),
      { numRuns: 300 },
    );
  });

  // **Validates: Requirements 3.3**
  //
  // In exact arithmetic the worst case is Σ level·budget, which equals the ceiling only when every
  // level is 1. Evaluated in doubles it carries a few ulps of rounding: each layer term takes three
  // roundings (·budget, /peak, ·peak), then two additions, plus the solver's ulp-scale down-nudge.
  // That is under ~10·2^-53 absolute (observed max: a level 5·2^-53 below 1 already rounds to
  // exactly 0.85, e.g. fast-check seed 5669: {wind: 1-2^-52, creek: 1, birds: 1-2^-52}). So the
  // test asserts (a) the hard bound worst <= ceiling for every input, (b) worst matches the exact
  // Σ level·budget within ROUND_TOL, and (c) worst < ceiling strictly once some level is more than
  // LEVEL_EPS below 1, where the real deficit (>= LEVEL_EPS · min budget 0.25 ≈ 3.6e-15) is about
  // 32 ulps of 0.85, well clear of rounding.
  const ROUND_TOL = 16 * Number.EPSILON; // ≈ 3.6e-15, > 2x the derived rounding bound
  const LEVEL_EPS = 64 * Number.EPSILON; // ≈ 1.4e-14, LEVEL_EPS·0.25 ≈ ROUND_TOL
  /** Levels at or a few hundred ulps below 1, where rounding to the ceiling happens. */
  const nearOne = fc.integer({ min: 0, max: 512 }).map((k) => 1 - k * 2 ** -53);
  const level = fc.oneof(fc.double({ min: 0, max: 1, noNaN: true }), nearOne);
  const probeLevels: fc.Arbitrary<LayerLevels> = fc.record({ wind: level, creek: level, birds: level });

  it('reaches the ceiling only when every level is 1', () => {
    fc.assert(
      fc.property(fc.oneof(inRangeLevels, probeLevels), (levels) => {
        const worst = worstCaseAmplitude(computeSafeMix(levels, false));
        const exact =
          levels.wind * WIND_BUDGET + levels.creek * CREEK_BUDGET + levels.birds * BIRD_BUDGET;
        expect(worst).toBeLessThanOrEqual(MASTER_CEILING);
        expect(Math.abs(worst - exact)).toBeLessThanOrEqual(ROUND_TOL);
        const maxGap = Math.max(1 - levels.wind, 1 - levels.creek, 1 - levels.birds);
        if (maxGap > LEVEL_EPS) expect(worst).toBeLessThan(MASTER_CEILING);
      }),
      { numRuns: 300 },
    );
    // Regression: the captured counterexample stays within the hard bound.
    const ulp2 = 1 - 2 ** -52;
    expect(
      worstCaseAmplitude(computeSafeMix({ wind: ulp2, creek: 1, birds: ulp2 }, false)),
    ).toBeLessThanOrEqual(MASTER_CEILING);
    const full = worstCaseAmplitude(computeSafeMix({ wind: 1, creek: 1, birds: 1 }, false));
    expect(full).toBeLessThanOrEqual(MASTER_CEILING);
    expect(full).toBeCloseTo(MASTER_CEILING, 12);
  });

  // **Validates: Requirements 3.1, 3.2 (spec 04); spec 06 Requirement 13.6**
  it('the default environment reproduces the spec 04 gains exactly with silent rain and crickets', () => {
    const nearOne = fc.integer({ min: 0, max: 512 }).map((k) => 1 - k * 2 ** -53);
    const level = fc.oneof(anyNumber, nearOne);
    fc.assert(
      fc.property(fc.record({ wind: level, creek: level, birds: level }), (levels) => {
        const legacy = legacySafeMix(levels);
        for (const mix of [
          computeSafeMix(levels, false),
          computeSafeMix(levels, false, DEFAULT_ENV_AUDIO),
          computeSafeMix(levels, false, { windFactor: 1, rain: 0, night: 0 }),
        ]) {
          expect(mix.master).toBe(1);
          expect(mix.wind).toBe(legacy.wind);
          expect(mix.creek).toBe(legacy.creek);
          expect(mix.birds).toBe(legacy.birds);
          expect(mix.rain).toBe(0);
          expect(mix.crickets).toBe(0);
        }
      }),
      { numRuns: 300 },
    );
  });
});

// ---------------------------------------------------------------------------
// Property 3
// ---------------------------------------------------------------------------

type NoiseGen = (seed: number, length: number) => Float32Array;
const GENERATORS: readonly [string, NoiseGen][] = [
  ['pink', generatePinkNoise],
  ['brown', generateBrownNoise],
];

function checkNoise(name: string, gen: NoiseGen, seed: number, length: number): void {
  const a = gen(seed, length);
  const b = gen(seed, length);
  expect(a).toBeInstanceOf(Float32Array);
  expect(a.length).toBe(length);
  // Deterministic per seed (Req 1.3); compared in a plain loop because toEqual is slow on 650k samples.
  let diff = 0;
  for (let i = 0; i < length; i++) if (!Object.is(a[i], b[i])) diff++;
  expect(diff).toBe(0);

  let sum = 0;
  let bad = 0; // per-sample violations, aggregated so one expect covers the whole buffer
  for (let i = 0; i < a.length; i++) {
    const v = a[i]!;
    if (!Number.isFinite(v) || Math.abs(v) > NORM_TARGET) bad++;
    sum += v;
  }
  expect(bad).toBe(0);
  const peak = absPeak(a);
  // Non-zero buffers are normalized so the peak equals NORM_TARGET (as stored in Float32).
  if (peak !== 0) expect(peak).toBe(NORM_TARGET_F32);
  if (name === 'brown') expect(Math.abs(sum / length)).toBeLessThanOrEqual(1e-3);
}

describe('Feature: 04-procedural-soundscape, Property 3: Noise buffers are finite and bounded', () => {
  // **Validates: Requirements 1.1, 1.2, 1.3, 1.4, 1.5, 1.6**
  for (const [name, gen] of GENERATORS) {
    it(`${name} noise is deterministic, finite, peak-normalized (reduced lengths)`, () => {
      // Reduced lengths keep 200 runs fast; the generators are O(length) with no
      // length-dependent branches, so short buffers exercise the same code paths.
      fc.assert(
        fc.property(seedArb, fc.integer({ min: 1, max: 4096 }), (seed, length) => {
          checkNoise(name, gen, seed, length);
        }),
        { numRuns: 200 },
      );
    });

    it(`${name} noise holds at full loop length for supported sample rates`, () => {
      // Full 6.75 s raw buffers (up to ~650k samples at 96 kHz) cost ~10 ms each, so
      // fewer runs here; the reduced-length test above provides the bulk of the runs.
      fc.assert(
        fc.property(seedArb, fc.integer({ min: 22_050, max: 96_000 }), (seed, sr) => {
          checkNoise(name, gen, seed, seamlessRawLength(sr));
        }),
        { numRuns: 12 },
      );
    }, HEAVY_TIMEOUT_MS);
  }

  // **Validates: Requirements 1.4**
  it('normalizePeak keeps an all-zero signal all zeros and scales others to NORM_TARGET', () => {
    fc.assert(
      fc.property(
        fc.array(fc.double({ min: -1e6, max: 1e6, noNaN: true }), { minLength: 1, maxLength: 256 }),
        fc.boolean(),
        (raw, zero) => {
          const input = zero ? raw.map(() => 0) : raw;
          const out = normalizePeak(input);
          expect(out.length).toBe(input.length);
          const peak = absPeak(out);
          if (absPeak(input) === 0) {
            expect(peak).toBe(0);
          } else {
            expect(peak).toBe(NORM_TARGET_F32);
          }
          for (const v of out) expect(Math.abs(v)).toBeLessThanOrEqual(NORM_TARGET);
        },
      ),
      { numRuns: 200 },
    );
  });
});

// ---------------------------------------------------------------------------
// Property 4
// ---------------------------------------------------------------------------

function checkLoop(useBrown: boolean, seed: number, sr: number): void {
  const raw = (useBrown ? generateBrownNoise : generatePinkNoise)(seed, seamlessRawLength(sr));
  const loop = buildSeamlessLoop(raw, sr);
  const L = Math.round(LOOP_LEN_S * sr);
  const F = seamlessRawLength(sr) - L;
  expect(loop).toBeInstanceOf(Float32Array);
  expect(loop.length).toBe(L);

  // Req 2.4: finite, within [-1, 1].
  let bad = 0;
  for (let i = 0; i < L; i++) {
    const v = loop[i]!;
    if (!Number.isFinite(v) || Math.abs(v) > 1) bad++;
  }
  expect(bad).toBe(0);

  // Req 2.1: equal-power cos/sin crossfade, up to one uniform scale (k <= 1).
  // Estimate the uniform scale from the largest untouched interior sample (well-conditioned).
  let ref = F;
  for (let i = F; i < L; i++) if (Math.abs(raw[i]!) > Math.abs(raw[ref]!)) ref = i;
  const k = loop[ref]! / raw[ref]!;
  const probe = [0, 1, Math.floor(F / 3), Math.floor(F / 2), F - 1, F, Math.floor((F + L) / 2), L - 1];
  for (const i of probe) {
    const theta = (Math.PI / 2) * (i / F);
    const expected =
      i < F ? raw[i]! * Math.sin(theta) + raw[L + i]! * Math.cos(theta) : raw[i]!;
    expect(Math.abs(loop[i]! - k * expected)).toBeLessThanOrEqual(1e-5);
  }
  expect(k).toBeLessThanOrEqual(1 + 1e-6);

  // Req 2.2: no click across the wrap.
  expect(Math.abs(loop[L - 1]! - loop[0]!)).toBeLessThanOrEqual(SEAM_SAMPLE_TOL);

  // Req 2.3: RMS of a window straddling the wrap (half on each side) vs interior RMS.
  const half = Math.round((SEAM_RMS_WINDOW_S * sr) / 2);
  let s = 0;
  for (let i = L - half; i < L; i++) s += loop[i]! * loop[i]!;
  for (let i = 0; i < half; i++) s += loop[i]! * loop[i]!;
  const seamRms = Math.sqrt(s / (2 * half));
  const interiorRms = rms(loop, F, L - half); // samples untouched by the crossfade or the window
  expect(Math.abs(seamRms - interiorRms)).toBeLessThanOrEqual(SEAM_RMS_TOL);
}

describe('Feature: 04-procedural-soundscape, Property 4: Loops are seamless', () => {
  // **Validates: Requirements 2.1, 2.2, 2.3, 2.4**
  it('builds click-free equal-power loops at lower supported sample rates', () => {
    // The loop is always 6 s of audio, so its length is set by the sample rate. Most runs
    // use the lower part of the supported band to keep the suite fast.
    fc.assert(
      fc.property(fc.boolean(), seedArb, fc.integer({ min: 22_050, max: 32_000 }), checkLoop),
      { numRuns: 90 },
    );
  }, HEAVY_TIMEOUT_MS);

  it('builds click-free equal-power loops across the full supported band', () => {
    // Full-length cases up to 96 kHz (~650k samples, ~10-20 ms each), so fewer runs;
    // together with the test above this gives > 100 runs for the property.
    fc.assert(
      fc.property(fc.boolean(), seedArb, fc.integer({ min: 22_050, max: 96_000 }), checkLoop),
      { numRuns: 20 },
    );
  }, HEAVY_TIMEOUT_MS);

  it('expects the documented raw length', () => {
    fc.assert(
      fc.property(fc.integer({ min: 22_050, max: 96_000 }), (sr) => {
        expect(seamlessRawLength(sr)).toBe(Math.round((LOOP_LEN_S + CROSSFADE_S) * sr));
      }),
      { numRuns: 100 },
    );
  });
});

// ---------------------------------------------------------------------------
// Property 6
// ---------------------------------------------------------------------------

describe('Feature: 04-procedural-soundscape, Property 6: Bird bound is folded into the mix', () => {
  // **Validates: Requirements 6.1, 6.2**
  it('uses the spec 04b bird bound and keeps the bird layer within its budget', () => {
    // Spec 04b: BIRD_PEAK = voice peak (fundamental + harmonic) x (dry + send x reverb L1).
    // The spec 04 feedback echo and its 1/(1-fb) fold-in are gone (spec 04b task 6).
    expect(BIRD_VOICE_PEAK).toBe(1 + HARMONIC_MAX_GAIN);
    expect(BIRD_PEAK).toBe(BIRD_VOICE_PEAK * (BIRD_DRY_MAX + BIRD_SEND_MAX * REVERB_L1));
    expect(BIRD_PEAK).toBeCloseTo(1.792, 12);
    fc.assert(
      fc.property(anyLevels, (levels) => {
        // The bird layer's worst case under BIRD_PEAK stays within its budget.
        const mix = computeSafeMix(levels, false);
        expect(mix.master * mix.birds * BIRD_PEAK).toBeLessThanOrEqual(BIRD_BUDGET + 1e-15);
      }),
      { numRuns: 200 },
    );
  });
});

// ---------------------------------------------------------------------------
// Property 7
// ---------------------------------------------------------------------------

describe('Feature: 04-procedural-soundscape, Property 7: Ramp helpers never exceed the rate floor', () => {
  // **Validates: Requirements 7.2**
  it('rampDurationOk accepts a change only over at least MIN_RAMP_S', () => {
    fc.assert(
      fc.property(anyNumber, anyNumber, (delta, elapsed) => {
        const ok = rampDurationOk(delta, elapsed);
        if (delta === 0) expect(ok).toBe(true);
        else expect(ok).toBe(elapsed >= MIN_RAMP_S);
      }),
      { numRuns: 300 },
    );
  });

  it('safeRampTau always yields a time constant whose settle time meets MIN_RAMP_S', () => {
    for (const tau of [RAMP_TAU, MB_DUCK_TAU]) {
      expect(rampSettleSeconds(tau)).toBeGreaterThanOrEqual(MIN_RAMP_S);
    }
    fc.assert(
      fc.property(anyNumber, fc.double({ min: 1e-6, max: 1, noNaN: true }), (tau, delta) => {
        const t = safeRampTau(tau);
        expect(Number.isFinite(t)).toBe(true);
        expect(t).toBeGreaterThanOrEqual(MIN_RAMP_TAU);
        if (Number.isFinite(tau) && tau >= MIN_RAMP_TAU) expect(t).toBe(tau);
        const settle = rampSettleSeconds(t);
        expect(settle).toBeGreaterThanOrEqual(MIN_RAMP_S);
        expect(rampDurationOk(delta, settle)).toBe(true);
      }),
      { numRuns: 300 },
    );
  });
});

// ---------------------------------------------------------------------------
// Property 9
// ---------------------------------------------------------------------------

describe('Feature: 04-procedural-soundscape, Property 9: Layer level clamping is total', () => {
  // **Validates: Requirements 9.3**
  it('clampLevel maps any real into [0, 1] and computeSafeMix uses the clamped level', () => {
    fc.assert(
      fc.property(anyNumber, anyLevels, (level, levels) => {
        const c = clampLevel(level);
        expect(Number.isFinite(c)).toBe(true);
        expect(c).toBeGreaterThanOrEqual(0);
        expect(c).toBeLessThanOrEqual(1);
        if (level >= 0 && level <= 1) expect(c).toBe(level);
        if (level > 1) expect(c).toBe(1);
        if (level < 0 || Number.isNaN(level)) expect(c).toBe(0);

        const clamped: LayerLevels = {
          wind: clampLevel(levels.wind),
          creek: clampLevel(levels.creek),
          birds: clampLevel(levels.birds),
        };
        expect(computeSafeMix(levels, false)).toEqual(computeSafeMix(clamped, false));

        // Each layer's worst-case contribution is its clamped level times its budget.
        const mix = computeSafeMix(levels, false);
        expect(mix.wind).toBeLessThanOrEqual(clamped.wind * WIND_BUDGET + 1e-15);
        expect(mix.creek).toBeLessThanOrEqual(clamped.creek * CREEK_BUDGET + 1e-15);
      }),
      { numRuns: 300 },
    );
  });
});
