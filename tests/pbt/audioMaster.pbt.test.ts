import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import {
  MASTER_CEILING,
  clampLevel,
  computeSafeMix,
  worstCaseAmplitude,
  type EnvAudio,
  type LayerLevels,
  type SafeMix,
} from '../../src/math/audioMath';

const RUNS = 300;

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
/** Ordered master levels a <= b. NaN cannot be ordered, so it is drawn separately as `a` only. */
const orderedPairArb: fc.Arbitrary<[number, number]> = fc
  .tuple(anyNumber.filter((v) => !Number.isNaN(v)), anyNumber.filter((v) => !Number.isNaN(v)))
  .map(([x, y]) => (x <= y ? [x, y] : [y, x]) as [number, number]);
const masterPairArb: fc.Arbitrary<[number, number]> = fc.oneof(
  { weight: 5, arbitrary: orderedPairArb },
  // NaN maps to 0, the lowest level, so it is "below" any b.
  { weight: 1, arbitrary: anyNumber.map((b) => [Number.NaN, b] as [number, number]) },
);

const FIELDS = ['master', 'wind', 'creek', 'birds', 'rain', 'crickets'] as const;
const LAYERS = ['wind', 'creek', 'birds', 'rain', 'crickets'] as const;

function expectValidMix(mix: SafeMix): void {
  for (const k of FIELDS) {
    expect(Number.isFinite(mix[k])).toBe(true);
    expect(mix[k]).toBeGreaterThanOrEqual(0);
  }
  expect(worstCaseAmplitude(mix)).toBeLessThanOrEqual(MASTER_CEILING);
}

describe('Feature: 07-hud-controls, Property 7: The master level keeps the ceiling and changes nothing else', () => {
  // **Validates: Requirements 7.8, 7.9, 7.10**
  it('any master level keeps the ceiling, sets only the master, and is monotone in the level', () => {
    fc.assert(
      fc.property(levelsArb, fc.boolean(), envArb, masterPairArb, (levels, muted, env, [a, b]) => {
        const base = computeSafeMix(levels, muted, env);
        const mixA = computeSafeMix(levels, muted, env, a);
        const mixB = computeSafeMix(levels, muted, env, b);

        expectValidMix(mixA);
        expectValidMix(mixB);

        expect(mixA.master).toBe(muted ? 0 : clampLevel(a));
        for (const k of LAYERS) expect(mixA[k]).toBe(base[k]);

        expect(mixA.master).toBeLessThanOrEqual(mixB.master);
        expect(worstCaseAmplitude(mixA)).toBeLessThanOrEqual(worstCaseAmplitude(mixB));
      }),
      { numRuns: RUNS },
    );
  });

  // **Validates: Requirements 7.10**
  it('a master level of 1 equals the 3-argument call field by field', () => {
    fc.assert(
      fc.property(levelsArb, fc.boolean(), envArb, (levels, muted, env) => {
        const base = computeSafeMix(levels, muted, env);
        const one = computeSafeMix(levels, muted, env, 1);
        for (const k of FIELDS) expect(Object.is(one[k], base[k])).toBe(true);
      }),
      { numRuns: RUNS },
    );
  });
});
