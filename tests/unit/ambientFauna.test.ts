/**
 * Unit tests for the ground details and ambient fauna builder (src/scene/ambientFauna.ts).
 * Runs in Node with a plain Scene and stub textures.
 * Validates: Requirements 9.7, 10.7, 10.8, 10.9, 11.3, 11.4
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { InstancedMesh, Matrix4, Points, Scene, Texture, Vector3 } from 'three';
import { FAUNA_INSTANCE_COUNTS, buildAmbientFauna } from '../../src/scene/ambientFauna';
import { butterflyPose, makeButterflies } from '../../src/math/faunaMotion';
import { advanceMotionClock, createMotionClock } from '../../src/math/motion';
import type { FaunaHandle } from '../../src/scene/types';

const tex = { leaf: new Texture(), petal: new Texture(), glow: new Texture() };

function snapshot(h: FaunaHandle): Float32Array[] {
  return [
    (h.butterflies.instanceMatrix.array as Float32Array).slice(),
    (h.leaves.instanceMatrix.array as Float32Array).slice(),
    (h.motes.geometry.getAttribute('position').array as Float32Array).slice(),
  ];
}

describe('buildAmbientFauna', () => {
  const scene = new Scene();
  let handle: FaunaHandle;

  beforeAll(() => {
    handle = buildAmbientFauna(scene, tex, 'high');
  });

  afterAll(() => {
    handle.dispose();
  });

  it('adds pebbles, rocks, butterflies, leaves and motes with the expected counts', () => {
    expect(scene.children).toHaveLength(5);
    expect(handle.pebbles).toBeInstanceOf(InstancedMesh);
    expect(handle.pebbles.count).toBe(160);
    expect(handle.rocks.count).toBe(90);
    expect(handle.butterflies.count).toBe(18);
    expect(handle.leaves.count).toBe(60);
    expect(handle.motes).toBeInstanceOf(Points);
    expect(handle.motes.geometry.getAttribute('position').count).toBe(500);
    expect(FAUNA_INSTANCE_COUNTS).toEqual({ wings: 18, leaves: 60, motes: 500 });
  });

  it('disables frustum culling on moving fauna', () => {
    expect(handle.butterflies.frustumCulled).toBe(false);
    expect(handle.leaves.frustumCulled).toBe(false);
    expect(handle.motes.frustumCulled).toBe(false);
  });

  it('places butterfly wings at butterflyPose for the motion time', () => {
    handle.update(1);
    handle.update(1.05);
    let clock = createMotionClock();
    clock = advanceMotionClock(clock, 1);
    clock = advanceMotionClock(clock, 1.05);
    expect(clock.time).toBeCloseTo(0.05, 12);

    const params = makeButterflies();
    const m = new Matrix4();
    const p = new Vector3();
    for (let i = 0; i < params.length; i++) {
      const expected = butterflyPose(params[i]!, clock.time).pos;
      for (const k of [i * 2, i * 2 + 1]) {
        handle.butterflies.getMatrixAt(k, m);
        p.setFromMatrixPosition(m);
        expect(Math.abs(p.x - expected.x)).toBeLessThan(1e-4);
        expect(Math.abs(p.y - expected.y)).toBeLessThan(1e-4);
        expect(Math.abs(p.z - expected.z)).toBeLessThan(1e-4);
      }
    }
  });

  it('setMotionScale(0, true) freezes all fauna buffers', () => {
    const s = new Scene();
    const h = buildAmbientFauna(s, tex, 'high');
    h.update(1);
    h.update(1.05);
    h.setMotionScale(0, true);
    const before = snapshot(h);
    h.update(1.1);
    h.update(1.15);
    h.update(3);
    const after = snapshot(h);
    for (let j = 0; j < before.length; j++) expect(after[j]).toEqual(before[j]);
    h.dispose();
  });

  it("setQuality('low') disables rock shadows without replacing buffers", () => {
    const rocks = handle.rocks;
    const geometry = rocks.geometry;
    const matrix = rocks.instanceMatrix;
    const color = rocks.instanceColor;
    expect(rocks.castShadow).toBe(true);
    handle.setQuality('low');
    expect(rocks.castShadow).toBe(false);
    expect(rocks.geometry).toBe(geometry);
    expect(rocks.instanceMatrix).toBe(matrix);
    expect(rocks.instanceColor).toBe(color);
    expect(rocks.count).toBe(90);
    handle.setQuality('high');
    expect(rocks.castShadow).toBe(true);
  });

  it('builds rocks without shadows in low quality', () => {
    const s = new Scene();
    const h = buildAmbientFauna(s, tex, 'low');
    expect(h.rocks.castShadow).toBe(false);
    h.dispose();
  });

  it('dispose() twice does not throw and removes everything', () => {
    const s = new Scene();
    const h = buildAmbientFauna(s, tex, 'low');
    expect(s.children).toHaveLength(5);
    expect(() => h.dispose()).not.toThrow();
    expect(() => h.dispose()).not.toThrow();
    expect(s.children).toHaveLength(0);
  });
});
