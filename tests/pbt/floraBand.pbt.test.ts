import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
  BAND_INNER,
  BAND_OUTER,
  BAND_X_HALF,
  BAND_Z_MAX,
  BAND_Z_MIN,
  CLEARANCE,
  COUNTS,
  MAX_SINK,
  bandDensity,
  placeGrass,
  placeTrees,
  placeWildflowers,
  type Instance,
  type TreeSpec,
} from '../../src/math/floraPlacement';
import { CORRIDOR_POINTS, corridorDistance } from '../../src/math/cameraCorridor';
import { isVegetationAllowed, terrainH } from '../../src/math/terrainHeight';

const SEED = fc.integer({ min: 0, max: 2 ** 32 - 1 });
const RUNS = { numRuns: 100 };
const EPS = 1e-9;
/** Max slope of 1 - smoothstep(BAND_INNER, BAND_OUTER, d) in d (smoothstep peaks at 1.5 / width). */
const MAX_SLOPE = 1.5 / (BAND_OUTER - BAND_INNER);
/** Requirement 3.6 near-path areal density floor (blades per square unit within BAND_INNER). */
const NEAR_PATH_MIN_DENSITY = 2.6;
// Each grass run generates 25,000 blades twice (determinism) plus the 8,000-blade Low set and
// scans every blade against the corridor: ~0.1-0.2 s alone, several times that under full-suite
// load. Each seed is generated once and shared by every assertion, with a generous timeout.
const HEAVY_TIMEOUT = 240_000;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Yaw-only rotation and equal x and z scale. */
const yawOnly = (it: Instance): boolean => it.pitch === 0 && it.roll === 0 && it.sx === it.sz;

/** y equals terrainH - sink within EPS and lies in [terrainH - maxSink, terrainH]. */
function groundedBy(it: Instance, sink: number, maxSink: number): boolean {
  const h = terrainH(it.x, it.z);
  return Math.abs(it.y - (h - sink)) <= EPS && it.y >= h - maxSink - EPS && it.y <= h + EPS;
}

const clearOfTrunks = (x: number, z: number, trees: readonly TreeSpec[], gap: number): boolean =>
  trees.every((t) => Math.hypot(x - t.x, z - t.z) >= gap - EPS);

// Land area by corridor distance, measured on a 0.5-unit grid over the band candidate region.
const GRID = 0.5;
const BIN = 2; // distance-bin width for the distribution checks
const BIN_COUNT = Math.ceil(BAND_OUTER / BIN) + 1;

interface LandBins {
  /** Grass-land area (grass clearance) per distance bin. */
  readonly area: Float64Array;
  /** Sum over grass-land cells of bandDensity * cellArea per bin (expected relative acceptance). */
  readonly weighted: Float64Array;
  /** Grass-land area within BAND_INNER of the corridor. */
  readonly nearArea: number;
}

let landBinsMemo: LandBins | null = null;
function landBins(): LandBins {
  if (landBinsMemo) return landBinsMemo;
  const area = new Float64Array(BIN_COUNT);
  const weighted = new Float64Array(BIN_COUNT);
  let nearArea = 0;
  const cell = GRID * GRID;
  for (let z = -120 + GRID / 2; z < 120; z += GRID) {
    if (z < BAND_Z_MIN || z > BAND_Z_MAX) continue;
    for (let x = -120 + GRID / 2; x < 120; x += GRID) {
      if (!isVegetationAllowed(x, z, CLEARANCE.grass)) continue;
      const d = corridorDistance(x, z);
      if (d >= BAND_OUTER + BIN) continue;
      const b = Math.min(BIN_COUNT - 1, Math.floor(d / BIN));
      area[b]! += cell;
      weighted[b]! += cell * bandDensity(x, z);
      if (d <= BAND_INNER) nearArea += cell;
    }
  }
  landBinsMemo = { area, weighted, nearArea };
  return landBinsMemo;
}

/** A point near the corridor: a control point plus an offset up to 30 units (covers the falloff). */
const nearCorridorPoint = fc
  .tuple(
    fc.integer({ min: 0, max: CORRIDOR_POINTS.length - 1 }),
    fc.double({ min: -30, max: 30, noNaN: true }),
    fc.double({ min: -30, max: 30, noNaN: true }),
  )
  .map(([i, dx, dz]) => [CORRIDOR_POINTS[i]!.x + dx, CORRIDOR_POINTS[i]!.z + dz] as const);

const anyPoint = fc.oneof(
  nearCorridorPoint,
  fc.tuple(fc.double({ min: -1e4, max: 1e4, noNaN: true }), fc.double({ min: -1e4, max: 1e4, noNaN: true })),
);

// ---------------------------------------------------------------------------
// Property 1
// ---------------------------------------------------------------------------

describe('vegetation band density', () => {
  it('band constants match the design', () => {
    expect(BAND_INNER).toBe(10);
    expect(BAND_OUTER).toBe(22);
    expect(BAND_Z_MIN).toBe(-118);
    expect(BAND_Z_MAX).toBe(118);
    expect(BAND_X_HALF).toBe(70);
  });

  /**
   * Feature: 05-loop-coverage-and-manual-camera, Property 1: Band density is bounded, smooth and zero beyond the width
   * For any finite (x, z), bandDensity is in [0, 1], equals 1 at corridorDistance <= BAND_INNER and
   * 0 at corridorDistance >= BAND_OUTER, is non-increasing in corridorDistance and changes by at most
   * 1.5 / (BAND_OUTER - BAND_INNER) per unit of corridorDistance.
   * **Validates: Requirements 3.1, 3.2, 3.3**
   */
  it('Property 1: Band density is bounded, smooth and zero beyond the width', () => {
    fc.assert(
      fc.property(anyPoint, anyPoint, ([x1, z1], [x2, z2]) => {
        const d1 = corridorDistance(x1, z1);
        const d2 = corridorDistance(x2, z2);
        const b1 = bandDensity(x1, z1);
        const b2 = bandDensity(x2, z2);
        for (const [d, b] of [
          [d1, b1],
          [d2, b2],
        ] as const) {
          if (!(b >= 0 && b <= 1)) return false;
          if (d <= BAND_INNER && b !== 1) return false;
          if (d >= BAND_OUTER && b !== 0) return false;
        }
        // Non-increasing in corridorDistance.
        if (d1 <= d2 && b1 < b2 - EPS) return false;
        if (d2 <= d1 && b2 < b1 - EPS) return false;
        // Slope bound in corridorDistance (corridorDistance is itself 1-Lipschitz in xz).
        if (Math.abs(b1 - b2) > MAX_SLOPE * Math.abs(d1 - d2) + EPS) return false;
        if (Math.abs(b1 - b2) > MAX_SLOPE * Math.hypot(x1 - x2, z1 - z2) + EPS) return false;
        return true;
      }),
      { numRuns: 500 },
    );
  });
});

// ---------------------------------------------------------------------------
// Property 2
// ---------------------------------------------------------------------------

describe('vegetation band placement', () => {
  /**
   * Feature: 05-loop-coverage-and-manual-camera, Property 2: Grass and wildflowers fill the band deterministically
   * Grass: for any seed, exactly 25,000 blades, deeply equal on two calls, Low (8,000) an exact
   * prefix; every blade on allowed land (clearance 2.4), inside BAND_OUTER of the corridor,
   * sunk by exactly 0.04 (within Max_Sink), yaw-only with sx = sz; near-path (within BAND_INNER)
   * areal density at least 2.6 blades per square unit.
   * **Validates: Requirements 3.4, 3.5, 3.6, 3.7, 3.8**
   */
  it(
    'Property 2: Grass and wildflowers fill the band deterministically (grass)',
    () => {
      const { nearArea } = landBins();
      fc.assert(
        fc.property(SEED, (seed) => {
          const high = placeGrass(seed);
          expect(high).toHaveLength(COUNTS.grass.high);
          expect(placeGrass(seed)).toEqual(high);
          expect(placeGrass(seed, COUNTS.grass.low)).toEqual(high.slice(0, COUNTS.grass.low));
          let near = 0;
          for (const g of high) {
            if (!isVegetationAllowed(g.x, g.z, CLEARANCE.grass)) return false;
            const d = corridorDistance(g.x, g.z);
            if (!(d < BAND_OUTER)) return false;
            if (d <= BAND_INNER) near++;
            if (!groundedBy(g, 0.04, MAX_SINK.grass) || !yawOnly(g)) return false;
          }
          return near / nearArea >= NEAR_PATH_MIN_DENSITY;
        }),
        RUNS,
      );
    },
    HEAVY_TIMEOUT,
  );

  /**
   * Feature: 05-loop-coverage-and-manual-camera, Property 2: Grass and wildflowers fill the band deterministically
   * Wildflowers: for any tree seed and flower seed, exactly 800 flowers, deeply equal on two calls,
   * Low (300) an exact prefix; every flower on allowed land (clearance 2.8), inside BAND_OUTER of
   * the corridor, at least 2.0 from every trunk base, sunk by exactly 0.03 (within Max_Sink),
   * yaw-only with sx = sz.
   * **Validates: Requirements 3.4, 3.5, 3.7, 3.8**
   */
  it(
    'Property 2: Grass and wildflowers fill the band deterministically (wildflowers)',
    () => {
      fc.assert(
        fc.property(SEED, SEED, (treeSeed, seed) => {
          const trees = placeTrees(treeSeed);
          const high = placeWildflowers(trees, seed);
          expect(high).toHaveLength(COUNTS.wildflowers.high);
          expect(placeWildflowers(trees, seed)).toEqual(high);
          expect(placeWildflowers(trees, seed, COUNTS.wildflowers.low)).toEqual(
            high.slice(0, COUNTS.wildflowers.low),
          );
          for (const f of high) {
            if (!isVegetationAllowed(f.x, f.z, CLEARANCE.wildflower)) return false;
            if (!(corridorDistance(f.x, f.z) < BAND_OUTER)) return false;
            if (!clearOfTrunks(f.x, f.z, trees, 2.0)) return false;
            if (!groundedBy(f, 0.03, MAX_SINK.wildflower) || !yawOnly(f)) return false;
          }
          return true;
        }),
        RUNS,
      );
    },
    HEAVY_TIMEOUT,
  );

  /**
   * Distribution sanity for the shipped seed (Requirements 3.3, 3.4, 3.6): the binned grass density
   * by corridor distance follows the band weight (acceptance probability = bandDensity), so it is
   * flat inside BAND_INNER, non-increasing outward within sampling noise, and has no hard edge.
   */
  it(
    'shipped grass density follows the band weight with no hard edge',
    () => {
      const { area, weighted, nearArea } = landBins();
      const counts = new Float64Array(BIN_COUNT);
      let near = 0;
      for (const g of placeGrass()) {
        const d = corridorDistance(g.x, g.z);
        counts[Math.min(BIN_COUNT - 1, Math.floor(d / BIN))]! += 1;
        if (d <= BAND_INNER) near++;
      }
      expect(near / nearArea).toBeGreaterThanOrEqual(2.61);

      // Expected blades per unit of band weight: total blades / total weighted land area.
      const totalWeighted = weighted.reduce((a, b) => a + b, 0);
      const perWeight = COUNTS.grass.high / totalWeighted;
      const density: number[] = [];
      for (let b = 0; b < BIN_COUNT; b++) {
        density.push(area[b]! > 0 ? counts[b]! / area[b]! : 0);
        const expected = perWeight * weighted[b]!;
        // Bins with enough expected blades match the band weight within 15 % (sampling noise
        // is a few percent at these counts).
        if (expected >= 200) expect(Math.abs(counts[b]! - expected) / expected).toBeLessThan(0.15);
      }
      // Non-increasing outward within noise; no blades at or beyond BAND_OUTER.
      for (let b = 1; b < BIN_COUNT; b++) expect(density[b]!).toBeLessThanOrEqual(density[b - 1]! * 1.1 + 0.05);
      expect(counts[BIN_COUNT - 1]).toBe(0);
      // No hard edge: adjacent bins never drop from dense to almost empty in one step.
      for (let b = 1; b < BIN_COUNT - 1; b++) {
        if (density[b - 1]! > 0.5 * density[0]!) expect(density[b]!).toBeGreaterThan(0.1 * density[b - 1]!);
      }
    },
    HEAVY_TIMEOUT,
  );
});
