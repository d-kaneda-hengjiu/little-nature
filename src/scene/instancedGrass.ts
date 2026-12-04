/**
 * Grass blades and wildflowers as instanced meshes driven by the shared wind.
 * Placement comes from `src/math/floraPlacement.ts`; this module only builds geometry,
 * materials and instance buffers. Constructs in Node (no renderer needed).
 */
import {
  BufferAttribute,
  BufferGeometry,
  DoubleSide,
  InstancedMesh,
  MeshLambertMaterial,
  PlaneGeometry,
  type Scene,
  type WebGLProgramParametersWithUniforms,
} from 'three';
import { COUNTS, placeGrass, placeTrees, placeWildflowers } from '../math/floraPlacement';
import { UNFLIP_BACK_NORMAL, computePaddedBounds, writeInstances } from './treesFoliage';
import { injectWind, windCacheKey, type WindOptions } from './wind';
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

/** Declares `uBladeWidth` and scales the blade width before the wind offset. */
function injectBladeWidth(shader: WebGLProgramParametersWithUniforms, uBladeWidth: { value: number }): void {
  shader.uniforms.uBladeWidth = uBladeWidth;
  shader.vertexShader =
    'uniform float uBladeWidth;\n' +
    shader.vertexShader.replace(BEGIN_VERTEX, `${BEGIN_VERTEX}\n  transformed.x *= uBladeWidth;`);
}

/** Wind first, then blade width directly after begin_vertex (so it runs before the wind offset). */
export function patchGrassShader(
  shader: WebGLProgramParametersWithUniforms,
  wind: WindHandle,
  uBladeWidth: { value: number },
): void {
  injectWind(shader, wind.uniforms, GRASS_WIND);
  injectBladeWidth(shader, uBladeWidth);
  // Keep the softened (mostly +Y) normal on back faces instead of flipping it downward.
  shader.fragmentShader = shader.fragmentShader.replace(
    NORMAL_FRAGMENT_BEGIN,
    `${NORMAL_FRAGMENT_BEGIN}\n${UNFLIP_BACK_NORMAL}`,
  );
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
  material.customProgramCacheKey = () => `grass:${windCacheKey(GRASS_WIND)}`;

  const capacity = COUNTS.grass.high;
  const mesh = new InstancedMesh(geometry, material, capacity);
  mesh.name = 'grass';
  writeInstances(mesh, blades);
  computePaddedBounds(mesh, capacity);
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
/** Linear vertex colors: dark green stem, white head (multiplied by the pastel instance tint). */
export const STEM_COLOR: readonly [number, number, number] = Object.freeze([0.06, 0.14, 0.04]) as readonly [number, number, number];
export const HEAD_COLOR: readonly [number, number, number] = Object.freeze([1, 1, 1]) as readonly [number, number, number];
/**
 * Every stem vertex samples this point of the petal texture: the middle of the top petal
 * (canvas pixel (32, 16) of 64, flipY), which is opaque white, so the stem keeps its vertex color.
 */
export const STEM_UV: readonly [number, number] = Object.freeze([0.5, 0.75]) as readonly [number, number];
export const FLOWER_ALPHA_TEST = 0.45;
export const FLOWER_WIND: Readonly<WindOptions> = Object.freeze({ strength: 0.8, heightFrom: 'positionY', flutter: 0 });

/** Vertical stem quad plus a horizontal petal head quad at the stem top. 8 vertices, 4 triangles. */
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
  const [su, sv] = STEM_UV;
  const uv = [su, sv, su, sv, su, sv, su, sv, 0, 0, 1, 0, 0, 1, 1, 1];
  const col: number[] = [];
  for (let i = 0; i < 4; i++) col.push(...STEM_COLOR);
  for (let i = 0; i < 4; i++) col.push(...HEAD_COLOR);
  const idx = [0, 1, 2, 1, 3, 2, 4, 5, 6, 5, 7, 6];
  const geo = new BufferGeometry();
  geo.setAttribute('position', new BufferAttribute(new Float32Array(pos), 3));
  geo.setAttribute('normal', new BufferAttribute(new Float32Array(nor), 3));
  geo.setAttribute('uv', new BufferAttribute(new Float32Array(uv), 2));
  geo.setAttribute('color', new BufferAttribute(new Float32Array(col), 3));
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
export function buildFlowers(tex: Pick<ProceduralTextures, 'petal'>, wind: WindHandle, q: ResolvedQuality): FlowerPart {
  const flowers = placeWildflowers(placeTrees());
  const geometry = buildFlowerGeometry();
  const material = new MeshLambertMaterial({
    map: tex.petal,
    vertexColors: true,
    alphaTest: FLOWER_ALPHA_TEST,
    side: DoubleSide,
  });
  material.onBeforeCompile = (shader) => {
    injectWind(shader, wind.uniforms, FLOWER_WIND);
    shader.fragmentShader = shader.fragmentShader.replace(
      NORMAL_FRAGMENT_BEGIN,
      `${NORMAL_FRAGMENT_BEGIN}\n${UNFLIP_BACK_NORMAL}`,
    );
  };
  material.customProgramCacheKey = () => `flowers:${windCacheKey(FLOWER_WIND)}`;

  const capacity = COUNTS.wildflowers.high;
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
  tex: Pick<ProceduralTextures, 'petal'>,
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
