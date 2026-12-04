import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import {
  MAX_DT,
  WIND_BASE_MAX,
  WIND_MAX,
  WIND_TIP_SPEED_BASE,
  WIND_TIP_SPEED_MAX,
  advanceWindPhase,
  reducedWindFactor,
  windAmpGain,
  windAt,
  windAtStrength,
  windRate,
  windTipSpeedBound,
} from '../../src/math/motion';

const RUNS = 200;
const EPS = 1e-12;

/** Strengths in range plus out-of-range and non-finite values (clamped or defaulted by the API). */
const strengthArb = fc.oneof(
  { weight: 6, arbitrary: fc.double({ min: 0, max: 1, noNaN: true }) },
  { weight: 1, arbitrary: fc.double({ min: -1e6, max: 1e6, noNaN: true }) },
  { weight: 1, arbitrary: fc.constantFrom(Number.NaN, Infinity, -Infinity, 0, 0.5, 1) },
);
const coordArb = fc.double({ min: -500, max: 500, noNaN: true, noDefaultInfinity: true });
const timeArb = fc.double({ min: 0, max: 1e5, noNaN: true, noDefaultInfinity: true });
const motionScaleArb = fc.double({ min: 0, max: 1, noNaN: true });
/** Motion-clock step in (0, MAX_DT]. */
const motionDtArb = fc.double({ min: 1e-6, max: MAX_DT, noNaN: true });

describe('Feature: 06-environment-time-weather-wind, Property 8: Wind gain is bounded by WIND_MAX and the comfort cap', () => {
  // **Validates: Requirements 10.1, 10.2, 10.3, 10.4, 10.5**
  it('constants: WIND_MAX = 0.4025, tip-speed base 0.191, worst tip speed bound below the 0.45 cap', () => {
    expect(WIND_BASE_MAX).toBe(0.23);
    expect(WIND_MAX).toBeCloseTo(0.4025, 12);
    expect(WIND_TIP_SPEED_BASE).toBeCloseTo(0.191, 12);
    expect(windTipSpeedBound(1, 1)).toBeLessThanOrEqual(0.4011 + 1e-4);
    expect(windTipSpeedBound(1, 1)).toBeLessThanOrEqual(WIND_TIP_SPEED_MAX);
  });

  // **Validates: Requirements 10.1, 10.3**
  it('|windAtStrength| <= WIND_BASE_MAX * windAmpGain(s) <= WIND_MAX, and equals windAt at s = 0.5', () => {
    fc.assert(
      fc.property(coordArb, coordArb, timeArb, strengthArb, (x, z, t, s) => {
        const [bx, bz] = windAt(x, z, t);
        expect(Math.hypot(bx, bz)).toBeLessThanOrEqual(WIND_BASE_MAX + EPS);
        const g = windAmpGain(s);
        expect(Number.isFinite(g)).toBe(true);
        const [wx, wz] = windAtStrength(x, z, t, s);
        const mag = Math.hypot(wx, wz);
        expect(mag).toBeLessThanOrEqual(WIND_BASE_MAX * g + EPS);
        expect(mag).toBeLessThanOrEqual(WIND_MAX + EPS);
        const [dx, dz] = windAtStrength(x, z, t, 0.5);
        expect(dx).toBe(bx);
        expect(dz).toBe(bz);
      }),
      { numRuns: RUNS },
    );
  });

  // **Validates: Requirements 10.1, 10.2**
  it('windAmpGain and windRate are in range and monotone non-decreasing in s', () => {
    fc.assert(
      fc.property(fc.double({ min: -2, max: 3, noNaN: true }), fc.double({ min: -2, max: 3, noNaN: true }), (a, b) => {
        const [lo, hi] = a <= b ? [a, b] : [b, a];
        expect(windAmpGain(lo)).toBeLessThanOrEqual(windAmpGain(hi));
        expect(windRate(lo)).toBeLessThanOrEqual(windRate(hi));
        for (const s of [lo, hi]) {
          expect(windAmpGain(s)).toBeGreaterThanOrEqual(0.25);
          expect(windAmpGain(s)).toBeLessThanOrEqual(1.75);
          expect(windRate(s)).toBeGreaterThanOrEqual(0.8);
          // 0.8 + 0.4 * 1 rounds to 1.2000000000000002.
          expect(windRate(s)).toBeLessThanOrEqual(1.2 + EPS);
        }
      }),
      { numRuns: RUNS },
    );
    expect(windAmpGain(0.5)).toBe(1);
    expect(windRate(0.5)).toBe(1);
  });

  // **Validates: Requirements 10.2, 10.4, 10.5**
  it('the finite-difference tip speed along an advancing phase stays within windTipSpeedBound(s, m) <= 0.45', () => {
    fc.assert(
      fc.property(coordArb, coordArb, timeArb, strengthArb, motionScaleArb, motionDtArb, (x, z, phase, s, m, h) => {
        const bound = windTipSpeedBound(s, m);
        expect(bound).toBeLessThanOrEqual(WIND_TIP_SPEED_MAX);
        const next = advanceWindPhase(phase, h, s);
        // Visual displacement = windAtStrength * reducedWindFactor(m) (Requirement 10.5).
        const k = reducedWindFactor(m);
        const [ax, az] = windAtStrength(x, z, phase, s);
        const [bx, bz] = windAtStrength(x, z, next, s);
        const d = Math.hypot(bx - ax, bz - az) * k;
        // Absolute slack for the phase rounding at large phases.
        expect(d).toBeLessThanOrEqual(bound * h + 1e-9);
      }),
      { numRuns: RUNS },
    );
  });

  // **Validates: Requirements 10.5**
  it('reducedWindFactor is 0.5 + 0.5 m in [0.5, 1]', () => {
    fc.assert(
      fc.property(motionScaleArb, (m) => {
        expect(reducedWindFactor(m)).toBeCloseTo(0.5 + 0.5 * m, 12);
        expect(reducedWindFactor(m)).toBeGreaterThanOrEqual(0.5);
        expect(reducedWindFactor(m)).toBeLessThanOrEqual(1);
      }),
      { numRuns: RUNS },
    );
  });

  // **Validates: Requirements 10.2**
  it('advanceWindPhase is continuous: phase change in [0, MAX_DT * 1.2] per frame for any dt', () => {
    const dtArb = fc.oneof(
      fc.double({ min: -1, max: 1, noNaN: true }),
      fc.constantFrom(Number.NaN, Infinity, -Infinity, 0),
    );
    fc.assert(
      fc.property(timeArb, dtArb, strengthArb, (phase, dt, s) => {
        const next = advanceWindPhase(phase, dt, s);
        expect(Number.isFinite(next)).toBe(true);
        const d = next - phase;
        expect(d).toBeGreaterThanOrEqual(0);
        expect(d).toBeLessThanOrEqual(MAX_DT * 1.2 + 1e-9);
      }),
      { numRuns: RUNS },
    );
  });
});
