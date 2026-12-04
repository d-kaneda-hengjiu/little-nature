import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { CORRIDOR_POINTS } from '../../src/math/cameraCorridor';
import {
  CRUISE_BLEND,
  REFUGE_ARC,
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

describe('cruiseSpeed (Requirement 3.2)', () => {
  const spline = buildCameraSpline();
  const half = CRUISE_BLEND / 2;

  it('returns 0.65 deep in a Prospect_Segment', () => {
    // Well before the refuge entry blend and well after the refuge exit blend.
    expect(cruiseSpeed(spline, REFUGE_ARC.start - half - 10)).toBeCloseTo(0.65, 10);
    expect(cruiseSpeed(spline, REFUGE_ARC.end + half + 50)).toBeCloseTo(0.65, 10);
  });

  it('returns 0.50 deep in the Refuge_Segment', () => {
    const mid = (REFUGE_ARC.start + REFUGE_ARC.end) / 2;
    expect(REFUGE_ARC.end - REFUGE_ARC.start).toBeGreaterThan(CRUISE_BLEND * 2);
    expect(cruiseSpeed(spline, mid)).toBeCloseTo(0.5, 10);
    expect(cruiseSpeed(spline, REFUGE_ARC.start + half + 1)).toBeCloseTo(0.5, 10);
  });
});
