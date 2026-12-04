import { describe, it, expect } from 'vitest';
import {
  CORRIDOR_BOOT,
  CORRIDOR_BOOT_INDEX,
  CORRIDOR_LENGTH,
  CORRIDOR_POINTS,
  sampleCorridor,
  shelteredRuns,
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

  it('sheltered flags are exactly {3,4,5,6, 11,12,13, 15,16,17} (spec 05 D5)', () => {
    const sheltered = CORRIDOR_POINTS.flatMap((p, i) => (p.sheltered ? [i] : []));
    expect(sheltered).toEqual([3, 4, 5, 6, 11, 12, 13, 15, 16, 17]);
  });

  it('control-point coordinates are unchanged from spec 03', () => {
    // [z, offset from creek centerline, height above terrain]; point 2 is the boot formula.
    const SPEC03: readonly (readonly [number, number, number])[] = [
      [40, 0, 3.2], [27, 0, 3.2], [14, 0, 3.2], [0, 0.5, 3.0], [-14, 0.5, 3.0],
      [-28, 0.0, 3.0], [-42, -0.5, 3.0], [-56, 0, 3.2], [-70, 0, 3.4], [-82, -6, 3.6],
      [-86, -16, 3.8], [-80, -26, 4.0], [-62, -30, 4.0], [-40, -32, 4.0], [-18, -32, 4.0],
      [4, -32, 4.0], [26, -30, 4.0], [46, -26, 3.8], [58, -16, 3.6], [56, -6, 3.4],
    ];
    expect(CORRIDOR_POINTS).toHaveLength(SPEC03.length);
    SPEC03.forEach(([z, off, h], i) => {
      const p = CORRIDOR_POINTS[i]!;
      if (i === CORRIDOR_BOOT_INDEX) {
        expect([p.x, p.y, p.z]).toEqual([bootX, bootY, bootZ]);
        return;
      }
      const x = cxOf(z) + off;
      expect(p.x).toBe(x);
      expect(p.y).toBe(terrainH(x, z) + h);
      expect(p.z).toBe(z);
    });
  });

  it('shelteredRuns() returns the three maximal runs in index order', () => {
    expect(shelteredRuns()).toEqual([
      { startIndex: 3, endIndex: 6 },
      { startIndex: 11, endIndex: 13 },
      { startIndex: 15, endIndex: 17 },
    ]);
    // Deterministic and frozen: repeated calls return the same immutable value.
    expect(shelteredRuns()).toBe(shelteredRuns());
    expect(Object.isFrozen(shelteredRuns())).toBe(true);
  });

  it('shelteredRuns() are maximal and cover the sheltered set exactly (circular indexing)', () => {
    const n = CORRIDOR_POINTS.length;
    const at = (i: number) => CORRIDOR_POINTS[((i % n) + n) % n]!;
    const covered = new Set<number>();
    for (const r of shelteredRuns()) {
      // Walk the run with wrap-around so a run with startIndex > endIndex is also handled.
      const len = ((r.endIndex - r.startIndex + n) % n) + 1;
      for (let k = 0; k < len; k++) {
        const i = (r.startIndex + k) % n;
        expect(at(i).sheltered).toBe(true);
        expect(covered.has(i)).toBe(false);
        covered.add(i);
      }
      expect(at(r.startIndex - 1).sheltered).toBe(false);
      expect(at(r.endIndex + 1).sheltered).toBe(false);
    }
    const sheltered = CORRIDOR_POINTS.flatMap((p, i) => (p.sheltered ? [i] : []));
    expect([...covered].sort((a, b) => a - b)).toEqual(sheltered);
    // None of the current runs wraps across index 0 (point 19 -> 0 are both open).
    expect(shelteredRuns().every((r) => r.startIndex <= r.endIndex)).toBe(true);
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
