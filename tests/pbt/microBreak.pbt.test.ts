import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import {
  MB_CANCEL_RATE_MAX,
  MB_CANCEL_S,
  MB_EXPOSURE_BASELINE,
  MB_EXPOSURE_MAX,
  MB_EXPOSURE_RATE_MAX,
  MB_SETTLE_END,
  MB_STILL_END,
  MB_SWELL_END,
  MB_TOTAL_S,
  advanceMicroBreak,
  cancelMicroBreak,
  createMicroBreakState,
  phaseOf,
  startMicroBreak,
  type MicroBreakPhase,
  type MicroBreakState,
} from '../../src/math/microBreak';

const EPS = 1e-9;
const RUNS = 100;
/** Full 90-second timelines take thousands of steps per run. */
const TIMEOUT_MS = 120_000;

const dtArb = fc.double({ min: 1e-4, max: 0.05, noNaN: true });
/**
 * Frame-delta pattern cycled until the 90-second timeline ends. A timeline at
 * dt 1e-4 would need 900,000 steps, so each pattern element is biased toward
 * larger deltas (4:1 from [0.02, 0.05]) while still mixing in the full required
 * generator range, and every pattern contains one 0.05 frame. Worst case is
 * about 117,000 steps (64 tiny frames + one 0.05 frame); typical is ~3,000.
 */
const dtPatternArb = fc
  .array(
    fc.oneof(
      { arbitrary: fc.double({ min: 0.02, max: 0.05, noNaN: true }), weight: 4 },
      { arbitrary: dtArb, weight: 1 },
    ),
    { minLength: 0, maxLength: 64 },
  )
  .map((a) => [...a, 0.05]);

const elapsedArb = fc.double({ min: 0, max: MB_TOTAL_S, noNaN: true });

function expectedPhase(t: number): Exclude<MicroBreakPhase, 'idle'> {
  if (t < MB_SETTLE_END) return 'settle';
  if (t < MB_STILL_END) return 'still';
  if (t < MB_SWELL_END) return 'swell';
  return 'resume';
}

const PHASE_ORDER: readonly MicroBreakPhase[] = ['settle', 'still', 'swell', 'resume'];

/** Cheap check for hot loops (expect() per step is too slow over 90 s timelines). */
function check(cond: boolean, msg: () => string): void {
  if (!cond) throw new Error(msg());
}

describe('microBreak properties', () => {
  // Feature: 03-ambient-camera-biophilia, Property 13: Micro-break phases follow the fixed timeline
  /** **Validates: Requirements 8.1, 8.3, 8.11** */
  it(
    'Property 13: Micro-break phases follow the fixed timeline',
    () => {
      // Pointwise: phaseOf intervals and a single step from any mid-timeline state.
      fc.assert(
        fc.property(elapsedArb, dtArb, (e, dt) => {
          expect(phaseOf(e)).toBe(expectedPhase(e));
          const s: MicroBreakState = { active: true, phase: phaseOf(e), elapsed: e, cancelRamp: null };
          const out = advanceMicroBreak(s, dt);
          const next = Math.min(MB_TOTAL_S, e + dt);
          if (next >= MB_TOTAL_S) {
            expect(out.completed).toBe(true);
            expect(out.state).toEqual(createMicroBreakState());
          } else {
            expect(out.completed).toBe(false);
            expect(out.state.active).toBe(true);
            expect(out.state.elapsed).toBe(next);
            expect(out.state.phase).toBe(expectedPhase(next));
            expect(out.phaseChanged).toBe(out.state.phase !== s.phase);
          }
        }),
        { numRuns: RUNS * 5 },
      );

      // Full timeline: elapsed advances by exactly dt, phases visit settle -> still ->
      // swell -> resume in order, and the break ends idle at 90 s.
      fc.assert(
        fc.property(dtPatternArb, (pattern) => {
          let s = startMicroBreak(createMicroBreakState());
          check(s.phase === 'settle', () => `start phase ${s.phase}`);
          let i = 0;
          let lastOrder = 0;
          for (;;) {
            const dt = pattern[i++ % pattern.length]!;
            const prev = s;
            const out = advanceMicroBreak(prev, dt);
            if (out.completed) {
              check(prev.elapsed + dt >= MB_TOTAL_S, () => `completed early at ${prev.elapsed + dt}`);
              check(
                !out.state.active && out.state.phase === 'idle' && out.state.elapsed === 0,
                () => `not idle after completion: ${JSON.stringify(out.state)}`,
              );
              break;
            }
            const want = Math.min(MB_TOTAL_S, prev.elapsed + dt);
            check(out.state.elapsed === want, () => `elapsed ${out.state.elapsed} != ${want}`);
            const order = PHASE_ORDER.indexOf(out.state.phase);
            check(
              order >= lastOrder && order - lastOrder <= 1,
              () => `phase ${out.state.phase} after ${PHASE_ORDER[lastOrder]} at ${out.state.elapsed}`,
            );
            lastOrder = order;
            s = out.state;
          }
          check(lastOrder === 3, () => `ended before resume (phase index ${lastOrder})`);
        }),
        { numRuns: RUNS },
      );
    },
    TIMEOUT_MS,
  );

  // Feature: 03-ambient-camera-biophilia, Property 14: Micro-break exposure stays in band and eases
  /** **Validates: Requirements 8.4, 8.5, 8.7, 8.9** */
  it(
    'Property 14: Micro-break exposure stays in band and eases',
    () => {
      fc.assert(
        fc.property(
          dtPatternArb,
          // Cancel time in seconds of the timeline, or null to run the full 90 s.
          fc.option(fc.double({ min: 0, max: MB_TOTAL_S - 0.1, noNaN: true }), { nil: null }),
          (pattern, cancelAt) => {
            let s = startMicroBreak(createMicroBreakState());
            let exposure = MB_EXPOSURE_BASELINE;
            let i = 0;
            let cancelled = false;
            let sinceCancel = 0;
            let done = false;

            while (!done) {
              if (!cancelled && cancelAt !== null && s.active && s.elapsed >= cancelAt) {
                s = cancelMicroBreak(s, exposure);
                cancelled = true;
              }
              const dt = pattern[i++ % pattern.length]!;
              const easing = s.cancelRamp !== null;
              const t = s.elapsed;
              const out = advanceMicroBreak(s, dt);

              check(
                out.exposure >= MB_EXPOSURE_BASELINE - EPS && out.exposure <= MB_EXPOSURE_MAX + EPS,
                () => `exposure ${out.exposure} out of band at t=${t}`,
              );
              const rate = easing ? MB_CANCEL_RATE_MAX : MB_EXPOSURE_RATE_MAX;
              const delta = Math.abs(out.exposure - exposure);
              check(
                delta <= rate * dt + EPS,
                () => `exposure step ${delta} > ${rate}*${dt} at t=${t} (easing=${easing})`,
              );

              exposure = out.exposure;
              s = out.state;

              if (out.completed) {
                check(!cancelled, () => 'completed after cancel');
                check(out.exposure === MB_EXPOSURE_BASELINE, () => `end exposure ${out.exposure}`);
                done = true;
              } else if (cancelled) {
                sinceCancel += dt;
                if (s.cancelRamp === null && exposure === MB_EXPOSURE_BASELINE) {
                  // Baseline reached within MB_CANCEL_S plus at most one frame.
                  check(
                    sinceCancel <= MB_CANCEL_S + dt + EPS,
                    () => `cancel ease took ${sinceCancel}s`,
                  );
                  done = true;
                } else {
                  check(
                    sinceCancel < MB_CANCEL_S + dt + EPS,
                    () => `still easing after ${sinceCancel}s (exposure ${exposure})`,
                  );
                }
              }
            }

            if (!cancelled) expect(s).toEqual(createMicroBreakState());
          },
        ),
        { numRuns: RUNS },
      );
    },
    TIMEOUT_MS,
  );
});
