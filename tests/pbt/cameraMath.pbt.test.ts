import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
  CAM_MAX_ABOVE_TERRAIN,
  CAM_MIN_ABOVE_TERRAIN,
  CRUISE_BLEND,
  CRUISE_PROSPECT,
  CRUISE_REFUGE,
  KNOTS_PER_SEGMENT,
  REFUGE_ARC,
  SAMPLES_PER_SPAN,
  SPLINE_KNOT_COUNT,
  SPLINE_LENGTH,
  WINDOW_VIEW,
  buildCameraSpline,
  cruiseSpeed,
  knotArc,
  sampleSplineByArc,
  splineTangent,
  type Vec3,
} from '../../src/math/cameraMath';
import {
  CORRIDOR_MAX_DEVIATION,
  CORRIDOR_MIN_WATER_HEADROOM,
  CORRIDOR_POINTS,
  corridorNearest,
} from '../../src/math/cameraCorridor';
import { WATER_Y, terrainH } from '../../src/math/terrainHeight';

const spline = buildCameraSpline();
const L = SPLINE_LENGTH;
const RUNS = { numRuns: 200 };

const dist3 = (a: Vec3, b: Vec3): number => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
/** Angle between two unit vectors, numerically stable for tiny angles. */
const angleBetween = (a: Vec3, b: Vec3): number => 2 * Math.asin(Math.min(1, dist3(a, b) / 2));
/** Circular distance between two arc lengths on the closed loop. */
const arcGap = (a: number, b: number): number => {
  const d = Math.abs((((a - b) % L) + L) % L);
  return Math.min(d, L - d);
};

/**
 * Reference arc length of a point: project it onto the arc-length sample polyline and read the
 * cumulative arc length at the projection (global nearest segment).
 */
function referenceArc(p: Vec3): { arc: number; offset: number } {
  const { samples, arcTable } = spline;
  let best = Infinity;
  let bestArc = 0;
  for (let i = 0; i < samples.length - 1; i++) {
    const a = samples[i]!;
    const b = samples[i + 1]!;
    const ex = b.x - a.x, ey = b.y - a.y, ez = b.z - a.z;
    const len2 = ex * ex + ey * ey + ez * ez;
    let t = len2 > 0 ? ((p.x - a.x) * ex + (p.y - a.y) * ey + (p.z - a.z) * ez) / len2 : 0;
    t = Math.min(1, Math.max(0, t));
    const d = Math.hypot(a.x + ex * t - p.x, a.y + ey * t - p.y, a.z + ez * t - p.z);
    if (d < best) {
      best = d;
      bestArc = arcTable[i]! + (arcTable[i + 1]! - arcTable[i]!) * t;
    }
  }
  return { arc: bestArc, offset: best };
}

const KNOT = fc.integer({ min: 0, max: SPLINE_KNOT_COUNT - 1 });
const FINITE_ARC = fc.double({ min: -5 * L, max: 5 * L, noNaN: true });
const NON_FINITE = fc.constantFrom(NaN, Infinity, -Infinity);
const FRACTION = fc.double({ min: 0, max: 1, maxExcluded: true, noNaN: true });
const ARC = fc.double({ min: 0, max: L, maxExcluded: true, noNaN: true });

describe('cameraMath properties', () => {
  /**
   * Feature: 03-ambient-camera-biophilia, Property 1: Spline passes through its knots and is closed and smooth
   * **Validates: Requirements 1.1, 1.2, 1.3**
   */
  it('Property 1: Spline passes through its knots and is closed and smooth', () => {
    expect(spline.knots).toHaveLength(40);
    // Every corridor control point is a knot (knot 2i), in corridor order.
    CORRIDOR_POINTS.forEach((c, i) => {
      expect(dist3(spline.knots[i * KNOTS_PER_SEGMENT]!, c)).toBeLessThanOrEqual(1e-9);
    });
    // Closed: arc 0 and arc Spline_Length give the same point.
    expect(dist3(sampleSplineByArc(spline, 0), sampleSplineByArc(spline, L))).toBeLessThanOrEqual(1e-9);
    expect(dist3(spline.samples[0]!, spline.samples[spline.samples.length - 1]!)).toBeLessThanOrEqual(1e-9);

    fc.assert(
      fc.property(KNOT, (k) => {
        const s = knotArc(spline, k);
        expect(dist3(sampleSplineByArc(spline, s), spline.knots[k]!)).toBeLessThanOrEqual(1e-9);
        // Tangents on the two sides of the knot (left side wraps across the seam for k = 0).
        const h = 1e-7;
        const left = splineTangent(spline, k === 0 ? L - h : s - h);
        const right = splineTangent(spline, s);
        expect(angleBetween(left, right)).toBeLessThanOrEqual(1e-4);
      }),
      RUNS,
    );
  });

  /**
   * Feature: 03-ambient-camera-biophilia, Property 2: Arc-length table is well formed and the sampler is accurate
   * **Validates: Requirements 1.4, 1.5, 1.6**
   */
  it('Property 2: Arc-length table is well formed and the sampler is accurate', () => {
    const tbl = spline.arcTable;
    expect(tbl).toHaveLength(40 * SAMPLES_PER_SPAN + 1);
    expect(spline.samples).toHaveLength(tbl.length);
    for (let i = 1; i < tbl.length; i++) expect(tbl[i]!).toBeGreaterThan(tbl[i - 1]!);
    expect(Math.abs(tbl[tbl.length - 1]! - L)).toBeLessThanOrEqual(1e-9);

    const origin = sampleSplineByArc(spline, 0);
    fc.assert(
      fc.property(fc.oneof(FINITE_ARC, NON_FINITE), (arc) => {
        const p = sampleSplineByArc(spline, arc);
        if (!Number.isFinite(arc)) {
          expect(p).toEqual(origin);
          return;
        }
        const ref = referenceArc(p);
        expect(ref.offset).toBeLessThanOrEqual(1e-9);
        expect(arcGap(ref.arc, arc)).toBeLessThanOrEqual(0.02);
      }),
      RUNS,
    );
  });

  /**
   * Feature: 03-ambient-camera-biophilia, Property 3: Spline stays inside the proven corridor
   * **Validates: Requirements 2.1**
   */
  it('Property 3: Spline stays inside the proven corridor', () => {
    fc.assert(
      fc.property(FRACTION, (u) => {
        const p = sampleSplineByArc(spline, u * L);
        expect(corridorNearest(p.x, p.z).distance).toBeLessThanOrEqual(CORRIDOR_MAX_DEVIATION);
      }),
      { numRuns: 1000 },
    );
  });

  /**
   * Feature: 03-ambient-camera-biophilia, Property 4: Spline height stays in the comfort band
   * **Validates: Requirements 2.2, 2.3, 2.4, 7.6**
   */
  it('Property 4: Spline height stays in the comfort band', () => {
    const check = (p: Vec3): void => {
      const h = terrainH(p.x, p.z);
      expect(p.y).toBeGreaterThanOrEqual(h + CAM_MIN_ABOVE_TERRAIN);
      expect(p.y).toBeLessThanOrEqual(h + CAM_MAX_ABOVE_TERRAIN);
      expect(p.y - WATER_Y).toBeGreaterThanOrEqual(CORRIDOR_MIN_WATER_HEADROOM);
      expect(p.y).toBeGreaterThanOrEqual(corridorNearest(p.x, p.z).y - 0.1);
    };
    // The Window_View is a spline point (corridor control point 5), so it satisfies the same band.
    check(WINDOW_VIEW.position);
    expect(dist3(WINDOW_VIEW.position, CORRIDOR_POINTS[5]!)).toBeLessThanOrEqual(1e-9);
    fc.assert(
      fc.property(FRACTION, (u) => check(sampleSplineByArc(spline, u * L))),
      { numRuns: 1000 },
    );
  });

  /**
   * Feature: 03-ambient-camera-biophilia, Property 5: Cruise speed is bounded and segment-aware
   * **Validates: Requirements 3.2**
   */
  it('Property 5: Cruise speed is bounded and segment-aware', () => {
    const { start, end } = REFUGE_ARC;
    expect(start).toBeLessThan(end);
    fc.assert(
      fc.property(fc.oneof(ARC, FINITE_ARC), (arc) => {
        const v = cruiseSpeed(spline, arc);
        expect(v).toBeGreaterThanOrEqual(CRUISE_REFUGE);
        expect(v).toBeLessThanOrEqual(CRUISE_PROSPECT);
        const a = (((arc % L) + L) % L);
        const insideRefuge = a > start + CRUISE_BLEND && a < end - CRUISE_BLEND;
        const outsideRefuge = arcGap(a, start) > CRUISE_BLEND && arcGap(a, end) > CRUISE_BLEND && !(a > start && a < end);
        if (insideRefuge) expect(v).toBe(CRUISE_REFUGE);
        if (outsideRefuge) expect(v).toBe(CRUISE_PROSPECT);
      }),
      RUNS,
    );
    // Targeted samples deep inside each segment kind.
    expect(cruiseSpeed(spline, (start + end) / 2)).toBe(CRUISE_REFUGE);
    expect(cruiseSpeed(spline, (end + L + start) / 2 % L)).toBe(CRUISE_PROSPECT);
  });
});
