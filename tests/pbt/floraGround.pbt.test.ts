import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
  CLEARANCE,
  GRASS_CENTER,
  GRASS_RADIUS,
  MAX_SINK,
  placeGrass,
  placePebbles,
  placeRocks,
  placeTreeline,
  placeTrees,
  placeWildflowers,
  type Instance,
  type TreeSpec,
} from '../../src/math/floraPlacement';
import { distanceToCreek, isVegetationAllowed, terrainH } from '../../src/math/terrainHeight';

const SEED = fc.integer({ min: 0, max: 2 ** 32 - 1 });
const RUNS = { numRuns: 100 };
const EPS = 1e-9;

const inGrassDisk = (x: number, z: number): boolean =>
  Math.hypot(x - GRASS_CENTER[0], z - GRASS_CENTER[1]) <= GRASS_RADIUS + EPS;

const minTrunkDistance = (x: number, z: number, trees: readonly TreeSpec[], extra: (t: TreeSpec) => number): number => {
  let m = Infinity;
  for (const t of trees) m = Math.min(m, Math.hypot(x - t.x, z - t.z) - extra(t));
  return m;
};

/** y lies in [terrainH - maxSink, terrainH - minSink] within EPS. */
const grounded = (x: number, y: number, z: number, maxSink: number, minSink = 0): boolean => {
  const h = terrainH(x, z);
  return y >= h - maxSink - EPS && y <= h - minSink + EPS;
};

/** y equals terrainH - sink within EPS (exact sink-table rules). */
const sunkBy = (it: Instance, sink: number): boolean => Math.abs(it.y - (terrainH(it.x, it.z) - sink)) <= EPS;

describe('flora land exclusion and grounding properties', () => {
  it('exported clearances and max sinks match the design', () => {
    expect(CLEARANCE).toMatchObject({ tree: 2.0, treeline: 1.0, grass: 2.4, wildflower: 2.8, rock: 0.4 });
    expect(MAX_SINK).toMatchObject({ grass: 0.04, wildflower: 0.03, rock: 0.15, pebble: 0.06, tree: 0.6, treeline: 2.4 });
    expect(GRASS_CENTER).toEqual([-10, -12]);
    expect(GRASS_RADIUS).toBe(58);
  });

  /**
   * Feature: 02-procedural-flora-fauna, Property 6: Land exclusion uses the shared rule
   * For any seed, every grass, wildflower, rock, tree and treeline instance satisfies
   * isVegetationAllowed(x, z, c) with its kind's clearance; grass and wildflowers lie inside the
   * radius-58 disk around (-10, -12); wildflowers are at least 2.0 and rocks at least
   * flareRadius + 0.8 from every trunk base; rocks have creek distance at most 5.5.
   * **Validates: Requirements 3.1, 3.3, 3.4, 3.5**
   */
  describe('Property 6: Land exclusion uses the shared rule', () => {
    it('trees and treeline satisfy isVegetationAllowed with their clearance', () => {
      fc.assert(
        fc.property(SEED, (seed) => {
          for (const t of placeTrees(seed)) {
            if (!isVegetationAllowed(t.x, t.z, CLEARANCE.tree)) return false;
          }
          for (const s of placeTreeline(seed)) {
            if (!isVegetationAllowed(s.x, s.z, CLEARANCE.treeline + s.sx)) return false;
          }
          return true;
        }),
        RUNS,
      );
    });

    it('grass blades are allowed land inside the grass disk', () => {
      fc.assert(
        fc.property(SEED, (seed) => {
          for (const g of placeGrass(seed)) {
            if (!isVegetationAllowed(g.x, g.z, CLEARANCE.grass)) return false;
            if (!inGrassDisk(g.x, g.z)) return false;
          }
          return true;
        }),
        RUNS,
      );
    });

    it('wildflowers are allowed land inside the disk and at least 2.0 from every trunk base', () => {
      fc.assert(
        fc.property(SEED, SEED, (treeSeed, seed) => {
          const trees = placeTrees(treeSeed);
          for (const f of placeWildflowers(trees, seed)) {
            if (!isVegetationAllowed(f.x, f.z, CLEARANCE.wildflower)) return false;
            if (!inGrassDisk(f.x, f.z)) return false;
            if (minTrunkDistance(f.x, f.z, trees, () => 2.0) < -EPS) return false;
          }
          return true;
        }),
        RUNS,
      );
    });

    it('rocks are allowed land within 5.5 of the creek and clear of trunk flares by 0.8', () => {
      fc.assert(
        fc.property(SEED, SEED, (treeSeed, seed) => {
          const trees = placeTrees(treeSeed);
          for (const r of placeRocks(trees, seed)) {
            if (!isVegetationAllowed(r.x, r.z, CLEARANCE.rock)) return false;
            if (!(distanceToCreek(r.x, r.z) <= 5.5 + EPS)) return false;
            if (minTrunkDistance(r.x, r.z, trees, (t) => t.flareRadius + 0.8) < -EPS) return false;
          }
          return true;
        }),
        RUNS,
      );
    });
  });

  /**
   * Feature: 02-procedural-flora-fauna, Property 7: Grounded instances sit on the terrain
   * For any seed, every Grounded_Instance has terrainH(x, z) - Max_Sink(kind) <= y <= terrainH(x, z).
   * Sink table: grass 0.04, wildflower 0.03, rock min(0.15, 0.35 sy), pebble 0.3 sy,
   * tree base in [terrainH - 0.6, terrainH - 0.10], treeline base in [terrainH - 2.4, terrainH - 0.30].
   * **Validates: Requirements 3.2**
   */
  describe('Property 7: Grounded instances sit on the terrain', () => {
    it('grass and wildflowers are sunk by exactly their sink and within Max_Sink', () => {
      fc.assert(
        fc.property(SEED, (seed) => {
          for (const g of placeGrass(seed)) {
            if (!grounded(g.x, g.y, g.z, MAX_SINK.grass) || !sunkBy(g, 0.04)) return false;
          }
          for (const f of placeWildflowers(placeTrees(seed), seed)) {
            if (!grounded(f.x, f.y, f.z, MAX_SINK.wildflower) || !sunkBy(f, 0.03)) return false;
          }
          return true;
        }),
        RUNS,
      );
    });

    it('rocks and pebbles follow their sink rules within Max_Sink', () => {
      fc.assert(
        fc.property(SEED, (seed) => {
          for (const r of placeRocks(placeTrees(seed), seed)) {
            if (!grounded(r.x, r.y, r.z, MAX_SINK.rock) || !sunkBy(r, Math.min(0.15, 0.35 * r.sy))) return false;
          }
          for (const p of placePebbles(seed)) {
            if (!grounded(p.x, p.y, p.z, MAX_SINK.pebble) || !sunkBy(p, 0.3 * p.sy)) return false;
          }
          return true;
        }),
        RUNS,
      );
    });

    it('tree and treeline bases lie between their minimum sink and Max_Sink below terrainH', () => {
      fc.assert(
        fc.property(SEED, (seed) => {
          for (const t of placeTrees(seed)) {
            if (!grounded(t.x, t.y, t.z, MAX_SINK.tree, 0.1)) return false;
          }
          for (const s of placeTreeline(seed)) {
            if (!grounded(s.x, s.y, s.z, MAX_SINK.treeline, 0.3)) return false;
          }
          return true;
        }),
        RUNS,
      );
    });
  });
});
