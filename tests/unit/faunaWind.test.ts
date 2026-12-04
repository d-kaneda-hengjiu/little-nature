/**
 * Unit tests for the fauna wind and firefly math (src/math/faunaMotion.ts, spec 06).
 * Validates: Requirements 6.7, 10.6, 10.7, 10.8, 10.9, 10.10
 */
import { describe, expect, it } from 'vitest';
import {
  BUTTERFLY_WIND_DROP,
  FIREFLY_COUNT,
  FIREFLY_MAX_SPEED,
  LEAF_MAX_SPEED_WIND,
  LEAF_POOL,
  activeLeafCount,
  butterflyDrop,
  butterflyTargetCount,
  fireflyState,
  leafPose,
  leafSwayGain,
  makeFireflies,
  makeLeaves,
} from '../../src/math/faunaMotion';
import { placeTrees } from '../../src/math/floraPlacement';
import { terrainH, WATER_Y } from '../../src/math/terrainHeight';

describe('leaf wind math', () => {
  it('active count is round(30 + 60 s) in [30, 90], 60 at the default', () => {
    expect(LEAF_POOL).toBe(90);
    expect(activeLeafCount(0)).toBe(30);
    expect(activeLeafCount(0.5)).toBe(60);
    expect(activeLeafCount(1)).toBe(90);
    expect(activeLeafCount(0.25)).toBe(45);
    expect(activeLeafCount(-3)).toBe(30);
    expect(activeLeafCount(7)).toBe(90);
    expect(activeLeafCount(Number.NaN)).toBe(60);
  });

  it('sway gain is 0.7 + 0.6 s, 1 at the default', () => {
    expect(leafSwayGain(0)).toBeCloseTo(0.7, 12);
    expect(leafSwayGain(0.5)).toBe(1);
    expect(leafSwayGain(1)).toBeCloseTo(1.3, 12);
    expect(leafSwayGain(Number.POSITIVE_INFINITY)).toBe(1);
  });

  it('leafPose without a gain equals gain 1; the sway gain does not move the leaf at the cycle start', () => {
    const p = makeLeaves(placeTrees())[0]!;
    expect(leafPose(p, 3.7)).toEqual(leafPose(p, 3.7, 1));
    const tStart = 5 * p.period - p.offset;
    const a = leafPose(p, tStart, 0.7).pos;
    const b = leafPose(p, tStart, 1.3).pos;
    expect(Math.abs(a.x - b.x)).toBeLessThan(1e-9);
    expect(Math.abs(a.z - b.z)).toBeLessThan(1e-9);
  });

  it('default leaves stay under LEAF_MAX_SPEED_WIND at gain 1.3', () => {
    const leaves = makeLeaves(placeTrees());
    const h = 0.01;
    for (const p of leaves) {
      for (let t = 0; t < p.period * 2; t += 0.37) {
        const a = leafPose(p, t, 1.3);
        const b = leafPose(p, t + h, 1.3);
        if (a.cycle !== b.cycle) continue;
        const d = Math.hypot(b.pos.x - a.pos.x, b.pos.y - a.pos.y, b.pos.z - a.pos.z);
        expect(d).toBeLessThanOrEqual(LEAF_MAX_SPEED_WIND * h + 1e-9);
      }
    }
  });
});

describe('butterfly wind math', () => {
  it('shows 9 up to s = 0.6 in full daylight, 3 at s = 1, scaled by daylight and rain', () => {
    expect(butterflyTargetCount(0, 1, 0)).toBe(9);
    expect(butterflyTargetCount(0.5, 1, 0)).toBe(9);
    expect(butterflyTargetCount(0.6, 1, 0)).toBe(9);
    expect(butterflyTargetCount(1, 1, 0)).toBe(3);
    expect(butterflyTargetCount(0.5, 0, 0)).toBe(0);
    expect(butterflyTargetCount(0.5, 1, 1)).toBe(0);
    expect(butterflyTargetCount(0.5, Number.NaN, Number.NaN)).toBe(9);
    let prev = Infinity;
    for (let s = 0; s <= 1; s += 0.01) {
      const n = butterflyTargetCount(s, 1, 0);
      expect(n).toBeLessThanOrEqual(prev);
      prev = n;
    }
  });

  it('drops by 0.1 * smoothstep(0.6, 1, s)', () => {
    expect(BUTTERFLY_WIND_DROP).toBe(0.1);
    expect(butterflyDrop(0.5)).toBe(0);
    expect(butterflyDrop(0.6)).toBe(0);
    expect(butterflyDrop(0.8)).toBeCloseTo(0.05, 12);
    expect(butterflyDrop(1)).toBeCloseTo(0.1, 12);
  });
});

describe('fireflies', () => {
  it('makes 64 deterministic fireflies that stay above ground or water, slow, with glow in [0, 1]', () => {
    const ff = makeFireflies();
    expect(ff).toHaveLength(FIREFLY_COUNT);
    expect(makeFireflies()).toEqual(ff);
    const h = 0.01;
    for (const p of ff) {
      for (let t = 0; t < 120; t += 1.3) {
        const a = fireflyState(p, t);
        const b = fireflyState(p, t + h);
        expect(a.glow).toBeGreaterThanOrEqual(0);
        expect(a.glow).toBeLessThanOrEqual(1);
        expect(a.pos.y - Math.max(terrainH(a.pos.x, a.pos.z), WATER_Y)).toBeGreaterThanOrEqual(0.1);
        const d = Math.hypot(b.pos.x - a.pos.x, b.pos.y - a.pos.y, b.pos.z - a.pos.z);
        expect(d).toBeLessThanOrEqual(FIREFLY_MAX_SPEED * h + 1e-9);
      }
    }
  });
});
