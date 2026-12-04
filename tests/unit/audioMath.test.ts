import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  BIRD_BUDGET,
  BIRD_DRY_MAX,
  BIRD_PEAK,
  BIRD_SEND_MAX,
  BIRD_VOICE_PEAK,
  CREEK_BUDGET,
  DEFAULT_LEVELS,
  FREQ_MAX,
  HARMONIC_MAX_GAIN,
  REVERB_L1,
  FREQ_MIN,
  MASTER_CEILING,
  WIND_BUDGET,
  WIND_CUTOFF_MAX,
  WIND_CUTOFF_MIN,
  CREEK_PEAK,
  CRICKET_LEVEL,
  CRICKET_PEAK,
  CRICKET_SHARE_MAX,
  DEFAULT_ENV_AUDIO,
  RAIN_BIRD_DUCK,
  RAIN_CRICKET_DUCK,
  RAIN_LEVEL,
  RAIN_PEAK,
  RAIN_SHARE_MAX,
  WIND_PEAK,
  clampFrequency,
  computeSafeMix,
  windCutoff,
  windCutoffBase,
  windLevelFactor,
  worstCaseAmplitude,
} from '../../src/math/audioMath';

const SOURCE = readFileSync(
  fileURLToPath(new URL('../../src/math/audioMath.ts', import.meta.url)),
  'utf8',
);
/** Source with block and line comments removed, so prose mentioning node names is not flagged. */
const CODE = SOURCE.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

describe('audioMath module purity', () => {
  it('has no three.js import', () => {
    expect(SOURCE).not.toMatch(/from\s+['"]three(\/[^'"]*)?['"]/);
    expect(SOURCE).not.toMatch(/import\s*\(\s*['"]three/);
  });

  it('has no DOM references', () => {
    expect(CODE).not.toMatch(/\b(document|window|navigator|requestAnimationFrame)\b/);
  });

  it('has no Web Audio identifiers', () => {
    expect(CODE).not.toMatch(
      /\b(AudioContext|BaseAudioContext|OfflineAudioContext|webkitAudioContext|AudioNode|AudioBuffer|AudioBufferSourceNode|AudioParam|AudioWorklet\w*|GainNode|BiquadFilterNode|OscillatorNode|StereoPannerNode|DelayNode|DynamicsCompressorNode|ConvolverNode)\b/,
    );
  });

  it('imports only ./prng and ./terrainHeight', () => {
    const specifiers = [...CODE.matchAll(/\bfrom\s+['"]([^'"]+)['"]/g)].map((m) => m[1]);
    expect(new Set(specifiers)).toEqual(new Set(['./prng', './terrainHeight']));
    expect(CODE).not.toMatch(/\bimport\s*\(/);
    expect(CODE).not.toMatch(/\brequire\s*\(/);
  });
});

describe('mix constants (Requirements 3.3, 6.2)', () => {
  it('layer budgets sum to the 0.85 master ceiling', () => {
    expect(MASTER_CEILING).toBe(0.85);
    expect(WIND_BUDGET + CREEK_BUDGET + BIRD_BUDGET).toBeCloseTo(0.85, 12);
  });

  it('BIRD_PEAK equals (1 + 0.12) * (1 + 0.6 * 1) = 1.792 (spec 04b)', () => {
    expect(HARMONIC_MAX_GAIN).toBe(0.12);
    expect(BIRD_DRY_MAX).toBe(1);
    expect(BIRD_SEND_MAX).toBe(0.6);
    expect(REVERB_L1).toBe(1);
    expect(BIRD_VOICE_PEAK).toBe(1 + HARMONIC_MAX_GAIN);
    expect(BIRD_PEAK).toBe(BIRD_VOICE_PEAK * (BIRD_DRY_MAX + BIRD_SEND_MAX * REVERB_L1));
    expect(BIRD_PEAK).toBeCloseTo(1.792, 12);
  });

  it('DEFAULT_LEVELS are wind 0.35, creek 0.22, birds 0.18', () => {
    expect(DEFAULT_LEVELS).toEqual({ wind: 0.35, creek: 0.22, birds: 0.18 });
  });
});

describe('environment safe mix (spec 06 Requirements 11.3, 13.1-13.7)', () => {
  const FULL = { wind: 1, creek: 1, birds: 1 };

  it('pins the environment constants', () => {
    expect([RAIN_PEAK, CRICKET_PEAK]).toEqual([1, 1]);
    expect([RAIN_SHARE_MAX, CRICKET_SHARE_MAX]).toEqual([0.5, 0.6]);
    expect([RAIN_LEVEL, CRICKET_LEVEL]).toEqual([0.5, 0.6]);
    expect([RAIN_BIRD_DUCK, RAIN_CRICKET_DUCK]).toEqual([0.6, 0.8]);
    expect(DEFAULT_ENV_AUDIO).toEqual({ windFactor: 1, rain: 0, night: 0 });
  });

  it('windLevelFactor is 0.4 + 1.2 s, exactly 1 at the default strength', () => {
    expect(windLevelFactor(0)).toBe(0.4);
    expect(windLevelFactor(0.5)).toBe(1);
    expect(windLevelFactor(1)).toBeCloseTo(1.6, 12);
    expect(windLevelFactor(-3)).toBe(0.4);
    expect(windLevelFactor(7)).toBeCloseTo(1.6, 12);
    expect(windLevelFactor(Number.NaN)).toBe(1);
  });

  it('windCutoffBase is 485 * (0.8 + 0.4 s): [388, 582] Hz, 485 Hz at the default', () => {
    expect(windCutoffBase(0)).toBeCloseTo(388, 9);
    expect(windCutoffBase(0.5)).toBeCloseTo(485, 9);
    expect(windCutoffBase(1)).toBeCloseTo(582, 9);
    expect(windCutoffBase(Number.POSITIVE_INFINITY)).toBeCloseTo(485, 9);
  });

  it('the default environment matches the two-argument call exactly', () => {
    const a = computeSafeMix(DEFAULT_LEVELS, false);
    const b = computeSafeMix(DEFAULT_LEVELS, false, DEFAULT_ENV_AUDIO);
    expect(b).toEqual(a);
    expect(a.wind).toBe((0.35 * WIND_BUDGET) / WIND_PEAK);
    expect(a.creek).toBe((0.22 * CREEK_BUDGET) / CREEK_PEAK);
    expect(a.birds).toBe((0.18 * BIRD_BUDGET) / BIRD_PEAK);
    expect(a.rain).toBe(0);
    expect(a.crickets).toBe(0);
  });

  it('full rain and night reallocate the budgets and keep the worst case at the ceiling', () => {
    const mix = computeSafeMix(FULL, false, { windFactor: 1.6, rain: 1, night: 1 });
    expect(mix.wind * WIND_PEAK).toBeCloseTo(WIND_BUDGET * 0.5, 12);
    expect(mix.creek * CREEK_PEAK).toBeCloseTo(CREEK_BUDGET * 0.5, 12);
    expect(mix.rain * RAIN_PEAK).toBeCloseTo(0.5 * 0.5 * (WIND_BUDGET + CREEK_BUDGET), 12);
    expect(mix.birds * BIRD_PEAK).toBeCloseTo(0.4 * BIRD_BUDGET * 0.4, 12);
    expect(mix.crickets * CRICKET_PEAK).toBeCloseTo(0.6 * 0.2 * 0.6 * BIRD_BUDGET, 12);
    expect(worstCaseAmplitude(mix)).toBeLessThanOrEqual(MASTER_CEILING);
  });

  it('caps the effective wind level at 1', () => {
    const mix = computeSafeMix({ wind: 0.8, creek: 0, birds: 0 }, false, { windFactor: 1.6, rain: 0, night: 0 });
    expect(mix.wind).toBe(WIND_BUDGET / WIND_PEAK);
  });

  it('treats non-finite environment fields as the default', () => {
    const base = computeSafeMix(DEFAULT_LEVELS, false);
    expect(
      computeSafeMix(DEFAULT_LEVELS, false, { windFactor: Number.NaN, rain: Number.POSITIVE_INFINITY, night: Number.NaN }),
    ).toEqual(base);
  });

  it('muted returns all six gains at 0', () => {
    expect(computeSafeMix(FULL, true, { windFactor: 1.6, rain: 1, night: 1 })).toEqual({
      master: 0, wind: 0, creek: 0, birds: 0, rain: 0, crickets: 0,
    });
  });
});

describe('master level in the safe mix (spec 07 Requirements 7.8-7.10)', () => {
  it('computeSafeMix(..., 0.5) sets master 0.5 and keeps the layer gains', () => {
    const base = computeSafeMix(DEFAULT_LEVELS, false, DEFAULT_ENV_AUDIO);
    const half = computeSafeMix(DEFAULT_LEVELS, false, DEFAULT_ENV_AUDIO, 0.5);
    expect(half.master).toBe(0.5);
    expect({ ...half, master: base.master }).toEqual(base);
    expect(worstCaseAmplitude(half)).toBeLessThanOrEqual(MASTER_CEILING);
  });

  it('the 4-argument call at master 1 equals the 3-argument call for DEFAULT_LEVELS', () => {
    const three = computeSafeMix(DEFAULT_LEVELS, false, DEFAULT_ENV_AUDIO);
    const four = computeSafeMix(DEFAULT_LEVELS, false, DEFAULT_ENV_AUDIO, 1);
    for (const key of ['master', 'wind', 'creek', 'birds', 'rain', 'crickets'] as const) {
      expect(Object.is(four[key], three[key])).toBe(true);
    }
  });

  it('muted still returns master 0 for any master level', () => {
    expect(computeSafeMix(DEFAULT_LEVELS, true, DEFAULT_ENV_AUDIO, 0.5).master).toBe(0);
  });
});

describe('clampFrequency edge values (Requirement 4.3 band)', () => {
  it('maps NaN to FREQ_MIN', () => {
    expect(FREQ_MIN).toBe(40);
    expect(clampFrequency(Number.NaN, 48_000)).toBe(40);
  });

  it('raises values below the band to 40 Hz', () => {
    expect(clampFrequency(10, 48_000)).toBe(40);
    expect(clampFrequency(-5, 48_000)).toBe(40);
  });

  it('caps at 0.45 * 22050 = 9922.5 Hz at 22.05 kHz', () => {
    expect(clampFrequency(20_000, 22_050)).toBeCloseTo(9922.5, 9);
  });

  it('caps at FREQ_MAX = 18000 Hz at 96 kHz', () => {
    expect(FREQ_MAX).toBe(18_000);
    expect(clampFrequency(40_000, 96_000)).toBe(18_000);
  });

  it('collapses to 40 Hz for a non-finite or non-positive sampleRate', () => {
    for (const sr of [Number.NaN, Number.POSITIVE_INFINITY, 0, -48_000]) {
      expect(clampFrequency(1_000, sr)).toBe(40);
    }
  });
});

describe('windCutoff span (Requirement 4.3)', () => {
  it('reaches 750 Hz at phase pi/2 and 220 Hz at phase -pi/2', () => {
    expect(WIND_CUTOFF_MAX).toBe(750);
    expect(WIND_CUTOFF_MIN).toBe(220);
    for (const which of ['bandpass', 'lowpass'] as const) {
      expect(Math.abs(windCutoff(Math.PI / 2, which) - 750)).toBeLessThanOrEqual(1e-9);
      expect(Math.abs(windCutoff(-Math.PI / 2, which) - 220)).toBeLessThanOrEqual(1e-9);
    }
  });

  it('returns the 485 Hz midpoint for a NaN phase', () => {
    expect(windCutoff(Number.NaN, 'bandpass')).toBe(485);
    expect(windCutoff(Number.NaN, 'lowpass')).toBe(485);
  });
});
