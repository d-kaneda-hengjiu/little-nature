import {
  BufferAttribute,
  BufferGeometry,
  Color,
  DoubleSide,
  Euler,
  IcosahedronGeometry,
  InstancedMesh,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
  MeshDepthMaterial,
  MeshLambertMaterial,
  MeshStandardMaterial,
  PlaneGeometry,
  Quaternion,
  RGBADepthPacking,
  Vector3,
  type Scene,
  type WebGLProgramParametersWithUniforms,
} from 'three';
import {
  COUNTS,
  placeCanopyCards,
  placeRocks,
  placeShrubs,
  placeTreeline,
  placeTrees,
  type Instance,
  type Segment,
  type TreeSpec,
} from '../math/floraPlacement';
import { mulberry32 } from '../math/prng';
import { WET_ROUGHNESS, wetAlbedo, wetLook } from '../math/environmentLook';
import { injectWind, windCacheKey, type WindOptions } from './wind';
import { once, type ProceduralTextures, type ResolvedQuality, type TreesHandle, type WindHandle } from './types';

/** Radial sides of the tapered tubes. */
export const TRUNK_SIDES = 10;
export const LIMB_SIDES = 6; // branches and roots
/** Bark repeats along each tree's height (v = 3 * arc length / height). */
export const BARK_V_REPEAT = 3;
export const BARK_ROUGHNESS = 0.92;
/** sRGB multiplier on the bark map: the sun, hemisphere and environment light wash the raw texture to beige. */
export const BARK_TINT = 0x8a7462;
/**
 * Render-only branch thickening. Placement radii (r0 = 0.32 trunk radius, r1 = 0.04) read as thin sticks
 * against the canopy, so the drawn tube is wider at the base and keeps some body at the tip, which sits
 * inside its cluster. Placement data and its properties are unchanged.
 */
export const BRANCH_BASE_SCALE = 1.5;
export const BRANCH_TIP_MIN = 0.09;

/** Two segments are chained (share a ring) when b of the first equals a of the next within this. */
const CHAIN_EPS = 1e-6;

type V3 = [number, number, number];

const sub = (a: readonly number[], b: readonly number[]): V3 => [a[0]! - b[0]!, a[1]! - b[1]!, a[2]! - b[2]!];
const len = (v: V3): number => Math.hypot(v[0], v[1], v[2]);
const scale = (v: V3, s: number): V3 => [v[0] * s, v[1] * s, v[2] * s];
const norm = (v: V3): V3 => {
  const l = len(v);
  return l > 0 ? scale(v, 1 / l) : [0, 1, 0];
};
const dot = (a: V3, b: V3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];

/** One ring of a tube: center, axis direction, radius, cone slope (dr / dl, positive when narrowing) and bark v. */
interface Ring {
  c: V3;
  axis: V3;
  r: number;
  slope: number;
  v: number;
}

/** Splits a segment list into chains of consecutive segments that share endpoints. */
function chains(segs: readonly Segment[]): Segment[][] {
  const out: Segment[][] = [];
  for (const s of segs) {
    const last = out[out.length - 1];
    const prev = last?.[last.length - 1];
    if (prev && len(sub(prev.b, s.a)) <= CHAIN_EPS) last!.push(s);
    else out.push([s]);
  }
  return out;
}

/** Rings of a chain; joints share one mitered ring (averaged axis and slope) so the tube has no cracks. */
function chainRings(chain: readonly Segment[], vPerUnit: number): Ring[] {
  const dirs = chain.map((s) => norm(sub(s.b, s.a)));
  const lens = chain.map((s) => len(sub(s.b, s.a)));
  const slopes = chain.map((s, i) => (lens[i]! > 0 ? (s.r0 - s.r1) / lens[i]! : 0));
  const rings: Ring[] = [];
  let v = 0;
  for (let i = 0; i <= chain.length; i++) {
    if (i === 0) {
      const s = chain[0]!;
      rings.push({ c: [...s.a], axis: dirs[0]!, r: s.r0, slope: slopes[0]!, v });
      continue;
    }
    const s = chain[i - 1]!;
    v += lens[i - 1]! * vPerUnit;
    if (i === chain.length) {
      rings.push({ c: [...s.b], axis: dirs[i - 1]!, r: s.r1, slope: slopes[i - 1]!, v });
    } else {
      const n = chain[i]!;
      const d = dirs[i - 1]!;
      const e = dirs[i]!;
      rings.push({
        c: [...s.b],
        axis: norm([d[0] + e[0], d[1] + e[1], d[2] + e[2]]),
        r: 0.5 * (s.r1 + n.r0),
        slope: 0.5 * (slopes[i - 1]! + slopes[i]!),
        v,
      });
    }
  }
  return rings;
}

/** Perpendicular frame from a fixed world reference, so near-parallel rings do not twist. */
function frame(axis: V3): [V3, V3] {
  const ref: V3 = Math.abs(axis[0]) < 0.9 ? [1, 0, 0] : [0, 0, 1];
  const s1 = norm(sub(ref, scale(axis, dot(ref, axis))));
  const s2 = cross(axis, s1);
  return [s1, s2];
}

interface Buffers {
  pos: number[];
  nor: number[];
  uv: number[];
  idx: number[];
}

function emitTube(buf: Buffers, rings: readonly Ring[], sides: number): void {
  const cols = sides + 1; // duplicated seam column for a continuous u
  const base = buf.pos.length / 3;
  for (const ring of rings) {
    const [s1, s2] = frame(ring.axis);
    for (let k = 0; k <= sides; k++) {
      const th = (k / sides) * Math.PI * 2;
      const c = Math.cos(th);
      const s = Math.sin(th);
      const rad: V3 = [s1[0] * c + s2[0] * s, s1[1] * c + s2[1] * s, s1[2] * c + s2[2] * s];
      buf.pos.push(ring.c[0] + rad[0] * ring.r, ring.c[1] + rad[1] * ring.r, ring.c[2] + rad[2] * ring.r);
      // Cone normal: tilt the radial direction toward the narrowing end.
      const n = norm([rad[0] + ring.axis[0] * ring.slope, rad[1] + ring.axis[1] * ring.slope, rad[2] + ring.axis[2] * ring.slope]);
      buf.nor.push(n[0], n[1], n[2]);
      buf.uv.push(k / sides, ring.v);
    }
  }
  for (let r = 0; r < rings.length - 1; r++) {
    for (let k = 0; k < sides; k++) {
      const a = base + r * cols + k;
      const b = a + cols;
      // Counter-clockwise seen from outside (s2 = axis x s1 makes theta run right-handed about the axis).
      buf.idx.push(a, a + 1, b, a + 1, b + 1, b);
    }
  }
}

/**
 * One merged geometry for every trunk, branch and root of the given trees: open tapered tubes
 * (TRUNK_SIDES for trunks, LIMB_SIDES for branches and roots) with bark UVs
 * (u around, v = BARK_V_REPEAT * arc length / tree height). Pure three.js, no renderer needed.
 */
export function buildTrunkGeometry(trees: readonly TreeSpec[]): BufferGeometry {
  const buf: Buffers = { pos: [], nor: [], uv: [], idx: [] };
  for (const t of trees) {
    const vPerUnit = BARK_V_REPEAT / t.height;
    for (const c of chains(t.trunk)) emitTube(buf, chainRings(c, vPerUnit), TRUNK_SIDES);
    for (const s of t.branches) {
      const drawn: Segment = { ...s, r0: s.r0 * BRANCH_BASE_SCALE, r1: Math.max(s.r1, BRANCH_TIP_MIN) };
      emitTube(buf, chainRings([drawn], vPerUnit), LIMB_SIDES);
    }
    for (const s of t.roots) emitTube(buf, chainRings([s], vPerUnit), LIMB_SIDES);
  }
  const geo = new BufferGeometry();
  geo.setAttribute('position', new BufferAttribute(new Float32Array(buf.pos), 3));
  geo.setAttribute('normal', new BufferAttribute(new Float32Array(buf.nor), 3));
  geo.setAttribute('uv', new BufferAttribute(new Float32Array(buf.uv), 2));
  const vertexCount = buf.pos.length / 3;
  geo.setIndex(new BufferAttribute(vertexCount > 65535 ? new Uint32Array(buf.idx) : new Uint16Array(buf.idx), 1));
  geo.computeBoundingSphere();
  geo.computeBoundingBox();
  return geo;
}

export interface TrunksPart {
  mesh: Mesh;
  geometry: BufferGeometry;
  material: MeshStandardMaterial;
}

/** The trunk mesh (not added to a scene). The caller owns disposal of geometry and material. */
export function buildTrunks(trees: readonly TreeSpec[], tex: Pick<ProceduralTextures, 'bark'>): TrunksPart {
  const geometry = buildTrunkGeometry(trees);
  const material = new MeshStandardMaterial({ map: tex.bark, color: BARK_TINT, roughness: BARK_ROUGHNESS });
  const mesh = new Mesh(geometry, material);
  mesh.name = 'trunks';
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  return { mesh, geometry, material };
}

// ---------------------------------------------------------------------------
// Canopy (tree cards and shrub cards share one InstancedMesh)
// ---------------------------------------------------------------------------

export const LEAF_ALPHA_TEST = 0.45;
/** `uLeafScale` per quality: Low draws fewer, larger cards. */
export const LEAF_SCALE: Readonly<Record<ResolvedQuality, number>> = Object.freeze({ high: 1.0, low: 1.3 });
export const CANOPY_WIND: Readonly<WindOptions> = Object.freeze({ strength: 0.45, heightFrom: 'uvY', flutter: 0.03 });
/** Extra bounding sphere radius for wind sway and the Low leaf scale. */
export const BOUNDS_PAD = 0.5;
/** Seed of the treeline silhouette vertex jitter. */
export const TREELINE_JITTER_SEED = 0x7e11;
/** Radial jitter of treeline silhouette vertices: radius in [1 - J, 1 + J]. */
export const TREELINE_JITTER = 0.18;

const BEGIN_VERTEX = '#include <begin_vertex>';
const NORMAL_FRAGMENT_BEGIN = '#include <normal_fragment_begin>';

/** Leaf card: PlaneGeometry(1, 1, 2, 1) with its base edge at the origin (uv.y = 0 at the base). 4 triangles. */
export function buildCardGeometry(): BufferGeometry {
  return new PlaneGeometry(1, 1, 2, 1).translate(0, 0.5, 0);
}

/** Declares `uLeafScale` once and scales the card in its own plane before the wind offset. */
function injectLeafScale(shader: WebGLProgramParametersWithUniforms, uLeafScale: { value: number }): void {
  shader.uniforms.uLeafScale = uLeafScale;
  shader.vertexShader =
    'uniform float uLeafScale;\n' +
    shader.vertexShader.replace(BEGIN_VERTEX, `${BEGIN_VERTEX}\n  transformed.xy *= uLeafScale;`);
}

/**
 * Thin-leaf lighting: `normal_fragment_begin` flips the normal on back faces when DOUBLE_SIDED;
 * multiplying by `faceDirection` again (faceDirection^2 = 1) restores the unflipped normal.
 */
export const UNFLIP_BACK_NORMAL = /* glsl */ `
#ifdef DOUBLE_SIDED
  normal *= faceDirection;
  nonPerturbedNormal = normal;
#endif
`;

function patchCanopyShader(
  shader: WebGLProgramParametersWithUniforms,
  wind: WindHandle,
  uLeafScale: { value: number },
  unflipNormals: boolean,
): void {
  // Wind first (inserts after begin_vertex), then leaf scale (inserted directly after begin_vertex,
  // so it runs before the wind offset).
  injectWind(shader, wind.uniforms, CANOPY_WIND);
  injectLeafScale(shader, uLeafScale);
  if (unflipNormals) {
    shader.fragmentShader = shader.fragmentShader.replace(
      NORMAL_FRAGMENT_BEGIN,
      `${NORMAL_FRAGMENT_BEGIN}\n${UNFLIP_BACK_NORMAL}`,
    );
  }
}

/** Writes instance matrices (Euler order YXZ) and linear instance colors. */
export function writeInstances(mesh: InstancedMesh, items: readonly Instance[]): void {
  const m = new Matrix4();
  const q = new Quaternion();
  const e = new Euler(0, 0, 0, 'YXZ');
  const p = new Vector3();
  const s = new Vector3();
  const c = new Color();
  for (let i = 0; i < items.length; i++) {
    const it = items[i]!;
    e.set(it.pitch, it.yaw, it.roll, 'YXZ');
    q.setFromEuler(e);
    m.compose(p.set(it.x, it.y, it.z), q, s.set(it.sx, it.sy, it.sz));
    mesh.setMatrixAt(i, m);
    mesh.setColorAt(i, c.setRGB(it.color[0], it.color[1], it.color[2])); // linear working space
  }
  mesh.instanceMatrix.needsUpdate = true;
  if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
}

/**
 * Bounding sphere over all `capacity` instances, padded by `pad` for sway; the Low prefix stays inside.
 * Callers that omit `pad` keep `BOUNDS_PAD` (0.5).
 */
export function computePaddedBounds(mesh: InstancedMesh, capacity: number, pad: number = BOUNDS_PAD): void {
  const prev = mesh.count;
  mesh.count = capacity;
  mesh.computeBoundingSphere();
  mesh.boundingSphere!.radius += pad;
  mesh.count = prev;
}

interface CanopyPart {
  mesh: InstancedMesh;
  geometry: BufferGeometry;
  material: MeshLambertMaterial;
  depthMaterial: MeshDepthMaterial;
  uLeafScale: { value: number };
}

function buildCanopy(
  trees: readonly TreeSpec[],
  tex: Pick<ProceduralTextures, 'leaf'>,
  wind: WindHandle,
  q: ResolvedQuality,
): CanopyPart {
  const shrubs = placeShrubs(trees, placeRocks(trees));
  const cards = placeCanopyCards(trees, shrubs);
  const uLeafScale = { value: LEAF_SCALE[q] };
  const key = windCacheKey(CANOPY_WIND);

  const geometry = buildCardGeometry();
  const material = new MeshLambertMaterial({ map: tex.leaf, alphaTest: LEAF_ALPHA_TEST, side: DoubleSide });
  material.onBeforeCompile = (shader) => patchCanopyShader(shader, wind, uLeafScale, true);
  material.customProgramCacheKey = () => `canopy:${key}`;

  const depthMaterial = new MeshDepthMaterial({
    depthPacking: RGBADepthPacking,
    map: tex.leaf,
    alphaTest: LEAF_ALPHA_TEST,
    side: DoubleSide,
  });
  depthMaterial.onBeforeCompile = (shader) => patchCanopyShader(shader, wind, uLeafScale, false);
  depthMaterial.customProgramCacheKey = () => `canopy-depth:${key}`;

  const capacity = COUNTS.canopy.high;
  const mesh = new InstancedMesh(geometry, material, capacity);
  mesh.name = 'canopy';
  writeInstances(mesh, cards);
  computePaddedBounds(mesh, capacity);
  mesh.count = COUNTS.canopy[q];
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  mesh.customDepthMaterial = depthMaterial;
  return { mesh, geometry, material, depthMaterial, uLeafScale };
}

// ---------------------------------------------------------------------------
// Treeline
// ---------------------------------------------------------------------------

/**
 * Jittered IcosahedronGeometry(1, 1) (80 triangles) with its base at y = 0 and unit height,
 * so instance `sy` is the silhouette height and `sx = sz` its footprint radius. Coincident
 * vertices of the non-indexed polyhedron get the same jitter, so the hull has no cracks.
 */
export function buildTreelineGeometry(seed: number = TREELINE_JITTER_SEED): BufferGeometry {
  const geo = new IcosahedronGeometry(1, 1);
  const pos = geo.getAttribute('position') as BufferAttribute;
  const rng = mulberry32(seed);
  const jitter = new Map<string, number>();
  let minY = Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i);
    const y = pos.getY(i);
    const z = pos.getZ(i);
    const k = `${x.toFixed(4)},${y.toFixed(4)},${z.toFixed(4)}`;
    let f = jitter.get(k);
    if (f === undefined) {
      f = 1 + TREELINE_JITTER * (2 * rng() - 1);
      jitter.set(k, f);
    }
    pos.setXYZ(i, x * f, y * f, z * f);
    minY = Math.min(minY, y * f);
    maxY = Math.max(maxY, y * f);
  }
  geo.translate(0, -minY, 0);
  geo.scale(1, 1 / (maxY - minY), 1);
  geo.computeVertexNormals();
  geo.computeBoundingSphere();
  return geo;
}

interface TreelinePart {
  mesh: InstancedMesh;
  geometry: BufferGeometry;
  material: MeshBasicMaterial;
}

/**
 * Baked shading for the unlit treeline: darker toward the base and on downward faces, so each
 * silhouette reads as a rounded mass instead of a flat cut-out. Multiplies the instance color.
 */
export const TREELINE_SHADE = Object.freeze({ base: 0.62, top: 1.0, down: 0.82 });

function bakeTreelineShade(geo: BufferGeometry): void {
  const pos = geo.getAttribute('position') as BufferAttribute;
  const nor = geo.getAttribute('normal') as BufferAttribute;
  const col = new Float32Array(pos.count * 3);
  for (let i = 0; i < pos.count; i++) {
    const h = Math.min(1, Math.max(0, pos.getY(i))); // geometry is normalised to unit height
    const up = 0.5 + 0.5 * nor.getY(i); // 0 facing down, 1 facing up
    const v = (TREELINE_SHADE.base + (TREELINE_SHADE.top - TREELINE_SHADE.base) * h) *
      (TREELINE_SHADE.down + (1 - TREELINE_SHADE.down) * up);
    col[i * 3] = v;
    col[i * 3 + 1] = v;
    col[i * 3 + 2] = v;
  }
  geo.setAttribute('color', new BufferAttribute(col, 3));
}

function buildTreeline(): TreelinePart {
  const items = placeTreeline();
  const geometry = buildTreelineGeometry();
  bakeTreelineShade(geometry);
  // Unlit, fog on, tone mapping off: instance colors are pre-mixed toward the fog color in the same space.
  const material = new MeshBasicMaterial({ toneMapped: false, fog: true, vertexColors: true });
  const mesh = new InstancedMesh(geometry, material, COUNTS.treeline);
  mesh.name = 'treeline';
  writeInstances(mesh, items);
  computePaddedBounds(mesh, COUNTS.treeline);
  mesh.castShadow = false;
  mesh.receiveShadow = false;
  return { mesh, geometry, material };
}

// ---------------------------------------------------------------------------
// Builder
// ---------------------------------------------------------------------------

/**
 * Adds the merged trunks, the canopy (20,000 tree cards plus 3,600 shrub cards in one
 * InstancedMesh) and the distant treeline to `scene`. Quality switches change only
 * `canopy.count` and `uLeafScale`. `dispose()` is idempotent and leaves the textures alone.
 */
export function buildTreesFoliage(
  scene: Scene,
  tex: Pick<ProceduralTextures, 'bark' | 'leaf'>,
  wind: WindHandle,
  q: ResolvedQuality,
): TreesHandle {
  const trees = placeTrees();
  const trunks = buildTrunks(trees, tex);
  const canopy = buildCanopy(trees, tex, wind, q);
  const treeline = buildTreeline();
  scene.add(trunks.mesh, canopy.mesh, treeline.mesh);
  /** Dry bark albedo (BARK_TINT in linear working space), scaled by the wet factor. */
  const barkBase = trunks.material.color.clone();

  const dispose = once(() => {
    scene.remove(trunks.mesh, canopy.mesh, treeline.mesh);
    trunks.geometry.dispose();
    trunks.material.dispose();
    canopy.mesh.dispose(); // frees the instance attributes
    canopy.geometry.dispose();
    canopy.material.dispose();
    canopy.depthMaterial.dispose();
    treeline.mesh.dispose();
    treeline.geometry.dispose();
    treeline.material.dispose();
  });

  return {
    trunks: trunks.mesh,
    canopy: canopy.mesh,
    treeline: treeline.mesh,
    update(_tSec: number): void {
      // Wind is a shared uniform advanced by the wind handle; no CPU work here.
    },
    setQuality(next: ResolvedQuality): void {
      canopy.mesh.count = COUNTS.canopy[next];
      canopy.uLeafScale.value = LEAF_SCALE[next];
    },
    setWetness(w: number): void {
      const bark = WET_ROUGHNESS.bark;
      trunks.material.roughness = wetLook(w, BARK_ROUGHNESS, bark.delta, bark.floor);
      trunks.material.color.copy(barkBase).multiplyScalar(wetAlbedo(w));
    },
    setTreelineTint(rgb: readonly [number, number, number]): void {
      const r = rgb[0], g = rgb[1], b = rgb[2];
      if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) return;
      // Linear working-space multiplier on the fog-premixed instance colors.
      treeline.material.color.setRGB(r, g, b);
    },
    dispose,
  };
}
