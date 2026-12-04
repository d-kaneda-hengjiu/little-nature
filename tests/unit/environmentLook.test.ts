/**
 * Unit tests for the environment look (src/math/environmentLook.ts): the default look reproduces
 * today's scene, the preset sun elevations, and the keyframe tables of the design.
 * Validates: Requirements 2.3, 2.4, 4.1, 4.2
 *
 * "Today's constants" are hard-coded from commit b529cc1 (src/scene/skyLighting.ts,
 * src/scene/renderer.ts, src/scene/creekWater.ts) on purpose, so this test pins today's look even
 * while those modules are refactored. Expected colors are converted with three's `Color`
 * (sRGB hex to the linear working space), independent of `srgbHexToLinear`.
 */
import { describe, expect, it } from 'vitest';
import { Color, MathUtils, Vector3 } from 'three';
import {
  DEFAULT_TARGETS,
  H_GOLDEN,
  TIME_PRESET_HOURS,
  createEnvironmentModel,
  type TimePreset,
} from '../../src/math/environment';
import {
  ELEV_KEYS,
  KEYFRAMES,
  createLook,
  deriveLook,
  keyframe,
  srgbHexToLinear,
  sunAzimuthDeg,
  sunElevationDeg,
  type Rgb,
} from '../../src/math/environmentLook';

// Today's constants (commit b529cc1).
const TODAY = {
  sunElevDeg: 16, // skyLighting.ts SUN_ELEV_DEG
  sunAzDeg: 215, // skyLighting.ts SUN_AZ_DEG
  sunColor: 0xffd9a8, // new DirectionalLight(0xffd9a8, 2.4)
  sunIntensity: 2.4,
  hemiSky: 0xa9c8f0, // new HemisphereLight(0xa9c8f0, 0x5c7a3c, 0.9)
  hemiGround: 0x5c7a3c,
  hemiIntensity: 0.9,
  fogColor: 0xb9c9a8, // new FogExp2(0xb9c9a8, 0.0065)
  fogDensity: 0.0065,
  exposure: 0.72, // renderer.ts TONE_MAPPING_EXPOSURE
  envIntensity: 0.35, // skyLighting.ts ENVIRONMENT_INTENSITY
  waterEnvIntensity: 0.22, // creekWater.ts WATER_ENV_INTENSITY
  rimColor: 0xa9c8f0, // creekWater.ts RIM_SKY_COLOR
  turbidity: 4,
  rayleigh: 2.2,
  mie: 0.006,
  mieG: 0.82,
  cloudCoverage: 0.4, // three r187 Sky defaults
  cloudDensity: 0.4,
} as const;

const EPS = 1e-9;

function linear(hex: number): Rgb {
  const c = new Color(hex);
  return [c.r, c.g, c.b];
}

function expectRgbClose(actual: readonly number[], expected: readonly number[], eps = EPS): void {
  expect(actual).toHaveLength(3);
  for (let i = 0; i < 3; i++) expect(Math.abs(actual[i]! - expected[i]!)).toBeLessThanOrEqual(eps);
}

function todaySunDir(): [number, number, number] {
  const v = new Vector3().setFromSphericalCoords(
    1,
    MathUtils.degToRad(90 - TODAY.sunElevDeg),
    MathUtils.degToRad(TODAY.sunAzDeg),
  );
  return [v.x, v.y, v.z];
}

describe('default environment (Requirements 2.3, 2.4)', () => {
  it('the default model is at rest on the default targets', () => {
    const m = createEnvironmentModel();
    expect(m.targets).toEqual(DEFAULT_TARGETS);
    expect(m.auto).toBe('off');
    const s = m.state;
    expect(s.hours.value).toBe(H_GOLDEN);
    expect([s.overcast.value, s.mist.value, s.rain.value, s.wetness.value]).toEqual([0, 0, 0, 0]);
    expect(s.wind.value).toBe(0.5);
    for (const c of [s.hours, s.overcast, s.mist, s.rain, s.wind, s.wetness]) expect(c.vel).toBe(0);
  });

  it('the default look equals today\'s constants within 1e-9', () => {
    const look = deriveLook(createEnvironmentModel().state, createLook());
    expect(Math.abs(look.sunElevationDeg - TODAY.sunElevDeg)).toBeLessThanOrEqual(EPS);
    expect(Math.abs(look.sunAzimuthDeg - TODAY.sunAzDeg)).toBeLessThanOrEqual(EPS);

    const dir = todaySunDir();
    expect(look.keyIsMoon).toBe(false);
    expectRgbClose(look.keyDir, dir);
    expectRgbClose(look.sky.sunDir, dir);
    expect(Math.abs(look.keyIntensity - TODAY.sunIntensity)).toBeLessThanOrEqual(EPS);
    expectRgbClose(look.keyColor, linear(TODAY.sunColor));
    expect(Math.abs(look.shadowIntensity - 1)).toBeLessThanOrEqual(EPS);

    expect(Math.abs(look.hemiIntensity - TODAY.hemiIntensity)).toBeLessThanOrEqual(EPS);
    expectRgbClose(look.hemiSky, linear(TODAY.hemiSky));
    expectRgbClose(look.hemiGround, linear(TODAY.hemiGround));

    expectRgbClose(look.fogColor, linear(TODAY.fogColor));
    expect(Math.abs(look.fogDensity - TODAY.fogDensity)).toBeLessThanOrEqual(EPS);

    expect(Math.abs(look.exposure - TODAY.exposure)).toBeLessThanOrEqual(EPS);
    expect(Math.abs(look.envIntensity - TODAY.envIntensity)).toBeLessThanOrEqual(EPS);
    expect(Math.abs(look.waterEnvIntensity - TODAY.waterEnvIntensity)).toBeLessThanOrEqual(EPS);

    expect(Math.abs(look.sky.turbidity - TODAY.turbidity)).toBeLessThanOrEqual(EPS);
    expect(Math.abs(look.sky.rayleigh - TODAY.rayleigh)).toBeLessThanOrEqual(EPS);
    expect(Math.abs(look.sky.mieCoefficient - TODAY.mie)).toBeLessThanOrEqual(EPS);
    expect(Math.abs(look.sky.mieDirectionalG - TODAY.mieG)).toBeLessThanOrEqual(EPS);
    expect(Math.abs(look.sky.cloudCoverage - TODAY.cloudCoverage)).toBeLessThanOrEqual(EPS);
    expect(Math.abs(look.sky.cloudDensity - TODAY.cloudDensity)).toBeLessThanOrEqual(EPS);
    // The sky patch is neutral by default: gain exactly 1, no night glow.
    expect(look.skyGain).toBe(1);
    expect([...look.skyFloor]).toEqual([0, 0, 0]);

    expect(Math.abs(look.windAmpGain - 1)).toBeLessThanOrEqual(EPS);
    expect(Math.abs(look.windRate - 1)).toBeLessThanOrEqual(EPS);
    expectRgbClose(look.treelineTint, [1, 1, 1]);
    expectRgbClose(look.rimColor, linear(TODAY.rimColor));

    // Clear, dry, daytime: no night or weather elements.
    expect(look.starVisibility).toBe(0);
    expect(look.fireflyVisibility).toBe(0);
    expect(look.daylight).toBe(1);
    expect(look.rainStreakAlpha).toBe(0);
    expect(look.rippleStrength).toBe(0);
    expect(look.wetness).toBe(0);
  });

  it('createLook() starts on the default look', () => {
    const a = createLook();
    const b = deriveLook(createEnvironmentModel().state, createLook());
    expect(a).toEqual(b);
  });

  it('srgbHexToLinear matches three Color for the keyframe colors', () => {
    const hexes = [...KEYFRAMES.sunColor, ...KEYFRAMES.hemiSky, ...KEYFRAMES.hemiGround, ...KEYFRAMES.fogColor];
    for (const hex of hexes) expectRgbClose(srgbHexToLinear(hex), linear(hex), 1e-12);
  });
});

describe('sun path (Requirement 4.1)', () => {
  const PRESET_ELEV: Record<TimePreset, number> = {
    dawn: 3.2,
    morning: 43.8,
    noon: 62,
    'golden-hour': 16,
    dusk: -6.5,
    night: -59.9,
  };

  it('preset hours give the design elevations within 0.05°', () => {
    for (const [preset, elev] of Object.entries(PRESET_ELEV) as [TimePreset, number][]) {
      expect(Math.abs(sunElevationDeg(TIME_PRESET_HOURS[preset]) - elev), preset).toBeLessThanOrEqual(0.05);
    }
  });

  it('elevation follows 62° sin(π (h - 6) / 12)', () => {
    expect(sunElevationDeg(6)).toBeCloseTo(0, 12);
    expect(sunElevationDeg(12)).toBeCloseTo(62, 12);
    expect(sunElevationDeg(18)).toBeCloseTo(0, 12);
    expect(sunElevationDeg(0)).toBeCloseTo(-62, 12);
    expect(Math.abs(H_GOLDEN - 17.00298)).toBeLessThan(1e-5);
  });

  it('azimuth is 215° + 15° (h - H_GOLDEN), wrapped to [0, 360)', () => {
    expect(sunAzimuthDeg(H_GOLDEN)).toBeCloseTo(215, 12);
    expect(sunAzimuthDeg(12)).toBeCloseTo(215 + 15 * (12 - H_GOLDEN), 10);
    // 215 + 15 (23 - 17.00298) = 304.955; 215 + 15 (0 - 17.00298) = -40.04 -> 319.955.
    expect(sunAzimuthDeg(23)).toBeCloseTo(215 + 15 * (23 - H_GOLDEN), 10);
    expect(sunAzimuthDeg(0)).toBeCloseTo(360 + 215 - 15 * H_GOLDEN, 10);
    for (let h = 0; h < 24; h += 0.25) {
      const a = sunAzimuthDeg(h);
      expect(a).toBeGreaterThanOrEqual(0);
      expect(a).toBeLessThan(360);
    }
  });
});

describe('keyframe tables (Requirement 4.2)', () => {
  it('elevation keys match the design', () => {
    expect([...ELEV_KEYS]).toEqual([-18, -10, -5, 0, 6, 16, 35, 62]);
  });

  // The columns below 16° were tuned in task 18 (night luma floor, dimmer weather, smooth
  // transition); the 16° column (today's constants) and the bounds are unchanged.
  it('tables match the design', () => {
    expect([...KEYFRAMES.sunIntensity]).toEqual([0, 0, 0, 0.75, 0.9, 2.4, 3.0, 3.2]);
    expect([...KEYFRAMES.moonIntensity]).toEqual([0.35, 0.3, 0, 0, 0, 0, 0, 0]);
    expect([...KEYFRAMES.hemiIntensity]).toEqual([0.95, 0.95, 1.0, 1.0, 0.8, 0.9, 0.95, 1.0]);
    expect([...KEYFRAMES.exposure]).toEqual([0.85, 0.85, 0.85, 0.83, 0.74, 0.72, 0.69, 0.68]);
    expect([...KEYFRAMES.envIntensity]).toEqual([0.17, 0.18, 0.2, 0.17, 0.24, 0.35, 0.38, 0.4]);
    expect([...KEYFRAMES.sunColor]).toEqual([
      0xff7a45, 0xff7a45, 0xff7a45, 0xff8a50, 0xffb070, 0xffd9a8, 0xffeedd, 0xfff4e6,
    ]);
    expect([...KEYFRAMES.hemiSky]).toEqual([
      0x6680b0, 0x6a80ae, 0x7a88b8, 0x9aa4c8, 0xa6bce0, 0xa9c8f0, 0xb0d0f4, 0xb4d4f5,
    ]);
    expect([...KEYFRAMES.hemiGround]).toEqual([
      0x283040, 0x2a3238, 0x323a2c, 0x4a5a32, 0x566f38, 0x5c7a3c, 0x5f7f3e, 0x627f40,
    ]);
    expect([...KEYFRAMES.fogColor]).toEqual([
      0x1c2640, 0x343e5c, 0x525a78, 0x8f8a8c, 0xb0b49c, 0xb9c9a8, 0xc0d0b4, 0xc4d4bc,
    ]);
    expect([...KEYFRAMES.turbidity]).toEqual([4, 4, 5, 6, 5, 4, 3, 2.5]);
    expect([...KEYFRAMES.rayleigh]).toEqual([1.5, 1.5, 2.5, 3.0, 2.6, 2.2, 1.8, 1.6]);
    expect([...KEYFRAMES.mie]).toEqual([0.006, 0.006, 0.008, 0.009, 0.007, 0.006, 0.005, 0.004]);
    // Night sky glow is 0 from 6° up, so the default sky is untouched.
    for (const t of [KEYFRAMES.skyFloorR, KEYFRAMES.skyFloorG, KEYFRAMES.skyFloorB]) {
      expect(t.slice(4)).toEqual([0, 0, 0, 0]);
    }
  });

  it('the 16° column equals today\'s constants', () => {
    const i = ELEV_KEYS.indexOf(16);
    expect(KEYFRAMES.sunIntensity[i]).toBe(TODAY.sunIntensity);
    expect(KEYFRAMES.sunColor[i]).toBe(TODAY.sunColor);
    expect(KEYFRAMES.hemiIntensity[i]).toBe(TODAY.hemiIntensity);
    expect(KEYFRAMES.hemiSky[i]).toBe(TODAY.hemiSky);
    expect(KEYFRAMES.hemiGround[i]).toBe(TODAY.hemiGround);
    expect(KEYFRAMES.fogColor[i]).toBe(TODAY.fogColor);
    expect(KEYFRAMES.exposure[i]).toBe(TODAY.exposure);
    expect(KEYFRAMES.envIntensity[i]).toBe(TODAY.envIntensity);
    expect(KEYFRAMES.turbidity[i]).toBe(TODAY.turbidity);
    expect(KEYFRAMES.rayleigh[i]).toBe(TODAY.rayleigh);
    expect(KEYFRAMES.mie[i]).toBe(TODAY.mie);
  });

  it('keyframe returns each key value exactly at its elevation and smoothsteps between', () => {
    const tables = [
      KEYFRAMES.sunIntensity,
      KEYFRAMES.hemiIntensity,
      KEYFRAMES.exposure,
      KEYFRAMES.envIntensity,
      KEYFRAMES.turbidity,
      KEYFRAMES.rayleigh,
      KEYFRAMES.mie,
    ];
    for (const values of tables) {
      ELEV_KEYS.forEach((e, i) => expect(keyframe(e, values)).toBe(values[i]));
      for (let i = 0; i < ELEV_KEYS.length - 1; i++) {
        const a = values[i]!;
        const b = values[i + 1]!;
        const e0 = ELEV_KEYS[i]!;
        const e1 = ELEV_KEYS[i + 1]!;
        // Midpoint: smoothstep(0.5) = 0.5. Quarter: smoothstep(0.25) = 0.15625.
        expect(keyframe((e0 + e1) / 2, values)).toBeCloseTo((a + b) / 2, 12);
        expect(keyframe(e0 + (e1 - e0) / 4, values)).toBeCloseTo(a + (b - a) * 0.15625, 12);
      }
      // Clamped outside the key range.
      expect(keyframe(-90, values)).toBe(values[0]);
      expect(keyframe(90, values)).toBe(values[values.length - 1]);
    }
  });
});
