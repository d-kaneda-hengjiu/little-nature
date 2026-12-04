import { describe, it, expect } from 'vitest';
import {
  CORRIDOR_BOOT,
  CORRIDOR_BOOT_INDEX,
  CORRIDOR_LENGTH,
  CORRIDOR_POINTS,
  sampleCorridor,
} from '../../src/math/cameraCorridor';
import { cxOf, terrainH } from '../../src/math/terrainHeight';

// Spec 01 main.ts boot formula, recomputed here (main.ts needs WebGL).
const bootX = cxOf(0);
const bootY = terrainH(bootX, 0) + 3.2;
const bootZ = 14;

describe('cameraCorridor', () => {
  it('boot point equals (6.0535, 2.1496, 14) and the spec 01 formula exactly', () => {
    expect(CORRIDOR_BOOT_INDEX).toBe(2);
    const p = CORRIDOR_POINTS[CORRIDOR_BOOT_INDEX]!;
    expect(Math.abs(p.x - 6.0535)).toBeLessThan(1e-4);
    expect(Math.abs(p.y - 2.1496)).toBeLessThan(1e-4);
    expect(p.z).toBe(14);
    expect(p.x).toBe(bootX);
    expect(p.y).toBe(bootY);
    expect(p.z).toBe(bootZ);
    expect(CORRIDOR_BOOT.position).toEqual([bootX, bootY, bootZ]);
  });

  it('boot target equals (cxOf(-20), 0.5, -20)', () => {
    expect(CORRIDOR_BOOT.target).toEqual([cxOf(-20), 0.5, -20]);
  });

  it('has at least one sheltered and one open point', () => {
    expect(CORRIDOR_POINTS.some((p) => p.sheltered)).toBe(true);
    expect(CORRIDOR_POINTS.some((p) => !p.sheltered)).toBe(true);
  });

  it('sampleCorridor(0) equals point 0', () => {
    const s = sampleCorridor(0);
    const p0 = CORRIDOR_POINTS[0]!;
    expect(s.x).toBeCloseTo(p0.x, 12);
    expect(s.y).toBeCloseTo(p0.y, 12);
    expect(s.z).toBeCloseTo(p0.z, 12);
  });

  it('CORRIDOR_LENGTH is about 321.7', () => {
    expect(Math.abs(CORRIDOR_LENGTH - 321.7)).toBeLessThan(0.1);
  });
});
