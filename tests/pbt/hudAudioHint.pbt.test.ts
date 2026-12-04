import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import {
  HINT_DELAY_MS,
  hintRule,
  hintShown,
  nextHintAt,
  stepHint,
  unlockNeeded,
  type HintInput,
  type HintTimer,
} from '../../src/math/hudMath';
import type { SoundscapeStatus } from '../../src/math/audioMath';

const RUNS = 200;

const STATUSES: readonly SoundscapeStatus[] = ['locked', 'starting', 'running', 'suspended', 'muted'];

const inputArb: fc.Arbitrary<HintInput> = fc.record({
  status: fc.constantFrom(...STATUSES),
  muted: fc.boolean(),
  pageHidden: fc.boolean(),
  attempted: fc.boolean(),
  dismissed: fc.boolean(),
});

/** One timeline step: time advance (ms), rule value and HUD shown flag. */
const stepArb = fc.record({
  dt: fc.oneof(
    fc.double({ min: 0, max: 2 * HINT_DELAY_MS, noNaN: true }),
    fc.constantFrom(0, HINT_DELAY_MS, HINT_DELAY_MS / 2),
  ),
  rule: fc.boolean(),
  hud: fc.boolean(),
});

describe('Feature: 07-hud-controls, Property 5: Unlock and hint rules match their definitions', () => {
  // **Validates: Requirements 8.5, 8.9**
  it('unlockNeeded and hintRule equal their definitions', () => {
    fc.assert(
      fc.property(inputArb, (i) => {
        const needed = !i.pageHidden && ((i.status === 'locked' && !i.attempted) || i.status === 'suspended');
        expect(unlockNeeded(i)).toBe(needed);
        expect(hintRule(i)).toBe(needed && !i.muted && !i.dismissed);
      }),
      { numRuns: RUNS },
    );
  });

  // **Validates: Requirements 8.5, 8.8**
  it('unlockNeeded is independent of muted and dismissed; dismissed blocks the hint', () => {
    fc.assert(
      fc.property(inputArb, fc.boolean(), fc.boolean(), (i, muted, dismissed) => {
        expect(unlockNeeded({ ...i, muted, dismissed })).toBe(unlockNeeded(i));
        expect(hintRule({ ...i, dismissed: true })).toBe(false);
      }),
      { numRuns: RUNS },
    );
  });

  // **Validates: Requirements 8.9**
  it('a locked status after an attempt never needs an unlock or a hint', () => {
    fc.assert(
      fc.property(inputArb, (i) => {
        const after = { ...i, status: 'locked' as const, attempted: true };
        expect(unlockNeeded(after)).toBe(false);
        expect(hintRule(after)).toBe(false);
      }),
      { numRuns: RUNS },
    );
  });

  // **Validates: Requirements 8.6, 8.7**
  it('hintShown matches a reference model of continuous rule runs over any timeline', () => {
    fc.assert(
      fc.property(fc.double({ min: 0, max: 1e6, noNaN: true }), fc.array(stepArb, { maxLength: 40 }), (t0, steps) => {
        let h: HintTimer = { since: null };
        let runStart: number | null = null;
        let t = t0;
        for (const s of steps) {
          t += s.dt;
          h = stepHint(h, s.rule, t);
          runStart = s.rule ? (runStart ?? t) : null;

          const expected = s.hud && runStart !== null && t - runStart >= HINT_DELAY_MS;
          expect(hintShown(h, s.hud, t)).toBe(expected);
          expect(nextHintAt(h)).toBe(runStart === null ? null : runStart + HINT_DELAY_MS);
          // The hint hides at once on the first step where the rule is false.
          if (!s.rule) expect(hintShown(h, true, t + 10 * HINT_DELAY_MS)).toBe(false);
        }
      }),
      { numRuns: RUNS },
    );
  });
});
