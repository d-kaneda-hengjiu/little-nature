import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import {
  BUTTERFLY,
  FAUNA_COUNTS,
  LEAF_POOL,
  MOTE,
  makeButterflies,
  makeLeaves,
  makeMotes,
  butterflyPose,
  leafPose,
  motePosition,
} from '../../src/math/faunaMotion';
import { BAND_OUTER, placeTrees } from '../../src/math/floraPlacement';
import { corridorDistance } from '../../src/math/cameraCorridor';
import { isVegetationAllowed, terrainH, WATER_Y, WORLD_SIZE } from '../../src/math/terrainHeight';

const EPS = 1e-9;
const RUNS = 100;
const HALF_WORLD = WORLD_SIZE / 2;
/** Max xz distance of a butterfly from its center: sqrt(ax^2 + (az/2)^2) <= 2.89. */
const BUTTERFLY_XZ = 2.89;
/** Max xz distance of a mote from its base: hypot(ampX, ampZ). */
const MOTE_XZ = Math.hypot(MOTE.ampX, MOTE.ampZ);

const seedArb = fc.integer({ min: 0, max: 2 ** 32 - 1 });
const timeArb = fc.double({ min: 0, max: 1e5, noNaN: true, noDefaultInfinity: true });
/** Several motion times per seed so each generated fauna set is checked at many poses. */
const timesArb = fc.array(timeArb, { minLength: 1, maxLength: 12 });

const groundOrWater = (x: number, z: number): number => Math.max(terrainH(x, z), WATER_Y);

// Also preserves spec 02 Property 13 (fauna stays in its bounds) for the band distribution.
describe('Feature: 05-loop-coverage-and-manual-camera, Property 10: Fauna stays within its bounds along the band', () => {
  // **Validates: Requirements 4.7, 9.5**
  it('butterflies: 9 per seed, band centers clear of creek and corridor, within the figure-8, >= 0.2 above terrain', () => {
    fc.assert(
      fc.property(seedArb, timesArb, (seed, times) => {
        const bs = makeButterflies(seed);
        expect(bs.length).toBe(FAUNA_COUNTS.butterflies);
        expect(bs.length).toBe(9);
        expect(makeButterflies(seed)).toEqual(bs);
        for (const p of bs) {
          const dc = corridorDistance(p.cx, p.cz);
          expect(dc).toBeLessThan(BAND_OUTER);
          expect(dc).toBeGreaterThanOrEqual(BUTTERFLY.corridorMin - EPS);
          expect(isVegetationAllowed(p.cx, p.cz, BUTTERFLY.clearance)).toBe(true);
          for (const t of times) {
            const { pos } = butterflyPose(p, t);
            const dxz = Math.hypot(pos.x - p.cx, pos.z - p.cz);
            expect(dxz).toBeLessThanOrEqual(BUTTERFLY_XZ + EPS);
            expect(Math.abs(pos.y - p.cy)).toBeLessThanOrEqual(p.ay + EPS);
            expect(pos.y - terrainH(pos.x, pos.z)).toBeGreaterThanOrEqual(0.2 - EPS);
            expect(Math.abs(pos.x)).toBeLessThanOrEqual(HALF_WORLD);
            expect(Math.abs(pos.z)).toBeLessThanOrEqual(HALF_WORLD);
            expect(corridorDistance(pos.x, pos.z)).toBeLessThan(BAND_OUTER + BUTTERFLY_XZ + EPS);
          }
        }
      }),
      { numRuns: RUNS },
    );
  });

  // **Validates: Requirements 4.7, 9.5**
  it('falling leaves: 90-leaf pool per seed, inside the world, >= 0.05 above ground or water, envelope 0 at the wrap', () => {
    fc.assert(
      fc.property(seedArb, seedArb, timesArb, fc.integer({ min: 1, max: 1000 }), (treeSeed, seed, times, cyc) => {
        const trees = placeTrees(treeSeed);
        const leaves = makeLeaves(trees, seed);
        expect(leaves.length).toBe(FAUNA_COUNTS.leaves);
        expect(leaves.length).toBe(LEAF_POOL);
        expect(LEAF_POOL).toBe(90);
        expect(makeLeaves(trees, seed)).toEqual(leaves);
        for (const p of leaves) {
          for (const t of times) {
            const { pos } = leafPose(p, t);
            expect(Math.abs(pos.x)).toBeLessThanOrEqual(HALF_WORLD);
            expect(Math.abs(pos.z)).toBeLessThanOrEqual(HALF_WORLD);
            expect(pos.y - groundOrWater(pos.x, pos.z)).toBeGreaterThanOrEqual(0.05 - EPS);
          }
          // Cycle phase 0 (start of cycle `cyc`) and phase 1 - 1e-9 (just before the next wrap).
          const tStart = cyc * p.period - p.offset;
          const tEnd = (cyc + 1 - 1e-9) * p.period - p.offset;
          expect(leafPose(p, tStart).envelope).toBeLessThan(1e-6);
          expect(leafPose(p, tEnd).envelope).toBeLessThan(1e-6);
        }
      }),
      { numRuns: RUNS },
    );
  });

  // **Validates: Requirements 4.7, 9.5**
  it('pollen motes: 500 per seed, band bases, within (0.8, 0.4, 0.8) of their base, >= 0.1 above ground or water', () => {
    fc.assert(
      fc.property(seedArb, timesArb, (seed, times) => {
        // Generate once per seed; the single second call exists only for the determinism check.
        const motes = makeMotes(seed);
        expect(motes.length).toBe(FAUNA_COUNTS.motes);
        expect(motes.length).toBe(500);
        expect(makeMotes(seed)).toEqual(motes);
        for (const p of motes) {
          expect(corridorDistance(p.bx, p.bz)).toBeLessThan(BAND_OUTER);
          for (const t of times) {
            const pos = motePosition(p, t);
            expect(Math.abs(pos.x - p.bx)).toBeLessThanOrEqual(MOTE.ampX + EPS);
            expect(Math.abs(pos.y - p.by)).toBeLessThanOrEqual(MOTE.ampY + EPS);
            expect(Math.abs(pos.z - p.bz)).toBeLessThanOrEqual(MOTE.ampZ + EPS);
            expect(Math.abs(pos.x)).toBeLessThanOrEqual(HALF_WORLD);
            expect(Math.abs(pos.z)).toBeLessThanOrEqual(HALF_WORLD);
            expect(pos.y - groundOrWater(pos.x, pos.z)).toBeGreaterThanOrEqual(0.1 - EPS);
            expect(corridorDistance(pos.x, pos.z)).toBeLessThan(BAND_OUTER + MOTE_XZ + EPS);
          }
        }
      }),
      { numRuns: RUNS },
    );
    // 100 runs x 500 motes x up to 12 times (~3.3 s alone) exceeds vitest's 5 s default
    // under full-suite load; explicit timeout as in floraShrubs/floraTrees.
  }, 120_000);
});
