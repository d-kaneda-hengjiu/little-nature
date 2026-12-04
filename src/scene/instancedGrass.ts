/**
 * Grass blades and wildflowers as instanced meshes driven by the shared wind.
 * Placement comes from `src/math/floraPlacement.ts`; this module only builds geometry,
 * materials and instance buffers. Constructs in Node (no renderer needed).
 */
import {
  BufferAttribute,
  BufferGeometry,
  DoubleSide,
  InstancedBufferAttribute,
  InstancedMesh,
  MeshLambertMaterial,
  PlaneGeometry,
  type Scene,
  type WebGLProgramParametersWithUniforms,
} from 'three';
import {
  COUNTS,
  placeGrass,
  placeTrees,
  placeWildflowers,
  type GrassBlade,
  type Wildflower,
} from '../math/floraPlacement';
import { ATLAS, TIP_STRENGTH, TIP_TINT, atlasCellRect, bladeTaper } from '../math/meadowField';
import { UNFLIP_BACK_NORMAL, computePaddedBounds, writeInstances } from './treesFoliage';
import { glslFloat, injectWind, windCacheKey, type WindOptions } from './wind';
import { once, type GrassHandle, type ProceduralTextures, type ResolvedQuality, type WindHandle } from './types';

/** Blade plane: width, height and segments of `PlaneGeometry(0.085, 1.05, 1, 3)`. 6 triangles. */
export const BLADE_WIDTH = 0.085;
export const BLADE_HEIGHT = 1.05;
export const BLADE_HEIGHT_SEGMENTS = 3;
/** Width at the tip is `1 - BLADE_TAPER` of the base width. */
export const BLADE_TAPER = 0.85;
/** Forward bend: `z += BLADE_CURVE * v^2` with v = 0 at the base and 1 at the tip. */
export const BLADE_CURVE = 0.12;
/** Vertex color AO: 0.35 at the base to 1.0 at the tip (multiplied by the instance tint). */
export const BLADE_AO_BASE = 0.35;
export const BLADE_AO_TIP = 1.0;
/** Softened normal = normalize(UP_WEIGHT * (0, 1, 0) + FACE_WEIGHT * faceNormal). */
export const BLADE_NORMAL_UP_WEIGHT = 0.6;
export const BLADE_NORMAL_FACE_WEIGHT = 0.4;

/** `uBladeWidth` per quality: Low draws fewer, wider blades. */
export const BLADE_WIDTH_SCALE: Readonly<Record<ResolvedQuality, number>> = Object.freeze({ high: 1.0, low: 1.35 });
export const GRASS_WIND: Readonly<WindOptions> = Object.freeze({ strength: 1.0, heightFrom: 'uvY', flutter: 0 });

const BEGIN_VERTEX = '#include <begin_vertex>';
const BEGINNORMAL_VERTEX = '#include <beginnormal_vertex>';
const COLOR_VERTEX = '#include <color_vertex>';
const NORMAL_FRAGMENT_BEGIN = '#include <normal_fragment_begin>';

/**
 * Curved, tapered blade: `PlaneGeometry(0.085, 1.05, 1, 3)` with its base at y = 0 (uv.y = 0 at the
 * base), x tapered by `1 - 0.85 v`, bent forward by `0.12 v^2`, a gray AO vertex color from 0.35 to 1.0
 * and normals blended 0.6 / 0.4 between +Y and the curved face normal for soft, uniform lighting.
 */
export function buildBladeGeometry(): BufferGeometry {
  const geo = new PlaneGeometry(BLADE_WIDTH, BLADE_HEIGHT, 1, BLADE_HEIGHT_SEGMENTS).translate(0, BLADE_HEIGHT / 2, 0);
  const pos = geo.getAttribute('position') as BufferAttribute;
  const nor = geo.getAttribute('normal') as BufferAttribute;
  const colors = new Float32Array(pos.count * 3);
  for (let i = 0; i < pos.count; i++) {
    const y = pos.getY(i);
    const v = Math.min(1, Math.max(0, y / BLADE_HEIGHT));
    pos.setXYZ(i, pos.getX(i) * (1 - BLADE_TAPER * v), y, BLADE_CURVE * v * v);
    // Face normal of the bent sheet x -> (0, -dz/dy, 1); dz/dy = 2 * CURVE * v / HEIGHT.
    const dzdy = (2 * BLADE_CURVE * v) / BLADE_HEIGHT;
    const fl = Math.hypot(dzdy, 1);
    const nx = 0;
    const ny = BLADE_NORMAL_UP_WEIGHT + BLADE_NORMAL_FACE_WEIGHT * (-dzdy / fl);
    const nz = BLADE_NORMAL_FACE_WEIGHT * (1 / fl);
    const nl = Math.hypot(nx, ny, nz);
    nor.setXYZ(i, nx / nl, ny / nl, nz / nl);
    const ao = BLADE_AO_BASE + (BLADE_AO_TIP - BLADE_AO_BASE) * v;
    colors[i * 3] = ao;
    colors[i * 3 + 1] = ao;
    colors[i * 3 + 2] = ao;
  }
  geo.setAttribute('color', new BufferAttribute(colors, 3));
  pos.needsUpdate = true;
  nor.needsUpdate = true;
  geo.computeBoundingSphere();
  geo.computeBoundingBox();
  return geo;
}

// ---------------------------------------------------------------------------
// Blade shape (spec 08): the vertex shader rebuilds each blade from `uv` and `aBlade`
// ---------------------------------------------------------------------------

/** Per-instance Blade_Shape attribute: (widthK, lean, bend, tipDry). */
export const BLADE_ATTRIBUTE = 'aBlade';
export const BLADE_ATTRIBUTE_SIZE = 4;
/** Extra bounding-sphere pad for the grass: a drooping tip can move about 0.93 units sideways (design M17). */
export const GRASS_BOUNDS_PAD = 1.5;
/** Below this |bend| the spine uses the straight form (same switch as `bladeCenterline`). */
export const BLADE_STRAIGHT_BEND = 1e-4;
/** `bladeTaper` is linear in clamp(widthK, 0.7, 1.6); its end values become the GLSL constants. */
const TAPER_W_MIN = 0.7;
const TAPER_W_MAX = 1.6;

const f = glslFloat;

/**
 * GLSL constants and helpers of the Blade_Shape, generated from the TypeScript constants so CPU and
 * GPU agree: `bladeSpine` mirrors `bladeCenterline` and `bladeTaperK` mirrors `bladeTaper`
 * (src/math/meadowField.ts).
 */
export const BLADE_SHAPE_GLSL = /* glsl */ `
const float BLADE_W = ${f(BLADE_WIDTH)};
const float BLADE_H = ${f(BLADE_HEIGHT)};
const float BLADE_TAPER_W0 = ${f(TAPER_W_MIN)};
const float BLADE_TAPER_W1 = ${f(TAPER_W_MAX)};
const float BLADE_TAPER_T0 = ${f(bladeTaper(TAPER_W_MIN))};
const float BLADE_TAPER_T1 = ${f(bladeTaper(TAPER_W_MAX))};
const float BLADE_NORMAL_UP = ${f(BLADE_NORMAL_UP_WEIGHT)};
const float BLADE_NORMAL_FACE = ${f(BLADE_NORMAL_FACE_WEIGHT)};
const vec3 TIP_TINT = vec3(${f(TIP_TINT[0])}, ${f(TIP_TINT[1])}, ${f(TIP_TINT[2])});
const float TIP_STRENGTH = ${f(TIP_STRENGTH)};
float bladeTaperK(float w) {
  float t = (clamp(w, BLADE_TAPER_W0, BLADE_TAPER_W1) - BLADE_TAPER_W0) / (BLADE_TAPER_W1 - BLADE_TAPER_W0);
  return mix(BLADE_TAPER_T0, BLADE_TAPER_T1, t);
}
// Spine at arc parameter v per unit length: angle from vertical lean + bend v, integrated exactly.
vec3 bladeSpine(float v, float lean, float bend) {
  if (abs(bend) < ${f(BLADE_STRAIGHT_BEND)}) {
    float m = lean + 0.5 * bend * v;
    return vec3(0.0, v * cos(m), v * sin(m));
  }
  float a1 = lean + bend * v;
  return vec3(0.0, (sin(a1) - sin(lean)) / bend, (cos(lean) - cos(a1)) / bend);
}
`;

/** After `beginnormal_vertex`: 0.6 up / 0.4 face normal of the bent spine at v = uv.y. */
export const BLADE_NORMAL_CHUNK = /* glsl */ `
  {
  float bladeA1 = aBlade.y + aBlade.z * uv.y;
  objectNormal = normalize(BLADE_NORMAL_UP * vec3(0.0, 1.0, 0.0) + BLADE_NORMAL_FACE * vec3(0.0, -sin(bladeA1), cos(bladeA1)));
  }`;

/** Directly after `begin_vertex` (before the wind): rebuild the blade, then apply `uBladeWidth`. */
export const BLADE_SHAPE_CHUNK = /* glsl */ `
  // blade shape (spec 08)
  {
  vec3 bladeSp = bladeSpine(uv.y, aBlade.y, aBlade.z);
  transformed = vec3((uv.x - 0.5) * BLADE_W * aBlade.x * (1.0 - bladeTaperK(aBlade.x) * uv.y), BLADE_H * bladeSp.y, BLADE_H * bladeSp.z);
  }
  transformed.x *= uBladeWidth;`;

/** After `color_vertex`: lighten and yellow the dry tip in the vertex colour, clamped to 1. */
export const BLADE_TIP_CHUNK = /* glsl */ `
#if defined( USE_COLOR ) || defined( USE_INSTANCING_COLOR )
  vColor.rgb = min(vColor.rgb * mix(vec3(1.0), TIP_TINT, TIP_STRENGTH * aBlade.w * smoothstep(0.5, 1.0, uv.y)), vec3(1.0));
#endif`;

/** Insert `chunk` after `anchor` in `src`; null when the anchor is missing. */
function insertAfter(src: string, anchor: string, chunk: string): string | null {
  return src.includes(anchor) ? src.replace(anchor, `${anchor}\n${chunk}`) : null;
}

/**
 * Wind first (unchanged), then the blade declarations, the normal chunk after `beginnormal_vertex`,
 * the shape and width chunk directly after `begin_vertex` (inserted after the wind, so it lands
 * above the wind chunk and runs first), the tip tint after `color_vertex` and the back-normal unflip.
 * A part whose anchor is missing is skipped, with one warning per patch listing the missing anchors.
 */
export function patchGrassShader(
  shader: WebGLProgramParametersWithUniforms,
  wind: WindHandle,
  uBladeWidth: { value: number },
): void {
  const missing: string[] = [];
  if (!injectWind(shader, wind.uniforms, GRASS_WIND)) missing.push(BEGIN_VERTEX);
  shader.uniforms.uBladeWidth = uBladeWidth;
  let vs = `attribute vec4 ${BLADE_ATTRIBUTE};\nuniform float uBladeWidth;\n${BLADE_SHAPE_GLSL}\n${shader.vertexShader}`;
  const parts: readonly [string, string][] = [
    [BEGINNORMAL_VERTEX, BLADE_NORMAL_CHUNK],
    [BEGIN_VERTEX, BLADE_SHAPE_CHUNK],
    [COLOR_VERTEX, BLADE_TIP_CHUNK],
  ];
  for (const [anchor, chunk] of parts) {
    const next = insertAfter(vs, anchor, chunk);
    if (next === null) {
      if (!missing.includes(anchor)) missing.push(anchor);
    } else vs = next;
  }
  shader.vertexShader = vs;
  // Keep the softened (mostly +Y) normal on back faces instead of flipping it downward.
  const fs = insertAfter(shader.fragmentShader, NORMAL_FRAGMENT_BEGIN, UNFLIP_BACK_NORMAL);
  if (fs === null) missing.push(NORMAL_FRAGMENT_BEGIN);
  else shader.fragmentShader = fs;
  if (missing.length > 0) console.warn(`grass: shader anchors missing, parts skipped: ${missing.join(', ')}`);
}

/** `aBlade` for the full capacity: (widthK, lean, bend, tipDry) per blade, zero past the placed set. */
export function buildBladeAttribute(blades: readonly GrassBlade[], capacity: number): InstancedBufferAttribute {
  const data = new Float32Array(capacity * BLADE_ATTRIBUTE_SIZE);
  const n = Math.min(capacity, blades.length);
  for (let i = 0; i < n; i++) {
    const s = blades[i]!.shape;
    const o = i * BLADE_ATTRIBUTE_SIZE;
    data[o] = s.widthK;
    data[o + 1] = s.lean;
    data[o + 2] = s.bend;
    data[o + 3] = s.tipDry;
  }
  return new InstancedBufferAttribute(data, BLADE_ATTRIBUTE_SIZE);
}

export interface GrassPart {
  mesh: InstancedMesh;
  geometry: BufferGeometry;
  material: MeshLambertMaterial;
  uBladeWidth: { value: number };
}

/**
 * The grass `InstancedMesh` (capacity 25,000, not added to a scene) from `placeGrass()`.
 * The final color is AO vertex color times the instance tint: three's `color_vertex` chunk
 * multiplies `vColor` by `color` (USE_COLOR) and then by `instanceColor` (USE_INSTANCING_COLOR).
 * The caller owns disposal.
 */
export function buildGrass(wind: WindHandle, q: ResolvedQuality): GrassPart {
  const blades = placeGrass();
  const uBladeWidth = { value: BLADE_WIDTH_SCALE[q] };
  const geometry = buildBladeGeometry();
  const material = new MeshLambertMaterial({ vertexColors: true, side: DoubleSide });
  material.onBeforeCompile = (shader) => patchGrassShader(shader, wind, uBladeWidth);
  material.customProgramCacheKey = () => `grass:shape1:${windCacheKey(GRASS_WIND)}`;

  const capacity = COUNTS.grass.high;
  geometry.setAttribute(BLADE_ATTRIBUTE, buildBladeAttribute(blades, capacity));
  const mesh = new InstancedMesh(geometry, material, capacity);
  mesh.name = 'grass';
  writeInstances(mesh, blades);
  computePaddedBounds(mesh, capacity, GRASS_BOUNDS_PAD);
  mesh.count = COUNTS.grass[q];
  mesh.castShadow = false;
  mesh.receiveShadow = true;
  return { mesh, geometry, material, uBladeWidth };
}

// ---------------------------------------------------------------------------
// Wildflowers
// ---------------------------------------------------------------------------

/**
 * Flower geometry is unit height (stem from y = 0 to y = 1, head at y = 1), so instance `sy`
 * (0.35 to 0.6) is the stem height and `sx = sz` (0.8 to 1.2) scales stem width and head size.
 */
export const STEM_WIDTH = 0.014;
export const HEAD_SIZE = 0.16;
/** Linear vertex colors: dark green stem, white head (multiplied by the species instance colour). */
export const STEM_COLOR: readonly [number, number, number] = Object.freeze([0.06, 0.14, 0.04]) as readonly [number, number, number];
export const HEAD_COLOR: readonly [number, number, number] = Object.freeze([1, 1, 1]) as readonly [number, number, number];
export const FLOWER_ALPHA_TEST = 0.45;
export const FLOWER_WIND: Readonly<WindOptions> = Object.freeze({ strength: 0.8, heightFrom: 'positionY', flutter: 0 });

/** Per-instance Flower attribute: (Atlas_Cell, head tilt in rad). */
export const FLOWER_ATTRIBUTE = 'aFlower';
export const FLOWER_ATTRIBUTE_SIZE = 2;
/** Per-vertex head marker: 0 for the 4 stem vertices, 1 for the 4 head vertices. */
export const HEAD_ATTRIBUTE = 'aHead';

const STEM_RECT = atlasCellRect(ATLAS.stemCell);
/** Stem vertices sample the center of the opaque white atlas cell 5: (0.375, 0.25). */
export const ATLAS_STEM_UV: readonly [number, number] = Object.freeze([
  STEM_RECT.u0 + STEM_RECT.du / 2,
  STEM_RECT.v0 + STEM_RECT.dv / 2,
]) as readonly [number, number];

const UV_VERTEX = '#include <uv_vertex>';

/**
 * Atlas constants generated from `ATLAS` (src/math/meadowField.ts). `flowerCellOrigin` mirrors
 * `atlasCellRect`: with the CanvasTexture default flipY, canvas row 0 (cells 0 to 3) is the top
 * half of the texture, v in [0.5, 1].
 */
export const FLOWER_ATLAS_GLSL = /* glsl */ `
const float ATLAS_COLS = ${f(ATLAS.cols)};
const float ATLAS_ROWS = ${f(ATLAS.rows)};
const vec2 ATLAS_CELL = vec2(${f(1 / ATLAS.cols)}, ${f(1 / ATLAS.rows)});
const vec2 ATLAS_STEM_UV = vec2(${f(ATLAS_STEM_UV[0])}, ${f(ATLAS_STEM_UV[1])});
vec2 flowerCellOrigin(float k) {
  return vec2(mod(k, ATLAS_COLS) / ATLAS_COLS, 1.0 - (floor(k / ATLAS_COLS) + 1.0) / ATLAS_ROWS);
}
`;

/**
 * After `beginnormal_vertex`: rotate the head normal about x by the tilt. Its y is divided by the
 * head vertical correction (sx / sy) so that, after three's inverse-scale instancing normal
 * transform, the lit normal matches the corrected head surface.
 */
export const FLOWER_NORMAL_CHUNK = /* glsl */ `
  if (aHead > 0.5) {
  float flc = cos(aFlower.y);
  float fls = sin(aFlower.y);
  objectNormal = vec3(objectNormal.x, objectNormal.y * flc - objectNormal.z * fls, objectNormal.y * fls + objectNormal.z * flc);
#ifdef USE_INSTANCING
  objectNormal.y *= length(instanceMatrix[1].xyz) / length(instanceMatrix[0].xyz);
#endif
  }`;

/**
 * Directly after `begin_vertex` (before the wind): rotate the head offset from the stem top about x
 * by the tilt, then scale its vertical part by sx / sy so the non-uniform instance scale does not
 * squash the head.
 */
export const FLOWER_TILT_CHUNK = /* glsl */ `
  // flower head tilt (spec 08)
  if (aHead > 0.5) {
  vec3 fo = transformed - vec3(0.0, 1.0, 0.0);
  float ftc = cos(aFlower.y);
  float fts = sin(aFlower.y);
  fo = vec3(fo.x, fo.y * ftc - fo.z * fts, fo.y * fts + fo.z * ftc);
#ifdef USE_INSTANCING
  fo.y *= length(instanceMatrix[0].xyz) / length(instanceMatrix[1].xyz);
#endif
  transformed = vec3(0.0, 1.0, 0.0) + fo;
  }`;

/** After `uv_vertex`: head UVs into the flower's Atlas_Cell, stem UVs to the center of cell 5. */
export const FLOWER_UV_CHUNK = /* glsl */ `
#ifdef USE_MAP
  vMapUv = aHead > 0.5 ? flowerCellOrigin(aFlower.x) + uv * ATLAS_CELL : ATLAS_STEM_UV;
#endif`;

/**
 * Wind first (unchanged), then the flower declarations, the head normal rotation after
 * `beginnormal_vertex`, the tilt directly after `begin_vertex` (inserted after the wind, so it lands
 * above the wind chunk and runs first), the atlas UVs after `uv_vertex` and the back-normal unflip.
 * A part whose anchor is missing is skipped, with one warning per patch listing the missing anchors.
 */
export function patchFlowerShader(shader: WebGLProgramParametersWithUniforms, wind: WindHandle): void {
  const missing: string[] = [];
  if (!injectWind(shader, wind.uniforms, FLOWER_WIND)) missing.push(BEGIN_VERTEX);
  let vs = `attribute vec2 ${FLOWER_ATTRIBUTE};\nattribute float ${HEAD_ATTRIBUTE};\n${FLOWER_ATLAS_GLSL}\n${shader.vertexShader}`;
  const parts: readonly [string, string][] = [
    [BEGINNORMAL_VERTEX, FLOWER_NORMAL_CHUNK],
    [BEGIN_VERTEX, FLOWER_TILT_CHUNK],
    [UV_VERTEX, FLOWER_UV_CHUNK],
  ];
  for (const [anchor, chunk] of parts) {
    const next = insertAfter(vs, anchor, chunk);
    if (next === null) {
      if (!missing.includes(anchor)) missing.push(anchor);
    } else vs = next;
  }
  shader.vertexShader = vs;
  const fs = insertAfter(shader.fragmentShader, NORMAL_FRAGMENT_BEGIN, UNFLIP_BACK_NORMAL);
  if (fs === null) missing.push(NORMAL_FRAGMENT_BEGIN);
  else shader.fragmentShader = fs;
  if (missing.length > 0) console.warn(`flowers: shader anchors missing, parts skipped: ${missing.join(', ')}`);
}

/** `aFlower` for the full capacity: (cell, tilt) per flower, zero past the placed set. */
export function buildFlowerAttribute(flowers: readonly Wildflower[], capacity: number): InstancedBufferAttribute {
  const data = new Float32Array(capacity * FLOWER_ATTRIBUTE_SIZE);
  const n = Math.min(capacity, flowers.length);
  for (let i = 0; i < n; i++) {
    const fl = flowers[i]!;
    data[i * FLOWER_ATTRIBUTE_SIZE] = fl.cell;
    data[i * FLOWER_ATTRIBUTE_SIZE + 1] = fl.tilt;
  }
  return new InstancedBufferAttribute(data, FLOWER_ATTRIBUTE_SIZE);
}

/**
 * Vertical stem quad plus a horizontal head quad at the stem top. 8 vertices, 4 triangles.
 * `aHead` marks the head vertices; the shader maps their 0..1 UVs into the species cell.
 */
export function buildFlowerGeometry(): BufferGeometry {
  const w = STEM_WIDTH / 2;
  const h = HEAD_SIZE / 2;
  // Stem normal leans toward +Y for soft lighting like the grass blades.
  const sn = 1 / Math.hypot(0.6, 0.8);
  const pos = [
    -w, 0, 0, w, 0, 0, -w, 1, 0, w, 1, 0, // stem
    -h, 1, h, h, 1, h, -h, 1, -h, h, 1, -h, // head, facing +Y
  ];
  const nor = [
    0, 0.6 * sn, 0.8 * sn, 0, 0.6 * sn, 0.8 * sn, 0, 0.6 * sn, 0.8 * sn, 0, 0.6 * sn, 0.8 * sn,
    0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0,
  ];
  const [su, sv] = ATLAS_STEM_UV;
  const uv = [su, sv, su, sv, su, sv, su, sv, 0, 0, 1, 0, 0, 1, 1, 1];
  const head = [0, 0, 0, 0, 1, 1, 1, 1];
  const col: number[] = [];
  for (let i = 0; i < 4; i++) col.push(...STEM_COLOR);
  for (let i = 0; i < 4; i++) col.push(...HEAD_COLOR);
  const idx = [0, 1, 2, 1, 3, 2, 4, 5, 6, 5, 7, 6];
  const geo = new BufferGeometry();
  geo.setAttribute('position', new BufferAttribute(new Float32Array(pos), 3));
  geo.setAttribute('normal', new BufferAttribute(new Float32Array(nor), 3));
  geo.setAttribute('uv', new BufferAttribute(new Float32Array(uv), 2));
  geo.setAttribute('color', new BufferAttribute(new Float32Array(col), 3));
  geo.setAttribute(HEAD_ATTRIBUTE, new BufferAttribute(new Float32Array(head), 1));
  geo.setIndex(idx);
  geo.computeBoundingSphere();
  geo.computeBoundingBox();
  return geo;
}

export interface FlowerPart {
  mesh: InstancedMesh;
  geometry: BufferGeometry;
  material: MeshLambertMaterial;
}

/** Wildflower `InstancedMesh` (capacity 800, not added to a scene). The caller owns disposal. */
export function buildFlowers(tex: Pick<ProceduralTextures, 'flowerAtlas'>, wind: WindHandle, q: ResolvedQuality): FlowerPart {
  const flowers = placeWildflowers(placeTrees());
  const geometry = buildFlowerGeometry();
  const material = new MeshLambertMaterial({
    map: tex.flowerAtlas,
    vertexColors: true,
    alphaTest: FLOWER_ALPHA_TEST,
    side: DoubleSide,
  });
  material.onBeforeCompile = (shader) => patchFlowerShader(shader, wind);
  material.customProgramCacheKey = () => `flowers:atlas1:${windCacheKey(FLOWER_WIND)}`;

  const capacity = COUNTS.wildflowers.high;
  geometry.setAttribute(FLOWER_ATTRIBUTE, buildFlowerAttribute(flowers, capacity));
  const mesh = new InstancedMesh(geometry, material, capacity);
  mesh.name = 'wildflowers';
  writeInstances(mesh, flowers);
  computePaddedBounds(mesh, capacity);
  mesh.count = COUNTS.wildflowers[q];
  mesh.castShadow = false;
  mesh.receiveShadow = true;
  return { mesh, geometry, material };
}

// ---------------------------------------------------------------------------
// Builder
// ---------------------------------------------------------------------------

/**
 * Adds the grass and wildflower meshes to `scene`. Quality switches change only `mesh.count`
 * and `uBladeWidth`; no buffer is reallocated. `dispose()` is idempotent and leaves textures alone.
 */
export function buildInstancedGrass(
  scene: Scene,
  tex: Pick<ProceduralTextures, 'flowerAtlas'>,
  wind: WindHandle,
  q: ResolvedQuality,
): GrassHandle {
  const grass = buildGrass(wind, q);
  const flowers = buildFlowers(tex, wind, q);
  scene.add(grass.mesh, flowers.mesh);

  const dispose = once(() => {
    scene.remove(grass.mesh, flowers.mesh);
    grass.mesh.dispose();
    grass.geometry.dispose();
    grass.material.dispose();
    flowers.mesh.dispose();
    flowers.geometry.dispose();
    flowers.material.dispose();
  });

  return {
    grass: grass.mesh,
    flowers: flowers.mesh,
    update(_tSec: number): void {
      // Wind is a shared uniform advanced by the wind handle; no CPU work here.
    },
    setQuality(next: ResolvedQuality): void {
      grass.mesh.count = COUNTS.grass[next];
      flowers.mesh.count = COUNTS.wildflowers[next];
      grass.uBladeWidth.value = BLADE_WIDTH_SCALE[next];
    },
    dispose,
  };
}
