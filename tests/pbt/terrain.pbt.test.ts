import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
  BANK_AMP,
  CARVE_DEPTH,
  carveOf,
  cxOf,
  distanceToCreek,
  isVegetationAllowed,
  terrainH,
} from '../../src/math/terrainHeight';

/** World-space coordinate arbitrary covering the 240 x 240 world. */
const C = fc.double({ min: -120, max: 120, noNaN: true });
const RUNS = { numRuns: 200 };

describe('terrainHeight properties', () => {
  /**
   * Property 1: Finite heights
   * For all finite x, z, terrainH(x, z) and cxOf(z) are finite.
   * **Validates: Requirements 1.1**
   */
  it('P1 finite heights', () => {
    fc.assert(
      fc.property(C, C, (x, z) => Number.isFinite(terrainH(x, z)) && Number.isFinite(cxOf(z))),
      RUNS,
    );
  });

  /**
   * Property 2: Determinism
   * For all x, z, repeated calls to terrainH and cxOf return identical values.
   * **Validates: Requirements 1.2**
   */
  it('P2 deterministic', () => {
    fc.assert(
      fc.property(
        C,
        C,
        (x, z) => Object.is(terrainH(x, z), terrainH(x, z)) && Object.is(cxOf(z), cxOf(z)),
      ),
      RUNS,
    );
  });

  /**
   * Property 3: Creek-carve monotonicity
   * carveOf(d) is non-increasing in d, and near the creek (d < FLAT_R0) the
   * channel center is not higher than points farther out, within BANK_AMP.
   * **Validates: Requirements 1.3**
   */
  it('P3 carveOf is non-increasing in d', () => {
    const D = fc.double({ min: 0, max: 200, noNaN: true });
    fc.assert(
      fc.property(D, D, (a, b) => {
        const [d1, d2] = a <= b ? [a, b] : [b, a];
        return carveOf(d1) >= carveOf(d2) - 1e-12;
      }),
      RUNS,
    );
  });

  it('P3 channel center not higher than nearby points (d in [1.5, 3]) within BANK_AMP', () => {
    fc.assert(
      fc.property(C, fc.double({ min: 1.5, max: 3, noNaN: true }), fc.boolean(), (z, d, side) => {
        const c = cxOf(z);
        const s = side ? 1 : -1;
        return terrainH(c, z) <= terrainH(c + s * d, z) + BANK_AMP;
      }),
      RUNS,
    );
  });

  /**
   * Property 4: Carve bounded
   * For all d >= 0, 0 <= carveOf(d) <= CARVE_DEPTH.
   * **Validates: Requirements 1.4**
   */
  it('P4 carve bounded by CARVE_DEPTH', () => {
    fc.assert(
      fc.property(fc.double({ min: 0, max: 200, noNaN: true }), (d) => {
        const v = carveOf(d);
        return v >= 0 && v <= CARVE_DEPTH + 1e-12;
      }),
      RUNS,
    );
  });

  /**
   * Property 5: Channel below shore
   * For all z, terrainH(cxOf(z), z) < terrainH(cxOf(z) ± 20, z) - 0.5.
   * **Validates: Requirements 1.5**
   */
  it('P5 channel center below shore: terrainH(cxOf(z), z) < terrainH(cxOf(z) ± 20, z) - 0.5', () => {
    fc.assert(
      fc.property(C, (z) => {
        const c = cxOf(z);
        const h0 = terrainH(c, z);
        return h0 < terrainH(c + 20, z) - 0.5 && h0 < terrainH(c - 20, z) - 0.5;
      }),
      RUNS,
    );
  });

  it('P5 deterministic sweep: z from -120 to 120 in steps of 0.25, both sides', () => {
    const failures: string[] = [];
    for (let i = 0; i <= 960; i++) {
      const z = -120 + i * 0.25;
      const c = cxOf(z);
      const h0 = terrainH(c, z);
      for (const s of [1, -1]) {
        const margin = terrainH(c + s * 20, z) - 0.5 - h0;
        if (!(margin > 0)) failures.push(`z=${z} side=${s} margin=${margin}`);
      }
    }
    expect(failures).toEqual([]);
  });

  /**
   * Property 6: Vegetation clearance
   * For all x, z, the creek centerline is never vegetation-allowed, and
   * allowed at clearance c implies allowed at c / 2.
   * **Validates: Requirements 1.6**
   */
  it('P6 vegetation clearance monotone and excludes water', () => {
    fc.assert(
      fc.property(
        C,
        C,
        fc.double({ min: 0, max: 10, noNaN: true }),
        (x, z, c) =>
          !isVegetationAllowed(cxOf(z), z, c) &&
          (!isVegetationAllowed(x, z, c) || isVegetationAllowed(x, z, c / 2)),
      ),
      RUNS,
    );
  });

  /**
   * Property 7: Distance consistency
   * For all x, z, distanceToCreek(x, z) >= 0 and equals |x - cxOf(z)|.
   * **Validates: Requirements 1.7**
   */
  it('P7 distanceToCreek non-negative and consistent', () => {
    fc.assert(
      fc.property(C, C, (x, z) => {
        const d = distanceToCreek(x, z);
        return d >= 0 && Object.is(d, Math.abs(x - cxOf(z)));
      }),
      RUNS,
    );
  });
});
