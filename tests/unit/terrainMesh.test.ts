import { afterEach, describe, expect, it } from 'vitest';
import { MeshStandardMaterial, Scene } from 'three';
import { buildTerrain, TERRAIN_SEGMENTS } from '../../src/scene/terrainMesh';
import { terrainH } from '../../src/math/terrainHeight';
import type { TerrainHandle } from '../../src/scene/types';

describe('buildTerrain', () => {
  let scene: Scene;
  let handle: TerrainHandle | undefined;

  const build = (): TerrainHandle => {
    scene = new Scene();
    handle = buildTerrain(scene);
    return handle;
  };

  afterEach(() => {
    handle?.dispose();
    handle = undefined;
  });

  // Validates: Requirements 2.1
  it('creates a 180x180 segment plane with 32,761 vertices and adds it to the scene', () => {
    const { mesh } = build();
    expect(TERRAIN_SEGMENTS).toBe(180);
    expect(mesh.geometry.getAttribute('position').count).toBe(32_761);
    expect(scene.children).toContain(mesh);
    expect(mesh.parent).toBe(scene);
  });

  // Validates: Requirements 2.2
  it('sets every vertex Y to terrainH at the stored X/Z', () => {
    const pos = build().mesh.geometry.getAttribute('position');
    let maxErr = 0;
    for (let i = 0; i < pos.count; i++) {
      const err = Math.abs(pos.getY(i) - terrainH(pos.getX(i), pos.getZ(i)));
      if (err > maxErr) maxErr = err;
    }
    expect(maxErr).toBeLessThan(1e-5);
  });

  // Validates: Requirements 2.3
  it('assigns every vertex color channel a value in [0, 1]', () => {
    const color = build().mesh.geometry.getAttribute('color');
    expect(color).toBeDefined();
    expect(color.itemSize).toBe(3);
    expect(color.count).toBe(32_761);
    const arr = color.array;
    for (let i = 0; i < arr.length; i++) {
      const v = arr[i]!;
      expect(Number.isFinite(v)).toBe(true);
      if (v < 0 || v > 1) expect.fail(`color[${i}] = ${v} out of [0, 1]`);
    }
  });

  // Validates: Requirements 2.4
  it('receives shadows and has computed vertex normals', () => {
    const { mesh } = build();
    expect(mesh.receiveShadow).toBe(true);
    const normal = mesh.geometry.getAttribute('normal');
    expect(normal).toBeDefined();
    expect(normal.count).toBe(32_761);
    // Normals on a mostly flat, Y-up terrain should be unit length and point upward.
    for (let i = 0; i < normal.count; i += 97) {
      const nx = normal.getX(i);
      const ny = normal.getY(i);
      const nz = normal.getZ(i);
      expect(Math.hypot(nx, ny, nz)).toBeCloseTo(1, 4);
      expect(ny).toBeGreaterThan(0);
    }
  });

  // Validates: spec 06 Requirement 9.5
  it('setWetness moves roughness 0.95 -> 0.70 and albedo 1 -> 0.88, exact at 0', () => {
    const h = build();
    const mat = h.mesh.material as MeshStandardMaterial;
    const color = mat.color;
    h.setWetness(1);
    expect(mat.roughness).toBeCloseTo(0.7, 12);
    expect(mat.color).toBe(color);
    expect([color.r, color.g, color.b]).toEqual([0.88, 0.88, 0.88]);
    h.setWetness(0.5);
    expect(mat.roughness).toBeCloseTo(0.825, 12);
    h.setWetness(0);
    expect(mat.roughness).toBe(0.95);
    expect([color.r, color.g, color.b]).toEqual([1, 1, 1]);
    expect(mat.vertexColors).toBe(true);
  });

  // Validates: Requirements 2.5
  it('dispose removes the mesh and is safe to call twice', () => {
    const h = build();
    expect(() => h.dispose()).not.toThrow();
    expect(() => h.dispose()).not.toThrow();
    expect(scene.children).not.toContain(h.mesh);
    expect(h.mesh.parent).toBeNull();
  });
});
