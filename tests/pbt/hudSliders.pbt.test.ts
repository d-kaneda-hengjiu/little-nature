import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
  clockText,
  hoursToSlider,
  levelToSlider,
  matchMood,
  pressedTimePreset,
  sliderToHours,
  sliderToLevel,
  windToSlider,
} from '../../src/math/hudMath';
import {
  MOODS,
  TIME_PRESET_HOURS,
  moodTargets,
  type AutoMode,
  type EnvironmentTargets,
  type Mood,
  type TimePreset,
  type WeatherPreset,
} from '../../src/math/environment';

const RUNS = 200;

/** Distance between two hour values on the 24 h circle, in [0, 12]. */
const circDist = (a: number, b: number): number => {
  const d = (((a - b) % 24) + 24) % 24;
  return Math.min(d, 24 - d);
};

/** Finite hours with a wide range, plus values near the day boundaries. */
const finiteHours = fc.oneof(
  fc.double({ min: -1e6, max: 1e6, noNaN: true, noDefaultInfinity: true }),
  fc.double({ min: -0.01, max: 0.01, noNaN: true }),
  fc.double({ min: 23.99, max: 24.01, noNaN: true }),
  fc.double({ min: 0, max: 24, noNaN: true, maxExcluded: true }),
);
const nonFinite = fc.constantFrom(Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY);
const anyNumber = fc.oneof(fc.double(), finiteHours, nonFinite, fc.integer({ min: -500, max: 500 }));

const MOOD_NAMES = Object.keys(MOODS) as Mood[];
const PRESET_NAMES = Object.keys(TIME_PRESET_HOURS) as TimePreset[];
const moodArb = fc.constantFrom(...MOOD_NAMES);
const presetArb = fc.constantFrom(...PRESET_NAMES);
const weatherArb = fc.constantFrom<WeatherPreset>('clear', 'overcast', 'mist', 'rain');
const autoArb = fc.constantFrom<AutoMode>('off', 'real-clock', 'day-cycle');

/** Hours biased towards preset hours so that exact matches are exercised often. */
const hoursNearPresets = fc.oneof(
  presetArb.map((p) => TIME_PRESET_HOURS[p]),
  presetArb.chain((p) =>
    fc.constantFrom(-1e-9, 1e-9, -0.25, 0.25).map((d) => TIME_PRESET_HOURS[p] + d),
  ),
  fc.double({ min: 0, max: 24, noNaN: true, maxExcluded: true }),
);

/** Wind values biased towards the mood bundle winds. */
const windArb = fc.oneof(
  moodArb.map((m) => MOODS[m].wind),
  fc.double({ min: 0, max: 1, noNaN: true }),
);

const targetsArb: fc.Arbitrary<EnvironmentTargets> = fc.record({
  hours: hoursNearPresets,
  weather: weatherArb,
  wind: windArb,
});

/** Targets that are a mood's exact targets, possibly with one field perturbed. */
const nearMoodArb = fc
  .tuple(moodArb, fc.double({ min: 0, max: 24, noNaN: true, maxExcluded: true }), fc.nat(3), weatherArb, windArb, autoArb)
  .map(([m, h, which, w, wind, auto]) => {
    const q = moodTargets(m, h);
    const t = { ...q.targets };
    let a = q.auto;
    if (which === 1) t.weather = w;
    else if (which === 2) t.wind = wind;
    else if (which === 3) a = auto;
    return { targets: t as EnvironmentTargets, auto: a };
  });

describe('Feature: 07-hud-controls, Property 3: Slider maps round-trip and stay close', () => {
  // **Validates: Requirements 4.1, 4.2, 4.3, 4.4, 4.5, 4.6**

  it('time slider values round-trip through hours', () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 95 }), (v) => {
        expect(hoursToSlider(sliderToHours(v))).toBe(v);
      }),
      { numRuns: RUNS },
    );
  });

  it('hoursToSlider gives an integer in [0, 95] within 0.125 h of the hours on the circle', () => {
    fc.assert(
      fc.property(finiteHours, (h) => {
        const v = hoursToSlider(h);
        expect(Number.isInteger(v)).toBe(true);
        expect(v).toBeGreaterThanOrEqual(0);
        expect(v).toBeLessThanOrEqual(95);
        expect(circDist(sliderToHours(v), h)).toBeLessThanOrEqual(0.125 + 1e-9);
      }),
      { numRuns: RUNS },
    );
  });

  it('clockText is a valid HH:MM within 30 s of the hours on the circle', () => {
    fc.assert(
      fc.property(finiteHours, (h) => {
        const s = clockText(h);
        expect(s).toMatch(/^([01]\d|2[0-3]):[0-5]\d$/);
        const shown = Number(s.slice(0, 2)) + Number(s.slice(3, 5)) / 60;
        expect(circDist(shown, h)).toBeLessThanOrEqual(30 / 3600 + 1e-9);
      }),
      { numRuns: RUNS },
    );
  });

  it('level and wind slider values round-trip through a level', () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 100 }), (v) => {
        expect(levelToSlider(sliderToLevel(v))).toBe(v);
        expect(windToSlider(sliderToLevel(v))).toBe(v);
      }),
      { numRuns: RUNS },
    );
  });

  it('levelToSlider and windToSlider give integers in [0, 100] for any number', () => {
    fc.assert(
      fc.property(anyNumber, (x) => {
        for (const v of [levelToSlider(x), windToSlider(x)]) {
          expect(Number.isInteger(v)).toBe(true);
          expect(v).toBeGreaterThanOrEqual(0);
          expect(v).toBeLessThanOrEqual(100);
        }
      }),
      { numRuns: RUNS },
    );
  });

  it('non-finite inputs map to the defaults', () => {
    fc.assert(
      fc.property(nonFinite, (x) => {
        expect(hoursToSlider(x)).toBe(68);
        expect(sliderToHours(x)).toBe(68 / 4);
        expect(windToSlider(x)).toBe(50);
        expect(levelToSlider(x)).toBe(0);
      }),
      { numRuns: RUNS },
    );
  });
});

describe('Feature: 07-hud-controls, Property 4: Mood and preset display tells the truth', () => {
  // **Validates: Requirements 3.9, 3.10**

  it('matchMood recognises the targets of every mood', () => {
    fc.assert(
      fc.property(moodArb, finiteHours, (m, h) => {
        const q = moodTargets(m, h);
        expect(matchMood(q.targets, q.auto)).toBe(m);
      }),
      { numRuns: RUNS },
    );
  });

  it('a non-null matchMood result names a bundle equal to the inputs', () => {
    fc.assert(
      fc.property(
        fc.oneof(fc.record({ targets: targetsArb, auto: autoArb }), nearMoodArb),
        ({ targets, auto }) => {
          const m = matchMood(targets, auto);
          if (m === null) return;
          const b = MOODS[m];
          expect(b.weather).toBe(targets.weather);
          expect(b.wind).toBe(targets.wind);
          expect(b.auto).toBe(auto);
          if (b.time !== null) expect(TIME_PRESET_HOURS[b.time]).toBe(targets.hours);
        },
      ),
      { numRuns: RUNS },
    );
  });

  it('pressedTimePreset returns a preset exactly when the hours equal its hours', () => {
    fc.assert(
      fc.property(fc.oneof(hoursNearPresets, anyNumber), (h) => {
        const p = pressedTimePreset(h);
        const equal = PRESET_NAMES.filter((n) => TIME_PRESET_HOURS[n] === h);
        if (equal.length === 0) expect(p).toBeNull();
        else expect(equal).toContain(p);
      }),
      { numRuns: RUNS },
    );
  });
});
