import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
  BAND_OUTER,
  CLEARANCE,
  COUNTS,
  bandDensity,
  placeGrass,
  type GrassBlade,
} from '../../src/math/floraPlacement';
import { ARCHETYPES, densityPatch } from '../../src/math/meadowField';
import { corridorDistance } from '../../src/math/cameraCorridor';
import { isVegetationAllowed, terrainH } from '../../src/math/terrainHeight';

const SEED = fc.integer({ min: 0, max: 2 ** 32 - 1 });
const EPS = 1e-9;
const SINK = 0.04;
// Both properties share one fast-check seed per file run, so they draw the same grass seeds and
// Property 7 reuses the set generated for Property 3. Failures still print the seed to replay.
const FC_SEED = (Math.random() * 2 ** 31) | 0;
const RUNS = { numRuns: 100, seed: FC_SEED };
// Spec 05 heavy timeout: each seed places 25,000 blades (twice for determinism) plus the 8,000
// Low set, about 0.15 s alone and several times that under full-suite load.
const HEAVY_TIMEOUT = 240_000;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const smooth = (a: number, b: number, t: number): number => {
  const u = Math.min(Math.max((t - a) / (b - a), 0), 1);
  return u * u * (3 - 2 * u);
};

const inRange = (v: number, r: readonly [number, number]): boolean =>
  Number.isFinite(v) && v >= r[0] - EPS && v <= r[1] + EPS;

// Requirement 2.7 binning: world-aligned 0.5 x 0.5 cells whose center lies within 8 units of the
// corridor on land allowed with clearance 2.4 (cells with zero blades count too).
const DISP_CELL = 0.5;
const DISP_MAX_D = 8;
const DISP_MIN_INDEX = 1.5;
const GRID_MIN = -120;
const GRID_N = Math.round(240 / DISP_CELL);

interface DispersionCells {
  /** Per grid cell: index into the counted-cell list, or -1 when the cell is not counted. */
  readonly slot: Int32Array;
  readonly count: number;
}

let cellsMemo: DispersionCells | null = null;
function dispersionCells(): DispersionCells {
  if (cellsMemo) return cellsMemo;
  const slot = new Int32Array(GRID_N * GRID_N).fill(-1);
  let count = 0;
  for (let j = 0; j < GRID_N; j++) {
    const z = GRID_MIN + (j + 0.5) * DISP_CELL;
    for (let i = 0; i < GRID_N; i++) {
      const x = GRID_MIN + (i + 0.5) * DISP_CELL;
      if (corridorDistance(x, z) > DISP_MAX_D) continue;
      if (!isVegetationAllowed(x, z, CLEARANCE.grass)) continue;
      slot[j * GRID_N + i] = count++;
    }
  }
  cellsMemo = { slot, count };
  return cellsMemo;
}

/** Index of dispersion (variance over mean) of the blade counts in the counted cells. */
function dispersionIndex(blades: readonly GrassBlade[]): number {
  const { slot, count } = dispersionCells();
  const bins = new Float64Array(count);
  for (const g of blades) {
    const i = Math.floor((g.x - GRID_MIN) / DISP_CELL);
    const j = Math.floor((g.z - GRID_MIN) / DISP_CELL);
    if (i < 0 || j < 0 || i >= GRID_N || j >= GRID_N) continue;
    const s = slot[j * GRID_N + i]!;
    if (s >= 0) bins[s]! += 1;
  }
  let sum = 0;
  for (const b of bins) sum += b;
  const mean = sum / count;
  let ss = 0;
  for (const b of bins) ss += (b - mean) * (b - mean);
  return ss / count / mean;
}

// One grass set per seed: the most recent High set is kept (shared by the checks of one run and by
// shrinking replays), and its dispersion index is cached for Property 7. Keeping every 25,000-blade
// set would hold several hundred MB.
let lastSet: { seed: number; high: readonly GrassBlade[] } | null = null;
const dispersionBySeed = new Map<number, number>();

function grassSet(seed: number): readonly GrassBlade[] {
  if (lastSet?.seed === seed) return lastSet.high;
  const high = placeGrass(seed);
  lastSet = { seed, high };
  dispersionBySeed.set(seed, dispersionIndex(high));
  return high;
}

function dispersionFor(seed: number): number {
  const cached = dispersionBySeed.get(seed);
  if (cached !== undefined) return cached;
  grassSet(seed);
  return dispersionBySeed.get(seed)!;
}

/** First violated invariant of one blade (Property 3), or null. */
function bladeViolation(g: GrassBlade): string | null {
  if (!isVegetationAllowed(g.x, g.z, CLEARANCE.grass)) return 'land';
  const d = corridorDistance(g.x, g.z);
  if (!(d < BAND_OUTER)) return 'band';
  if (!(bandDensity(g.x, g.z) * densityPatch(g.x, g.z) > 0)) return 'acceptance';
  if (!(Math.abs(g.y - (terrainH(g.x, g.z) - SINK)) <= EPS)) return 'sink';
  if (g.pitch !== 0 || g.roll !== 0 || !Number.isFinite(g.yaw)) return 'rotation';
  if (g.sx !== g.sz || !inRange(g.sx, [0.8, 1.3])) return 'sx';
  if (!inRange(g.sy, [0.7, 1.3])) return 'sy';
  if (g.color.length !== 3 || !g.color.every((c) => inRange(c, [0, 1]))) return 'color';

  const s = g.shape;
  const a = ARCHETYPES[s.archetype];
  if (!a) return 'archetype';
  if (!inRange(s.widthK, a.widthK)) return 'widthK';
  if (!inRange(s.bend, a.bend)) return 'bend';
  if (!inRange(s.lean, a.lean)) return 'lean';
  if (!(2 * s.lean + s.bend <= 2.2 + EPS)) return 'lean+bend';
  // Requirement 5.12: Tip_Angle lean + bend stays at or below 1.40 rad.
  if (!(s.lean + s.bend <= 1.4 + EPS)) return 'tipAngle';
  if (!inRange(s.tipDry, [0, 1])) return 'tipDry';
  // Requirement 5.6: sy is the archetype draw shortened toward 0.7 near the path.
  const f = 0.6 + 0.4 * smooth(2, 10, d);
  if (!inRange(g.sy, [0.7 + (a.sy[0] - 0.7) * f, 0.7 + (a.sy[1] - 0.7) * f])) return 'sy shortening';
  return null;
}

// ---------------------------------------------------------------------------
// Properties
// ---------------------------------------------------------------------------

describe('grass variety placement', () => {
  /**
   * Feature: 08-meadow-variety, Property 3: Clumped grass keeps the placement invariants
   * For any seed, placeGrass returns exactly 25,000 blades, deeply equal on two calls, with the Low
   * call (8,000) an exact prefix; every blade lies on land allowed with clearance 2.4, within 22
   * units of the corridor, sunk by exactly 0.04, yaw-only with sx = sz in [0.8, 1.3] and sy in
   * [0.7, 1.3], with a finite colour in [0, 1]; bandDensity * densityPatch > 0 at every blade
   * position; and every blade's shape lies in the ranges of its archetype with
   * sy <= 0.7 + (syMax - 0.7)(0.6 + 0.4 smoothstep(2, 10, d)).
   * **Validates: Requirements 2.5, 3.2, 4.1, 4.2, 4.3, 4.4, 4.5, 5.6**
   */
  it(
    'Property 3: Clumped grass keeps the placement invariants',
    () => {
      fc.assert(
        fc.property(SEED, (seed) => {
          const high = grassSet(seed);
          expect(high).toHaveLength(COUNTS.grass.high);
          expect(placeGrass(seed)).toEqual(high);
          expect(placeGrass(seed, COUNTS.grass.low)).toEqual(high.slice(0, COUNTS.grass.low));
          for (let i = 0; i < high.length; i++) {
            const v = bladeViolation(high[i]!);
            if (v !== null) throw new Error(`seed ${seed}: blade ${i} violates ${v}: ${JSON.stringify(high[i])}`);
          }
          return true;
        }),
        RUNS,
      );
    },
    HEAVY_TIMEOUT,
  );

  /**
   * Feature: 08-meadow-variety, Property 7: Tussocks make the grass measurably clumped
   * For any seed, binning the blades within 8 units of the corridor into 0.5 x 0.5 cells (only
   * cells whose center is on land allowed with clearance 2.4) gives an index of dispersion of at
   * least 1.5.
   * **Validates: Requirements 2.7**
   */
  it(
    'Property 7: Tussocks make the grass measurably clumped',
    () => {
      fc.assert(
        fc.property(SEED, (seed) => {
          const index = dispersionFor(seed);
          if (!(index >= DISP_MIN_INDEX)) throw new Error(`seed ${seed}: index of dispersion ${index}`);
          return true;
        }),
        RUNS,
      );
    },
    HEAVY_TIMEOUT,
  );

  it('shipped seed: dispersion cells cover the near-path meadow and the index matches the measurement', () => {
    expect(dispersionCells().count).toBeGreaterThan(1000);
    // Task 3.1 measured 1.87 on the shipped seed.
    expect(dispersionIndex(placeGrass())).toBeGreaterThanOrEqual(DISP_MIN_INDEX);
  }, HEAVY_TIMEOUT);
});
