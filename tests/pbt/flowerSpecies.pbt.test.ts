import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
  CLEARANCE,
  COUNTS,
  bandDensity,
  placeTrees,
  placeWildflowers,
  wildflowerPatch,
  type TreeSpec,
  type Wildflower,
} from '../../src/math/floraPlacement';
import {
  DRIFT,
  SPECIES,
  SPECIES_ORDER,
  driftSpecies,
  flowerSpeciesFor,
  speciesByShare,
  valueNoise2,
  type FlowerSpecies,
} from '../../src/math/meadowField';
import { corridorDistance } from '../../src/math/cameraCorridor';
import { isVegetationAllowed, terrainH } from '../../src/math/terrainHeight';

const SEED = fc.integer({ min: 0, max: 2 ** 32 - 1 });
const UNIFORM = fc.double({ min: 0, max: 1, maxExcluded: true, noNaN: true });
const COORD = fc.oneof(
  { weight: 20, arbitrary: fc.double({ min: -1e4, max: 1e4, noNaN: true }) },
  { weight: 1, arbitrary: fc.constantFrom(Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY) },
);
const RUNS = { numRuns: 100 };
const EPS = 1e-9;
// Each placement run builds the tree set and 800 flowers (twice for determinism, plus Low) and
// scans pairs; generous timeout as in the spec 05 heavy placement properties.
const HEAVY_TIMEOUT = 240_000;

/** Mirror of the private drift seed in meadowField.ts (SEED.drift, plus the species index). */
const DRIFT_SEED = 0xd71f4a69;

// ---------------------------------------------------------------------------
// Memoized placement per (tree seed, flower seed)
// ---------------------------------------------------------------------------

interface Placed {
  readonly trees: readonly TreeSpec[];
  readonly flowers: readonly Wildflower[];
}
const cache = new Map<string, Placed>();
function placed(treeSeed: number, seed: number): Placed {
  const key = `${treeSeed}:${seed}`;
  let p = cache.get(key);
  if (!p) {
    const trees = placeTrees(treeSeed);
    p = { trees, flowers: placeWildflowers(trees, seed) };
    cache.set(key, p);
  }
  return p;
}

const inRange = (v: number, r: readonly [number, number]): boolean => v >= r[0] - EPS && v <= r[1] + EPS;

/** True iff the colour is some species palette entry times one factor in [0.92, 1.0]. */
function fromPalette(f: Wildflower): boolean {
  return SPECIES[f.species].palette.some((p) => {
    const k = f.color[0] / p[0];
    return k >= 0.92 - EPS && k <= 1 + EPS && f.color.every((c, i) => Math.abs(c - p[i]! * k) <= EPS);
  });
}

/** Share of flower pairs closer than 2.0 units (xz) that have the same species. */
function sameSpeciesShare(flowers: readonly Wildflower[]): { pairs: number; share: number } {
  let pairs = 0;
  let same = 0;
  for (let i = 0; i < flowers.length; i++) {
    const a = flowers[i]!;
    for (let j = i + 1; j < flowers.length; j++) {
      const b = flowers[j]!;
      if (Math.hypot(a.x - b.x, a.z - b.z) < 2.0) {
        pairs++;
        if (a.species === b.species) same++;
      }
    }
  }
  return { pairs, share: pairs > 0 ? same / pairs : 1 };
}

/** Reference Drift_Field: argmax of noise_k(x / 9, z / 9) + w_k, ties to the earlier species. */
function referenceDrift(x: number, z: number): FlowerSpecies {
  const fx = Number.isFinite(x) ? x : 0;
  const fz = Number.isFinite(z) ? z : 0;
  const scores = SPECIES_ORDER.map(
    (s, k) => valueNoise2(fx / DRIFT.wavelength, fz / DRIFT.wavelength, (DRIFT_SEED + k) >>> 0) + DRIFT.offsets[s],
  );
  let best = 0;
  for (let k = 1; k < scores.length; k++) if (scores[k]! > scores[best]!) best = k;
  return SPECIES_ORDER[best]!;
}

// ---------------------------------------------------------------------------
// Property 8
// ---------------------------------------------------------------------------

describe('Feature: 08-meadow-variety, Property 8: Flower species follow the species table and keep the placement invariants', () => {
  // **Validates: Requirements 9.2, 9.4, 9.5, 9.6, 9.7, 10.2, 10.3**
  it(
    'placeWildflowers keeps count, prefix, determinism, placement rules and per-species ranges',
    () => {
      fc.assert(
        fc.property(SEED, SEED, (treeSeed, seed) => {
          const { trees, flowers } = placed(treeSeed, seed);
          expect(flowers).toHaveLength(COUNTS.wildflowers.high);
          expect(placeWildflowers(trees, seed)).toEqual(flowers);
          expect(placeWildflowers(trees, seed, COUNTS.wildflowers.low)).toEqual(
            flowers.slice(0, COUNTS.wildflowers.low),
          );
          for (const f of flowers) {
            const S = SPECIES[f.species];
            expect(S).toBeDefined();
            expect(isVegetationAllowed(f.x, f.z, CLEARANCE.wildflower)).toBe(true);
            expect(corridorDistance(f.x, f.z)).toBeLessThanOrEqual(22);
            for (const t of trees) expect(Math.hypot(f.x - t.x, f.z - t.z)).toBeGreaterThanOrEqual(2.0 - EPS);
            expect(Math.abs(f.y - (terrainH(f.x, f.z) - 0.03))).toBeLessThanOrEqual(EPS);
            expect(f.pitch).toBe(0);
            expect(f.roll).toBe(0);
            expect(f.sx).toBe(f.sz);
            expect(wildflowerPatch(f.x, f.z) * bandDensity(f.x, f.z)).toBeGreaterThan(0);
            expect(f.cell).toBe(S.cell);
            expect(inRange(f.sy, S.stem)).toBe(true);
            expect(inRange(f.sx, S.head)).toBe(true);
            expect(inRange(f.tilt, S.tilt)).toBe(true);
            expect(fromPalette(f)).toBe(true);
          }
        }),
        RUNS,
      );
    },
    HEAVY_TIMEOUT,
  );

  it('flowerSpeciesFor picks the drift species when uMix >= 0.12 and the share pick otherwise', () => {
    fc.assert(
      fc.property(COORD, COORD, UNIFORM, UNIFORM, (x, z, uMix, uPick) => {
        const expected = uMix >= DRIFT.mixShare ? driftSpecies(x, z) : speciesByShare(uPick);
        expect(flowerSpeciesFor(x, z, uMix, uPick)).toBe(expected);
      }),
      { numRuns: 500 },
    );
  });
});

// ---------------------------------------------------------------------------
// Property 9
// ---------------------------------------------------------------------------

describe('Feature: 08-meadow-variety, Property 9: Drifts are coherent', () => {
  // **Validates: Requirements 10.1, 10.4**
  it('driftSpecies equals the reference argmax with ties resolved by list order', () => {
    fc.assert(
      fc.property(COORD, COORD, (x, z) => {
        expect(driftSpecies(x, z)).toBe(referenceDrift(x, z));
      }),
      { numRuns: 1000 },
    );
  });

  it(
    'at least 45 % of flower pairs closer than 2.0 units share a species',
    () => {
      fc.assert(
        fc.property(SEED, SEED, (treeSeed, seed) => {
          const { share } = sameSpeciesShare(placed(treeSeed, seed).flowers);
          expect(share).toBeGreaterThanOrEqual(0.45);
        }),
        RUNS,
      );
    },
    HEAVY_TIMEOUT,
  );
});
