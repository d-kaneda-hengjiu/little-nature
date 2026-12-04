import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
  COUNTS,
  SHRUB,
  canopyQuotas,
  cardCluster,
  placeCanopyCards,
  placeGrass,
  placePebbles,
  placeRocks,
  placeShrubs,
  placeTreeline,
  placeTrees,
  placeWildflowers,
  srgbHexToLinear,
  type Instance,
  type ShrubSpec,
  type TreeSpec,
} from '../../src/math/floraPlacement';
import { SPECIES } from '../../src/math/meadowField';

const SEED = fc.integer({ min: 0, max: 2 ** 32 - 1 });
const RUNS = { numRuns: 100 };
// Grass (25,000) and canopy (23,600) generation costs tens of milliseconds per call, and the
// determinism check generates each set three times, so these tests get a generous timeout.
const HEAVY_TIMEOUT = 180_000;
const EPS = 1e-12;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const inRange = (v: number, lo: number, hi: number): boolean => v >= lo - EPS && v <= hi + EPS;

function instanceFinite(it: Instance): boolean {
  return (
    [it.x, it.y, it.z, it.yaw, it.pitch, it.roll, it.sx, it.sy, it.sz].every(Number.isFinite) &&
    it.color.length === 3 &&
    it.color.every(Number.isFinite)
  );
}

const colorIn01 = (it: Instance): boolean => it.color.every((c) => c >= 0 && c <= 1);

/** Yaw-only rotation and equal x and z scale (grass, wildflowers). */
const yawOnly = (it: Instance): boolean => it.pitch === 0 && it.roll === 0 && it.sx === it.sz;

function segmentFinite(s: TreeSpec['trunk'][number]): boolean {
  return [...s.a, ...s.b, s.r0, s.r1].every(Number.isFinite);
}

function treeFinite(t: TreeSpec): boolean {
  return (
    [t.x, t.y, t.z, t.height, t.baseRadius, t.flareRadius].every(Number.isFinite) &&
    [...t.trunk, ...t.roots, ...t.branches].every(segmentFinite) &&
    t.clusters.every((c) => [c.x, c.y, c.z, c.r].every(Number.isFinite))
  );
}

function shrubFinite(s: ShrubSpec): boolean {
  const c = s.cluster;
  return [s.x, s.y, s.z, s.r, s.top, c.x, c.y, c.z, c.r].every(Number.isFinite);
}

/** Scene inputs shared by shrubs, wildflowers and the canopy for one seed. */
function sceneFor(seed: number) {
  const trees = placeTrees(seed);
  const rocks = placeRocks(trees, seed);
  const shrubs = placeShrubs(trees, rocks, seed);
  return { trees, rocks, shrubs };
}

type RGB = readonly [number, number, number] | readonly number[];

const luminance = (c: RGB): number => 0.2126 * c[0]! + 0.7152 * c[1]! + 0.0722 * c[2]!;

function saturation(c: RGB): number {
  const mx = Math.max(c[0]!, c[1]!, c[2]!);
  const mn = Math.min(c[0]!, c[1]!, c[2]!);
  return mx > 0 ? (mx - mn) / mx : 0;
}

/** Spec 08 Requirement 9.3: palette colours keep luminance >= 0.45 and saturation <= 0.75. */
const paletteRuleOk = (p: RGB): boolean => luminance(p) >= 0.45 - EPS && saturation(p) <= 0.75 + EPS;

/**
 * Spec 08 Requirement 9.2: the colour equals one species palette entry times a single brightness
 * factor in [0.92, 1.0], and that entry satisfies the palette rule of Requirement 9.3.
 */
function fromPalette(color: RGB, palette: readonly RGB[]): boolean {
  return palette.some((p) => {
    if (!paletteRuleOk(p)) return false;
    const b = color[0]! / p[0]!;
    if (!inRange(b, 0.92, 1.0)) return false;
    for (let ch = 0; ch < 3; ch++) if (Math.abs(color[ch]! - b * p[ch]!) > 1e-9) return false;
    return true;
  });
}

const SHRUB_LO = srgbHexToLinear(0x34503a);
const SHRUB_HI = srgbHexToLinear(0x5a7550);

// ---------------------------------------------------------------------------
// Property 3
// ---------------------------------------------------------------------------

describe('flora placement: determinism, counts and Low prefixes', () => {
  it('COUNTS match the design', () => {
    expect(COUNTS.trees).toBe(18);
    expect(COUNTS.shrubs).toBe(24);
    expect(COUNTS.treeCards).toBe(20000);
    expect(COUNTS.shrubCards).toBe(3600);
    expect(COUNTS.canopy).toEqual({ high: 23600, low: 8260 });
    expect(COUNTS.treeline).toBe(90);
    expect(COUNTS.grass).toEqual({ high: 25000, low: 8000 });
    expect(COUNTS.wildflowers).toEqual({ high: 800, low: 300 });
    expect(COUNTS.pebbles).toBe(160);
    expect(COUNTS.rocks).toBe(90);
  });

  /**
   * Feature: 02-procedural-flora-fauna, Property 3: Determinism, counts and Low prefixes
   * Light generators: trees, rocks, pebbles, treeline, wildflowers and shrubs are deterministic,
   * return their High counts, wildflowers with count 300 are the first 300 of the High set, and
   * placeShrubs with n in [0, 24] returns the first n shrubs.
   * **Validates: Requirements 2.1, 2.2, 2.3, 14.1, 14.2**
   */
  it('Property 3: Determinism, counts and Low prefixes (trees, rocks, pebbles, treeline, wildflowers, shrubs)', () => {
    fc.assert(
      fc.property(SEED, fc.integer({ min: 0, max: 24 }), (seed, n) => {
        const trees = placeTrees(seed);
        expect(placeTrees(seed)).toEqual(trees);
        expect(trees).toHaveLength(18);

        const rocks = placeRocks(trees, seed);
        expect(placeRocks(trees, seed)).toEqual(rocks);
        expect(rocks).toHaveLength(90);

        const pebbles = placePebbles(seed);
        expect(placePebbles(seed)).toEqual(pebbles);
        expect(pebbles).toHaveLength(160);

        const treeline = placeTreeline(seed);
        expect(placeTreeline(seed)).toEqual(treeline);
        expect(treeline).toHaveLength(90);

        const flowers = placeWildflowers(trees, seed);
        expect(placeWildflowers(trees, seed)).toEqual(flowers);
        expect(flowers).toHaveLength(800);
        expect(placeWildflowers(trees, seed, COUNTS.wildflowers.low)).toEqual(flowers.slice(0, 300));

        const shrubs = placeShrubs(trees, rocks, seed);
        expect(placeShrubs(trees, rocks, seed)).toEqual(shrubs);
        expect(shrubs).toHaveLength(24);
        expect(placeShrubs(trees, rocks, seed, n)).toEqual(shrubs.slice(0, n));
      }),
      RUNS,
    );
  });

  // Grass determinism, count and Low prefix moved to spec 05 Property 2
  // (tests/pbt/floraBand.pbt.test.ts), which shares one generated set per run across all checks.

  /**
   * Feature: 02-procedural-flora-fauna, Property 3: Determinism, counts and Low prefixes
   * Canopy (with shrubs): deterministic, 23,600 cards, and the Low call with 8,260 is the prefix.
   * **Validates: Requirements 2.1, 2.2, 2.3, 14.1**
   */
  it(
    'Property 3: Determinism, counts and Low prefixes (canopy cards with shrubs)',
    () => {
      fc.assert(
        fc.property(SEED, (seed) => {
          const { trees, shrubs } = sceneFor(seed);
          const high = placeCanopyCards(trees, shrubs, seed);
          expect(high).toHaveLength(23600);
          expect(placeCanopyCards(trees, shrubs, seed)).toEqual(high);
          expect(placeCanopyCards(trees, shrubs, seed, COUNTS.canopy.low)).toEqual(high.slice(0, 8260));
        }),
        RUNS,
      );
    },
    HEAVY_TIMEOUT,
  );
});

// ---------------------------------------------------------------------------
// Property 5
// ---------------------------------------------------------------------------

describe('flora placement: instance data is finite, in range and shader-compatible', () => {
  /**
   * Feature: 02-procedural-flora-fauna, Property 5: Instance data is finite, in range and shader-compatible
   * Trees, shrubs, rocks, pebbles, treeline and wildflowers: finite fields, colors in [0, 1],
   * documented scale ranges, shrub radius in [0.6, 1.0], wildflowers yaw-only with sx = sz.
   * Note: the wildflower ranges now follow spec 08 Requirement 9 (08-meadow-variety): sy in the
   * species stem range, sx in the species head range, and the colour is a species palette entry
   * times a brightness in [0.92, 1.0], where every palette entry has Relative_Luminance >= 0.45
   * and saturation <= 0.75 in linear RGB. They replace the spec 02 sy in [0.35, 0.6],
   * sx in [0.8, 1.2] and channels in [0.5, 1] checks.
   * **Validates: Requirements 2.5, 2.6, 2.7, 14.1**
   */
  it('Property 5: Instance data is finite, in range and shader-compatible (light generators)', () => {
    fc.assert(
      fc.property(SEED, (seed) => {
        const { trees, rocks, shrubs } = sceneFor(seed);

        for (const t of trees) if (!treeFinite(t)) return false;

        for (const s of shrubs) {
          if (!shrubFinite(s)) return false;
          if (!inRange(s.r, 0.6, 1.0)) return false;
          if (s.cluster.r !== s.r) return false;
        }

        for (const r of rocks) {
          if (!instanceFinite(r) || !colorIn01(r)) return false;
          if (!inRange(r.sx, 0.25, 0.75) || !inRange(r.sz, 0.25, 0.75)) return false;
          const m = Math.max(r.sx, r.sz);
          if (!inRange(r.sy, 0.45 * m, 0.75 * m)) return false;
          if (!inRange(r.pitch, -0.2, 0.2) || !inRange(r.roll, -0.2, 0.2)) return false;
        }

        for (const p of placePebbles(seed)) {
          if (!instanceFinite(p) || !colorIn01(p)) return false;
          if (!inRange(p.sx, 0.06, 0.18) || !inRange(p.sz, 0.06, 0.18)) return false;
          if (!inRange(p.sy, 0, 0.1)) return false;
        }

        for (const t of placeTreeline(seed)) {
          if (!instanceFinite(t) || !colorIn01(t)) return false;
          if (t.sx !== t.sz || !inRange(t.sx, 6.0, 9.0) || !inRange(t.sy, 6.0, 10.0)) return false;
        }

        for (const f of placeWildflowers(trees, seed)) {
          if (!instanceFinite(f) || !yawOnly(f) || !colorIn01(f)) return false;
          const S = SPECIES[f.species];
          if (!inRange(f.sy, S.stem[0], S.stem[1]) || !inRange(f.sx, S.head[0], S.head[1])) return false;
          if (!fromPalette(f.color, S.palette)) return false;
        }
        return true;
      }),
      RUNS,
    );
  });

  /**
   * Feature: 02-procedural-flora-fauna, Property 5: Instance data is finite, in range and shader-compatible
   * Grass: finite fields, colors in [0, 1], yaw-only rotation with sx = sz, width in [0.8, 1.3]
   * and height in [0.7, 1.3].
   * **Validates: Requirements 2.5, 2.6, 2.7**
   */
  it(
    'Property 5: Instance data is finite, in range and shader-compatible (grass)',
    () => {
      fc.assert(
        fc.property(SEED, (seed) => {
          for (const g of placeGrass(seed)) {
            if (!instanceFinite(g) || !colorIn01(g) || !yawOnly(g)) return false;
            if (!inRange(g.sx, 0.8, 1.3) || !inRange(g.sy, 0.7, 1.3)) return false;
          }
          return true;
        }),
        RUNS,
      );
    },
    HEAVY_TIMEOUT,
  );

  /**
   * Feature: 02-procedural-flora-fauna, Property 5: Instance data is finite, in range and shader-compatible
   * Canopy cards: finite fields, colors in [0, 1], sx = sy = sz; Tree_Card scale in [0.75, 1.25];
   * Shrub_Card scale in [0.35, 0.55] and channels in [0.85 * lin(0x34503a), 1.05 * lin(0x5a7550)].
   * **Validates: Requirements 2.5, 2.6, 2.7, 14.9**
   */
  it(
    'Property 5: Instance data is finite, in range and shader-compatible (canopy cards)',
    () => {
      fc.assert(
        fc.property(SEED, (seed) => {
          const { trees, shrubs } = sceneFor(seed);
          const quotas = canopyQuotas(trees, shrubs);
          const cards = placeCanopyCards(trees, shrubs, seed);
          const idx = cardCluster(cards);
          let shrubCards = 0;
          for (let i = 0; i < cards.length; i++) {
            const c = cards[i]!;
            if (!instanceFinite(c) || !colorIn01(c)) return false;
            if (c.sx !== c.sy || c.sy !== c.sz) return false;
            if (quotas[idx[i]!]!.kind === 'tree') {
              if (!inRange(c.sx, 0.75, 1.25)) return false;
            } else {
              shrubCards++;
              if (!inRange(c.sx, SHRUB.cardScaleMin, SHRUB.cardScaleMax)) return false;
              for (let ch = 0; ch < 3; ch++) {
                if (!inRange(c.color[ch]!, 0.85 * SHRUB_LO[ch]!, 1.05 * SHRUB_HI[ch]!)) return false;
              }
            }
          }
          return shrubCards === COUNTS.shrubCards;
        }),
        RUNS,
      );
    },
    HEAVY_TIMEOUT,
  );
});
