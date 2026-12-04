/**
 * Closed-loop camera corridor for Little Nature.
 * Leg A follows the creek heading -z (the boot view looks down it);
 * leg B returns through the open west meadow.
 * Pure math: no three.js or DOM imports.
 */
import { cxOf, terrainH } from './terrainHeight';

export interface CorridorPoint {
  readonly x: number;
  readonly y: number;
  readonly z: number; // absolute world coordinates
  readonly sheltered: boolean; // true where the path passes under canopy
}

export interface CorridorNearest {
  distance: number;
  y: number;
  u: number; // arc-length fraction in [0, 1)
}

export const CORRIDOR_LIMIT = 100; // |x|, |z| <= 100 for every point
export const CORRIDOR_MIN_HEADROOM = 2.5; // y - terrainH(x, z) along the whole polyline
export const CORRIDOR_MIN_WATER_HEADROOM = 2.0; // y - WATER_Y along the whole polyline
export const CORRIDOR_MAX_DEVIATION = 1.0; // contract for spec 03: spline stays within 1.0 (xz) of the polyline
export const CORRIDOR_BOOT_INDEX = 2;

const creekPt = (z: number, off: number, h: number, sheltered: boolean): CorridorPoint => {
  const x = cxOf(z) + off;
  return Object.freeze({ x, y: terrainH(x, z) + h, z, sheltered });
};

export const CORRIDOR_POINTS: readonly CorridorPoint[] = Object.freeze([
  creekPt(40, 0, 3.2, false),
  creekPt(27, 0, 3.2, false),
  // Boot pose: exactly the spec 01 main.ts formula.
  Object.freeze({ x: cxOf(0), y: terrainH(cxOf(0), 0) + 3.2, z: 14, sheltered: false }),
  creekPt(0, 0.5, 3.0, true),
  creekPt(-14, 0.5, 3.0, true),
  creekPt(-28, 0.0, 3.0, true), // under the hero tree
  creekPt(-42, -0.5, 3.0, true),
  creekPt(-56, 0, 3.2, false),
  creekPt(-70, 0, 3.4, false),
  creekPt(-82, -6, 3.6, false),
  creekPt(-86, -16, 3.8, false),
  creekPt(-80, -26, 4.0, true), // leg B refuge (points 11-13)
  creekPt(-62, -30, 4.0, true),
  creekPt(-40, -32, 4.0, true),
  creekPt(-18, -32, 4.0, false), // open meadow prospect
  creekPt(4, -32, 4.0, true), // leg B refuge (points 15-17)
  creekPt(26, -30, 4.0, true),
  creekPt(46, -26, 3.8, true),
  creekPt(58, -16, 3.6, false),
  creekPt(56, -6, 3.4, false),
]);

const N = CORRIDOR_POINTS.length;
const pt = (i: number): CorridorPoint => CORRIDOR_POINTS[((i % N) + N) % N]!;

/** Maximal run of consecutive sheltered corridor points. Indices are inclusive; a run may wrap (startIndex > endIndex). */
export interface ShelteredRun {
  readonly startIndex: number;
  readonly endIndex: number;
}

function computeShelteredRuns(): readonly ShelteredRun[] {
  const runs: ShelteredRun[] = [];
  // Every point sheltered: one run covering the loop, starting at index 0.
  if (CORRIDOR_POINTS.every((p) => p.sheltered)) {
    return Object.freeze([Object.freeze({ startIndex: 0, endIndex: N - 1 })]);
  }
  for (let i = 0; i < N; i++) {
    // A run starts at a sheltered point whose predecessor (mod N) is not sheltered.
    if (!pt(i).sheltered || pt(i - 1).sheltered) continue;
    let j = i;
    while (pt(j + 1).sheltered) j++;
    runs.push(Object.freeze({ startIndex: i, endIndex: j % N }));
  }
  return Object.freeze(runs);
}

const SHELTERED_RUNS = computeShelteredRuns();

/**
 * Maximal runs of consecutive sheltered points, ordered by startIndex.
 * For the current corridor: [{3,6}, {11,13}, {15,17}] (none wraps).
 */
export function shelteredRuns(): readonly ShelteredRun[] {
  return SHELTERED_RUNS;
}

const bootPt = pt(CORRIDOR_BOOT_INDEX);
export const CORRIDOR_BOOT: {
  readonly position: readonly [number, number, number];
  readonly target: readonly [number, number, number];
} = Object.freeze({
  position: Object.freeze([bootPt.x, bootPt.y, bootPt.z] as const),
  target: Object.freeze([cxOf(-20), 0.5, -20] as const),
});

// Segment i runs from point i to point (i + 1) mod N. cum[i] is the xz arc length before segment i.
const segLen: number[] = [];
const cum: number[] = [];
let total = 0;
for (let i = 0; i < N; i++) {
  const a = pt(i);
  const b = pt(i + 1);
  const L = Math.hypot(b.x - a.x, b.z - a.z);
  cum.push(total);
  segLen.push(L);
  total += L;
}

/** xz arc length of the closed loop (about 321.7). */
export const CORRIDOR_LENGTH: number = total;

/** Minimum xz distance from (x, z) to the closed corridor polyline, with height and arc fraction there. */
export function corridorNearest(x: number, z: number): CorridorNearest {
  let best = Infinity;
  let bestI = 0;
  let bestT = 0;
  for (let i = 0; i < N; i++) {
    // Invariant: best is the minimum over segments 0..i-1.
    const a = pt(i);
    const b = pt(i + 1);
    const dx = b.x - a.x;
    const dz = b.z - a.z;
    const len2 = dx * dx + dz * dz;
    const t = len2 > 0 ? Math.min(1, Math.max(0, ((x - a.x) * dx + (z - a.z) * dz) / len2)) : 0;
    const d = Math.hypot(x - (a.x + dx * t), z - (a.z + dz * t));
    if (d < best) {
      best = d;
      bestI = i;
      bestT = t;
    }
  }
  const a = pt(bestI);
  const b = pt(bestI + 1);
  let u = (cum[bestI]! + bestT * segLen[bestI]!) / CORRIDOR_LENGTH;
  if (u >= 1) u -= 1;
  return { distance: best, y: a.y + (b.y - a.y) * bestT, u };
}

/** Minimum xz distance from (x, z) to the closed corridor polyline. */
export function corridorDistance(x: number, z: number): number {
  return corridorNearest(x, z).distance;
}

/** Point at arc-length fraction u (wrapped modulo 1), linear along the polyline. */
export function sampleCorridor(u: number): { x: number; y: number; z: number } {
  let f = u - Math.floor(u);
  if (!(f >= 0 && f < 1)) f = 0; // guards rounding to 1 and non-finite input
  const s = f * CORRIDOR_LENGTH;
  let i = N - 1;
  for (let k = 0; k < N; k++) {
    if (s < cum[k]! + segLen[k]!) {
      i = k;
      break;
    }
  }
  const a = pt(i);
  const b = pt(i + 1);
  const L = segLen[i]!;
  const t = L > 0 ? Math.min(1, Math.max(0, (s - cum[i]!) / L)) : 0;
  return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t, z: a.z + (b.z - a.z) * t };
}
