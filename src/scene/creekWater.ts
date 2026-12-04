import {
  BufferAttribute,
  BufferGeometry,
  Color,
  Mesh,
  MeshPhysicalMaterial,
  MeshStandardMaterial,
  type Material,
  type Scene,
  type WebGLRenderer,
} from 'three';
import { cxOf, WATER_Y } from '../math/terrainHeight';
import { once, type ResolvedQuality, type WaterHandle } from './types';

export const RIBBON_SEGS = 240;
export const RIBBON_ACROSS = 6; // subdivisions across the width -> 7 vertices per row
export const RIBBON_HALF_W = 3.0;
export const RIBBON_Z_MIN = -120;
export const RIBBON_Z_MAX = 120;
export const RIPPLE_MAX = 0.042; // 0.020 + 0.014 + 0.008

/** Clamp margin so the bound still holds after Float32 rounding of the stored Y. */
const RIPPLE_CLAMP = RIPPLE_MAX - 1e-6;
const NORMALS_EVERY = 4;
/** Sky color the low-quality rim tint blends toward. */
const RIM_SKY_COLOR = 0xa9c8f0;

function buildRibbonGeometry(): BufferGeometry {
  const rows = RIBBON_SEGS + 1;
  const cols = RIBBON_ACROSS + 1;
  const positions = new Float32Array(rows * cols * 3);
  const uvs = new Float32Array(rows * cols * 2);
  for (let r = 0; r < rows; r++) {
    const v = r / RIBBON_SEGS;
    const z = RIBBON_Z_MIN + (RIBBON_Z_MAX - RIBBON_Z_MIN) * v;
    const cx = cxOf(z);
    for (let c = 0; c < cols; c++) {
      const u = c / RIBBON_ACROSS;
      const i = r * cols + c;
      positions[3 * i] = cx + (u * 2 - 1) * RIBBON_HALF_W;
      positions[3 * i + 1] = WATER_Y;
      positions[3 * i + 2] = z;
      uvs[2 * i] = u;
      uvs[2 * i + 1] = v;
    }
  }
  const index: number[] = [];
  for (let r = 0; r < RIBBON_SEGS; r++) {
    for (let c = 0; c < RIBBON_ACROSS; c++) {
      const a = r * cols + c;
      const b = (r + 1) * cols + c;
      // Winding gives +Y facing normals.
      index.push(a, b, a + 1, a + 1, b, b + 1);
    }
  }
  const geo = new BufferGeometry();
  geo.setAttribute('position', new BufferAttribute(positions, 3));
  geo.setAttribute('uv', new BufferAttribute(uvs, 2));
  geo.setIndex(index);
  geo.computeVertexNormals();
  return geo;
}

/** World-space size of one rain-ring cell. */
export const RAIN_RING_CELL = 0.6;
/** Maximum ring radius. Cell-center jitter (0.1) + radius (0.2) <= half a cell, so 2 x 2 cells cover every ring. */
export const RAIN_RING_MAX_R = 0.2;

/**
 * Uniforms shared by every water material of one handle, so state survives a quality swap.
 * `uRippleStrength` is the rain ripple strength in [0, 1]; `uRippleTime` is the scene time in s;
 * `uRimColor` is the Low rim tint (linear RGB).
 */
export interface WaterUniforms {
  readonly uRippleStrength: { value: number };
  readonly uRippleTime: { value: number };
  readonly uRimColor: { value: Color };
}

/** Program cache keys; constant across weather so a ripple change never recompiles. */
export const WATER_CACHE_KEY: Readonly<Record<ResolvedQuality, string>> = {
  high: 'creek-water-ripple',
  low: 'creek-water-ripple-fresnel',
};

const RIPPLE_VERTEX_DECL = 'varying vec3 vRipplePos;';
const RIPPLE_VERTEX_BODY = 'vRipplePos = ( modelMatrix * vec4( transformed, 1.0 ) ).xyz;';

/** Fragment helpers: expanding, fading rings in 2 x 2 hashed world-xz cells; returns the height gradient. */
const RIPPLE_FRAGMENT_DECL = [
  'uniform float uRippleStrength;',
  'uniform float uRippleTime;',
  'varying vec3 vRipplePos;',
  'vec2 rippleHash2( vec2 p ) {',
  '  p = vec2( dot( p, vec2( 127.1, 311.7 ) ), dot( p, vec2( 269.5, 183.3 ) ) );',
  '  return fract( sin( p ) * 43758.5453 );',
  '}',
  'vec2 rippleGradient( vec2 p ) {',
  `  const float CELL = ${RAIN_RING_CELL.toFixed(3)};`,
  `  const float MAXR = ${RAIN_RING_MAX_R.toFixed(3)};`,
  '  const float W = 0.025;',
  '  vec2 q = p / CELL;',
  '  vec2 base = floor( q - 0.5 );',
  '  vec2 g = vec2( 0.0 );',
  '  for ( int j = 0; j < 2; j ++ ) {',
  '    for ( int i = 0; i < 2; i ++ ) {',
  '      vec2 cell = base + vec2( float( i ), float( j ) );',
  '      vec2 h = rippleHash2( cell );',
  '      float cyc = uRippleTime * ( 0.8 + 0.6 * h.x ) + h.y;',
  '      float age = fract( cyc );',
  '      vec2 jit = rippleHash2( cell + floor( cyc ) * 17.0 ) - 0.5;',
  '      vec2 c = ( cell + 0.5 + jit * ( 0.2 / CELL ) ) * CELL;',
  '      vec2 dv = p - c;',
  '      float d = length( dv );',
  '      float x = ( d - age * MAXR ) / W;',
  '      float slope = x * exp( - x * x ) * ( 1.0 - age ) * ( 1.0 - age );',
  '      g += slope * dv / max( d, 1e-4 );',
  '    }',
  '  }',
  '  return g;',
  '}',
].join('\n');

/** Perturbs the view-space normal; exactly a no-op while the strength is 0. */
const RIPPLE_FRAGMENT_BODY = [
  '#include <normal_fragment_maps>',
  'if ( uRippleStrength > 0.0 ) {',
  '  vec2 rg = rippleGradient( vRipplePos.xz ) * ( 0.35 * uRippleStrength );',
  '  normal = normalize( normal - ( viewMatrix * vec4( rg.x, 0.0, rg.y, 0.0 ) ).xyz );',
  '}',
].join('\n');

const FRESNEL_FRAGMENT = [
  '{',
  '  vec3 rimV = normalize( vViewPosition );',
  '  float rimF = pow( 1.0 - clamp( abs( dot( normalize( normal ), rimV ) ), 0.0, 1.0 ), 3.0 );',
  '  outgoingLight = mix( outgoingLight, uRimColor, rimF * 0.6 );',
  '  diffuseColor.a = mix( diffuseColor.a, 1.0, rimF * 0.5 );',
  '}',
  '#include <opaque_fragment>',
].join('\n');

/**
 * Injects the rain-ring normal term (both qualities) and, on Low, the Fresnel rim tint that blends
 * toward the sky color at grazing angles and raises opacity there. The GLSL is always compiled in;
 * only uniforms change with the weather.
 */
function injectWaterShader(mat: MeshStandardMaterial, u: WaterUniforms, fresnel: boolean): void {
  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uRippleStrength = u.uRippleStrength;
    shader.uniforms.uRippleTime = u.uRippleTime;
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>\n${RIPPLE_VERTEX_DECL}`)
      .replace('#include <project_vertex>', `#include <project_vertex>\n${RIPPLE_VERTEX_BODY}`);
    let frag = shader.fragmentShader
      .replace('#include <common>', `#include <common>\n${RIPPLE_FRAGMENT_DECL}`)
      .replace('#include <normal_fragment_maps>', RIPPLE_FRAGMENT_BODY);
    if (fresnel) {
      shader.uniforms.uRimColor = u.uRimColor;
      frag = frag
        .replace('#include <common>', '#include <common>\nuniform vec3 uRimColor;')
        .replace('#include <opaque_fragment>', FRESNEL_FRAGMENT);
    }
    shader.fragmentShader = frag;
  };
  const key = WATER_CACHE_KEY[fresnel ? 'low' : 'high'];
  mat.customProgramCacheKey = () => key;
}

function makeMaterial(q: ResolvedQuality, u: WaterUniforms): Material {
  if (q === 'high') {
    const phys = new MeshPhysicalMaterial({
      color: 0x9fd0cf,
      transmission: 0.9,
      ior: 1.33,
      // Slightly rough with reduced specular so grazing views near the sun do not blow out to white.
      roughness: 0.14,
      specularIntensity: 0.55,
      thickness: 0.8,
      transparent: false,
      attenuationColor: 0x4f8f8a,
      attenuationDistance: 2.5,
    });
    injectWaterShader(phys, u, false);
    return phys;
  }
  const mat = new MeshStandardMaterial({
    color: 0x5f9ea0,
    roughness: 0.12,
    metalness: 0.0,
    transparent: true,
    opacity: 0.72,
  });
  injectWaterShader(mat, u, true);
  return mat;
}

/**
 * Reflection strength of the sky environment on the water. The material binds scene.environment
 * itself so this per-material value applies (with an unbound envMap three uses the scene-wide
 * environmentIntensity instead); otherwise the white horizon mirrors as a blown-out patch.
 */
export const WATER_ENV_INTENSITY = 0.22;

/**
 * Binds `scene.environment` as the water `envMap` (the same texture object after every in-place
 * re-bake) with the given intensity. Rebinding only happens if the scene texture object changed.
 */
function bindEnvironment(mat: Material, scene: Scene, envIntensity: number): void {
  const m = mat as MeshStandardMaterial;
  if (scene.environment) {
    if (m.envMap !== scene.environment) m.envMap = scene.environment;
    m.envMapIntensity = envIntensity;
  }
}

/**
 * Transmission render-target scale per quality. High renders the transmission pass at 0.67 of the
 * viewport (fill-rate saving only; submitted geometry and renderer.info.triangles are unchanged).
 * Low has no transmission pass, so it restores the three.js default of 1.0.
 */
export const TRANSMISSION_SCALE: Readonly<Record<ResolvedQuality, number>> = { high: 0.67, low: 1.0 };

/** The only renderer field the water touches; a structural type so tests can pass a plain object. */
export type TransmissionScaleTarget = Pick<WebGLRenderer, 'transmissionResolutionScale'>;

export function buildCreekWater(
  scene: Scene,
  q: ResolvedQuality,
  renderer?: TransmissionScaleTarget,
): WaterHandle {
  if (renderer) renderer.transmissionResolutionScale = TRANSMISSION_SCALE[q];
  const geo = buildRibbonGeometry();
  const posAttr = geo.getAttribute('position') as BufferAttribute;
  const pos = posAttr.array as Float32Array;
  const base = Float32Array.from(pos);
  const vertexCount = posAttr.count;

  const uniforms: WaterUniforms = {
    uRippleStrength: { value: 0 },
    uRippleTime: { value: 0 },
    uRimColor: { value: new Color(RIM_SKY_COLOR) },
  };
  let envIntensity = WATER_ENV_INTENSITY;

  let quality = q;
  let material = makeMaterial(q, uniforms);
  bindEnvironment(material, scene, envIntensity);
  const mesh = new Mesh(geo, material);
  mesh.name = 'creekWater';
  mesh.renderOrder = 1;
  mesh.receiveShadow = true;
  mesh.castShadow = false;
  scene.add(mesh);

  let calls = 0;
  let disposed = false;

  function update(tSec: number): void {
    if (disposed) return;
    for (let i = 0; i < vertexCount; i++) {
      const x = base[3 * i]!;
      const z = base[3 * i + 2]!;
      let dy =
        0.02 * Math.sin(1.9 * x + 1.1 * tSec) +
        0.014 * Math.sin(2.7 * z - 1.6 * tSec + 1.3) +
        0.008 * Math.sin(4.3 * (x + z) + 2.2 * tSec);
      if (!(dy <= RIPPLE_CLAMP)) dy = dy > 0 ? RIPPLE_CLAMP : 0; // also catches NaN
      if (dy < -RIPPLE_CLAMP) dy = -RIPPLE_CLAMP;
      pos[3 * i + 1] = WATER_Y + dy;
    }
    posAttr.needsUpdate = true;
    if (calls % NORMALS_EVERY === 0) geo.computeVertexNormals();
    calls++;
    if (Number.isFinite(tSec)) uniforms.uRippleTime.value = tSec;
  }

  function setLook(rippleStrength: number, rimColor: ArrayLike<number>, intensity: number): void {
    if (disposed) return;
    uniforms.uRippleStrength.value = Number.isFinite(rippleStrength)
      ? Math.min(1, Math.max(0, rippleStrength))
      : 0;
    const r = rimColor[0]!;
    const g = rimColor[1]!;
    const b = rimColor[2]!;
    if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) {
      uniforms.uRimColor.value.setRGB(
        Math.min(1, Math.max(0, r)),
        Math.min(1, Math.max(0, g)),
        Math.min(1, Math.max(0, b)),
      );
    }
    if (Number.isFinite(intensity)) envIntensity = Math.max(0, intensity);
    bindEnvironment(material, scene, envIntensity);
  }

  function setQuality(next: ResolvedQuality): void {
    if (disposed || next === quality) return;
    const old = material;
    material = makeMaterial(next, uniforms);
    bindEnvironment(material, scene, envIntensity);
    mesh.material = material;
    old.dispose();
    quality = next;
    if (renderer) renderer.transmissionResolutionScale = TRANSMISSION_SCALE[next];
  }

  const dispose = once(() => {
    disposed = true;
    if (renderer) renderer.transmissionResolutionScale = 1.0;
    scene.remove(mesh);
    geo.dispose();
    material.dispose();
  });

  return { mesh, uniforms, update, setQuality, setLook, dispose };
}
