import { describe, it } from 'vitest';
import fc from 'fast-check';
import {
  canopyQuotas,
  cardCluster,
  placeCanopyCards,
  placeRocks,
  placeShrubs,
  placeTrees,
  type ShrubSpec,
  type TreeSpec,
} from '../../src/math/floraPlacement';
import { corridorDistance, corridorNearest } from '../../src/math/cameraCorridor';
import { distanceToCreek, isVegetationAllowed, terrainH } from '../../src/math/terrainHeight';

const SEED = fc.integer({ min: 0, max: 2 ** 32 - 1 });
const SEEDS3 = fc.record({ tree: SEED, rock: SEED, shrub: SEED });
const RUNS = { numRuns: 100 };
const EPS = 1e-9;

// Design constants, restated here so the test is an independent oracle.
const SHRUB_CLEARANCE = 1.0;
const MAX_CREEK_DISTANCE = 7.0;
const Z_MIN = -80;
const Z_MAX = 50;
const TRUNK_MARGIN = 0.5;
const MAX_SINK = 0.35;
const MIN_SINK = 0.05;
const CARD_EXTENT = 0.9;
const MIN_GAP = 0.6;
const TALL_GAP = 2.0;
const EYE_GAP = 0.6;
const SQUASH = 0.7;

function build(s: { tree: number; rock: number; shrub: number }): { trees: readonly TreeSpec[]; shrubs: readonly ShrubSpec[] } {
  const trees = placeTrees(s.tree);
  const rocks = placeRocks(trees, s.rock);
  return { trees, shrubs: placeShrubs(trees, rocks, s.shrub) };
}

describe('bank shrub placement properties', () => {
  /**
   * Feature: 02-procedural-flora-fauna, Property 15: Shrubs sit on the banks, apart and grounded
   * For any seed, every shrub center satisfies isVegetationAllowed(x, z, 1.0), has creek distance
   * at most 7.0 and z in [-80, 50]; is at least flareRadius + r + 0.5 from every trunk base and at
   * least r_i + r_j from every other shrub center in xz; and has base y in
   * [terrainH - 0.35, terrainH - 0.05].
   * **Validates: Requirements 14.3, 14.4, 14.5**
   */
  it('Property 15: Shrubs sit on the banks, apart and grounded', () => {
    fc.assert(
      fc.property(SEEDS3, (s) => {
        const { trees, shrubs } = build(s);
        if (shrubs.length !== 24) return false;
        for (let i = 0; i < shrubs.length; i++) {
          const sh = shrubs[i]!;
          if (!isVegetationAllowed(sh.x, sh.z, SHRUB_CLEARANCE)) return false;
          if (!(distanceToCreek(sh.x, sh.z) <= MAX_CREEK_DISTANCE)) return false;
          if (!(sh.z >= Z_MIN && sh.z <= Z_MAX)) return false;
          for (const t of trees) {
            if (!(Math.hypot(sh.x - t.x, sh.z - t.z) >= t.flareRadius + sh.r + TRUNK_MARGIN - EPS)) return false;
          }
          for (let j = i + 1; j < shrubs.length; j++) {
            const o = shrubs[j]!;
            if (!(Math.hypot(sh.x - o.x, sh.z - o.z) >= sh.r + o.r - EPS)) return false;
          }
          const h = terrainH(sh.x, sh.z);
          if (!(sh.y >= h - MAX_SINK - EPS && sh.y <= h - MIN_SINK + EPS)) return false;
        }
        return true;
      }),
      RUNS,
    );
  });

  /**
   * Feature: 02-procedural-flora-fauna, Property 16: Shrubs stay below the camera eye height near the corridor
   * For any seed, every shrub has Envelope_Gap = corridorDistance(x, z) - (r + 0.9) >= 0.6; every
   * shrub with Envelope_Gap < 2.0 has top <= corridorNearest(x, z).y - 0.6; and every Shrub_Card
   * lies within r of its shrub center in xz and at most 0.7 r above its Shrub_Cluster center.
   * **Validates: Requirements 14.6, 14.7, 14.8**
   */
  it('Property 16: Shrubs stay below the camera eye height near the corridor', () => {
    fc.assert(
      fc.property(SEEDS3, SEED, (s, canopySeed) => {
        const { trees, shrubs } = build(s);
        for (const sh of shrubs) {
          const gap = corridorDistance(sh.x, sh.z) - (sh.r + CARD_EXTENT);
          if (!(gap >= MIN_GAP)) return false;
          if (gap < TALL_GAP && !(sh.top <= corridorNearest(sh.x, sh.z).y - EYE_GAP + EPS)) return false;
        }

        const quotas = canopyQuotas(trees, shrubs);
        const cards = placeCanopyCards(trees, shrubs, canopySeed);
        const idx = cardCluster(cards);
        const firstShrub = quotas.length - shrubs.length;
        let shrubCards = 0;
        for (let k = 0; k < cards.length; k++) {
          const c = idx[k]!;
          if (quotas[c]!.kind !== 'shrub') continue;
          shrubCards++;
          const sh = shrubs[c - firstShrub]!;
          const card = cards[k]!;
          if (!(Math.hypot(card.x - sh.x, card.z - sh.z) <= sh.r + EPS)) return false;
          if (!(card.y <= sh.cluster.y + SQUASH * sh.r + EPS)) return false;
        }
        return shrubCards === shrubs.length * 150;
      }),
      RUNS,
    );
  }, 120_000);
});
