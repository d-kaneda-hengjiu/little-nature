import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import {
  FAUNA_COUNTS,
  makeButterflies,
  makeLeaves,
  makeMotes,
  butterflyPose,
  leafPose,
  motePosition,
} from '../../src/math/faunaMotion';
import { placeTrees } from '../../src/math/floraPlacement';
import { terrainH, WATER_Y, WORLD_SIZE } from '../../src/math/terrainHeight';

const EPS = 1e-9;
const RUNS = 100;
const HALF_WORLD = WORLD_SIZE / 2;

const seedArb = fc.integer({ min: 0, max: 2 ** 32 - 1 });
const timeArb = fc.double({ min: 0, max: 1e5, noNaN: true, noDefaultInfinity: true });
/** Several motion times per seed so each generated fauna set is checked at many poses. */
const timesArb = fc.array(timeArb, { minLength: 1, maxLength: 12 });

const groundOrWater = (x: number, z: number): number => Math.max(terrainH(x, z), WATER_Y);

describe('Feature: 02-procedural-flora-fauna, Property 13: Fauna stays in its bounds', () => {
  // **Validates: Requirements 10.1, 10.2**
  it('butterflies: 6 per seed, within 2.89 xz and ay vertical of their center, >= 0.2 above terrain', () => {
    fc.assert(
      fc.property(seedArb, timesArb, (seed, times) => {
        const bs = makeButterflies(seed);
        expect(bs.length).toBe(FAUNA_COUNTS.butterflies);
        expect(bs.length).toBe(6);
        for (const p of bs) {
          for (const t of times) {
            const { pos } = butterflyPose(p, t);
            const dxz = Math.hypot(pos.x - p.cx, pos.z - p.cz);
            expect(dxz).toBeLessThanOrEqual(2.89 + EPS);
            expect(Math.abs(pos.y - p.cy)).toBeLessThanOrEqual(p.ay + EPS);
            expect(pos.y - terrainH(pos.x, pos.z)).toBeGreaterThanOrEqual(0.2 - EPS);
          }
        }
      }),
      { numRuns: RUNS },
    );
  });

  // **Validates: Requirements 10.1, 10.3, 10.6**
  it('falling leaves: 60 per seed, inside the world, >= 0.05 above ground or water, envelope 0 at the wrap', () => {
    fc.assert(
      fc.property(seedArb, seedArb, timesArb, fc.integer({ min: 1, max: 1000 }), (treeSeed, seed, times, cyc) => {
        const leaves = makeLeaves(placeTrees(treeSeed), seed);
        expect(leaves.length).toBe(FAUNA_COUNTS.leaves);
        expect(leaves.length).toBe(60);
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

  // **Validates: Requirements 10.1, 10.4**
  it('pollen motes: 400 per seed, within (0.8, 0.4, 0.8) of their base, >= 0.1 above ground or water', () => {
    fc.assert(
      fc.property(seedArb, timesArb, (seed, times) => {
        const motes = makeMotes(seed);
        expect(motes.length).toBe(FAUNA_COUNTS.motes);
        expect(motes.length).toBe(400);
        for (const p of motes) {
          for (const t of times) {
            const pos = motePosition(p, t);
            expect(Math.abs(pos.x - p.bx)).toBeLessThanOrEqual(0.8 + EPS);
            expect(Math.abs(pos.y - p.by)).toBeLessThanOrEqual(0.4 + EPS);
            expect(Math.abs(pos.z - p.bz)).toBeLessThanOrEqual(0.8 + EPS);
            expect(pos.y - groundOrWater(pos.x, pos.z)).toBeGreaterThanOrEqual(0.1 - EPS);
          }
        }
      }),
      { numRuns: RUNS },
    );
  });
});
