import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import {
  MODIFIER_KEYS,
  MOVEMENT_KEYS,
  QUALITY_CYCLE,
  keyAction,
  nextQuality,
  revealsOnKey,
  type HudQualityMode,
  type KeyAction,
  type KeyInput,
  type KeyTarget,
} from '../../src/math/hudMath';

const RUNS = 200;

/** The HUD_Key table from Requirement 5.1, written independently of the module. */
const EXPECTED: Readonly<Record<string, KeyAction>> = {
  Space: { type: 'toggle-glide' },
  KeyM: { type: 'toggle-mute' },
  KeyQ: { type: 'cycle-quality' },
  Digit1: { type: 'set-quality', mode: 'auto' },
  Digit2: { type: 'set-quality', mode: 'high' },
  Digit3: { type: 'set-quality', mode: 'low' },
  KeyB: { type: 'toggle-micro-break' },
  Escape: { type: 'collapse' },
};
const HUD_CODES = Object.keys(EXPECTED);
const MOVEMENT = ['KeyW', 'KeyA', 'KeyS', 'KeyD', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'];
const MODIFIERS = [
  'ShiftLeft',
  'ShiftRight',
  'ControlLeft',
  'ControlRight',
  'AltLeft',
  'AltRight',
  'MetaLeft',
  'MetaRight',
];
const OTHER_REAL = ['Enter', 'NumpadEnter', 'Tab', 'KeyE', 'KeyZ', 'Digit0', 'Digit4', 'F1', 'Backspace', 'space', 'keym'];

const codeArb: fc.Arbitrary<string> = fc.oneof(
  fc.constantFrom(...HUD_CODES),
  fc.constantFrom(...MOVEMENT),
  fc.constantFrom(...MODIFIERS),
  fc.constantFrom(...OTHER_REAL),
  fc.constantFrom('__proto__', 'constructor', 'toString', 'hasOwnProperty', ''),
  fc.string({ maxLength: 12 }),
);
const targetArb: fc.Arbitrary<KeyTarget> = fc.constantFrom('form', 'button', 'other');
const inputArb: fc.Arbitrary<KeyInput> = fc.record({
  code: codeArb,
  ctrl: fc.boolean(),
  meta: fc.boolean(),
  alt: fc.boolean(),
  repeat: fc.boolean(),
  target: targetArb,
});
const modeArb: fc.Arbitrary<HudQualityMode> = fc.constantFrom('auto', 'high', 'low');

/** Reference model of Requirements 5.1 to 5.5. */
function expected(k: KeyInput): KeyAction | null {
  if (k.ctrl || k.meta || k.alt || k.repeat) return null;
  if (k.target === 'form' && k.code !== 'Escape') return null;
  if (k.target === 'button' && (k.code === 'Space' || k.code === 'Enter' || k.code === 'NumpadEnter')) return null;
  return Object.prototype.hasOwnProperty.call(EXPECTED, k.code) ? EXPECTED[k.code]! : null;
}

describe('Feature: 07-hud-controls, Property 2: Key mapping is total, guarded and deterministic', () => {
  it('matches the HUD_Key table and guard rules for any key input', () => {
    /** **Validates: Requirements 5.1, 5.2, 5.3, 5.4, 5.5** */
    fc.assert(
      fc.property(inputArb, (k) => {
        const got = keyAction(k);
        const want = expected(k);
        if (want === null) expect(got).toBeNull();
        else expect(got).toEqual(want);
      }),
      { numRuns: RUNS },
    );
  });

  it('maps every HUD_Key on an unguarded `other` target to its action', () => {
    /** **Validates: Requirements 5.1** */
    fc.assert(
      fc.property(fc.constantFrom(...HUD_CODES), (code) => {
        const got = keyAction({ code, ctrl: false, meta: false, alt: false, repeat: false, target: 'other' });
        expect(got).toEqual(EXPECTED[code]);
      }),
      { numRuns: RUNS },
    );
  });

  it('returns null for Movement_Keys and non-HUD codes on any target', () => {
    /** **Validates: Requirements 5.2** */
    const nonHud = codeArb.filter((c) => !Object.prototype.hasOwnProperty.call(EXPECTED, c));
    fc.assert(
      fc.property(
        fc.oneof(fc.constantFrom(...MOVEMENT), nonHud),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        targetArb,
        (code, ctrl, meta, alt, repeat, target) => {
          expect(keyAction({ code, ctrl, meta, alt, repeat, target })).toBeNull();
        },
      ),
      { numRuns: RUNS },
    );
  });

  it('returns null whenever a Ctrl, Meta or Alt modifier or auto-repeat is set', () => {
    /** **Validates: Requirements 5.3** */
    const guarded = inputArb.filter((k) => k.ctrl || k.meta || k.alt || k.repeat);
    fc.assert(
      fc.property(guarded, (k) => {
        expect(keyAction(k)).toBeNull();
      }),
      { numRuns: RUNS },
    );
  });

  it('returns null on a form target except Escape, and for Space/Enter/NumpadEnter on a button', () => {
    /** **Validates: Requirements 5.4, 5.5** */
    fc.assert(
      fc.property(codeArb, (code) => {
        const base = { ctrl: false, meta: false, alt: false, repeat: false } as const;
        const onForm = keyAction({ ...base, code, target: 'form' });
        if (code === 'Escape') expect(onForm).toEqual({ type: 'collapse' });
        else expect(onForm).toBeNull();
        if (code === 'Space' || code === 'Enter' || code === 'NumpadEnter') {
          expect(keyAction({ ...base, code, target: 'button' })).toBeNull();
        }
      }),
      { numRuns: RUNS },
    );
  });

  it('is deterministic: identical input gives identical output', () => {
    /** **Validates: Requirements 5.8** */
    fc.assert(
      fc.property(inputArb, (k) => {
        const a = keyAction(k);
        const b = keyAction({ ...k });
        expect(b).toEqual(a);
      }),
      { numRuns: RUNS },
    );
  });

  it('three nextQuality steps return to the start and visit each mode once', () => {
    /** **Validates: Requirements 5.6** */
    fc.assert(
      fc.property(modeArb, (m) => {
        const a = nextQuality(m);
        const b = nextQuality(a);
        const c = nextQuality(b);
        expect(c).toBe(m);
        expect(new Set([m, a, b])).toEqual(new Set(QUALITY_CYCLE));
        expect(QUALITY_CYCLE.length).toBe(3);
      }),
      { numRuns: RUNS },
    );
  });

  it('revealsOnKey is false exactly for Movement_Keys and bare modifier codes', () => {
    /** **Validates: Requirements 2.6** */
    expect([...MOVEMENT_KEYS].sort()).toEqual([...MOVEMENT].sort());
    expect([...MODIFIER_KEYS].sort()).toEqual([...MODIFIERS].sort());
    fc.assert(
      fc.property(codeArb, (code) => {
        const silent = MOVEMENT.includes(code) || MODIFIERS.includes(code);
        expect(revealsOnKey(code)).toBe(!silent);
      }),
      { numRuns: RUNS },
    );
  });
});
