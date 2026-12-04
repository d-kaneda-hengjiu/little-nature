import { describe, expect, it } from 'vitest';
import { createEnvironmentModel, setTargets, TIME_PRESET_HOURS, type EnvironmentState } from '../../src/math/environment';
import { createLook, deriveLook, directionFromAngles, type SkyParams } from '../../src/math/environmentLook';
import { ENV_COMP_MAX, ENV_COMP_MIN, envCompensation, skyBrightness } from '../../src/math/skyRadiance';

const at = (hours: number): EnvironmentState => {
  const m = setTargets(createEnvironmentModel(), { hours });
  return { ...m.state, hours: { value: m.targets.hours, vel: 0 } };
};

function skyAt(elev: number): SkyParams {
  return {
    turbidity: 4,
    rayleigh: 2.2,
    mieCoefficient: 0.006,
    mieDirectionalG: 0.82,
    cloudCoverage: 0.4,
    cloudDensity: 0.4,
    sunDir: directionFromAngles(elev, 215),
  };
}

describe('skyBrightness', () => {
  it('is finite and positive for the default look and deterministic', () => {
    const look = createLook();
    const a = skyBrightness(look.sky, look.skyGain, look.skyFloor);
    expect(Number.isFinite(a)).toBe(true);
    expect(a).toBeGreaterThan(0);
    expect(skyBrightness(look.sky, look.skyGain, look.skyFloor)).toBe(a);
  });

  it('falls as the sun sets and is ~0 below the Preetham cutoff without a floor', () => {
    const b = [30, 16, 6, 0].map((e) => skyBrightness(skyAt(e), 1, [0, 0, 0]));
    for (let i = 1; i < b.length; i++) expect(b[i]!).toBeLessThan(b[i - 1]!);
    // Only the shader's constant night tint and L0 term remain (well under 1 % of the 16° sky).
    expect(skyBrightness(skyAt(-10), 1, [0, 0, 0])).toBeLessThan(0.01 * b[1]!);
  });

  it('scales with the gain and adds the night floor', () => {
    const p = skyAt(16);
    expect(skyBrightness(p, 0.5, [0, 0, 0])).toBeCloseTo(0.5 * skyBrightness(p, 1, [0, 0, 0]), 9);
    const night = skyAt(-30);
    expect(skyBrightness(night, 1, [0.02, 0.03, 0.06])).toBeGreaterThan(skyBrightness(night, 1, [0, 0, 0]) + 0.02);
  });

  it('is brighter at night with the derived glow than without', () => {
    const look = deriveLook(at(TIME_PRESET_HOURS.night), createLook());
    expect(skyBrightness(look.sky, look.skyGain, look.skyFloor)).toBeGreaterThan(
      skyBrightness(look.sky, look.skyGain, [0, 0, 0]),
    );
  });

  it('returns 0 for a degenerate sun direction', () => {
    expect(skyBrightness({ ...skyAt(16), sunDir: [0, 0, 0] }, 1, [0, 0, 0])).toBe(0);
    expect(skyBrightness({ ...skyAt(16), sunDir: [Number.NaN, 0, 0] }, 1, [0, 0, 0])).toBe(0);
  });
});

describe('envCompensation', () => {
  it('is exactly 1 for equal brightness and for an invalid baked value', () => {
    expect(envCompensation(0.3, 0.3)).toBe(1);
    expect(envCompensation(0, 0.3)).toBe(1);
    expect(envCompensation(Number.NaN, 0.3)).toBe(1);
    expect(envCompensation(0.3, Number.POSITIVE_INFINITY)).toBe(1);
  });

  it('is the clamped ratio otherwise', () => {
    expect(envCompensation(0.4, 0.2)).toBeCloseTo(0.5, 12);
    expect(envCompensation(1, 0)).toBe(ENV_COMP_MIN);
    expect(envCompensation(0.01, 1)).toBe(ENV_COMP_MAX);
  });
});
