import { describe, it, expect } from 'vitest';
import {
  resolveQuality,
  LOW_FPS_THRESHOLD,
  MIN_HIGH_SAMPLES,
  MIN_HIGH_TEXTURE_SIZE,
  type QualityProbe,
} from '../../src/scene/renderer';

const GL_MAX_TEXTURE_SIZE = 0x0d33;
const GL_MAX_SAMPLES = 0x8d57;

function stubGl(maxTextureSize: number, maxSamples: number): QualityProbe {
  return {
    getParameter: (pname: number): unknown => {
      if (pname === GL_MAX_TEXTURE_SIZE) return maxTextureSize;
      if (pname === GL_MAX_SAMPLES) return maxSamples;
      return null;
    },
  };
}

const strong = stubGl(16384, 8);
const weakTexture = stubGl(2048, 8);
const weakSamples = stubGl(16384, 2);

describe('resolveQuality', () => {
  it('passes explicit high and low through regardless of capabilities or fps', () => {
    for (const gl of [strong, weakTexture, weakSamples]) {
      for (const fps of [10, 60]) {
        expect(resolveQuality('high', gl, fps)).toBe('high');
        expect(resolveQuality('low', gl, fps)).toBe('low');
      }
    }
  });

  it('auto returns high for strong capabilities at 60 fps', () => {
    expect(resolveQuality('auto', strong, 60)).toBe('high');
  });

  it('auto returns high at exactly the minimum thresholds', () => {
    const minimal = stubGl(MIN_HIGH_TEXTURE_SIZE, MIN_HIGH_SAMPLES);
    expect(resolveQuality('auto', minimal, LOW_FPS_THRESHOLD)).toBe('high');
  });

  it('auto returns low for a small max texture size', () => {
    expect(resolveQuality('auto', weakTexture, 60)).toBe('low');
  });

  it('auto returns low for a low MSAA sample count', () => {
    expect(resolveQuality('auto', weakSamples, 60)).toBe('low');
  });

  it('auto returns low when fpsEma is below 40 on strong hardware', () => {
    expect(LOW_FPS_THRESHOLD).toBe(40);
    expect(resolveQuality('auto', strong, 39.9)).toBe('low');
    expect(resolveQuality('auto', strong, 20)).toBe('low');
  });

  it('auto returns low when the context reports non-numeric values', () => {
    const broken: QualityProbe = { getParameter: () => null };
    expect(resolveQuality('auto', broken, 60)).toBe('low');
  });
});
