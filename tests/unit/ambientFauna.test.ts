/**
 * Unit tests for the ground details and ambient fauna builder (src/scene/ambientFauna.ts).
 * Runs in Node with a plain Scene and stub textures.
 * Validates: Requirements 9.7, 10.7, 10.8, 10.9, 11.3, 11.4
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AdditiveBlending,
  Color,
  InstancedMesh,
  Matrix4,
  Points,
  PointsMaterial,
  Scene,
  Texture,
  Vector3,
  type MeshStandardMaterial,
} from 'three';
import {
  BUTTERFLY_SCALE_RATE,
  FAUNA_INSTANCE_COUNTS,
  MOTE_COLOR,
  PEBBLE_ROUGHNESS,
  ROCK_ROUGHNESS,
  buildAmbientFauna,
} from '../../src/scene/ambientFauna';
import {
  FIREFLY_COUNT,
  LEAF_MAX_SPEED_WIND,
  activeLeafCount,
  butterflyDrop,
  butterflyPose,
  fireflyState,
  leafPose,
  makeButterflies,
  makeFireflies,
  makeLeaves,
} from '../../src/math/faunaMotion';
import { wetAlbedo, wetLook } from '../../src/math/environmentLook';
import { placeTrees } from '../../src/math/floraPlacement';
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

  it('adds pebbles, rocks, butterflies, leaves, motes and fireflies with the expected counts', () => {
    expect(scene.children).toHaveLength(6);
    expect(handle.pebbles).toBeInstanceOf(InstancedMesh);
    expect(handle.pebbles.count).toBe(160);
    expect(handle.rocks.count).toBe(90);
    expect(handle.butterflies.count).toBe(18);
    // 90-leaf pool; only the default-wind active count (today's 60) is drawn.
    expect(handle.leaves.count).toBe(60);
    expect(handle.leaves.instanceMatrix.count).toBe(90);
    expect(handle.motes).toBeInstanceOf(Points);
    expect(handle.motes.geometry.getAttribute('position').count).toBe(500);
    expect(FAUNA_INSTANCE_COUNTS).toEqual({ wings: 18, leaves: 90, motes: 500 });
  });

  it('places falling leaves at leafPose with the default sway gain', () => {
    const s = new Scene();
    const h = buildAmbientFauna(s, tex, 'high');
    const params = makeLeaves(placeTrees());
    const m = new Matrix4();
    const p = new Vector3();
    for (let i = 0; i < params.length; i++) {
      const expected = leafPose(params[i]!, 0).pos;
      h.leaves.getMatrixAt(i, m);
      p.setFromMatrixPosition(m);
      expect(Math.abs(p.x - expected.x)).toBeLessThan(1e-4);
      expect(Math.abs(p.y - expected.y)).toBeLessThan(1e-4);
      expect(Math.abs(p.z - expected.z)).toBeLessThan(1e-4);
    }
    h.dispose();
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

  it('builds a hidden 64-point additive firefly pool without fog', () => {
    const f = handle.fireflies;
    expect(f).toBeInstanceOf(Points);
    expect(f.visible).toBe(false);
    expect(f.frustumCulled).toBe(false);
    expect(f.geometry.getAttribute('position').count).toBe(FIREFLY_COUNT);
    expect(f.geometry.getAttribute('color').count).toBe(FIREFLY_COUNT);
    const mat = f.material as PointsMaterial;
    expect(mat.blending).toBe(AdditiveBlending);
    expect(mat.vertexColors).toBe(true);
    expect(mat.fog).toBe(false);
  });

  it('dispose() twice does not throw and removes everything', () => {
    const s = new Scene();
    const h = buildAmbientFauna(s, tex, 'low');
    expect(s.children).toHaveLength(6);
    expect(() => h.dispose()).not.toThrow();
    expect(() => h.dispose()).not.toThrow();
    expect(s.children).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Environment inputs (spec 06): leaf gate, butterfly easing, fireflies, wetness.
// Validates: Requirements 6.7, 10.6, 10.9
// ---------------------------------------------------------------------------

const DT = 0.05; // equals MAX_DT, so each update advances the motion clock by exactly DT
const col = new Vector3();
const mtx = new Matrix4();

/** Uniform scale of instance i, read from the length of the matrix's y column. */
function scaleAt(mesh: InstancedMesh, i: number): number {
  mesh.getMatrixAt(i, mtx);
  return col.setFromMatrixColumn(mtx, 1).length();
}

function posAt(mesh: InstancedMesh, i: number): Vector3 {
  mesh.getMatrixAt(i, mtx);
  return new Vector3().setFromMatrixPosition(mtx);
}

describe('buildAmbientFauna: environment', () => {
  const leafParams = makeLeaves(placeTrees());
  const maxPeriod = Math.max(...leafParams.map((p) => p.period));

  it('changes leaf visibility only at a respawn, with no mid-fall pop or jump', () => {
    const h = buildAmbientFauna(new Scene(), tex, 'high');
    const n = leafParams.length;
    expect(n).toBe(90);
    let t = 10;
    let motion = 0;
    h.update(t); // first frame: dt 0
    const prevScale = Array.from({ length: n }, (_, i) => scaleAt(h.leaves, i));
    const prevPos = Array.from({ length: n }, (_, i) => posAt(h.leaves, i));
    const prevCycle = leafParams.map((p) => leafPose(p, motion).cycle);
    const wrapped = new Array<boolean>(n).fill(false);

    const run = (frames: number): void => {
      for (let k = 0; k < frames; k++) {
        t += DT;
        motion += DT;
        h.update(t);
        for (let i = 0; i < n; i++) {
          const cycle = leafPose(leafParams[i]!, motion).cycle;
          const s = scaleAt(h.leaves, i);
          const p = posAt(h.leaves, i);
          if (cycle === prevCycle[i]) {
            // Mid-fall: drawn state is unchanged and the leaf moves no faster than its bound.
            expect(s > 0, `leaf ${i} popped mid-fall`).toBe(prevScale[i]! > 0);
            expect(p.distanceTo(prevPos[i]!)).toBeLessThanOrEqual(LEAF_MAX_SPEED_WIND * DT + 1e-4);
          } else {
            wrapped[i] = true;
          }
          prevScale[i] = s;
          prevPos[i] = p;
          prevCycle[i] = cycle;
        }
      }
    };

    // Default wind: exactly 60 of the 90 slots are drawn.
    expect(h.leaves.count).toBe(60);
    for (let i = 60; i < n; i++) expect(prevScale[i]).toBe(0);

    // Strongest wind: slots 60..89 join only at their own respawn.
    h.setEnvironment(1, 1, 0, 0);
    run(1);
    for (let i = 60; i < n; i++) if (!wrapped[i]) expect(prevScale[i]).toBe(0);
    const frames = Math.ceil((maxPeriod + 1) / DT);
    run(frames);
    expect(wrapped.every(Boolean)).toBe(true);
    expect(h.leaves.count).toBe(activeLeafCount(1));
    expect(h.leaves.count).toBe(90);

    // Calm: slots 30..89 leave only at their own respawn.
    wrapped.fill(false);
    h.setEnvironment(0, 1, 0, 0);
    run(frames);
    expect(wrapped.every(Boolean)).toBe(true);
    expect(h.leaves.count).toBe(activeLeafCount(0));
    expect(h.leaves.count).toBe(30);
    for (let i = 30; i < n; i++) expect(scaleAt(h.leaves, i)).toBe(0);
    h.dispose();
  });

  it('eases the butterfly count at <= 0.5 per motion-second and hides them when all faded', () => {
    const h = buildAmbientFauna(new Scene(), tex, 'high');
    const params = makeButterflies();
    let t = 5;
    let motion = 0;
    h.update(t);
    const nb = params.length;
    const prev = Array.from({ length: nb }, (_, i) => scaleAt(h.butterflies, i * 2));
    expect(prev.every((s) => Math.abs(s - 1) < 1e-6)).toBe(true);
    const step = (): void => {
      t += DT;
      motion += DT;
      h.update(t);
      for (let i = 0; i < nb; i++) {
        const s = scaleAt(h.butterflies, i * 2);
        expect(Math.abs(s - scaleAt(h.butterflies, i * 2 + 1))).toBeLessThan(1e-6);
        expect(Math.abs(s - prev[i]!)).toBeLessThanOrEqual(BUTTERFLY_SCALE_RATE * DT + 1e-6);
        prev[i] = s;
      }
    };

    // Strong wind: target 3 butterflies, lowered by butterflyDrop(1).
    h.setEnvironment(1, 1, 0, 0);
    step();
    expect(prev[8]!).toBeGreaterThan(0.9); // no pop: one frame removes at most 0.025
    for (let k = 0; k < Math.ceil(2.5 / DT); k++) step();
    for (let i = 0; i < nb; i++) expect(prev[i]!).toBeCloseTo(i < 3 ? 1 : 0, 6);
    expect(h.butterflies.count).toBe(6);
    expect(h.butterflies.visible).toBe(true);
    const expected = butterflyPose(params[0]!, motion).pos;
    const p = posAt(h.butterflies, 0);
    expect(Math.abs(p.y - (expected.y - butterflyDrop(1)))).toBeLessThan(1e-4);
    expect(Math.abs(p.x - expected.x)).toBeLessThan(1e-4);

    // Night: all fade out, then the mesh is hidden.
    h.setEnvironment(1, 0, 0, 0);
    for (let k = 0; k < Math.ceil(2.5 / DT); k++) step();
    expect(h.butterflies.count).toBe(0);
    expect(h.butterflies.visible).toBe(false);

    // Back to the default: they ease back in.
    h.setEnvironment(0.5, 1, 0, 0);
    step();
    expect(h.butterflies.visible).toBe(true);
    expect(prev[0]!).toBeLessThanOrEqual(BUTTERFLY_SCALE_RATE * DT + 1e-6);
    h.dispose();
  });

  it('shows fireflies only above visibility 0 and writes glow x visibility colors', () => {
    const h = buildAmbientFauna(new Scene(), tex, 'high');
    const ff = makeFireflies();
    expect(ff.length).toBe(64);
    let t = 3;
    let motion = 0;
    h.update(t);
    const posAttr = h.fireflies.geometry.getAttribute('position');
    const colAttr = h.fireflies.geometry.getAttribute('color');
    expect(h.fireflies.visible).toBe(false);
    // Hidden: positions are not written.
    expect(Array.from(posAttr.array as Float32Array).every((v) => v === 0)).toBe(true);

    h.setEnvironment(0.5, 0, 0.6, 0);
    expect(h.fireflies.visible).toBe(true);
    t += DT;
    motion += DT;
    h.update(t);
    expect(posAttr.count).toBe(64);
    for (let i = 0; i < ff.length; i++) {
      const st = fireflyState(ff[i]!, motion);
      expect(posAttr.getX(i)).toBeCloseTo(st.pos.x, 4);
      expect(posAttr.getY(i)).toBeCloseTo(st.pos.y, 4);
      expect(posAttr.getZ(i)).toBeCloseTo(st.pos.z, 4);
      expect(colAttr.getX(i)).toBeCloseTo(st.glow * 0.6, 5);
      expect(colAttr.getY(i)).toBeCloseTo(st.glow * 0.6, 5);
    }

    h.setEnvironment(0.5, 1, 0, 0);
    expect(h.fireflies.visible).toBe(false);
    expect(Array.from(colAttr.array as Float32Array).every((v) => v === 0)).toBe(true);
    const frozen = (posAttr.array as Float32Array).slice();
    t += DT;
    h.update(t);
    expect(posAttr.array as Float32Array).toEqual(frozen);
    h.dispose();
  });

  it('dims motes with daylight and hides them at daylight 0', () => {
    const h = buildAmbientFauna(new Scene(), tex, 'high');
    const mat = h.motes.material as PointsMaterial;
    h.setEnvironment(0.5, 0.5, 0, 0);
    const half = new Color(MOTE_COLOR).multiplyScalar(0.5);
    expect(mat.color.r).toBeCloseTo(half.r, 6);
    expect(mat.color.g).toBeCloseTo(half.g, 6);
    expect(h.motes.visible).toBe(true);
    h.setEnvironment(0.5, 0, 0, 0);
    expect(h.motes.visible).toBe(false);
    h.dispose();
  });

  it('setWetness darkens and smooths rocks (0.9) and pebbles (0.7)', () => {
    const h = buildAmbientFauna(new Scene(), tex, 'high');
    const rock = h.rocks.material as MeshStandardMaterial;
    const pebble = h.pebbles.material as MeshStandardMaterial;
    expect(rock.roughness).toBe(ROCK_ROUGHNESS);
    expect(pebble.roughness).toBe(PEBBLE_ROUGHNESS);
    for (const w of [0, 0.5, 1]) {
      h.setWetness(w);
      expect(rock.roughness).toBeCloseTo(wetLook(w, 0.9, 0.3, 0.35), 10);
      expect(pebble.roughness).toBeCloseTo(wetLook(w, 0.7, 0.3, 0.35), 10);
      expect(rock.color.r).toBeCloseTo(wetAlbedo(w), 10);
      expect(pebble.color.b).toBeCloseTo(wetAlbedo(w), 10);
    }
    h.setWetness(1);
    expect(rock.roughness).toBeCloseTo(0.6, 10);
    expect(pebble.roughness).toBeCloseTo(0.4, 10);
    expect(rock.color.g).toBeCloseTo(0.88, 10);
    h.setWetness(Number.NaN);
    expect(rock.roughness).toBe(ROCK_ROUGHNESS);
    expect(pebble.roughness).toBe(PEBBLE_ROUGHNESS);
    expect(rock.color.r).toBe(1);
    h.dispose();
  });

  it('setEnvironment(defaults) and non-finite inputs keep today’s matrices and colors', () => {
    const ref = buildAmbientFauna(new Scene(), tex, 'high');
    const def = buildAmbientFauna(new Scene(), tex, 'high');
    const bad = buildAmbientFauna(new Scene(), tex, 'high');
    def.setEnvironment(0.5, 1, 0, 0);
    bad.setEnvironment(Number.NaN, Number.POSITIVE_INFINITY, Number.NaN, Number.NaN);
    for (let k = 0; k <= 40; k++) {
      const t = 2 + k * DT;
      ref.update(t);
      def.update(t);
      bad.update(t);
    }
    const a = snapshot(ref);
    for (const h of [def, bad]) {
      const b = snapshot(h);
      for (let j = 0; j < a.length; j++) expect(b[j]).toEqual(a[j]);
      expect(h.leaves.count).toBe(60);
      expect(h.butterflies.count).toBe(18);
      expect(h.butterflies.visible).toBe(true);
      expect(h.motes.visible).toBe(true);
      expect(h.fireflies.visible).toBe(false);
      expect((h.motes.material as PointsMaterial).color.getHex()).toBe(MOTE_COLOR);
      expect(h.butterflies.instanceColor!.array).toEqual(ref.butterflies.instanceColor!.array);
      expect(h.leaves.instanceColor!.array).toEqual(ref.leaves.instanceColor!.array);
    }
    ref.dispose();
    def.dispose();
    bad.dispose();
  });
});
