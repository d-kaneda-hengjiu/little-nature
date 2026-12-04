import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
  CORRIDOR_BOOT,
  CORRIDOR_BOOT_INDEX,
  CORRIDOR_POINTS,
  corridorDistance,
  sampleCorridor,
} from '../../src/math/cameraCorridor';
import { WATER_Y, cxOf, terrainH } from '../../src/math/terrainHeight';

const EPS = 1e-9;
const U = fc.double({ min: -10, max: 10, noNaN: true });
const K = fc.integer({ min: -3, max: 3 });
const P = fc.double({ min: -150, max: 150, noNaN: true });

describe('cameraCorridor properties', () => {
  /**
   * Feature: 02-procedural-flora-fauna, Property 1: Corridor shape and headroom
   * **Validates: Requirements 1.1, 1.2, 1.3, 1.4, 1.8**
   */
  it('Property 1: Corridor shape and headroom (control points)', () => {
    expect(CORRIDOR_POINTS).toHaveLength(20);
    const n = CORRIDOR_POINTS.length;
    for (let i = 0; i < n; i++) {
      const a = CORRIDOR_POINTS[i]!;
      const b = CORRIDOR_POINTS[(i + 1) % n]!; // closed loop: last connects to first
      const len = Math.hypot(b.x - a.x, b.z - a.z);
      expect(len).toBeGreaterThanOrEqual(5);
      expect(len).toBeLessThanOrEqual(30);
    }
    // Point 2 is the spec 01 boot position.
    const boot = CORRIDOR_POINTS[CORRIDOR_BOOT_INDEX]!;
    expect(CORRIDOR_BOOT_INDEX).toBe(2);
    expect(boot.x).toBe(cxOf(0));
    expect(boot.y).toBe(terrainH(cxOf(0), 0) + 3.2);
    expect(boot.z).toBe(14);
    expect(CORRIDOR_BOOT.position).toEqual([boot.x, boot.y, boot.z]);
  });

  it('Property 1: Corridor shape and headroom (samples)', () => {
    fc.assert(
      fc.property(U, K, (u, k) => {
        const p = sampleCorridor(u);
        const q = sampleCorridor(u + k);
        expect(Math.abs(p.x - q.x)).toBeLessThanOrEqual(EPS);
        expect(Math.abs(p.y - q.y)).toBeLessThanOrEqual(EPS);
        expect(Math.abs(p.z - q.z)).toBeLessThanOrEqual(EPS);
        expect(Math.abs(p.x)).toBeLessThanOrEqual(100);
        expect(Math.abs(p.z)).toBeLessThanOrEqual(100);
        expect(p.y - terrainH(p.x, p.z)).toBeGreaterThanOrEqual(2.5);
        expect(p.y - WATER_Y).toBeGreaterThanOrEqual(2.0);
      }),
      { numRuns: 200 },
    );
  });

  /**
   * Feature: 02-procedural-flora-fauna, Property 2: Corridor distance is a non-negative 1-Lipschitz distance
   * **Validates: Requirements 1.6, 1.7**
   */
  it('Property 2: Corridor distance is a non-negative 1-Lipschitz distance', () => {
    fc.assert(
      fc.property(P, P, P, P, (px, pz, qx, qz) => {
        const dp = corridorDistance(px, pz);
        const dq = corridorDistance(qx, qz);
        expect(dp).toBeGreaterThanOrEqual(0);
        expect(dq).toBeGreaterThanOrEqual(0);
        expect(Math.abs(dp - dq)).toBeLessThanOrEqual(Math.hypot(px - qx, pz - qz) + EPS);
      }),
      { numRuns: 200 },
    );
    for (const c of CORRIDOR_POINTS) {
      expect(corridorDistance(c.x, c.z)).toBeLessThanOrEqual(EPS);
    }
  });
});
