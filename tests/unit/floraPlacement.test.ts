import { describe, expect, it } from 'vitest';
import {
  BAND_INNER,
  BAND_X_HALF,
  BAND_Z_MAX,
  BAND_Z_MIN,
  CAP,
  COUNTS,
  CLEARANCE,
  SEEDS,
  SHRUB,
  TREE_ANCHORS,
  bandDensity,
  buildTree,
  canopyQuotas,
  placeGrass,
  placeRocks,
  placeShrubs,
  placeTrees,
  placeWildflowers,
  placeWithRejection,
  srgbHexToLinear,
  treeClearanceOk,
  type GrassBlade,
  type RGB,
  type Wildflower,
} from '../../src/math/floraPlacement';
import {
  ARCHETYPES,
  CLUMP,
  MEADOW_TINT,
  SPECIES,
  SPECIES_ORDER,
  clumpTransform,
  densityPatch,
  strawBlend,
  type BladeArchetype,
} from '../../src/math/meadowField';
import { corridorDistance } from '../../src/math/cameraCorridor';
import { mulberry32 } from '../../src/math/prng';
import { cxOf, isVegetationAllowed } from '../../src/math/terrainHeight';

const expectRGB = (actual: readonly number[], expected: readonly number[]): void => {
  expected.forEach((v, i) => expect(actual[i]).toBeCloseTo(v, 3));
};

describe('floraPlacement unit checks', () => {
  // Requirements 2.8, 4.4: the fallback anchors must themselves pass every clearance.
  it('every unjittered tree anchor passes all land and corridor clearances', () => {
    expect(COUNTS.trees).toBe(18);
    expect(TREE_ANCHORS).toHaveLength(COUNTS.trees);
    // Spec 05: the 9 leg-A anchors plus the leg-B groves (b1-b4, c1-c4) and the meadow accent m1.
    expect(TREE_ANCHORS.map((a) => a.id)).toEqual([
      'hero', 'f1', 'f2', 'f3', 'f4', 'f5', 'f6', 'f7', 'f8',
      'b1', 'b2', 'b3', 'b4', 'c1', 'c2', 'c3', 'c4', 'm1',
    ]);
    expect(new Set(TREE_ANCHORS.map((a) => a.id)).size).toBe(18);
    expect(placeTrees().map((t) => t.id)).toEqual(TREE_ANCHORS.map((a) => a.id));
    for (const anchor of TREE_ANCHORS) {
      const tree = buildTree(anchor, () => 0.5);
      expect(tree.id).toBe(anchor.id);
      expect(isVegetationAllowed(tree.x, tree.z, CLEARANCE.tree)).toBe(true);
      expect(treeClearanceOk(tree), `anchor ${anchor.id}`).toBe(true);
    }
  });

  it('placeWithRejection throws an error naming the kind when every draw is rejected', () => {
    const reject = (): null => null;
    expect(() => placeWithRejection(5, 3, mulberry32(1), reject, 'shrub')).toThrow('placement: shrub attempt cap');
    expect(() => placeWithRejection(5, 3, mulberry32(1), reject)).toThrow('placement: instance attempt cap');
  });

  // Requirements 7.4, 14.9: fog color and shrub palette linearization.
  it('srgbHexToLinear converts the fog and shrub palette colors', () => {
    expectRGB(srgbHexToLinear(0xb9c9a8), [0.485, 0.584, 0.392]);
    expectRGB(srgbHexToLinear(0x34503a), [0.034, 0.08, 0.042]);
    expectRGB(srgbHexToLinear(0x5a7550), [0.102, 0.178, 0.08]);
  });

  // Requirement 14.8: quotas cover 20,000 tree cards plus 24 shrubs of 150.
  it('canopyQuotas sums to 23,600 with 24 shrub entries of 150', () => {
    const trees = placeTrees();
    const shrubs = placeShrubs(trees, placeRocks(trees));
    const quotas = canopyQuotas(trees, shrubs);
    const total = quotas.reduce((s, q) => s + q.quota, 0);
    expect(total).toBe(23600);
    expect(total).toBe(COUNTS.canopy.high);
    const shrubEntries = quotas.filter((q) => q.kind === 'shrub');
    expect(shrubEntries).toHaveLength(24);
    expect(shrubEntries.every((q) => q.quota === SHRUB.cardsPerShrub && q.quota === 150)).toBe(true);
    const treeTotal = quotas.filter((q) => q.kind === 'tree').reduce((s, q) => s + q.quota, 0);
    expect(treeTotal).toBe(COUNTS.treeCards);
    // Shrub entries come after all tree entries.
    expect(quotas.slice(-24).every((q) => q.kind === 'shrub')).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Spec 08: shipped-seed meadow statistics
// ---------------------------------------------------------------------------

// The shipped sets are generated once per file and shared by every assertion below.
const HEAVY_TIMEOUT = 240_000;
const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;
const lum = (c: RGB): number => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
const mean = (xs: readonly number[]): number => xs.reduce((s, v) => s + v, 0) / xs.length;

let grassMemo: readonly GrassBlade[] | null = null;
const shippedGrass = (): readonly GrassBlade[] => (grassMemo ??= placeGrass(SEEDS.grass, COUNTS.grass.high));
let flowersMemo: readonly Wildflower[] | null = null;
const shippedFlowers = (): readonly Wildflower[] =>
  (flowersMemo ??= placeWildflowers(placeTrees(), SEEDS.wildflowers, COUNTS.wildflowers.high));

/**
 * Spec 02 Today_Grass_Color of every shipped blade (requirements glossary):
 * `scaleRGB(mix(lin(0x9aa35e), lin(0x4e7a36), grassLushness(x, z)), 0.9 + 0.2 uc)`, with uc the
 * acceptance draw over the acceptance. The PRNG stream is replayed with the design M16 order
 * (11 draws per attempt); an attempt is the next accepted one when its transformed point equals the
 * next blade's position, so the placer's rejection tests need not be duplicated here.
 */
let todayMemo: readonly RGB[] | null = null;
function shippedTodayColors(): readonly RGB[] {
  if (todayMemo) return todayMemo;
  const blades = shippedGrass();
  const dry = srgbHexToLinear(0x9aa35e);
  const lush = srgbHexToLinear(0x4e7a36);
  const clamp01 = (v: number): number => Math.min(1, Math.max(0, v));
  // Spec 02 grassLushness (private in floraPlacement.ts).
  const lushness = (x: number, z: number): number =>
    clamp01(0.5 + 0.35 * Math.sin(0.13 * x + 0.7) * Math.cos(0.11 * z - 1.1) + 0.15 * Math.sin(0.041 * (x + z) + 2.3));
  const r = mulberry32(SEEDS.grass);
  const out: RGB[] = [];
  const maxAttempts = CAP.grass * blades.length;
  for (let a = 0; a < maxAttempts && out.length < blades.length; a++) {
    const z0 = lerp(BAND_Z_MIN, BAND_Z_MAX, r());
    const x0 = cxOf(z0) + (2 * r() - 1) * BAND_X_HALF;
    r(); // yaw
    r(); // width
    r(); // height
    const ua = r();
    const uLoose = r();
    r(); // archetype
    r(); // bend
    r(); // lean
    r(); // tip
    const t = clumpTransform(x0, z0, uLoose < CLUMP.looseShare);
    const b = blades[out.length]!;
    if (t.x !== b.x || t.z !== b.z) continue;
    const uc = ua / (bandDensity(t.x, t.z) * densityPatch(t.x, t.z));
    const l = lushness(t.x, t.z);
    const k = 0.9 + 0.2 * uc;
    out.push([0, 1, 2].map((i) => clamp01(lerp(dry[i]!, lush[i]!, l) * k)) as unknown as RGB);
  }
  expect(out).toHaveLength(blades.length);
  todayMemo = out;
  return out;
}

/** Allowed grass land on the 0.5-unit grid (cell centers) within BAND_INNER of the corridor. */
interface LandCell {
  readonly i: number;
  readonly j: number;
  readonly d: number;
  readonly patch: number;
}
const GRID = 0.5;
const cellIndex = (v: number): number => Math.floor((v + 120) / GRID);
let landMemo: readonly LandCell[] | null = null;
function nearLandCells(): readonly LandCell[] {
  if (landMemo) return landMemo;
  const cells: LandCell[] = [];
  for (let j = 0; j < 480; j++) {
    const z = -120 + (j + 0.5) * GRID;
    if (z < BAND_Z_MIN || z > BAND_Z_MAX) continue;
    for (let i = 0; i < 480; i++) {
      const x = -120 + (i + 0.5) * GRID;
      if (!isVegetationAllowed(x, z, CLEARANCE.grass)) continue;
      const d = corridorDistance(x, z);
      if (d > BAND_INNER) continue;
      cells.push({ i, j, d, patch: densityPatch(x, z) });
    }
  }
  landMemo = cells;
  return cells;
}

describe('spec 08 shipped grass statistics', () => {
  // Requirement 5.7.
  it('mean widthK lies in [0.97, 1.03]', () => {
    const m = mean(shippedGrass().map((b) => b.shape.widthK));
    expect(m).toBeGreaterThanOrEqual(0.97);
    expect(m).toBeLessThanOrEqual(1.03);
  }, HEAVY_TIMEOUT);

  // Requirement 5.1.
  it('archetype shares lie within 3 points of 0.45 / 0.30 / 0.25', () => {
    const blades = shippedGrass();
    expect(ARCHETYPES.upright.share).toBe(0.45);
    expect(ARCHETYPES.broad.share).toBe(0.3);
    expect(ARCHETYPES.drooping.share).toBe(0.25);
    for (const a of ['upright', 'broad', 'drooping'] as const satisfies readonly BladeArchetype[]) {
      const share = blades.filter((b) => b.shape.archetype === a).length / blades.length;
      expect(Math.abs(share - ARCHETYPES[a].share), `${a} share ${share}`).toBeLessThanOrEqual(0.03);
    }
  }, HEAVY_TIMEOUT);

  // Requirements 7.4, 7.2, 7.3.
  it('mean Relative_Luminance is within 3 % of Today_Grass_Color and no channel clamps', () => {
    const blades = shippedGrass();
    const today = shippedTodayColors();
    const ratio = mean(blades.map((b) => lum(b.color))) / mean(today.map(lum));
    expect(Math.abs(ratio - 1), `luminance ratio ${ratio}`).toBeLessThanOrEqual(0.03);
    const { gainMin, gainMax, strawMax } = MEADOW_TINT;
    blades.forEach((b, n) => {
      for (const c of b.color) {
        expect(c).toBeGreaterThan(0);
        expect(c).toBeLessThan(1);
      }
      // Unclamped output keeps lum(out) / lum(today) equal to the straw gain exactly.
      const gain = gainMin + (gainMax - gainMin) * (strawBlend(b.x, b.z) / strawMax);
      expect(lum(b.color) / lum(today[n]!)).toBeCloseTo(gain, 9);
    });
  }, HEAVY_TIMEOUT);

  // Requirement 3.2: within BAND_INNER (bandDensity 1) the density follows densityPatch.
  it('blade density binned by densityPatch quintile increases', () => {
    const cells = nearLandCells();
    const sorted = cells.map((c) => c.patch).sort((a, b) => a - b);
    const edges = [1, 2, 3, 4].map((q) => sorted[Math.floor((q * sorted.length) / 5)]!);
    const quintile = (p: number): number => edges.filter((e) => p >= e).length;
    const area = new Float64Array(5);
    for (const c of cells) area[quintile(c.patch)]! += GRID * GRID;
    const land = new Set(cells.map((c) => c.j * 480 + c.i));
    const blades = new Float64Array(5);
    for (const b of shippedGrass()) {
      if (!land.has(cellIndex(b.z) * 480 + cellIndex(b.x))) continue;
      if (corridorDistance(b.x, b.z) > BAND_INNER) continue;
      blades[quintile(densityPatch(b.x, b.z))]! += 1;
    }
    const density = [...blades].map((n, q) => n / area[q]!);
    for (let q = 1; q < 5; q++) expect(density[q]!, `density by quintile ${density}`).toBeGreaterThan(density[q - 1]!);
  }, HEAVY_TIMEOUT);

  // Requirement 2.7: 0.5-unit cells with allowed centers within 8 units of the corridor.
  it('index of dispersion of the binned blades is at least 1.5', () => {
    const counts = new Map<number, number>();
    for (const c of nearLandCells()) if (c.d <= 8) counts.set(c.j * 480 + c.i, 0);
    for (const b of shippedGrass()) {
      const key = cellIndex(b.z) * 480 + cellIndex(b.x);
      const n = counts.get(key);
      if (n !== undefined) counts.set(key, n + 1);
    }
    const xs = [...counts.values()];
    const m = mean(xs);
    const variance = xs.reduce((s, v) => s + (v - m) ** 2, 0) / xs.length;
    expect(variance / m, `index of dispersion ${variance / m}`).toBeGreaterThanOrEqual(1.5);
  }, HEAVY_TIMEOUT);

  // Requirements 4.8, 4.9.
  it('the grass attempt cap is 12 and a rejecting draw throws after 12 x count attempts', () => {
    expect(CAP.grass).toBe(12);
    const count = 7;
    let attempts = 0;
    const reject = (): null => {
      attempts++;
      return null;
    };
    expect(() => placeWithRejection(count, CAP.grass, mulberry32(SEEDS.grass), reject, 'grass')).toThrow(
      'placement: grass attempt cap',
    );
    expect(attempts).toBe(12 * count);
  });
});

describe('spec 08 shipped wildflower statistics', () => {
  // Requirements 9.8, 10.4.
  it('every species share is at least 8 % and within 6 points of the table', () => {
    const flowers = shippedFlowers();
    expect(flowers).toHaveLength(COUNTS.wildflowers.high);
    for (const s of SPECIES_ORDER) {
      const share = flowers.filter((f) => f.species === s).length / flowers.length;
      expect(share, `${s} share ${share}`).toBeGreaterThanOrEqual(0.08);
      expect(Math.abs(share - SPECIES[s].share), `${s} share ${share}`).toBeLessThanOrEqual(0.06);
    }
  }, HEAVY_TIMEOUT);

  // Requirement 10.4.
  it('at least 55 % of flower pairs closer than 2.0 units are the same species', () => {
    const flowers = shippedFlowers();
    let pairs = 0;
    let same = 0;
    for (let a = 0; a < flowers.length; a++) {
      for (let b = a + 1; b < flowers.length; b++) {
        const fa = flowers[a]!;
        const fb = flowers[b]!;
        if (Math.hypot(fa.x - fb.x, fa.z - fb.z) >= 2.0) continue;
        pairs++;
        if (fa.species === fb.species) same++;
      }
    }
    expect(pairs).toBeGreaterThan(0);
    expect(same / pairs, `same-species share ${same / pairs}`).toBeGreaterThanOrEqual(0.55);
  }, HEAVY_TIMEOUT);
});
