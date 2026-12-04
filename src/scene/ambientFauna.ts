/**
 * Ground details (creek pebbles, shoreline rocks) and slow ambient fauna as instanced meshes.
 * Placement and motion come from `src/math/`; this module only builds geometry, materials and
 * instance buffers. Constructs in Node (no renderer needed).
 */
import {
  AdditiveBlending,
  BufferAttribute,
  BufferGeometry,
  Color,
  DoubleSide,
  Euler,
  IcosahedronGeometry,
  InstancedMesh,
  Matrix4,
  MeshLambertMaterial,
  MeshStandardMaterial,
  PlaneGeometry,
  Points,
  PointsMaterial,
  Quaternion,
  Vector3,
  type Scene,
} from 'three';
import { COUNTS, placePebbles, placeRocks, placeTrees, srgbHexToLinear, type TreeSpec } from '../math/floraPlacement';
import {
  FAUNA_COUNTS,
  activeLeafCount,
  butterflyDrop,
  butterflyPose,
  butterflyTargetCount,
  fireflyState,
  leafPose,
  leafSwayGain,
  makeButterflies,
  makeFireflies,
  makeLeaves,
  makeMotes,
  motePosition,
  type ButterflyParams,
  type FireflyParams,
  type LeafParams,
  type MoteParams,
} from '../math/faunaMotion';
import { WET_ROUGHNESS, wetAlbedo, wetLook } from '../math/environmentLook';
import {
  DEFAULT_WIND_STRENGTH,
  advanceMotionClock,
  createMotionClock,
  setMotionTarget,
  type MotionClock,
} from '../math/motion';
import { mulberry32 } from '../math/prng';
import { buildTreelineGeometry, computePaddedBounds, writeInstances } from './treesFoliage';
import { once, type FaunaHandle, type ProceduralTextures, type ResolvedQuality } from './types';

// ---------------------------------------------------------------------------
// Pebbles
// ---------------------------------------------------------------------------

export const PEBBLE_ROUGHNESS = 0.7;

/**
 * IcosahedronGeometry(1, 0) (20 triangles) with its base at y = 0 and unit height, so an
 * instance at y with scale sy has its top exactly at y + sy (placement keeps that below the
 * lowest ripple trough). The footprint radius is about sx, sz.
 */
export function buildPebbleGeometry(): BufferGeometry {
  return normalizeBaseAndHeight(new IcosahedronGeometry(1, 0));
}

export interface InstancedPart {
  mesh: InstancedMesh;
  geometry: BufferGeometry;
  material: MeshStandardMaterial;
}

/** 160 wet-stone pebbles bedded in the channel floor (not added to a scene, no shadow casting). */
export function buildPebbles(): InstancedPart {
  const items = placePebbles();
  const geometry = buildPebbleGeometry();
  const material = new MeshStandardMaterial({ roughness: PEBBLE_ROUGHNESS, vertexColors: false });
  const mesh = new InstancedMesh(geometry, material, COUNTS.pebbles);
  mesh.name = 'pebbles';
  writeInstances(mesh, items);
  computePaddedBounds(mesh, COUNTS.pebbles);
  mesh.castShadow = false;
  mesh.receiveShadow = true;
  return { mesh, geometry, material };
}

// ---------------------------------------------------------------------------
// Rocks
// ---------------------------------------------------------------------------

export const ROCK_ROUGHNESS = 0.9;
/** Seed of the rock vertex jitter (coincident vertices share one jitter, so the hull has no cracks). */
export const ROCK_JITTER_SEED = 0x60c4;
/** Moss covers faces whose normal.y exceeds MOSS_START, fully above MOSS_FULL. */
export const MOSS_START = 0.4;
export const MOSS_FULL = 0.75;
/** Linear moss tint multiplied with the gray-green instance color on upward faces. */
export const MOSS_TINT: readonly [number, number, number] = Object.freeze([0.62, 0.95, 0.42]) as readonly [
  number,
  number,
  number,
];

const smoothstep = (a: number, b: number, x: number): number => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

/**
 * Seeded-jitter IcosahedronGeometry(1, 1) (80 triangles), base at y = 0 and unit height, with a
 * `color` attribute: white (instance color unchanged) on the sides and underside, blended toward
 * MOSS_TINT where normal.y > MOSS_START.
 */
export function buildRockGeometry(seed: number = ROCK_JITTER_SEED): BufferGeometry {
  const geo = buildTreelineGeometry(seed); // same crack-free jittered icosahedron, normalized base and height
  const nor = geo.getAttribute('normal') as BufferAttribute;
  const col = new Float32Array(nor.count * 3);
  for (let i = 0; i < nor.count; i++) {
    const m = smoothstep(MOSS_START, MOSS_FULL, nor.getY(i));
    col[i * 3] = 1 + (MOSS_TINT[0] - 1) * m;
    col[i * 3 + 1] = 1 + (MOSS_TINT[1] - 1) * m;
    col[i * 3 + 2] = 1 + (MOSS_TINT[2] - 1) * m;
  }
  geo.setAttribute('color', new BufferAttribute(col, 3));
  return geo;
}

/** 90 mossy shoreline rocks (not added to a scene). They cast shadows in `high` only. */
export function buildRocks(q: ResolvedQuality, trees: readonly TreeSpec[] = placeTrees()): InstancedPart {
  const items = placeRocks(trees);
  const geometry = buildRockGeometry();
  const material = new MeshStandardMaterial({ vertexColors: true, roughness: ROCK_ROUGHNESS });
  const mesh = new InstancedMesh(geometry, material, COUNTS.rocks);
  mesh.name = 'rocks';
  writeInstances(mesh, items);
  computePaddedBounds(mesh, COUNTS.rocks);
  mesh.castShadow = q === 'high';
  mesh.receiveShadow = true;
  return { mesh, geometry, material };
}

// ---------------------------------------------------------------------------
// Butterflies
// ---------------------------------------------------------------------------

/** One wing quad: span along local +x from the hinge (body axis = local z), length along z. */
export const WING_SPAN = 0.12;
export const WING_LENGTH = 0.11;
/** Resting dihedral (rad) added to the flap angle; the wing angle stays in [-0.2, 1.2] rad. */
export const WING_DIHEDRAL = 0.5;
export const WINGS_PER_BUTTERFLY = 2;

/** Horizontal wing quad hinged at x = 0 (the body axis), spanning x in [0, WING_SPAN]. 2 triangles. */
export function buildWingGeometry(): BufferGeometry {
  return new PlaneGeometry(WING_SPAN, WING_LENGTH).rotateX(-Math.PI / 2).translate(WING_SPAN / 2, 0, 0);
}

interface ButterflyPart {
  mesh: InstancedMesh;
  geometry: BufferGeometry;
  material: MeshLambertMaterial;
  params: readonly ButterflyParams[];
}

function buildButterflies(tex: Pick<ProceduralTextures, 'petal'>): ButterflyPart {
  const params = makeButterflies();
  const geometry = buildWingGeometry();
  const material = new MeshLambertMaterial({ map: tex.petal, alphaTest: 0.45, side: DoubleSide });
  const mesh = new InstancedMesh(geometry, material, params.length * WINGS_PER_BUTTERFLY);
  mesh.name = 'butterflies';
  const c = new Color();
  for (let i = 0; i < params.length; i++) {
    const t = params[i]!.tint;
    c.setRGB(t[0], t[1], t[2]);
    mesh.setColorAt(i * 2, c);
    mesh.setColorAt(i * 2 + 1, c);
  }
  if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
  mesh.frustumCulled = false;
  mesh.castShadow = false;
  mesh.receiveShadow = false;
  return { mesh, geometry, material, params };
}

// ---------------------------------------------------------------------------
// Falling leaves
// ---------------------------------------------------------------------------

export const FALLING_LEAF_SIZE = 0.16;
/** Base tilt of a falling leaf card (rad) and the tilt wobble amplitude driven by its spin. */
export const FALLING_LEAF_TILT = 0.5;
export const FALLING_LEAF_WOBBLE = 0.3;
const FALLING_LEAF_PALETTE = [0x7f9a4e, 0x9aa456, 0xb59a4a, 0x6f8a45] as const;
const FALLING_LEAF_COLOR_SEED = 0x1eaf;

/** Centered leaf card, PlaneGeometry(FALLING_LEAF_SIZE, FALLING_LEAF_SIZE). 2 triangles. */
export function buildFallingLeafGeometry(): BufferGeometry {
  return new PlaneGeometry(FALLING_LEAF_SIZE, FALLING_LEAF_SIZE);
}

interface LeafPart {
  mesh: InstancedMesh;
  geometry: BufferGeometry;
  material: MeshLambertMaterial;
  params: readonly LeafParams[];
}

function buildFallingLeaves(tex: Pick<ProceduralTextures, 'leaf'>, trees: readonly TreeSpec[]): LeafPart {
  const params = makeLeaves(trees);
  const geometry = buildFallingLeafGeometry();
  const material = new MeshLambertMaterial({ map: tex.leaf, alphaTest: 0.45, side: DoubleSide });
  const mesh = new InstancedMesh(geometry, material, params.length);
  mesh.name = 'fallingLeaves';
  const rng = mulberry32(FALLING_LEAF_COLOR_SEED);
  const c = new Color();
  for (let i = 0; i < params.length; i++) {
    const base = srgbHexToLinear(FALLING_LEAF_PALETTE[Math.floor(rng() * FALLING_LEAF_PALETTE.length)]!);
    const j = 0.9 + 0.2 * rng();
    c.setRGB(Math.min(1, base[0] * j), Math.min(1, base[1] * j), Math.min(1, base[2] * j));
    mesh.setColorAt(i, c);
  }
  if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
  mesh.frustumCulled = false;
  mesh.castShadow = false;
  mesh.receiveShadow = false;
  // The per-respawn wind gate in buildAmbientFauna sets the draw count; at the default wind the
  // first 60 leaves (today's leaves) of the 90-leaf pool are active.
  mesh.count = activeLeafCount(DEFAULT_WIND_STRENGTH);
  return { mesh, geometry, material, params };
}

// ---------------------------------------------------------------------------
// Pollen motes
// ---------------------------------------------------------------------------

export const MOTE_COLOR = 0xffe3a0;
export const MOTE_SIZE = 0.08;

interface MotePart {
  points: Points;
  geometry: BufferGeometry;
  material: PointsMaterial;
  positions: Float32Array;
  params: readonly MoteParams[];
}

function buildMotes(tex: Pick<ProceduralTextures, 'glow'>): MotePart {
  const params = makeMotes();
  const positions = new Float32Array(params.length * 3);
  const geometry = new BufferGeometry();
  geometry.setAttribute('position', new BufferAttribute(positions, 3));
  const material = new PointsMaterial({
    map: tex.glow,
    color: MOTE_COLOR,
    size: MOTE_SIZE,
    sizeAttenuation: true,
    transparent: true,
    depthWrite: false,
    blending: AdditiveBlending,
    fog: true,
  });
  const points = new Points(geometry, material);
  points.name = 'motes';
  points.frustumCulled = false;
  return { points, geometry, material, positions, params };
}

// ---------------------------------------------------------------------------
// Fireflies
// ---------------------------------------------------------------------------

export const FIREFLY_COLOR = 0xd8f070;
export const FIREFLY_SIZE = 0.14;

interface FireflyPart {
  points: Points;
  geometry: BufferGeometry;
  material: PointsMaterial;
  positions: Float32Array;
  colors: Float32Array;
  params: readonly FireflyParams[];
}

/**
 * 64 additive glow points. The per-point vertex color is the gray level glow * visibility, so a
 * dark firefly adds nothing. No fog: fog would tint dark points toward the fog color, and fog
 * blended into an additive point reads as a haze. Hidden until the firefly visibility is above 0.
 */
function buildFireflies(tex: Pick<ProceduralTextures, 'glow'>): FireflyPart {
  const params = makeFireflies();
  const positions = new Float32Array(params.length * 3);
  const colors = new Float32Array(params.length * 3);
  const geometry = new BufferGeometry();
  geometry.setAttribute('position', new BufferAttribute(positions, 3));
  geometry.setAttribute('color', new BufferAttribute(colors, 3));
  const material = new PointsMaterial({
    map: tex.glow,
    color: FIREFLY_COLOR,
    size: FIREFLY_SIZE,
    sizeAttenuation: true,
    vertexColors: true,
    transparent: true,
    depthWrite: false,
    blending: AdditiveBlending,
    fog: false,
  });
  const points = new Points(geometry, material);
  points.name = 'fireflies';
  points.frustumCulled = false;
  points.visible = false;
  return { points, geometry, material, positions, colors, params };
}

/** Butterfly per-instance scale easing rate (per motion-second) when the visible count changes. */
export const BUTTERFLY_SCALE_RATE = 0.5;

// ---------------------------------------------------------------------------
// Handle
// ---------------------------------------------------------------------------

/**
 * Adds pebbles, rocks, butterflies, falling leaves, pollen motes and fireflies to `scene`.
 * `update(tSec)` advances the fauna's own MotionClock and rewrites the 18 wing matrices,
 * the 90-leaf pool matrices, 500 mote positions and (while visible) 64 firefly positions and
 * glows without allocating three.js objects.
 *
 * Environment (spec 06), all defaults reproduce today's look until `setEnvironment` is called:
 * - Leaves: a slot's active flag and sway gain change only at its respawn (cycle wrap, envelope 0),
 *   so no leaf pops or jumps mid-fall. Inactive slots get scale 0; the draw count is the highest
 *   active slot + 1, so at the default wind exactly today's 60 leaves are drawn.
 * - Butterflies: each butterfly eases its wing scale toward 1 (index < target count) or 0 at
 *   BUTTERFLY_SCALE_RATE per motion-second, and drops by `butterflyDrop(wind)`; the mesh is hidden
 *   when every butterfly has faded.
 * - Motes: color scaled by daylight; hidden at daylight 0.
 * `setQuality` only toggles rock shadow casting. `dispose()` is idempotent and leaves textures alone.
 */
export function buildAmbientFauna(
  scene: Scene,
  tex: Pick<ProceduralTextures, 'leaf' | 'petal' | 'glow'>,
  q: ResolvedQuality,
): FaunaHandle {
  const trees = placeTrees();
  const pebbles = buildPebbles();
  const rocks = buildRocks(q, trees);
  const butterflies = buildButterflies(tex);
  const leaves = buildFallingLeaves(tex, trees);
  const motes = buildMotes(tex);
  const fireflies = buildFireflies(tex);
  scene.add(pebbles.mesh, rocks.mesh, butterflies.mesh, leaves.mesh, motes.points, fireflies.points);

  let clock: MotionClock = createMotionClock();
  let lastMotionTime = clock.time;

  // Environment inputs (defaults = today's look).
  let windS = DEFAULT_WIND_STRENGTH;
  let daylight = 1;
  let fireflyVis = 0;

  // Leaf gate state, per pool slot.
  const leafCount = leaves.params.length;
  const leafActive = new Uint8Array(leafCount);
  const leafGain = new Float32Array(leafCount);
  const leafCycle = new Float64Array(leafCount);
  {
    const n = activeLeafCount(windS);
    const g = leafSwayGain(windS);
    for (let i = 0; i < leafCount; i++) {
      leafActive[i] = i < n ? 1 : 0;
      leafGain[i] = g;
      leafCycle[i] = leafPose(leaves.params[i]!, clock.time, g).cycle;
    }
  }

  // Butterfly per-instance scale.
  const bflyScale = new Float32Array(butterflies.params.length).fill(1);

  const moteBase = new Color(MOTE_COLOR);

  // Scratch objects reused every frame.
  const m = new Matrix4();
  const quat = new Quaternion();
  const euler = new Euler(0, 0, 0, 'YXZ');
  const pos = new Vector3();
  const scl = new Vector3();

  const writePoses = (t: number, motionDt: number): void => {
    // Butterflies.
    const bp = butterflies.params;
    const target = butterflyTargetCount(windS, daylight, 0); // daylight already includes 1 - rain
    const step = BUTTERFLY_SCALE_RATE * motionDt;
    const drop = butterflyDrop(windS);
    let bHi = 0;
    for (let i = 0; i < bp.length; i++) {
      const goal = i < target ? 1 : 0;
      const cur = bflyScale[i]!;
      const next = goal > cur ? Math.min(goal, cur + step) : Math.max(goal, cur - step);
      bflyScale[i] = next;
      if (next > 0) bHi = i + 1;
      const pose = butterflyPose(bp[i]!, t);
      pos.set(pose.pos.x, pose.pos.y - drop, pose.pos.z);
      const angle = WING_DIHEDRAL + pose.flap;
      // Right wing: roll about the body axis; left wing: mirrored in local x.
      euler.set(0, pose.yaw, angle, 'YXZ');
      quat.setFromEuler(euler);
      m.compose(pos, quat, scl.set(next, next, next));
      butterflies.mesh.setMatrixAt(i * 2, m);
      euler.set(0, pose.yaw, -angle, 'YXZ');
      quat.setFromEuler(euler);
      m.compose(pos, quat, scl.set(-next, next, next));
      butterflies.mesh.setMatrixAt(i * 2 + 1, m);
    }
    butterflies.mesh.count = bHi * WINGS_PER_BUTTERFLY;
    butterflies.mesh.visible = bHi > 0;
    butterflies.mesh.instanceMatrix.needsUpdate = true;

    // Falling leaves with the per-respawn wind gate.
    const lp = leaves.params;
    const nActive = activeLeafCount(windS);
    let lHi = 0;
    for (let i = 0; i < lp.length; i++) {
      let pose = leafPose(lp[i]!, t, leafGain[i]!);
      if (pose.cycle !== leafCycle[i]) {
        // Respawn: the envelope is 0 here and the sway term is 0 at cycle start.
        leafCycle[i] = pose.cycle;
        leafActive[i] = i < nActive ? 1 : 0;
        const g = leafSwayGain(windS);
        if (g !== leafGain[i]) {
          leafGain[i] = g;
          pose = leafPose(lp[i]!, t, g);
        }
      }
      if (leafActive[i]) lHi = i + 1;
      pos.set(pose.pos.x, pose.pos.y, pose.pos.z);
      euler.set(FALLING_LEAF_TILT + FALLING_LEAF_WOBBLE * Math.sin(pose.spin), pose.spin, 0, 'YXZ');
      quat.setFromEuler(euler);
      const s = leafActive[i] ? pose.envelope : 0;
      m.compose(pos, quat, scl.set(s, s, s));
      leaves.mesh.setMatrixAt(i, m);
    }
    leaves.mesh.count = lHi;
    leaves.mesh.instanceMatrix.needsUpdate = true;

    // Motes.
    const mp = motes.params;
    const arr = motes.positions;
    for (let i = 0; i < mp.length; i++) {
      const p = motePosition(mp[i]!, t);
      arr[i * 3] = p.x;
      arr[i * 3 + 1] = p.y;
      arr[i * 3 + 2] = p.z;
    }
    motes.geometry.getAttribute('position').needsUpdate = true;

    // Fireflies (only while visible).
    if (fireflyVis > 0) {
      const fp = fireflies.params;
      const fpos = fireflies.positions;
      const fcol = fireflies.colors;
      for (let i = 0; i < fp.length; i++) {
        const st = fireflyState(fp[i]!, t);
        fpos[i * 3] = st.pos.x;
        fpos[i * 3 + 1] = st.pos.y;
        fpos[i * 3 + 2] = st.pos.z;
        const g = st.glow * fireflyVis;
        fcol[i * 3] = g;
        fcol[i * 3 + 1] = g;
        fcol[i * 3 + 2] = g;
      }
      fireflies.geometry.getAttribute('position').needsUpdate = true;
      fireflies.geometry.getAttribute('color').needsUpdate = true;
    }
  };

  writePoses(clock.time, 0);

  const dispose = once(() => {
    scene.remove(pebbles.mesh, rocks.mesh, butterflies.mesh, leaves.mesh, motes.points, fireflies.points);
    for (const part of [pebbles, rocks, butterflies, leaves]) {
      part.mesh.dispose(); // frees the instance attributes
      part.geometry.dispose();
      part.material.dispose();
    }
    motes.geometry.dispose();
    motes.material.dispose();
    fireflies.geometry.dispose();
    fireflies.material.dispose();
  });

  const unit = (v: number, fallback: number): number => (Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : fallback);

  return {
    pebbles: pebbles.mesh,
    rocks: rocks.mesh,
    butterflies: butterflies.mesh,
    leaves: leaves.mesh,
    motes: motes.points,
    fireflies: fireflies.points,
    update(tSec: number): void {
      clock = advanceMotionClock(clock, tSec);
      const motionDt = Math.max(0, clock.time - lastMotionTime);
      lastMotionTime = clock.time;
      writePoses(clock.time, Number.isFinite(motionDt) ? motionDt : 0);
    },
    setQuality(next: ResolvedQuality): void {
      rocks.mesh.castShadow = next === 'high';
    },
    setMotionScale(s: number, immediate = false): void {
      clock = setMotionTarget(clock, s, immediate);
    },
    setWetness(w: number): void {
      const wet = unit(w, 0);
      const r = WET_ROUGHNESS.rock;
      rocks.material.roughness = wetLook(wet, ROCK_ROUGHNESS, r.delta, r.floor);
      pebbles.material.roughness = wetLook(wet, PEBBLE_ROUGHNESS, r.delta, r.floor);
      const a = wetAlbedo(wet);
      rocks.material.color.setScalar(a);
      pebbles.material.color.setScalar(a);
    },
    setEnvironment(wind: number, day: number, fireflyVisibility: number, _rain: number): void {
      // `day` is look.daylight, which already includes (1 - rain); fireflyVisibility likewise.
      // `_rain` is accepted for the controller contract and not applied again here.
      windS = unit(wind, DEFAULT_WIND_STRENGTH);
      daylight = unit(day, 1);
      fireflyVis = unit(fireflyVisibility, 0);
      motes.material.color.copy(moteBase).multiplyScalar(daylight);
      motes.points.visible = daylight > 0;
      fireflies.points.visible = fireflyVis > 0;
      if (fireflyVis === 0) {
        fireflies.colors.fill(0);
        fireflies.geometry.getAttribute('color').needsUpdate = true;
      }
    },
    dispose,
  };
}

/** Wing and leaf counts used by the handle (diagnostic, for tests). */
export const FAUNA_INSTANCE_COUNTS = Object.freeze({
  wings: FAUNA_COUNTS.butterflies * WINGS_PER_BUTTERFLY,
  leaves: FAUNA_COUNTS.leaves,
  motes: FAUNA_COUNTS.motes,
} as const);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Moves the base to y = 0, scales to unit height and recomputes normals and bounds. */
function normalizeBaseAndHeight(geo: BufferGeometry): BufferGeometry {
  geo.computeBoundingBox();
  const minY = geo.boundingBox!.min.y;
  const height = geo.boundingBox!.max.y - minY;
  geo.translate(0, -minY, 0);
  geo.scale(1, 1 / height, 1);
  geo.computeVertexNormals();
  geo.computeBoundingBox();
  geo.computeBoundingSphere();
  return geo;
}
