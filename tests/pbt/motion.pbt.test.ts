import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import {
  MAX_DT,
  MOTION_SCALE_RATE,
  WIND_BASE_MAX,
  advanceMotionClock,
  createMotionClock,
  setMotionTarget,
  windAt,
  type MotionClock,
} from '../../src/math/motion';

const EPS = 1e-9;
const RUNS = 200;

const unit = fc.double({ min: 0, max: 1, noNaN: true });
const finiteTime = fc.double({ min: -1e5, max: 1e5, noNaN: true, noDefaultInfinity: true });
const nonFinite = fc.constantFrom(Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY);
/** Frame times: mostly near the previous frame, plus arbitrary finite and non-finite values. */
const anyTime = fc.oneof(finiteTime, nonFinite);

const clockArb: fc.Arbitrary<MotionClock> = fc.record({
  time: fc.double({ min: 0, max: 1e5, noNaN: true }),
  lastSec: fc.option(finiteTime, { nil: null }),
  scale: unit,
  target: unit,
});

/** Next frame time relative to lastSec: small steps, large jumps, backwards, or non-finite. */
const nextTime = (c: MotionClock): fc.Arbitrary<number> =>
  fc.oneof(
    fc.double({ min: -0.1, max: 0.2, noNaN: true }).map((d) => (c.lastSec ?? 0) + d),
    anyTime,
  );

describe('Feature: 02-procedural-flora-fauna, Property 11: Motion clock advances monotonically and eases smoothly', () => {
  // **Validates: Requirements 9.1, 9.2, 9.4**
  it('advanceMotionClock advances time by at most MAX_DT * scale and eases scale by at most 0.5 * dt', () => {
    fc.assert(
      fc.property(
        clockArb.chain((c) => fc.tuple(fc.constant(c), nextTime(c))),
        ([c, t]) => {
          const n = advanceMotionClock(c, t);
          if (!Number.isFinite(t)) {
            expect(n.time).toBe(c.time);
            expect(n.scale).toBe(c.scale);
            expect(n.target).toBe(c.target);
            expect(n.lastSec).toBe(c.lastSec);
            return;
          }
          const dt = c.lastSec === null ? 0 : Math.min(MAX_DT, Math.max(0, t - c.lastSec));
          const dTime = n.time - c.time;
          expect(dTime).toBeGreaterThanOrEqual(0);
          expect(dTime).toBeLessThanOrEqual(MAX_DT * Math.max(c.scale, n.scale) + EPS);
          expect(dTime).toBeLessThanOrEqual(dt * Math.max(c.scale, n.scale) + EPS);
          expect(n.scale).toBeGreaterThanOrEqual(0);
          expect(n.scale).toBeLessThanOrEqual(1);
          expect(Math.abs(n.scale - c.scale)).toBeLessThanOrEqual(MOTION_SCALE_RATE * dt + EPS);
          // Eases toward the target without overshooting it.
          expect(Math.abs(n.target - n.scale)).toBeLessThanOrEqual(Math.abs(c.target - c.scale) + EPS);
          expect(n.target).toBe(c.target);
          expect(n.lastSec).toBe(t);
        },
      ),
      { numRuns: RUNS },
    );
  });

  // **Validates: Requirements 9.1, 9.4**
  it('motion time never decreases over any frame sequence', () => {
    fc.assert(
      fc.property(fc.array(anyTime, { minLength: 1, maxLength: 60 }), unit, (times, target) => {
        let c = setMotionTarget(createMotionClock(), target, false);
        for (const t of times) {
          const n = advanceMotionClock(c, t);
          expect(n.time).toBeGreaterThanOrEqual(c.time);
          expect(Number.isFinite(n.time)).toBe(true);
          c = n;
        }
      }),
      { numRuns: RUNS },
    );
  });

  // **Validates: Requirements 9.3, 9.4**
  it('setMotionTarget clamps finite targets, applies immediate, and ignores non-finite values', () => {
    const sArb = fc.oneof(fc.double({ min: -10, max: 10, noNaN: true }), nonFinite);
    fc.assert(
      fc.property(clockArb, sArb, fc.boolean(), (c, s, immediate) => {
        const n = setMotionTarget(c, s, immediate);
        if (!Number.isFinite(s)) {
          expect(n).toEqual(c);
          return;
        }
        const clamped = Math.min(1, Math.max(0, s));
        expect(n.target).toBe(clamped);
        expect(n.scale).toBe(immediate ? clamped : c.scale);
        expect(n.time).toBe(c.time);
        expect(n.lastSec).toBe(c.lastSec);
      }),
      { numRuns: RUNS },
    );
  });

  it('createMotionClock starts at time 0 with full scale and no previous frame', () => {
    expect(createMotionClock()).toEqual({ time: 0, lastSec: null, scale: 1, target: 1 });
  });

  it('a zero target eases scale to 0 at 0.5 per second and then freezes time', () => {
    let c = setMotionTarget(createMotionClock(), 0, false);
    c = advanceMotionClock(c, 0);
    for (let i = 1; i <= 40; i++) c = advanceMotionClock(c, i * 0.05); // 2 s of frames
    expect(c.scale).toBeCloseTo(0, 12);
    const frozen = advanceMotionClock(c, 2.05);
    expect(frozen.time).toBe(c.time);
  });
});

describe('Feature: 02-procedural-flora-fauna, Property 12: Wind is bounded', () => {
  // **Validates: Requirements 9.5**
  it('windAt is finite with magnitude at most WIND_BASE_MAX', () => {
    const coord = fc.double({ min: -150, max: 150, noNaN: true });
    const t = fc.double({ min: -1e5, max: 1e5, noNaN: true });
    fc.assert(
      fc.property(coord, coord, t, (x, z, tt) => {
        const [wx, wz] = windAt(x, z, tt);
        expect(Number.isFinite(wx)).toBe(true);
        expect(Number.isFinite(wz)).toBe(true);
        expect(Math.hypot(wx, wz)).toBeLessThanOrEqual(WIND_BASE_MAX + EPS);
      }),
      { numRuns: RUNS },
    );
  });
});
