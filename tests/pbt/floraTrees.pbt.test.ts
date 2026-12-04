import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
  CORRIDOR_CLEARANCE,
  SHELTER_RADIUS,
  SEEDS,
  canopyQuotas,
  cardCluster,
  placeCanopyCards,
  placeRocks,
  placeShrubs,
  placeTreeline,
  placeTrees,
  type Segment,
  type TreeSpec,
} from '../../src/math/floraPlacement';
import { CORRIDOR_POINTS, corridorDistance, corridorNearest } from '../../src/math/cameraCorridor';

const SEED = fc.integer({ min: 0, max: 2 ** 32 - 1 });
const EPS = 1e-9;
/** Sample intervals per trunk segment and branch (8 intervals, 9 sample points including both ends). */
const SAMPLES = 8;

const lerp = (a: number, b: number, u: number): number => a + (b - a) * u;

function* segmentSamples(s: Segment): Generator<{ x: number; y: number; z: number; r: number }> {
  for (let i = 0; i <= SAMPLES; i++) {
    const u = i / SAMPLES;
    yield { x: lerp(s.a[0], s.b[0], u), y: lerp(s.a[1], s.b[1], u), z: lerp(s.a[2], s.b[2], u), r: lerp(s.r0, s.r1, u) };
  }
}

/** Requirement 4.2 rule for a point: within 1.5 xz of the polyline it must be >= 1.5 above the corridor. */
function canopyPointOk(x: number, y: number, z: number): boolean {
  const n = corridorNearest(x, z);
  if (n.distance >= CORRIDOR_CLEARANCE.canopyHorizontal) return true;
  return y >= n.y + CORRIDOR_CLEARANCE.canopyVertical - EPS;
}

/** Returns a description of the first violated tree rule, or null. */
function treeViolation(trees: readonly TreeSpec[]): string | null {
  for (const t of trees) {
    for (const s of t.trunk) {
      for (const p of segmentSamples(s)) {
        const d = corridorDistance(p.x, p.z);
        if (!(d >= CORRIDOR_CLEARANCE.trunk + p.r - EPS)) return `${t.id} trunk (${p.x}, ${p.z}) d=${d} r=${p.r}`;
      }
    }
    for (const s of t.branches) {
      for (const p of segmentSamples(s)) {
        if (!canopyPointOk(p.x, p.y, p.z)) return `${t.id} branch (${p.x}, ${p.y}, ${p.z})`;
      }
    }
    for (const c of t.clusters) {
      if (!canopyPointOk(c.x, c.y, c.z)) return `${t.id} cluster (${c.x}, ${c.y}, ${c.z})`;
    }
  }
  return null;
}

describe('tree corridor clearance and shelter properties', () => {
  it('exported clearance constants match the design', () => {
    expect(CORRIDOR_CLEARANCE).toEqual({ trunk: 3.5, canopyHorizontal: 1.5, canopyVertical: 1.5, treeline: 6.0 });
    expect(SHELTER_RADIUS).toBe(6);
  });

  /**
   * Feature: 02-procedural-flora-fauna, Property 8: Tall objects keep the corridor clear
   * For any seed, every trunk sample point is at xz corridor distance >= 3.5 + its radius; every
   * Tree_Cluster center and branch sample within 1.5 xz of the Corridor_Polyline is >= 1.5 above
   * corridorNearest(x, z).y; every treeline instance is at xz corridor distance >= 6.0 + footprint.
   * Passing for jittered seeds also exercises the anchor fallback (Requirement 4.4).
   * **Validates: Requirements 4.1, 4.2, 4.3, 4.4**
   */
  it('Property 8: Tall objects keep the corridor clear (trunks, branches, clusters, treeline)', () => {
    fc.assert(
      fc.property(SEED, (seed) => {
        const v = treeViolation(placeTrees(seed));
        if (v !== null) throw new Error(v);
        for (const it of placeTreeline(seed)) {
          const d = corridorDistance(it.x, it.z);
          if (!(d >= CORRIDOR_CLEARANCE.treeline + it.sx - EPS)) throw new Error(`treeline (${it.x}, ${it.z}) d=${d} sx=${it.sx}`);
        }
        return true;
      }),
      { numRuns: 200 },
    );
  });

  /**
   * Feature: 02-procedural-flora-fauna, Property 8: Tall objects keep the corridor clear
   * Every Tree_Card within 1.5 xz units of the Corridor_Polyline is at least 1.5 above the corridor.
   * Shrub_Cards are excluded (they follow the low-object rule of Property 16).
   * Each run generates the full 23,600-card High_Set plus trees, rocks and shrubs (tens of ms), so
   * this check uses the 100-run minimum instead of the 200 runs of the cheaper tree check above.
   * **Validates: Requirements 4.2**
   */
  it('Property 8: Tall objects keep the corridor clear (every Tree_Card)', () => {
    fc.assert(
      fc.property(SEED, SEED, SEED, (treeSeed, shrubSeed, canopySeed) => {
        const trees = placeTrees(treeSeed);
        const shrubs = placeShrubs(trees, placeRocks(trees, SEEDS.rocks), shrubSeed);
        const quotas = canopyQuotas(trees, shrubs);
        const cards = placeCanopyCards(trees, shrubs, canopySeed);
        const idx = cardCluster(cards);
        for (let i = 0; i < cards.length; i++) {
          if (quotas[idx[i]!]!.kind !== 'tree') continue;
          const c = cards[i]!;
          if (!canopyPointOk(c.x, c.y, c.z)) throw new Error(`tree card ${i} (${c.x}, ${c.y}, ${c.z})`);
        }
        return true;
      }),
      { numRuns: 100 },
    );
  }, 60_000);

  /**
   * Feature: 02-procedural-flora-fauna, Property 9: Sheltered corridor points are under canopy
   * For any seed, every sheltered control point has at least one Tree_Cluster center (from
   * placeTrees only; Shrub_Clusters excluded) within 6 xz units whose y is above the point's y.
   * The set-level fallback can leave the nearest cluster at exactly 6.00, hence `<= 6 + EPS`.
   * **Validates: Requirements 4.5**
   */
  it('Property 9: Sheltered corridor points are under canopy', () => {
    const sheltered = CORRIDOR_POINTS.filter((p) => p.sheltered);
    expect(sheltered.length).toBeGreaterThan(0);
    fc.assert(
      fc.property(SEED, (seed) => {
        const clusters = placeTrees(seed).flatMap((t) => t.clusters);
        for (const p of sheltered) {
          const ok = clusters.some((c) => c.y > p.y && Math.hypot(c.x - p.x, c.z - p.z) <= SHELTER_RADIUS + EPS);
          if (!ok) throw new Error(`sheltered point (${p.x}, ${p.y}, ${p.z}) has no tree cluster above within 6`);
        }
        return true;
      }),
      { numRuns: 200 },
    );
  });
});
