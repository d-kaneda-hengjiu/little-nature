import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
  CLEARANCE,
  CORRIDOR_CLEARANCE,
  COUNTS,
  MAX_SINK,
  SHELTER_RADIUS,
  SEEDS,
  TREELINE_MIN_GAP,
  TREELINE_OUTER_RHO,
  TREE_ANCHORS,
  buildTree,
  canopyQuotas,
  cardCluster,
  footprintMinHeight,
  placeCanopyCards,
  placeRocks,
  placeShrubs,
  placeTreeline,
  placeTrees,
  srgbHexToLinear,
  treeClearanceOk,
  treelineFogMix,
  type Segment,
  type TreeSpec,
} from '../../src/math/floraPlacement';
import { CORRIDOR_POINTS, corridorDistance, corridorNearest } from '../../src/math/cameraCorridor';
import { isVegetationAllowed, terrainH } from '../../src/math/terrainHeight';

const SEED = fc.integer({ min: 0, max: 2 ** 32 - 1 });
const EPS = 1e-9;
/** Sample intervals per trunk segment and branch (8 intervals, 9 sample points including both ends). */
const SAMPLES = 8;

/** Sheltered corridor control points after spec 05 (decision D5). */
const SHELTERED_INDICES = [3, 4, 5, 6, 11, 12, 13, 15, 16, 17];
const ANCHOR_IDS = ['hero', 'f1', 'f2', 'f3', 'f4', 'f5', 'f6', 'f7', 'f8', 'b1', 'b2', 'b3', 'b4', 'c1', 'c2', 'c3', 'c4', 'm1'];

/** Tree grounding band: y in [terrainH - 0.6, terrainH - 0.10]. */
const TREE_SINK_MIN = 0.1;
/** Treeline ring (Chebyshev radius) and its grounding sink below the footprint minimum. */
const RING_MIN = 104;
const RING_MAX = 116;
const TREELINE_SINK = 0.3;
/** Mirrors the source palette (not exported): the far sage tones and the fog color, linearized. */
const SAGE_FAR = [0x55684e, 0x5f7257, 0x4c5f4a].map(srgbHexToLinear);
const FOG = srgbHexToLinear(0xb9c9a8);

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

/** Returns a description of the first violated tree rule (land, grounding, trunk, root, canopy), or null. */
function treeViolation(trees: readonly TreeSpec[]): string | null {
  for (const t of trees) {
    if (!isVegetationAllowed(t.x, t.z, CLEARANCE.tree)) return `${t.id} land clearance (${t.x}, ${t.z})`;
    const g = terrainH(t.x, t.z);
    if (!(t.y >= g - MAX_SINK.tree - EPS && t.y <= g - TREE_SINK_MIN + EPS)) return `${t.id} grounding y=${t.y} h=${g}`;
    for (const s of [...t.trunk, ...t.roots]) {
      for (const p of segmentSamples(s)) {
        const d = corridorDistance(p.x, p.z);
        if (!(d >= CORRIDOR_CLEARANCE.trunk + p.r - EPS)) return `${t.id} trunk/root (${p.x}, ${p.z}) d=${d} r=${p.r}`;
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
  it('exported clearance constants and the sheltered set match the design', () => {
    expect(CORRIDOR_CLEARANCE).toEqual({ trunk: 3.5, canopyHorizontal: 1.5, canopyVertical: 1.5, treeline: 6.0 });
    expect(SHELTER_RADIUS).toBe(6);
    expect(COUNTS.trees).toBe(18);
    expect(TREE_ANCHORS.map((a) => a.id)).toEqual(ANCHOR_IDS);
    const sheltered = CORRIDOR_POINTS.flatMap((p, i) => (p.sheltered ? [i] : []));
    expect(sheltered).toEqual(SHELTERED_INDICES);
  });

  /**
   * Feature: 05-loop-coverage-and-manual-camera, Property 4: New and existing trees keep all clearances
   * Unjittered, every one of the 18 anchors passes every land, grounding, trunk, root and canopy rule.
   * **Validates: Requirements 4.2, 4.3, 4.6**
   */
  it('Property 4: New and existing trees keep all clearances (unjittered anchors)', () => {
    const anchors = TREE_ANCHORS.map((a) => buildTree(a, () => 0.5));
    expect(anchors).toHaveLength(18);
    for (const t of anchors) expect(treeClearanceOk(t), `anchor ${t.id}`).toBe(true);
    expect(treeViolation(anchors)).toBeNull();
  });

  /**
   * Feature: 05-loop-coverage-and-manual-camera, Property 4: New and existing trees keep all clearances
   * (also Feature: 02-procedural-flora-fauna, Property 8: Tall objects keep the corridor clear)
   * For any seed, placeTrees returns the 18 trees in anchor order; each satisfies
   * isVegetationAllowed(x, z, CLEARANCE.tree), is grounded in [terrainH - 0.6, terrainH - 0.10], has
   * every trunk and root sample at xz corridor distance >= 3.5 + r, and every branch sample and
   * cluster center within 1.5 xz of the corridor at least 1.5 above it. Passing for jittered seeds
   * also exercises the anchor fallback. Every treeline instance keeps the spec 02 rule (>= 6.0 + sx).
   * **Validates: Requirements 4.2, 4.3, 4.6**
   */
  it('Property 4: New and existing trees keep all clearances (jittered seeds)', () => {
    fc.assert(
      fc.property(SEED, (seed) => {
        const trees = placeTrees(seed);
        if (trees.length !== 18) throw new Error(`tree count ${trees.length}`);
        if (trees.map((t) => t.id).join() !== ANCHOR_IDS.join()) throw new Error('tree ids out of anchor order');
        const v = treeViolation(trees);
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
   * Feature: 05-loop-coverage-and-manual-camera, Property 4: New and existing trees keep all clearances
   * (also Feature: 02-procedural-flora-fauna, Property 8: Tall objects keep the corridor clear)
   * Every Tree_Card within 1.5 xz units of the Corridor_Polyline is at least 1.5 above the corridor,
   * now with the 20,000 tree cards spread over 18 trees. Shrub_Cards follow the low-object rule.
   * Each run generates the full 23,600-card High_Set plus trees, rocks and shrubs, so this check uses
   * the 100-run minimum.
   * **Validates: Requirements 4.2, 4.3**
   */
  it('Property 4: New and existing trees keep all clearances (every Tree_Card)', () => {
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
  }, 120_000);

  /**
   * Feature: 05-loop-coverage-and-manual-camera, Property 3: Every sheltered corridor point has canopy overhead
   * For any seed, every sheltered control point (indices 3,4,5,6,11,12,13,15,16,17) has at least one
   * Tree_Cluster center (from placeTrees only; Shrub_Clusters excluded) within 6 xz units whose y is
   * above the point's y. The set-level fallback can leave the nearest cluster at exactly 6.00, hence
   * `<= 6 + EPS`.
   * **Validates: Requirements 4.1, 4.5**
   */
  it('Property 3: Every sheltered corridor point has canopy overhead', () => {
    const sheltered = SHELTERED_INDICES.map((i) => ({ i, p: CORRIDOR_POINTS[i]! }));
    expect(sheltered.every(({ p }) => p.sheltered)).toBe(true);
    fc.assert(
      fc.property(SEED, (seed) => {
        const clusters = placeTrees(seed).flatMap((t) => t.clusters);
        for (const { i, p } of sheltered) {
          const ok = clusters.some((c) => c.y > p.y && Math.hypot(c.x - p.x, c.z - p.z) <= SHELTER_RADIUS + EPS);
          if (!ok) throw new Error(`sheltered point ${i} (${p.x}, ${p.y}, ${p.z}) has no tree cluster above within 6`);
        }
        return true;
      }),
      { numRuns: 200 },
    );
  });
});

describe('treeline properties', () => {
  it('treeline constants and fog-mix bounds match the design', () => {
    expect(TREELINE_MIN_GAP).toBe(20);
    expect(TREELINE_OUTER_RHO).toBe(116);
    expect(COUNTS.treeline).toBe(90);
    expect(treelineFogMix(0)).toBeCloseTo(0.85, 12);
    expect(treelineFogMix(20)).toBeCloseTo(0.85, 12);
    expect(treelineFogMix(70)).toBeCloseTo(0.55, 12);
    expect(treelineFogMix(500)).toBeCloseTo(0.55, 12);
  });

  /**
   * Feature: 05-loop-coverage-and-manual-camera, Property 6: The treeline stays clear of the corridor and hazes with distance
   * The fog-mix fraction is in [0.55, 0.85] and non-increasing in the corridor gap.
   * **Validates: Requirements 6.2**
   */
  it('Property 6: The treeline stays clear of the corridor and hazes with distance (fog-mix curve)', () => {
    const GAP = fc.double({ min: 0, max: 400, noNaN: true });
    fc.assert(
      fc.property(GAP, GAP, (a, b) => {
        const [lo, hi] = a <= b ? [a, b] : [b, a];
        const mLo = treelineFogMix(lo);
        const mHi = treelineFogMix(hi);
        return mLo >= 0.55 - EPS && mLo <= 0.85 + EPS && mHi >= 0.55 - EPS && mHi <= 0.85 + EPS && mHi <= mLo + EPS;
      }),
      { numRuns: 500 },
    );
  });

  /**
   * Feature: 05-loop-coverage-and-manual-camera, Property 6: The treeline stays clear of the corridor and hazes with distance
   * For any seed, placeTreeline returns 90 silhouettes; each has corridorDistance(x, z) - sx >= 20
   * (gap measured from the footprint edge), lies on the square ring with Chebyshev radius in
   * [104, 116], is land-allowed with its footprint, is grounded at footprintMinHeight - 0.30, and has
   * color = k * mix(SAGE_FAR[i % 3], FOG, treelineFogMix(gap)) with brightness k in [0.94, 1.06], so the
   * fog mix is in [0.55, 0.85] and larger for nearer silhouettes.
   * Design discrepancy: the design notes quote a ~18.3 deg maximum angular gap and a ~0.64 minimum haze
   * blend. Neither is reproducible (the default seed measures ~21.8 deg, and the formula yields exactly
   * 0.55 for any gap >= 70), and neither is a requirement, so they are not asserted here.
   * **Validates: Requirements 6.1, 6.2, 6.3**
   */
  it('Property 6: The treeline stays clear of the corridor and hazes with distance (placement)', () => {
    fc.assert(
      fc.property(SEED, (seed) => {
        const line = placeTreeline(seed);
        if (line.length !== 90) throw new Error(`treeline count ${line.length}`);
        line.forEach((it, i) => {
          const tag = `treeline ${i} (${it.x}, ${it.z}) sx=${it.sx}`;
          const gap = corridorDistance(it.x, it.z) - it.sx;
          if (!(gap >= TREELINE_MIN_GAP - EPS)) throw new Error(`${tag} gap=${gap}`);
          const rho = Math.max(Math.abs(it.x), Math.abs(it.z));
          if (!(rho >= RING_MIN - EPS && rho <= RING_MAX + EPS)) throw new Error(`${tag} rho=${rho}`);
          if (!isVegetationAllowed(it.x, it.z, CLEARANCE.treeline + it.sx)) throw new Error(`${tag} land clearance`);
          const yExpected = footprintMinHeight(it.x, it.z, it.sx) - TREELINE_SINK;
          if (Math.abs(it.y - yExpected) > 1e-9) throw new Error(`${tag} y=${it.y} expected ${yExpected}`);
          if (!(it.y >= terrainH(it.x, it.z) - MAX_SINK.treeline - EPS)) throw new Error(`${tag} sunk too deep y=${it.y}`);
          if (it.pitch !== 0 || it.roll !== 0 || it.sx !== it.sz) throw new Error(`${tag} not yaw-only / round`);
          // Color decomposition: the same brightness factor on all channels of the expected fog mix.
          const t = treelineFogMix(gap);
          if (!(t >= 0.55 - EPS && t <= 0.85 + EPS)) throw new Error(`${tag} fog mix ${t}`);
          const sage = SAGE_FAR[i % 3]!;
          const k = [0, 1, 2].map((ch) => it.color[ch]! / lerp(sage[ch]!, FOG[ch]!, t));
          if (!k.every((v) => v >= 0.94 - 1e-9 && v <= 1.06 + 1e-9)) throw new Error(`${tag} brightness ${k}`);
          if (Math.max(...k) - Math.min(...k) > 1e-9) throw new Error(`${tag} color is not the expected fog mix (k=${k})`);
        });
        return true;
      }),
      { numRuns: 200 },
    );
  });
});
