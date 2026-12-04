import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
  canopyQuotas,
  cardCluster,
  COUNTS,
  placeCanopyCards,
  placeRocks,
  placeShrubs,
  placeTrees,
  SHRUB,
} from '../../src/math/floraPlacement';

const SEED = fc.integer({ min: 0, max: 2 ** 32 - 1 });
const N_TOTAL = 23_600;
const RUNS = { numRuns: 100 };

describe('canopy card placement properties', () => {
  it('canopy totals match the design (23,600 High, 150 cards per shrub)', () => {
    expect(COUNTS.canopy.high).toBe(N_TOTAL);
    expect(SHRUB.cardsPerShrub).toBe(150);
  });

  /**
   * Feature: 02-procedural-flora-fauna, Property 4: Canopy prefixes are proportional
   * For any seed and any prefix length n in [1, 23,600], every Tree_Cluster's and every
   * Shrub_Cluster's card count in the first n cards differs from quota_c * n / 23,600 by less
   * than 1 + 1e-9, where the quotas from canopyQuotas sum to 23,600 and every Shrub_Cluster
   * quota is 150.
   * One card array is generated per seed and every prefix length is checked by running counts;
   * the fast-check prefix length n is additionally checked by direct counting.
   * **Validates: Requirements 2.4, 14.8**
   */
  it('Property 4: Canopy prefixes are proportional', () => {
    fc.assert(
      fc.property(SEED, fc.integer({ min: 1, max: N_TOTAL }), (seed, nDrawn) => {
        const trees = placeTrees(seed);
        const shrubs = placeShrubs(trees, placeRocks(trees, seed), seed);
        const quotas = canopyQuotas(trees, shrubs);

        const sum = quotas.reduce((a, q) => a + q.quota, 0);
        if (sum !== N_TOTAL) return false;
        const shrubQuotas = quotas.filter((q) => q.kind === 'shrub');
        if (shrubQuotas.length !== shrubs.length) return false;
        if (!shrubQuotas.every((q) => q.quota === 150)) return false;
        if (!quotas.some((q) => q.kind === 'tree')) return false;

        const cards = placeCanopyCards(trees, shrubs, seed);
        if (cards.length !== N_TOTAL) return false;
        const idx = cardCluster(cards);
        if (idx.length !== N_TOTAL) return false;

        const share = quotas.map((q) => q.quota / N_TOTAL);
        const counts = new Array<number>(quotas.length).fill(0);
        for (let k = 0; k < N_TOTAL; k++) {
          const c = idx[k]!;
          if (!(c >= 0 && c < quotas.length)) return false;
          counts[c]! += 1;
          const n = k + 1;
          for (let i = 0; i < quotas.length; i++) {
            if (!(Math.abs(counts[i]! - share[i]! * n) < 1 + 1e-9)) return false;
          }
        }

        // Direct count for the drawn prefix length.
        const direct = new Array<number>(quotas.length).fill(0);
        for (let k = 0; k < nDrawn; k++) direct[idx[k]!]! += 1;
        for (let i = 0; i < quotas.length; i++) {
          if (!(Math.abs(direct[i]! - (quotas[i]!.quota * nDrawn) / N_TOTAL) < 1 + 1e-9)) return false;
        }
        return true;
      }),
      RUNS,
    );
    // 100 runs x full tree/shrub/canopy generation plus 23,600 x clusters running-count checks
    // exceeds vitest's 5 s default under full-suite load; explicit timeout as in floraShrubs/floraTrees.
  }, 120_000);
});
