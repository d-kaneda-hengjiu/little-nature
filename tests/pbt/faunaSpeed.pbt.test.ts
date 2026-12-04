import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import {
  BUTTERFLY_MAX_SPEED,
  LEAF_MAX_SPEED,
  MOTE_MAX_SPEED,
  FAUNA_COUNTS,
  butterflyPose,
  leafPose,
  makeButterflies,
  makeLeaves,
  makeMotes,
  motePosition,
  type Vec3,
} from '../../src/math/faunaMotion';
import { placeTrees } from '../../src/math/floraPlacement';

const EPS = 1e-9;
const RUNS = 150;

const seedArb = fc.integer({ min: 0, max: 2 ** 32 - 1 });
const timeArb = fc.double({ min: 0, max: 1e5, noNaN: true, noDefaultInfinity: true });
/** Real frame step h in (0, 0.05]. */
const stepArb = fc.double({ min: 1e-7, max: 0.05, noNaN: true, noDefaultInfinity: true });
/** Motion scale: the motion-time step is scale * h, so real speed is at most scale * MAX_SPEED. */
const scaleArb = fc.double({ min: 0, max: 1, noNaN: true, noDefaultInfinity: true });

const dist = (a: Vec3, b: Vec3): number => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);

describe('Feature: 02-procedural-flora-fauna, Property 14: Fauna speed is bounded', () => {
  // **Validates: Requirements 10.5**
  it('butterflies move at most BUTTERFLY_MAX_SPEED * h per step', () => {
    fc.assert(
      fc.property(
        seedArb,
        fc.nat({ max: FAUNA_COUNTS.butterflies - 1 }),
        timeArb,
        stepArb,
        scaleArb,
        (seed, i, t, h, s) => {
          const p = makeButterflies(seed)[i]!;
          const dtMotion = s * h;
          const d = dist(butterflyPose(p, t + dtMotion).pos, butterflyPose(p, t).pos);
          expect(d).toBeLessThanOrEqual(BUTTERFLY_MAX_SPEED * dtMotion + EPS);
        },
      ),
      { numRuns: RUNS },
    );
  });

  // **Validates: Requirements 10.5**
  it('falling leaves move at most LEAF_MAX_SPEED * h per step within one cycle', () => {
    fc.assert(
      fc.property(
        seedArb,
        seedArb,
        fc.nat({ max: FAUNA_COUNTS.leaves - 1 }),
        timeArb,
        stepArb,
        scaleArb,
        (treeSeed, leafSeed, i, t, h, s) => {
          const p = makeLeaves(placeTrees(treeSeed), leafSeed)[i]!;
          const dtMotion = s * h;
          const a = leafPose(p, t);
          const b = leafPose(p, t + dtMotion);
          // The respawn wrap is a hidden teleport (envelope 0), not motion.
          fc.pre(a.cycle === b.cycle);
          expect(dist(b.pos, a.pos)).toBeLessThanOrEqual(LEAF_MAX_SPEED * dtMotion + EPS);
        },
      ),
      { numRuns: RUNS },
    );
  });

  // **Validates: Requirements 10.5**
  it('pollen motes move at most MOTE_MAX_SPEED * h per step', () => {
    fc.assert(
      fc.property(
        seedArb,
        fc.nat({ max: FAUNA_COUNTS.motes - 1 }),
        timeArb,
        stepArb,
        scaleArb,
        (seed, i, t, h, s) => {
          const p = makeMotes(seed)[i]!;
          const dtMotion = s * h;
          const d = dist(motePosition(p, t + dtMotion), motePosition(p, t));
          expect(d).toBeLessThanOrEqual(MOTE_MAX_SPEED * dtMotion + EPS);
        },
      ),
      { numRuns: RUNS },
    );
  });
});
