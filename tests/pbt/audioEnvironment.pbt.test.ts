import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import {
  BIRD_BUDGET,
  BIRD_PEAK,
  CREEK_BUDGET,
  CREEK_PEAK,
  DEFAULT_ENV_AUDIO,
  FREQ_MIN,
  MASTER_CEILING,
  SEAM_SAMPLE_TOL,
  WIND_BUDGET,
  WIND_PEAK,
  clampFrequency,
  clampLevel,
  computeSafeMix,
  maxFrequency,
  windCutoffBase,
  worstCaseAmplitude,
  type EnvAudio,
  type LayerLevels,
  type SafeMix,
} from '../../src/math/audioMath';
import {
  CRICKET_FREQ_MAX,
  CRICKET_FREQ_MIN,
  CRICKET_LOOP_S,
  DROP_FREQ_MAX,
  DROP_FREQ_MIN,
  RAIN_HP_HZ,
  RAIN_LP_HZ,
  generateCricketLoop,
  generateRainLoop,
} from '../../src/math/weatherAudio';

const RUNS = 200;
/** LFO depth around the wind filter base (design: 265 Hz). */
const WIND_LFO_DEPTH = 265;

const anyNumber = fc.oneof(
  { weight: 4, arbitrary: fc.double({ min: 0, max: 1, noNaN: true }) },
  { weight: 2, arbitrary: fc.double({ min: -1e6, max: 1e6, noNaN: true }) },
  { weight: 1, arbitrary: fc.constantFrom(Number.NaN, Infinity, -Infinity, -0, 0, 1) },
);
const levelsArb: fc.Arbitrary<LayerLevels> = fc.record({ wind: anyNumber, creek: anyNumber, birds: anyNumber });
const envArb: fc.Arbitrary<EnvAudio> = fc.record({
  windFactor: fc.oneof(fc.double({ min: 0.4, max: 1.6, noNaN: true }), anyNumber),
  rain: anyNumber,
  night: anyNumber,
});
const LAYERS = ['wind', 'creek', 'birds', 'rain', 'crickets'] as const;
const FULL_LEVELS: LayerLevels = { wind: 1, creek: 1, birds: 1 };

function expectValidMix(mix: SafeMix): void {
  for (const k of ['master', ...LAYERS] as const) {
    expect(Number.isFinite(mix[k])).toBe(true);
    expect(mix[k]).toBeGreaterThanOrEqual(0);
  }
  expect(worstCaseAmplitude(mix)).toBeLessThanOrEqual(MASTER_CEILING);
}

describe('Feature: 06-environment-time-weather-wind, Property 10: The extended safe mix never exceeds the ceiling', () => {
  // **Validates: Requirements 13.1, 13.2, 13.3, 13.4, 13.5, 13.7**
  it('any levels, mute flag and EnvAudio give finite non-negative gains with worst case <= 0.85', () => {
    fc.assert(
      fc.property(levelsArb, fc.boolean(), envArb, (levels, muted, env) => {
        const mix = computeSafeMix(levels, muted, env);
        expectValidMix(mix);
        if (muted) expect(worstCaseAmplitude(mix)).toBe(0);
      }),
      { numRuns: RUNS },
    );
  });

  // **Validates: Requirements 13.7**
  it('a non-finite EnvAudio field behaves as windFactor 1, rain 0, night 0', () => {
    const bad = fc.constantFrom(Number.NaN, Infinity, -Infinity);
    fc.assert(
      fc.property(levelsArb, bad, bad, bad, (levels, w, r, n) => {
        expect(computeSafeMix(levels, false, { windFactor: w, rain: r, night: n })).toEqual(
          computeSafeMix(levels, false, DEFAULT_ENV_AUDIO),
        );
      }),
      { numRuns: RUNS },
    );
  });

  // **Validates: Requirements 13.6**
  it('the default EnvAudio reproduces the spec 04 gains exactly with zero rain and crickets', () => {
    fc.assert(
      fc.property(levelsArb, (levels) => {
        const mix = computeSafeMix(levels, false, DEFAULT_ENV_AUDIO);
        expect(computeSafeMix(levels, false)).toEqual(mix);
        expect(mix.rain).toBe(0);
        expect(mix.crickets).toBe(0);
        expect(mix.master).toBe(1);
        // Spec 04 closed form; the shared ulp guard only rescales when it overshoots by an ulp.
        const wind = (clampLevel(levels.wind) * WIND_BUDGET) / WIND_PEAK;
        const creek = (clampLevel(levels.creek) * CREEK_BUDGET) / CREEK_PEAK;
        const birds = (clampLevel(levels.birds) * BIRD_BUDGET) / BIRD_PEAK;
        const spec04 = { master: 1, wind, creek, birds, rain: 0, crickets: 0 };
        if (worstCaseAmplitude(spec04) <= MASTER_CEILING) {
          expect(mix.wind).toBe(wind);
          expect(mix.creek).toBe(creek);
          expect(mix.birds).toBe(birds);
        } else {
          expect(Math.abs(mix.wind - wind)).toBeLessThanOrEqual(1e-15);
          expect(Math.abs(mix.creek - creek)).toBeLessThanOrEqual(1e-15);
          expect(Math.abs(mix.birds - birds)).toBeLessThanOrEqual(1e-15);
        }
      }),
      { numRuns: RUNS },
    );
  });

  // **Validates: Requirements 13.1, 13.2, 13.3, 13.4**
  it('rain and cricket shares follow the budget formulas for in-range EnvAudio', () => {
    fc.assert(
      fc.property(
        fc.record({ wind: fc.double({ min: 0, max: 1, noNaN: true }), creek: fc.double({ min: 0, max: 1, noNaN: true }), birds: fc.double({ min: 0, max: 1, noNaN: true }) }),
        fc.double({ min: 0.4, max: 1.6, noNaN: true }),
        fc.double({ min: 0, max: 1, noNaN: true }),
        fc.double({ min: 0, max: 1, noNaN: true }),
        (levels, f, r, n) => {
          const mix = computeSafeMix(levels, false, { windFactor: f, rain: r, night: n });
          const rs = 0.5 * r;
          const cs = 0.6 * n;
          const tol = 1e-12;
          expect(mix.wind).toBeCloseTo((Math.min(1, levels.wind * f) * WIND_BUDGET * (1 - rs)) / WIND_PEAK, 12);
          expect(Math.abs(mix.creek - (levels.creek * CREEK_BUDGET * (1 - rs)) / CREEK_PEAK)).toBeLessThanOrEqual(tol);
          expect(Math.abs(mix.rain - 0.5 * rs * (WIND_BUDGET + CREEK_BUDGET))).toBeLessThanOrEqual(tol);
          expect(Math.abs(mix.birds - (levels.birds * (1 - 0.6 * r) * BIRD_BUDGET * (1 - cs)) / BIRD_PEAK)).toBeLessThanOrEqual(tol);
          expect(Math.abs(mix.crickets - 0.6 * (1 - 0.8 * r) * cs * BIRD_BUDGET)).toBeLessThanOrEqual(tol);
        },
      ),
      { numRuns: RUNS },
    );
  });

  // **Validates: Requirements 11.8, 13.5**
  it('micro-break duck factors (incl. rain 0.4, crickets 0.2) capped at the full-level mix keep worst case <= 0.85', () => {
    const duckArb = fc.record({
      wind: fc.double({ min: 0, max: 1, noNaN: true }),
      creek: fc.double({ min: 0, max: 1, noNaN: true }),
      birds: fc.double({ min: 0, max: 1, noNaN: true }),
      rain: fc.constantFrom(1, 0.4),
      crickets: fc.constantFrom(1, 0.2),
    });
    fc.assert(
      fc.property(levelsArb, envArb, duckArb, fc.double({ min: 1, max: 1.6, noNaN: true }), (levels, env, duck, breathe) => {
        const target = computeSafeMix(levels, false, env);
        const cap = computeSafeMix(FULL_LEVELS, false, env);
        expectValidMix(cap);
        // Layer targets: duck-scaled (and a breathe swell above 1), capped at the full-level mix.
        const layer = (k: (typeof LAYERS)[number]): number => Math.min(target[k] * duck[k] * breathe, cap[k]);
        const out: SafeMix = {
          master: 1,
          wind: layer('wind'),
          creek: layer('creek'),
          birds: layer('birds'),
          rain: layer('rain'),
          crickets: layer('crickets'),
        };
        expectValidMix(out);
      }),
      { numRuns: RUNS },
    );
  });
});

/**
 * Generating a loop costs about 10 to 60 ms at 48 kHz (more at 96 kHz), so each loop property
 * runs the 100-run minimum with one generation per run (two for determinism) and a long timeout.
 */
const srArb = fc.integer({ min: 22_050, max: 96_000 });
const seedArb = fc.integer({ min: 0, max: 2 ** 32 - 1 });
const HEAVY_RUNS = 100;
const DET_RUNS = 100;
const HEAVY_TIMEOUT = 600_000;

function expectLoop(ch: readonly [Float32Array, Float32Array], len: number): void {
  expect(ch.length).toBe(2);
  for (const x of ch) {
    expect(x.length).toBe(len);
    let peak = 0;
    for (let i = 0; i < x.length; i++) {
      const v = x[i]!;
      if (!Number.isFinite(v)) throw new Error(`non-finite sample at ${i}`);
      const a = Math.abs(v);
      if (a > peak) peak = a;
    }
    expect(peak).toBeLessThanOrEqual(0.95);
    expect(Math.abs(x[len - 1]! - x[0]!)).toBeLessThanOrEqual(SEAM_SAMPLE_TOL);
  }
}

describe('Feature: 06-environment-time-weather-wind, Property 11: Rain and cricket loops are bounded, deterministic and in band', () => {
  // **Validates: Requirements 12.1, 12.3, 12.4**
  it(
    'rain: two 6 s channels, finite, |x| <= 0.95, wrap step <= SEAM_SAMPLE_TOL',
    () => {
      fc.assert(
        fc.property(seedArb, srArb, (seed, sr) => {
          expectLoop(generateRainLoop(seed, sr), Math.round(6 * sr));
        }),
        { numRuns: HEAVY_RUNS },
      );
    },
    HEAVY_TIMEOUT,
  );

  // **Validates: Requirements 12.2, 12.3, 12.4**
  it(
    'crickets: two 8 s channels, finite, |x| <= 0.95, wrap step <= SEAM_SAMPLE_TOL',
    () => {
      fc.assert(
        fc.property(seedArb, srArb, (seed, sr) => {
          expectLoop(generateCricketLoop(seed, sr), Math.round(CRICKET_LOOP_S * sr));
        }),
        { numRuns: HEAVY_RUNS },
      );
    },
    HEAVY_TIMEOUT,
  );

  // **Validates: Requirements 12.5**
  it(
    'identical seed and sample rate give identical buffers',
    () => {
      fc.assert(
        fc.property(seedArb, srArb, (seed, sr) => {
          expect(generateRainLoop(seed, sr)).toEqual(generateRainLoop(seed, sr));
          expect(generateCricketLoop(seed, sr)).toEqual(generateCricketLoop(seed, sr));
        }),
        { numRuns: DET_RUNS },
      );
    },
    HEAVY_TIMEOUT,
  );

  // **Validates: Requirements 12.6**
  it('a non-finite or non-positive sample rate throws a RangeError', () => {
    const badSr = fc.oneof(
      fc.constantFrom(Number.NaN, Infinity, -Infinity, 0, -0),
      fc.double({ min: -1e6, max: 0, noNaN: true }),
    );
    fc.assert(
      fc.property(seedArb, badSr, (seed, sr) => {
        expect(() => generateRainLoop(seed, sr)).toThrow(RangeError);
        expect(() => generateCricketLoop(seed, sr)).toThrow(RangeError);
      }),
      { numRuns: RUNS },
    );
  });

  // **Validates: Requirements 11.6, 12.4**
  it('every synthesized frequency and the wind filter sweep lie within [FREQ_MIN, maxFrequency(sr)]', () => {
    fc.assert(
      fc.property(srArb, fc.double({ min: 0, max: 1, noNaN: true }), fc.double({ min: 0, max: 1, noNaN: true }), (sr, u, s) => {
        const hi = maxFrequency(sr);
        const lerp = (a: number, b: number): number => a + (b - a) * u;
        for (const f of [RAIN_HP_HZ, RAIN_LP_HZ, lerp(DROP_FREQ_MIN, DROP_FREQ_MAX), lerp(CRICKET_FREQ_MIN, CRICKET_FREQ_MAX)]) {
          const c = clampFrequency(f, sr);
          expect(c).toBeGreaterThanOrEqual(FREQ_MIN);
          expect(c).toBeLessThanOrEqual(hi);
          // In the supported sample-rate range no synthesized frequency needs clamping.
          expect(c).toBe(f);
        }
        const base = clampFrequency(windCutoffBase(s), sr);
        expect(base).toBeGreaterThanOrEqual(388 - 1e-9);
        expect(base).toBeLessThanOrEqual(582 + 1e-9);
        expect(base - WIND_LFO_DEPTH).toBeGreaterThanOrEqual(FREQ_MIN);
        expect(base + WIND_LFO_DEPTH).toBeLessThanOrEqual(hi);
      }),
      { numRuns: RUNS },
    );
  });
});
