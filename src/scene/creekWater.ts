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

/** Blend toward the sky color at grazing angles and raise opacity there. */
function injectFresnelTint(mat: MeshStandardMaterial): void {
  const rimColor = new Color(RIM_SKY_COLOR);
  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uRimColor = { value: rimColor };
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\nuniform vec3 uRimColor;')
      .replace(
        '#include <opaque_fragment>',
        [
          '{',
          '  vec3 rimV = normalize( vViewPosition );',
          '  float rimF = pow( 1.0 - clamp( abs( dot( normalize( normal ), rimV ) ), 0.0, 1.0 ), 3.0 );',
          '  outgoingLight = mix( outgoingLight, uRimColor, rimF * 0.6 );',
          '  diffuseColor.a = mix( diffuseColor.a, 1.0, rimF * 0.5 );',
          '}',
          '#include <opaque_fragment>',
        ].join('\n'),
      );
  };
  mat.customProgramCacheKey = () => 'creek-water-fresnel';
}

function makeMaterial(q: ResolvedQuality): Material {
  if (q === 'high') {
    return new MeshPhysicalMaterial({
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
  }
  const mat = new MeshStandardMaterial({
    color: 0x5f9ea0,
    roughness: 0.12,
    metalness: 0.0,
    transparent: true,
    opacity: 0.72,
  });
  injectFresnelTint(mat);
  return mat;
}

/**
 * Reflection strength of the sky environment on the water. The material binds scene.environment
 * itself so this per-material value applies (with an unbound envMap three uses the scene-wide
 * environmentIntensity instead); otherwise the white horizon mirrors as a blown-out patch.
 */
export const WATER_ENV_INTENSITY = 0.22;

function bindEnvironment(mat: Material, scene: Scene): void {
  const m = mat as MeshStandardMaterial;
  if (scene.environment) {
    m.envMap = scene.environment;
    m.envMapIntensity = WATER_ENV_INTENSITY;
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

  let quality = q;
  let material = makeMaterial(q);
  bindEnvironment(material, scene);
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
  }

  function setQuality(next: ResolvedQuality): void {
    if (disposed || next === quality) return;
    const old = material;
    material = makeMaterial(next);
    bindEnvironment(material, scene);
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

  return { mesh, update, setQuality, dispose };
}
