import { describe, it, expect, vi } from 'vitest';
import { BufferAttribute, MeshPhysicalMaterial, MeshStandardMaterial, Scene } from 'three';
import {
  buildCreekWater,
  RIBBON_ACROSS,
  RIBBON_SEGS,
  RIPPLE_MAX,
} from '../../src/scene/creekWater';
import { cxOf, WATER_Y } from '../../src/math/terrainHeight';

const ROWS = RIBBON_SEGS + 1;
const COLS = RIBBON_ACROSS + 1;
const MID = Math.floor(COLS / 2);

function positions(handle: ReturnType<typeof buildCreekWater>): Float32Array {
  const attr = handle.mesh.geometry.getAttribute('position') as BufferAttribute;
  return attr.array as Float32Array;
}

describe('buildCreekWater', () => {
  it('builds 241 rows x 7 vertices whose row midpoints follow cxOf(z)', () => {
    const handle = buildCreekWater(new Scene(), 'low');
    const pos = positions(handle);
    expect(ROWS).toBe(241);
    expect(COLS).toBe(7);
    expect(pos.length).toBe(ROWS * COLS * 3);
    for (let r = 0; r < ROWS; r++) {
      const i = r * COLS + MID;
      const z = pos[3 * i + 2]!;
      expect(Math.abs(pos[3 * i]! - cxOf(z))).toBeLessThan(1e-5);
    }
    handle.dispose();
  });

  it('keeps every vertex within RIPPLE_MAX of WATER_Y after update(t)', () => {
    expect(RIPPLE_MAX).toBeCloseTo(0.042, 10);
    const handle = buildCreekWater(new Scene(), 'low');
    const pos = positions(handle);
    const times = [0, 0.016, 1.234, 7.5, 42, 123.456, 1000, 86400.5];
    for (const t of times) {
      handle.update(t);
      for (let i = 1; i < pos.length; i += 3) {
        expect(Math.abs(pos[i]! - WATER_Y)).toBeLessThanOrEqual(0.042);
      }
    }
    handle.dispose();
  });

  it('uses MeshPhysicalMaterial for high and a plain MeshStandardMaterial for low', () => {
    const high = buildCreekWater(new Scene(), 'high');
    expect(high.mesh.material).toBeInstanceOf(MeshPhysicalMaterial);
    high.dispose();

    const low = buildCreekWater(new Scene(), 'low');
    expect(low.mesh.material).toBeInstanceOf(MeshStandardMaterial);
    expect(low.mesh.material).not.toBeInstanceOf(MeshPhysicalMaterial);
    expect((low.mesh.material as MeshStandardMaterial).type).toBe('MeshStandardMaterial');
    low.dispose();
  });

  it('setQuality keeps the geometry and disposes the old material', () => {
    const handle = buildCreekWater(new Scene(), 'high');
    const geo = handle.mesh.geometry;
    const oldMat = handle.mesh.material as MeshPhysicalMaterial;
    const spy = vi.spyOn(oldMat, 'dispose');

    handle.setQuality('low');

    expect(handle.mesh.geometry).toBe(geo);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(handle.mesh.material).not.toBe(oldMat);
    expect(handle.mesh.material).not.toBeInstanceOf(MeshPhysicalMaterial);
    handle.dispose();
  });

  it('sets transmissionResolutionScale per quality and resets it on dispose', () => {
    const renderer = { transmissionResolutionScale: 1 };
    const handle = buildCreekWater(new Scene(), 'high', renderer);
    expect(renderer.transmissionResolutionScale).toBe(0.67);
    handle.setQuality('low');
    expect(renderer.transmissionResolutionScale).toBe(1.0);
    handle.setQuality('high');
    expect(renderer.transmissionResolutionScale).toBe(0.67);
    handle.dispose();
    expect(renderer.transmissionResolutionScale).toBe(1.0);

    const low = buildCreekWater(new Scene(), 'low', renderer);
    expect(renderer.transmissionResolutionScale).toBe(1.0);
    low.dispose();
  });

  it('removes the mesh and tolerates a second dispose()', () => {
    const scene = new Scene();
    const handle = buildCreekWater(scene, 'low');
    expect(scene.children).toContain(handle.mesh);
    expect(() => {
      handle.dispose();
      handle.dispose();
    }).not.toThrow();
    expect(scene.children).not.toContain(handle.mesh);
  });
});
