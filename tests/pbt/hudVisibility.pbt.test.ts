import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import {
  HUD_BOOT_MS,
  HUD_IDLE_MS,
  REVEAL_MOVE_PX,
  createVisibility,
  isShown,
  nextHideAt,
  pointerMove,
  reveal,
  setHold,
  type Visibility,
} from '../../src/math/hudMath';

const RUNS = 200;

type Ev =
  | { readonly kind: 'reveal'; readonly t: number }
  | { readonly kind: 'move'; readonly t: number; readonly d: number }
  | { readonly kind: 'hold'; readonly t: number; readonly on: boolean }
  | { readonly kind: 'tick'; readonly t: number };

const NON_FINITE = [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY];

/** Mostly finite millisecond times, sometimes non-finite. */
const timeArb = fc.oneof(
  { weight: 9, arbitrary: fc.double({ min: -1e3, max: 1e5, noNaN: true }) },
  { weight: 1, arbitrary: fc.constantFrom(...NON_FINITE) },
);
/** Pointer distances: small finite steps, negatives and non-finite values. */
const distArb = fc.oneof(
  { weight: 8, arbitrary: fc.double({ min: 0, max: 12, noNaN: true }) },
  { weight: 1, arbitrary: fc.double({ min: -20, max: 0, noNaN: true }) },
  { weight: 1, arbitrary: fc.constantFrom(...NON_FINITE) },
);
const evArb: fc.Arbitrary<Ev> = fc.oneof(
  fc.record({ kind: fc.constant('reveal' as const), t: timeArb }),
  { weight: 3, arbitrary: fc.record({ kind: fc.constant('move' as const), t: timeArb, d: distArb }) },
  fc.record({ kind: fc.constant('hold' as const), t: timeArb, on: fc.boolean() }),
  fc.record({ kind: fc.constant('tick' as const), t: timeArb }),
);
const t0Arb = fc.oneof(
  { weight: 9, arbitrary: fc.double({ min: -1e3, max: 1e5, noNaN: true }) },
  { weight: 1, arbitrary: fc.constantFrom(...NON_FINITE) },
);

function apply(v: Visibility, e: Ev): Visibility {
  switch (e.kind) {
    case 'reveal':
      return reveal(v, e.t);
    case 'move':
      return pointerMove(v, e.t, e.d);
    case 'hold':
      return setHold(v, e.t, e.on);
    case 'tick':
      return v;
  }
}

/**
 * Reference model: collects every deadline source from the event list (boot, each reveal,
 * each threshold crossing of the summed movement, each hold release) and takes the maximum.
 */
function model(t0: number, events: readonly Ev[]) {
  const deadlines: number[] = [(Number.isFinite(t0) ? t0 : 0) + HUD_BOOT_MS];
  let hold = false;
  let sum = 0;
  const steps: { deadline: number; hold: boolean; sum: number }[] = [];
  for (const e of events) {
    if (Number.isFinite(e.t)) {
      if (e.kind === 'reveal') {
        deadlines.push(e.t + HUD_IDLE_MS);
        sum = 0;
      } else if (e.kind === 'move') {
        const d = Number.isFinite(e.d) && e.d > 0 ? e.d : 0;
        sum += d;
        if (sum >= REVEAL_MOVE_PX) {
          deadlines.push(e.t + HUD_IDLE_MS);
          sum = 0;
        }
      } else if (e.kind === 'hold') {
        if (!e.on) deadlines.push(e.t + HUD_IDLE_MS);
        hold = e.on;
      }
    }
    steps.push({ deadline: Math.max(...deadlines), hold, sum });
  }
  return steps;
}

describe('Feature: 07-hud-controls, Property 1: Visibility follows activity, holds and the idle timeout', () => {
  /** **Validates: Requirements 2.1, 2.2, 2.3, 2.4, 2.5, 2.9, 10.6** */
  it('matches the reference model of the shown deadline, hold and move sum', () => {
    fc.assert(
      fc.property(
        t0Arb,
        fc.array(evArb, { maxLength: 40 }),
        fc.array(fc.double({ min: -2e3, max: 1.2e5, noNaN: true }), { minLength: 1, maxLength: 6 }),
        (t0, events, probes) => {
          let v = createVisibility(t0);
          const boot = (Number.isFinite(t0) ? t0 : 0) + HUD_BOOT_MS;
          expect(v.shownUntil).toBe(boot);
          expect(v.hold).toBe(false);
          expect(v.moveSum).toBe(0);
          expect(nextHideAt(v)).toBe(boot);

          const expected = model(t0, events);
          events.forEach((e, i) => {
            const prev = v;
            v = apply(v, e);
            const m = expected[i]!;
            expect(Object.isFrozen(v)).toBe(true);
            expect(v.shownUntil).toBe(m.deadline);
            expect(v.hold).toBe(m.hold);
            expect(v.moveSum).toBe(m.sum);
            expect(v.moveSum).toBeGreaterThanOrEqual(0);
            expect(v.moveSum).toBeLessThan(REVEAL_MOVE_PX);
            expect(nextHideAt(v)).toBe(v.hold ? null : m.deadline);

            // Non-finite times leave the state unchanged.
            if (!Number.isFinite(e.t)) {
              expect(v).toEqual(prev);
            }
            // A reveal (direct or by movement threshold) is shown over [t, t + Idle_Timeout).
            const revealed =
              Number.isFinite(e.t) &&
              (e.kind === 'reveal' || (e.kind === 'move' && prev.moveSum + Math.max(0, Number.isFinite(e.d) ? e.d : 0) >= REVEAL_MOVE_PX));
            if (revealed) {
              expect(v.moveSum).toBe(0);
              expect(isShown(v, e.t)).toBe(true);
              expect(isShown(v, e.t + HUD_IDLE_MS / 2)).toBe(true);
            }

            for (const p of probes) {
              expect(isShown(v, p)).toBe(m.hold || p < m.deadline);
            }
          });

          // Determinism: replaying the same timeline gives the same states.
          let w = createVisibility(t0);
          for (const e of events) w = apply(w, e);
          expect(w).toEqual(v);
        },
      ),
      { numRuns: RUNS },
    );
  });

  it('hides exactly at the latest deadline once no hold is active', () => {
    fc.assert(
      fc.property(fc.double({ min: 0, max: 1e5, noNaN: true }), fc.array(fc.double({ min: 0, max: 2e4, noNaN: true }), { maxLength: 10 }), (t0, gaps) => {
        let v = createVisibility(t0);
        let t = t0;
        v = setHold(v, t, true);
        expect(isShown(v, t + 1e9)).toBe(true);
        expect(nextHideAt(v)).toBeNull();
        for (const g of gaps) {
          t += g;
          v = reveal(v, t);
        }
        t += 1;
        v = setHold(v, t, false);
        const end = Math.max(t0 + HUD_BOOT_MS, t + HUD_IDLE_MS);
        expect(nextHideAt(v)).toBe(end);
        expect(isShown(v, end)).toBe(false);
        expect(isShown(v, t)).toBe(true);
      }),
      { numRuns: RUNS },
    );
  });
});
