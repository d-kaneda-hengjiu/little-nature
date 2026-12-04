import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import {
  BIRD_ACTIVITIES,
  BIRD_DIST_MAX_M,
  BIRD_DIST_MIN_M,
  REVERB_LEN_S,
  birdDistanceControl,
  generateReverbImpulse,
  onePoleCoefficient,
  planBirdEvents,
  syllableCurves,
} from '../../src/math/birdSong';
import {
  BIRD_DRY_MAX,
  BIRD_PEAK,
  BIRD_SEND_MAX,
  BIRD_VOICE_PEAK,
  MASTER_CEILING,
  REVERB_L1,
  computeSafeMix,
  worstCaseAmplitude,
} from '../../src/math/audioMath';

const RUNS = { numRuns: 100 };

/** Distances including non-finite and out-of-range values (clamped by the function). */
const anyDistance = fc.oneof(
  fc.double({ min: BIRD_DIST_MIN_M, max: BIRD_DIST_MAX_M, noNaN: true }),
  fc.double({ min: -1e6, max: 1e6, noNaN: true }),
  fc.constantFrom(Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 0, -0, 8, 60),
);

/** Effective distance after the function's documented clamp (non-finite maps to 60 m). */
function effectiveDistance(d: number): number {
  return Number.isFinite(d) ? Math.min(BIRD_DIST_MAX_M, Math.max(BIRD_DIST_MIN_M, d)) : BIRD_DIST_MAX_M;
}

const sampleRate = fc.oneof(
  fc.constantFrom(22_050, 44_100, 48_000, 96_000),
  fc.integer({ min: 22_050, max: 96_000 }),
);

const anyCutoff = fc.oneof(
  fc.double({ min: -1e6, max: 1e6, noNaN: true }),
  fc.double({ min: 40, max: 18_000, noNaN: true }),
  fc.constantFrom(Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 0),
);

describe('Feature: 04b-natural-birdsong, Property 7: Distance and air filter are monotone and gain-bounded', () => {
  /** **Validates: Requirements 3.2, 3.3, 5.4** */
  it('dry is non-increasing in (0, 1], send non-decreasing in [0.35, 0.6], cutoff non-increasing in [4382, 12000]', () => {
    fc.assert(
      fc.property(anyDistance, anyDistance, (a, b) => {
        const [d1, d2] = effectiveDistance(a) <= effectiveDistance(b) ? [a, b] : [b, a];
        const c1 = birdDistanceControl(d1);
        const c2 = birdDistanceControl(d2);
        for (const c of [c1, c2]) {
          expect(Number.isFinite(c.dryGain)).toBe(true);
          expect(Number.isFinite(c.sendGain)).toBe(true);
          expect(Number.isFinite(c.cutoffHz)).toBe(true);
          expect(c.dryGain).toBeGreaterThan(0);
          expect(c.dryGain).toBeLessThanOrEqual(1);
          expect(c.sendGain).toBeGreaterThanOrEqual(0.35);
          expect(c.sendGain).toBeLessThanOrEqual(0.6);
          expect(c.cutoffHz).toBeGreaterThanOrEqual(4382 - 1);
          expect(c.cutoffHz).toBeLessThanOrEqual(12_000 + 1);
        }
        expect(c1.dryGain).toBeGreaterThanOrEqual(c2.dryGain);
        expect(c1.sendGain).toBeLessThanOrEqual(c2.sendGain);
        expect(c1.cutoffHz).toBeGreaterThanOrEqual(c2.cutoffHz);
      }),
      RUNS,
    );
    expect(birdDistanceControl(8).dryGain).toBe(1);
  });

  /** **Validates: Requirements 3.3, 5.4** */
  it('one-pole coefficient is in [0, 1) and its impulse response is non-negative with L1 = 1', () => {
    fc.assert(
      fc.property(anyCutoff, sampleRate, (fcHz, sr) => {
        const p = onePoleCoefficient(fcHz, sr);
        expect(Number.isFinite(p)).toBe(true);
        expect(p).toBeGreaterThanOrEqual(0);
        expect(p).toBeLessThan(1);
        // DC gain of H(z) = (1 - p) / (1 - p z^-1) at z = 1.
        expect((1 - p) / (1 - p)).toBeCloseTo(1, 12);
        // Truncate where the remaining tail p^(N+1) is below 1e-12.
        const n = p > 0 ? Math.ceil(Math.log(1e-12) / Math.log(p)) : 1;
        let sum = 0;
        let pn = 1;
        for (let i = 0; i <= n; i++) {
          const h = (1 - p) * pn;
          expect(h).toBeGreaterThanOrEqual(0);
          sum += h;
          pn *= p;
        }
        expect(Math.abs(sum - 1)).toBeLessThanOrEqual(1e-9);
      }),
      RUNS,
    );
  });

  it('one-pole coefficient is 0 for an invalid sample rate', () => {
    fc.assert(
      fc.property(
        anyCutoff,
        fc.oneof(
          fc.constantFrom(Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 0, -0),
          fc.double({ min: -1e6, max: -1e-9, noNaN: true }),
        ),
        (fcHz, sr) => {
          expect(onePoleCoefficient(fcHz, sr)).toBe(0);
        },
      ),
      RUNS,
    );
  });
});

describe('Feature: 04b-natural-birdsong, Property 8: The reverb impulse is bounded and deterministic', () => {
  /** **Validates: Requirements 3.5** */
  it('two finite channels of round(1.2 * sr) samples, sample 0 = 0, L1 <= 1, distinct, deterministic', () => {
    fc.assert(
      fc.property(fc.integer({ min: -(2 ** 31), max: 2 ** 32 - 1 }), sampleRate, (seed, sr) => {
        const [l, r] = generateReverbImpulse(seed, sr);
        const len = Math.round(REVERB_LEN_S * sr);
        expect(l.length).toBe(len);
        expect(r.length).toBe(len);
        expect(l[0]).toBe(0);
        expect(r[0]).toBe(0);

        let l1L = 0;
        let l1R = 0;
        let dot = 0;
        let eL = 0;
        let eR = 0;
        let differ = false;
        for (let i = 0; i < len; i++) {
          const a = l[i] as number;
          const b = r[i] as number;
          if (!Number.isFinite(a) || !Number.isFinite(b)) throw new Error(`non-finite sample at ${i}`);
          l1L += Math.abs(a);
          l1R += Math.abs(b);
          dot += a * b;
          eL += a * a;
          eR += b * b;
          if (a !== b) differ = true;
        }
        expect(l1L).toBeLessThanOrEqual(REVERB_L1);
        expect(l1R).toBeLessThanOrEqual(REVERB_L1);
        expect(differ).toBe(true);
        // Decorrelated channels (measured mean |r| ~0.006, max ~0.15); generous margin.
        expect(Math.abs(dot / Math.sqrt(eL * eR))).toBeLessThanOrEqual(0.3);

        const [l2, r2] = generateReverbImpulse(seed, sr);
        expect(l2).toEqual(l);
        expect(r2).toEqual(r);
      }),
      RUNS,
    );
  });
});

describe('Feature: 04b-natural-birdsong, Property 9: The bird peak bound holds and the ceiling is unchanged', () => {
  /** **Validates: Requirements 6.1, 6.2** */
  it('BIRD_PEAK = 1.12 * 1.6 = 1.792', () => {
    expect(BIRD_VOICE_PEAK).toBeCloseTo(1.12, 12);
    expect(BIRD_DRY_MAX + BIRD_SEND_MAX * REVERB_L1).toBeCloseTo(1.6, 12);
    expect(BIRD_PEAK).toBeCloseTo(1.792, 12);
  });

  /** **Validates: Requirements 6.1** */
  it('every planned song has voice peak <= 1.12 and worst-case amplitude <= BIRD_PEAK', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 2 ** 32 - 1 }),
        fc.constantFrom(...BIRD_ACTIVITIES),
        fc.double({ min: 0, max: 900, noNaN: true }),
        (seed, activity, horizon) => {
          for (const event of planBirdEvents(seed, horizon, activity)) {
            for (const song of event.songs) {
              let voicePeak = 0;
              for (const syl of song.syllables) {
                const { gain } = syllableCurves(syl);
                let g = 0;
                for (const v of gain) g = Math.max(g, Math.abs(v));
                const bound = g * (1 + song.harmonicGain);
                expect(bound).toBeLessThanOrEqual(BIRD_VOICE_PEAK);
                voicePeak = Math.max(voicePeak, bound);
              }
              const { dryGain, sendGain } = birdDistanceControl(song.distanceM);
              expect(dryGain + sendGain * REVERB_L1).toBeLessThanOrEqual(BIRD_DRY_MAX + BIRD_SEND_MAX * REVERB_L1);
              expect(voicePeak * (dryGain + sendGain * REVERB_L1)).toBeLessThanOrEqual(BIRD_PEAK);
            }
          }
        },
      ),
      RUNS,
    );
  });

  /** **Validates: Requirements 6.1** */
  it('dry + send * L1 <= 1.6 for any distance', () => {
    fc.assert(
      fc.property(anyDistance, (d) => {
        const { dryGain, sendGain } = birdDistanceControl(d);
        expect(dryGain + sendGain * REVERB_L1).toBeLessThanOrEqual(BIRD_DRY_MAX + BIRD_SEND_MAX * REVERB_L1);
      }),
      RUNS,
    );
  });

  /** **Validates: Requirements 6.2** */
  it('computeSafeMix worst case stays <= 0.85 for any levels and mute flag', () => {
    const level = fc.oneof(
      fc.double({ min: 0, max: 1, noNaN: true }),
      fc.double({ noNaN: false }),
      fc.constantFrom(Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 0, 1),
    );
    fc.assert(
      fc.property(level, level, level, fc.boolean(), (wind, creek, birds, muted) => {
        const mix = computeSafeMix({ wind, creek, birds }, muted);
        for (const v of [mix.master, mix.wind, mix.creek, mix.birds]) {
          expect(Number.isFinite(v)).toBe(true);
          expect(v).toBeGreaterThanOrEqual(0);
        }
        expect(worstCaseAmplitude(mix)).toBeLessThanOrEqual(MASTER_CEILING);
      }),
      RUNS,
    );
  });
});
