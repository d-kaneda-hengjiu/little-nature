import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { PEBBLE_MAX_D, PEBBLE_TOP_MAX, placePebbles } from '../../src/math/floraPlacement';
import { distanceToCreek, WATER_Y } from '../../src/math/terrainHeight';

const SEED = fc.integer({ min: 0, max: 2 ** 32 - 1 });
const RUNS = { numRuns: 100 };

describe('pebble placement properties', () => {
  it('exported limits match the design (1.8 creek distance, top at WATER_Y - 0.045)', () => {
    expect(PEBBLE_MAX_D).toBe(1.8);
    expect(PEBBLE_TOP_MAX).toBeCloseTo(WATER_Y - 0.045, 12);
  });

  /**
   * Feature: 02-procedural-flora-fauna, Property 10: Pebbles are submerged in the channel
   * For any seed, every pebble has distanceToCreek <= 1.8 and y + sy <= WATER_Y - 0.045.
   * **Validates: Requirements 5.1, 5.2**
   */
  it('Property 10: Pebbles are submerged in the channel', () => {
    fc.assert(
      fc.property(SEED, (seed) => {
        const pebbles = placePebbles(seed);
        for (const p of pebbles) {
          if (!(distanceToCreek(p.x, p.z) <= 1.8)) return false;
          if (!(p.y + p.sy <= WATER_Y - 0.045)) return false;
        }
        return true;
      }),
      RUNS,
    );
  });
});
