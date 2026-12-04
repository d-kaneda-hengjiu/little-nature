import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import type { Channel, EnvironmentState } from '../../src/math/environment';
import {
  ELEV_KEYS,
  ELEV_MAX_DEG,
  FOG_DEFAULT_HEX,
  KEYFRAMES,
  KEY_SWITCH_ELEV,
  REBAKE,
  composeExposure,
  createLook,
  deriveLook,
  directionFromAngles,
  keyframe,
  needsRebake,
  srgbHexToLinear,
  sunElevationDeg,
  wetAlbedo,
  wetLook,
  type EnvironmentLook,
  type Rgb,
  type SkyParams,
  type Vec3,
} from '../../src/math/environmentLook';
import { MB_EXPOSURE_BASELINE } from '../../src/math/microBreak';

const RUNS = { numRuns: 200 };

// ---------------------------------------------------------------------------
// Helpers and generators
// ---------------------------------------------------------------------------

const ch = (value: number): Channel => ({ value, vel: 0 });

function stateOf(hours: number, o: number, m: number, r: number, wind: number, wet: number): EnvironmentState {
  return {
    hours: ch(hours),
    overcast: ch(o),
    mist: ch(m),
    rain: ch(r),
    wind: ch(wind),
    wetness: ch(wet),
  };
}

/** A [0, 1] value, with extremes, out-of-range and non-finite edge cases mixed in. */
const unitish = fc.oneof(
  { weight: 8, arbitrary: fc.double({ min: 0, max: 1, noNaN: true }) },
  { weight: 2, arbitrary: fc.constantFrom(0, 1) },
  { weight: 1, arbitrary: fc.constantFrom(-0.5, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY) },
);
const unit = fc.double({ min: 0, max: 1, noNaN: true });
const anyHours = fc.oneof(
  { weight: 8, arbitrary: fc.double({ min: 0, max: 24, maxExcluded: true, noNaN: true }) },
  { weight: 2, arbitrary: fc.double({ min: -1e6, max: 1e6, noNaN: true }) },
  { weight: 1, arbitrary: fc.constantFrom(Number.NaN, Number.POSITIVE_INFINITY) },
);
const anyState = fc
  .tuple(anyHours, unitish, unitish, unitish, unitish, unitish)
  .map(([h, o, m, r, w, wet]) => stateOf(h, o, m, r, w, wet));

const norm = (v: Vec3): number => Math.hypot(v[0], v[1], v[2]);
const inRange = (v: number, lo: number, hi: number): boolean => Number.isFinite(v) && v >= lo - 1e-12 && v <= hi + 1e-12;
const rgbIn = (c: Rgb, lo: number, hi: number): boolean => c.every((x) => inRange(x, lo, hi));

function angleDeg(a: Vec3, b: Vec3): number {
  const cx = a[1] * b[2] - a[2] * b[1];
  const cy = a[2] * b[0] - a[0] * b[2];
  const cz = a[0] * b[1] - a[1] * b[0];
  const dot = a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  return (Math.atan2(Math.hypot(cx, cy, cz), dot) * 180) / Math.PI;
}

/** Max |d keyframe / d e| of a table: smoothstep peak slope 1.5 * |Δv| / Δe per segment. */
function tableSlope(values: readonly number[]): number {
  let s = 0;
  for (let i = 0; i + 1 < ELEV_KEYS.length; i++) {
    s = Math.max(s, (1.5 * Math.abs(values[i + 1]! - values[i]!)) / (ELEV_KEYS[i + 1]! - ELEV_KEYS[i]!));
  }
  return s;
}
/** Max per-channel slope of an sRGB hex table in linear RGB. */
function rgbTableSlope(hexes: readonly number[]): number {
  const lin = hexes.map(srgbHexToLinear);
  return Math.max(tableSlope(lin.map((c) => c[0])), tableSlope(lin.map((c) => c[1])), tableSlope(lin.map((c) => c[2])));
}

/** Max |dE/dh| in degrees per hour: 62° * π / 12. */
const ELEV_RATE = (ELEV_MAX_DEG * Math.PI) / 12;
/** Smoothstep peak slope 1.5 / (b - a). */
const ss = (a: number, b: number): number => 1.5 / (b - a);
const FOG_DEFAULT_MIN = Math.min(...srgbHexToLinear(FOG_DEFAULT_HEX));

const L_SUN_I = tableSlope(KEYFRAMES.sunIntensity);
const L_MOON_I = tableSlope(KEYFRAMES.moonIntensity);
const L_KEY_I = Math.max(L_SUN_I, L_MOON_I);
const L_FOG = rgbTableSlope(KEYFRAMES.fogColor) * 1.015; // mist mix toward 1.05 * luminance, weight <= 0.3

/**
 * Lipschitz bounds per hour of the scalar look parameters with the weather fixed. Weather
 * multipliers are bounded by their maxima; desaturation and clamping are 1-Lipschitz in max norm.
 */
const LIPSCHITZ_PER_H: ReadonlyArray<readonly [string, (l: EnvironmentLook) => number, number]> = [
  ['keyIntensity', (l) => l.keyIntensity, L_KEY_I * ELEV_RATE],
  ['hemiIntensity', (l) => l.hemiIntensity, tableSlope(KEYFRAMES.hemiIntensity) * 1.15 * ELEV_RATE],
  ['exposure', (l) => l.exposure, tableSlope(KEYFRAMES.exposure) * 1.08 * ELEV_RATE],
  ['envIntensity', (l) => l.envIntensity, tableSlope(KEYFRAMES.envIntensity) * ELEV_RATE],
  ['waterEnvIntensity', (l) => l.waterEnvIntensity, (tableSlope(KEYFRAMES.envIntensity) * 0.22 * ELEV_RATE) / 0.35],
  ['turbidity', (l) => l.sky.turbidity, tableSlope(KEYFRAMES.turbidity) * ELEV_RATE],
  ['rayleigh', (l) => l.sky.rayleigh, tableSlope(KEYFRAMES.rayleigh) * ELEV_RATE],
  ['mie', (l) => l.sky.mieCoefficient, tableSlope(KEYFRAMES.mie) * 2 * ELEV_RATE],
  ['starVisibility', (l) => l.starVisibility, ss(-12, -4) * ELEV_RATE],
  ['fireflyVisibility', (l) => l.fireflyVisibility, ss(-8, -1) * ELEV_RATE],
  ['daylight', (l) => l.daylight, ss(-4, 6) * ELEV_RATE],
  ...[0, 1, 2].flatMap((i) => [
    [`hemiSky[${i}]`, (l: EnvironmentLook) => l.hemiSky[i]!, rgbTableSlope(KEYFRAMES.hemiSky) * ELEV_RATE] as const,
    [`hemiGround[${i}]`, (l: EnvironmentLook) => l.hemiGround[i]!, rgbTableSlope(KEYFRAMES.hemiGround) * ELEV_RATE] as const,
    [`fogColor[${i}]`, (l: EnvironmentLook) => l.fogColor[i]!, L_FOG * ELEV_RATE] as const,
    [`treelineTint[${i}]`, (l: EnvironmentLook) => l.treelineTint[i]!, (L_FOG * ELEV_RATE) / FOG_DEFAULT_MIN] as const,
    [`rimColor[${i}]`, (l: EnvironmentLook) => l.rimColor[i]!, rgbTableSlope(KEYFRAMES.hemiSky) * ELEV_RATE] as const,
    // Intensity-weighted key color: continuous across the moon switch, unlike the raw color.
    [
      `keyIntensity*keyColor[${i}]`,
      (l: EnvironmentLook) => l.keyIntensity * l.keyColor[i]!,
      (L_KEY_I + KEYFRAMES.sunIntensity[ELEV_KEYS.length - 1]! * rgbTableSlope(KEYFRAMES.sunColor)) * ELEV_RATE,
    ] as const,
  ]),
];

/** Upper bound on the sun's angular speed in degrees per hour (elevation 16.2°/h, azimuth 15°/h). */
const SUN_ANGULAR_RATE = Math.hypot(ELEV_RATE, 15);

// ---------------------------------------------------------------------------
// Properties
// ---------------------------------------------------------------------------

describe('environmentLook properties', () => {
  /**
   * Feature: 06-environment-time-weather-wind, Property 4: Derived look parameters are bounded for any state
   * **Validates: Requirements 4.3, 4.4, 6.1, 6.4, 6.6, 6.9, 8.1, 8.2, 8.3, 8.4, 8.5, 9.5**
   */
  it('P4 derived look parameters are bounded for any state', () => {
    const look = createLook();
    const refs = [look.keyDir, look.keyColor, look.hemiSky, look.hemiGround, look.fogColor, look.sky, look.sky.sunDir];
    fc.assert(
      fc.property(anyState, (s) => {
        const out = deriveLook(s, look);
        expect(out).toBe(look);
        // Writes in place: nested objects keep their identity.
        refs.forEach((r, i) => expect([out.keyDir, out.keyColor, out.hemiSky, out.hemiGround, out.fogColor, out.sky, out.sky.sunDir][i]).toBe(r));

        expect(Math.abs(norm(out.keyDir) - 1)).toBeLessThanOrEqual(1e-9);
        expect(Math.abs(norm(out.sky.sunDir) - 1)).toBeLessThanOrEqual(1e-9);
        expect(inRange(out.keyIntensity, 0, 3.2)).toBe(true);
        expect(inRange(out.shadowIntensity, 0.25, 1)).toBe(true);
        expect(inRange(out.hemiIntensity, 0.14, 1.15)).toBe(true);
        for (const c of [out.keyColor, out.hemiSky, out.hemiGround, out.fogColor, out.rimColor]) {
          expect(rgbIn(c, 0, 1)).toBe(true);
        }
        expect(rgbIn(out.treelineTint, 0, 1.25)).toBe(true);
        expect(inRange(out.fogDensity, 0.0065, 0.0286)).toBe(true);
        expect(inRange(out.exposure, 0.68, 0.85)).toBe(true);
        expect(inRange(out.envIntensity, 0.084, 0.4)).toBe(true);
        expect(Number.isFinite(out.waterEnvIntensity)).toBe(true);
        expect(inRange(out.sky.turbidity, 2.5, 12)).toBe(true);
        expect(inRange(out.sky.rayleigh, 0.9, 3.0)).toBe(true);
        expect(inRange(out.sky.mieCoefficient, 0.004, 0.018)).toBe(true);
        expect(inRange(out.sky.cloudCoverage, 0.4, 0.95)).toBe(true);
        expect(inRange(out.sky.cloudDensity, 0.4, 0.8)).toBe(true);
        expect(Number.isFinite(out.sky.mieDirectionalG)).toBe(true);
        for (const v of [out.starVisibility, out.fireflyVisibility, out.daylight, out.rainStreakAlpha, out.rippleStrength, out.wetness]) {
          expect(inRange(v, 0, 1)).toBe(true);
        }
        for (const v of [out.sunElevationDeg, out.sunAzimuthDeg, out.cloudTimeRate, out.windAmpGain, out.windRate]) {
          expect(Number.isFinite(v)).toBe(true);
        }
      }),
      RUNS,
    );
  });

  /**
   * Feature: 06-environment-time-weather-wind, Property 4: Derived look parameters are bounded for any state (wet look)
   * **Validates: Requirements 9.5**
   */
  it('P4 wet look roughness is in [floor, base] and non-increasing; albedo in [0.88, 1]', () => {
    fc.assert(
      fc.property(
        fc.double({ min: 0, max: 1, noNaN: true }),
        fc.double({ min: 0, max: 0.5, noNaN: true }),
        fc.double({ min: 0, max: 1, noNaN: true }),
        unit,
        unit,
        (base, delta, floorFrac, w1, w2) => {
          const floor = base * floorFrac;
          const [lo, hi] = w1 <= w2 ? [w1, w2] : [w2, w1];
          const rLo = wetLook(lo, base, delta, floor);
          const rHi = wetLook(hi, base, delta, floor);
          expect(inRange(rLo, floor, base)).toBe(true);
          expect(inRange(rHi, floor, base)).toBe(true);
          expect(rHi).toBeLessThanOrEqual(rLo);
          expect(wetLook(0, base, delta, floor)).toBe(base);
          expect(inRange(wetAlbedo(w1), 0.88, 1)).toBe(true);
          expect(wetAlbedo(hi)).toBeLessThanOrEqual(wetAlbedo(lo));
        },
      ),
      RUNS,
    );
  });

  /**
   * Feature: 06-environment-time-weather-wind, Property 5: Look parameters are continuous in the state and the key light switch is dark
   * **Validates: Requirements 4.1, 4.5, 6.2**
   */
  it('P5 look parameters are Lipschitz-continuous in hours and the key switch is dark', () => {
    const a = createLook();
    const b = createLook();
    fc.assert(
      fc.property(
        fc.double({ min: 0, max: 24, maxExcluded: true, noNaN: true }),
        fc.double({ min: 1e-6, max: 0.01, noNaN: true }),
        unit,
        unit,
        unit,
        unit,
        unit,
        (h, d, o, m, r, wind, wet) => {
          deriveLook(stateOf(h, o, m, r, wind, wet), a);
          deriveLook(stateOf(h + d, o, m, r, wind, wet), b); // h + d may cross the 24 h wrap
          for (const [name, get, L] of LIPSCHITZ_PER_H) {
            const diff = Math.abs(get(b) - get(a));
            if (!(diff <= L * d * 1.05 + 1e-12)) {
              throw new Error(`${name}: |Δ| ${diff} > L ${L} * δ ${d} at h ${h}`);
            }
          }
          expect(angleDeg(a.sky.sunDir, b.sky.sunDir)).toBeLessThanOrEqual(SUN_ANGULAR_RATE * d * 1.05 + 1e-9);
          // The sun/moon switch only happens where the key light is dark.
          if (a.keyIsMoon !== b.keyIsMoon) {
            expect(a.keyIntensity).toBeLessThanOrEqual(L_KEY_I * ELEV_RATE * d * 1.05 + 1e-12);
            expect(b.keyIntensity).toBeLessThanOrEqual(L_KEY_I * ELEV_RATE * d * 1.05 + 1e-12);
            expect(a.keyIntensity).toBeLessThanOrEqual(1e-3);
            expect(b.keyIntensity).toBeLessThanOrEqual(1e-3);
          }
        },
      ),
      RUNS,
    );
  });

  /**
   * Feature: 06-environment-time-weather-wind, Property 5: Look parameters are continuous in the state and the key light switch is dark (wrap and switch)
   * **Validates: Requirements 4.1, 4.5, 6.2**
   */
  it('P5 sun direction is continuous across the 24 h wrap and both key intensities are ~0 near the switch', () => {
    const a = createLook();
    const b = createLook();
    fc.assert(
      fc.property(
        fc.double({ min: 0, max: 0.01, noNaN: true }),
        fc.double({ min: 1e-6, max: 0.01, noNaN: true }),
        fc.double({ min: KEY_SWITCH_ELEV - 0.01, max: KEY_SWITCH_ELEV + 0.01, noNaN: true }),
        fc.boolean(),
        unit,
        unit,
        unit,
        (before, after, e, morning, o, m, r) => {
          // Across the wrap: 24 - before and 0 + after.
          deriveLook(stateOf(24 - before - 1e-9, o, m, r, 0.5, 0), a);
          deriveLook(stateOf(after, o, m, r, 0.5, 0), b);
          const gap = before + 1e-9 + after;
          expect(angleDeg(a.sky.sunDir, b.sky.sunDir)).toBeLessThanOrEqual(SUN_ANGULAR_RATE * gap * 1.05 + 1e-9);

          // Near the switch elevation: raw keyframes and the derived key intensity are dark.
          expect(keyframe(e, KEYFRAMES.sunIntensity)).toBeLessThanOrEqual(1e-3);
          expect(keyframe(e, KEYFRAMES.moonIntensity)).toBeLessThanOrEqual(1e-3);
          const asin = (12 / Math.PI) * Math.asin(e / ELEV_MAX_DEG);
          const h = morning ? 6 + asin : 18 - asin;
          expect(Math.abs(sunElevationDeg(h) - e)).toBeLessThanOrEqual(1e-9);
          deriveLook(stateOf(h, o, m, r, 0.5, 0), a);
          expect(a.keyIntensity).toBeLessThanOrEqual(1e-3);
        },
      ),
      RUNS,
    );
  });

  /**
   * Feature: 06-environment-time-weather-wind, Property 6: Exposure composition is bounded and neutral at the rig baseline
   * **Validates: Requirements 5.1, 5.2, 5.3, 5.4**
   */
  it('P6 exposure composition is bounded, monotone and neutral at the rig baseline', () => {
    const env = fc.double({ min: 0.68, max: 0.85, noNaN: true });
    const rigFinite = fc.double({ min: -10, max: 10, noNaN: true });
    const rigAny = fc.oneof(
      { weight: 6, arbitrary: rigFinite },
      { weight: 1, arbitrary: fc.constantFrom(Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 0.1, 0.82, 0.85) },
    );
    fc.assert(
      fc.property(env, env, rigAny, rigFinite, rigFinite, (e1, e2, r, r1, r2) => {
        const v = composeExposure(e1, r);
        expect(inRange(v, 0.05, 1.0)).toBe(true);
        expect(composeExposure(e1, MB_EXPOSURE_BASELINE)).toBe(e1);
        const [rl, rh] = r1 <= r2 ? [r1, r2] : [r2, r1];
        expect(composeExposure(e1, rl)).toBeLessThanOrEqual(composeExposure(e1, rh));
        const [el, eh] = e1 <= e2 ? [e1, e2] : [e2, e1];
        expect(composeExposure(el, r1)).toBeLessThanOrEqual(composeExposure(eh, r1));
        expect(composeExposure(el, r)).toBeLessThanOrEqual(composeExposure(eh, r));
      }),
      RUNS,
    );
  });

  /**
   * Feature: 06-environment-time-weather-wind, Property 7: Re-bake throttle respects the interval and the thresholds
   * **Validates: Requirements 7.2, 7.3, 7.4, 7.5**
   */
  describe('P7 re-bake throttle respects the interval and the thresholds', () => {
    const elev = fc.double({ min: -70, max: 70, noNaN: true });
    const az = fc.double({ min: 0, max: 360, maxExcluded: true, noNaN: true });
    const sky = fc
      .record({
        turbidity: fc.double({ min: 2.5, max: 12, noNaN: true }),
        rayleigh: fc.double({ min: 0.9, max: 3, noNaN: true }),
        mieCoefficient: fc.double({ min: 0.004, max: 0.018, noNaN: true }),
        cloudCoverage: fc.double({ min: 0.4, max: 0.95, noNaN: true }),
        cloudDensity: fc.double({ min: 0.4, max: 0.8, noNaN: true }),
        e: elev,
        az,
      })
      .map(
        ({ e, az: a, ...rest }): SkyParams => ({ ...rest, mieDirectionalG: 0.82, sunDir: directionFromAngles(e, a) }),
      );
    const clone = (s: SkyParams): SkyParams => ({ ...s, sunDir: [...s.sunDir] as Vec3 });
    const since = fc.double({ min: 0.5, max: 100, noNaN: true });
    const early = fc.double({ min: 0, max: 0.5, maxExcluded: true, noNaN: true });

    type Field = 'turbidity' | 'rayleigh' | 'mieCoefficient' | 'cloudCoverage' | 'cloudDensity';
    const THRESH: Record<Field, number> = {
      turbidity: REBAKE.turbidity,
      rayleigh: REBAKE.rayleigh,
      mieCoefficient: REBAKE.mie,
      cloudCoverage: REBAKE.cloud,
      cloudDensity: REBAKE.cloud,
    };
    const field = fc.constantFrom<Field>('turbidity', 'rayleigh', 'mieCoefficient', 'cloudCoverage', 'cloudDensity');
    const sign = fc.constantFrom(-1, 1);

    it('never re-bakes before the minimum interval and never for identical skies', () => {
      fc.assert(
        fc.property(sky, sky, early, since, fc.boolean(), (a, b, t, tOk, settled) => {
          expect(needsRebake(a, b, t, settled)).toBe(false);
          expect(needsRebake(a, clone(a), tOk, settled)).toBe(false);
          expect(needsRebake(a, a, tOk, settled)).toBe(false);
        }),
        RUNS,
      );
    });

    it('re-bakes after the interval when the sun moved >= 1° or a parameter crossed its threshold', () => {
      fc.assert(
        fc.property(
          elev.filter((e) => Math.abs(e) <= 60),
          az,
          fc.double({ min: 1.001, max: 10, noNaN: true }),
          sign,
          sky,
          field,
          fc.double({ min: 1.001, max: 3, noNaN: true }),
          since,
          fc.boolean(),
          (e, a, dE, sg, base, f, k, t, settled) => {
            const baked = { ...clone(base), sunDir: directionFromAngles(e, a) };
            const moved = { ...clone(baked), sunDir: directionFromAngles(e + sg * dE, a) };
            expect(needsRebake(baked, moved, t, settled)).toBe(true);
            const changed = clone(baked);
            changed[f] = baked[f] + sg * k * THRESH[f];
            expect(needsRebake(baked, changed, t, settled)).toBe(true);
          },
        ),
        RUNS,
      );
    });

    it('below every threshold: re-bakes only when settled and something differs', () => {
      fc.assert(
        fc.property(
          elev.filter((e) => Math.abs(e) <= 60),
          az,
          fc.double({ min: 0, max: 0.99, noNaN: true }),
          fc.array(fc.double({ min: -0.99, max: 0.99, noNaN: true }), { minLength: 5, maxLength: 5 }),
          sky,
          since,
          (e, a, dE, ks, base, t) => {
            const baked = { ...clone(base), sunDir: directionFromAngles(e, a) };
            const now = { ...clone(baked), sunDir: directionFromAngles(e + dE, a) };
            const fields: Field[] = ['turbidity', 'rayleigh', 'mieCoefficient', 'cloudCoverage', 'cloudDensity'];
            fields.forEach((f, i) => (now[f] = baked[f] + ks[i]! * THRESH[f]));
            const differs =
              fields.some((f) => now[f] !== baked[f]) || now.sunDir.some((v, i) => v !== baked.sunDir[i]);
            expect(needsRebake(baked, now, t, false)).toBe(false);
            if (differs) expect(needsRebake(baked, now, t, true)).toBe(true);
          },
        ),
        RUNS,
      );
    });
  });
});
