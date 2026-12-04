import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { CORRIDOR_POINTS, shelteredRuns } from '../../src/math/cameraCorridor';
import {
  CRUISE_BLEND,
  KNOTS_PER_SEGMENT,
  REFUGE_RUNS,
  knotArc,
  SPLINE_LENGTH,
  WINDOW_VIEW,
  buildCameraSpline,
  cruiseSpeed,
} from '../../src/math/cameraMath';

const SOURCE = readFileSync(
  fileURLToPath(new URL('../../src/math/cameraMath.ts', import.meta.url)),
  'utf8',
);

describe('cameraMath module purity (Requirement 1.7)', () => {
  it('has no three.js import', () => {
    expect(SOURCE).not.toMatch(/from\s+['"]three(\/[^'"]*)?['"]/);
    expect(SOURCE).not.toMatch(/import\s*\(\s*['"]three/);
  });

  it('has no DOM references', () => {
    expect(SOURCE).not.toMatch(/\b(document|window)\b/);
  });
});

describe('camera spline', () => {
  it('SPLINE_LENGTH is about 323.6', () => {
    expect(SPLINE_LENGTH).toBeCloseTo(323.6, 0);
    expect(Math.abs(SPLINE_LENGTH - 323.6)).toBeLessThan(0.5);
  });
});

describe('Window_View (Requirement 7.6)', () => {
  it('position equals corridor control point 5 within 1e-4', () => {
    const p = WINDOW_VIEW.position;
    const c5 = CORRIDOR_POINTS[5]!;
    for (const [actual, expected] of [
      [p.x, 6.7576],
      [p.y, 1.9496],
      [p.z, -28],
    ] as const) {
      expect(Math.abs(actual - expected)).toBeLessThan(1e-4);
    }
    expect(Math.abs(p.x - c5.x)).toBeLessThan(1e-4);
    expect(Math.abs(p.y - c5.y)).toBeLessThan(1e-4);
    expect(Math.abs(p.z - c5.z)).toBeLessThan(1e-4);
  });
});

describe('REFUGE_RUNS (spec 05 Requirements 5.1, 5.3)', () => {
  const spline = buildCameraSpline();

  it('has one arc interval per sheltered run, at the run control-point knots', () => {
    const runs = shelteredRuns();
    expect(REFUGE_RUNS).toHaveLength(3);
    expect(REFUGE_RUNS).toHaveLength(runs.length);
    runs.forEach((r, i) => {
      const arc = REFUGE_RUNS[i]!;
      expect(arc.start).toBe(knotArc(spline, r.startIndex * KNOTS_PER_SEGMENT));
      expect(arc.end).toBe(knotArc(spline, r.endIndex * KNOTS_PER_SEGMENT));
    });
  });

  it('matches the measured arc intervals of points 3-6, 11-13 and 15-17', () => {
    const expected = [
      [40.117, 83.048],
      [150.664, 192.432],
      [236.966, 279.573],
    ] as const;
    expected.forEach(([s, e], i) => {
      expect(Math.abs(REFUGE_RUNS[i]!.start - s)).toBeLessThan(1e-3);
      expect(Math.abs(REFUGE_RUNS[i]!.end - e)).toBeLessThan(1e-3);
    });
  });

  it('runs are ordered, disjoint and each longer than two blend widths', () => {
    for (let i = 0; i < REFUGE_RUNS.length; i++) {
      const r = REFUGE_RUNS[i]!;
      expect(r.end - r.start).toBeGreaterThan(CRUISE_BLEND * 2);
      if (i > 0) expect(r.start).toBeGreaterThan(REFUGE_RUNS[i - 1]!.end);
    }
    const last = REFUGE_RUNS[REFUGE_RUNS.length - 1]!;
    expect(last.end).toBeLessThan(REFUGE_RUNS[0]!.start + SPLINE_LENGTH);
  });
});

describe('cruiseSpeed (spec 05 Requirements 5.1, 5.2)', () => {
  const spline = buildCameraSpline();
  const half = CRUISE_BLEND / 2;

  it('returns 0.50 deep inside every refuge run', () => {
    for (const r of REFUGE_RUNS) {
      expect(cruiseSpeed(spline, (r.start + r.end) / 2)).toBeCloseTo(0.5, 12);
      expect(cruiseSpeed(spline, r.start + half + 0.01)).toBeCloseTo(0.5, 12);
      expect(cruiseSpeed(spline, r.end - half - 0.01)).toBeCloseTo(0.5, 12);
    }
  });

  it('returns 0.65 deep in every prospect gap, including across the arc-0 seam', () => {
    for (let i = 0; i < REFUGE_RUNS.length; i++) {
      const prev = REFUGE_RUNS[i]!;
      const next = REFUGE_RUNS[(i + 1) % REFUGE_RUNS.length]!;
      const nextStart = i + 1 < REFUGE_RUNS.length ? next.start : next.start + SPLINE_LENGTH;
      expect(nextStart - prev.end).toBeGreaterThan(CRUISE_BLEND);
      expect(cruiseSpeed(spline, prev.end + half + 0.01)).toBeCloseTo(0.65, 12);
      expect(cruiseSpeed(spline, nextStart - half - 0.01)).toBeCloseTo(0.65, 12);
    }
    // Boot point (corridor point 2) and the arc-0 seam are on a prospect leg.
    expect(cruiseSpeed(spline, 0)).toBeCloseTo(0.65, 12);
    expect(cruiseSpeed(spline, SPLINE_LENGTH - 1e-9)).toBeCloseTo(0.65, 12);
  });

  it('is the midpoint speed at each run boundary', () => {
    for (const r of REFUGE_RUNS) {
      expect(cruiseSpeed(spline, r.start)).toBeCloseTo(0.575, 12);
      expect(cruiseSpeed(spline, r.end)).toBeCloseTo(0.575, 12);
    }
  });

  it('is 0.50 at every sheltered corridor point interior to a run and 0.65 at open points', () => {
    CORRIDOR_POINTS.forEach((p, i) => {
      const v = cruiseSpeed(spline, knotArc(spline, i * KNOTS_PER_SEGMENT));
      const prev = CORRIDOR_POINTS[(i + 19) % 20]!.sheltered;
      const next = CORRIDOR_POINTS[(i + 1) % 20]!.sheltered;
      if (p.sheltered && prev && next) expect(v).toBeCloseTo(0.5, 12);
      if (!p.sheltered && !prev && !next) expect(v).toBeCloseTo(0.65, 12);
      expect(v).toBeGreaterThanOrEqual(0.5 - 1e-12);
      expect(v).toBeLessThanOrEqual(0.65 + 1e-12);
    });
  });
});
