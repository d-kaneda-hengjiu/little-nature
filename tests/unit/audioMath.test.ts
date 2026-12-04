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
  clampFrequency,
  windCutoff,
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
