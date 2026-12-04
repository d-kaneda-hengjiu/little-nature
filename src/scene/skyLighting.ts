import {
  DirectionalLight,
  FogExp2,
  HemisphereLight,
  MathUtils,
  PMREMGenerator,
  Scene,
  Vector3,
  type WebGLRenderer,
} from 'three';
import { Sky } from 'three/addons/objects/Sky.js';
import { once, type ResolvedQuality, type SkyLighting } from './types';

const SUN_ELEV_DEG = 16;
const SUN_AZ_DEG = 215;
const SKY_SCALE = 4500;
const SUN_DISTANCE = 90;
const SHADOW_EXTENT = 70;

function shadowSizeFor(q: ResolvedQuality): number {
  return q === 'high' ? 2048 : 1024;
}

export const ENVIRONMENT_INTENSITY = 0.35;

export function buildSkyLighting(
  scene: Scene,
  renderer: WebGLRenderer,
  q: ResolvedQuality,
): SkyLighting {
  // Sky dome
  const sky = new Sky();
  sky.scale.setScalar(SKY_SCALE);
  const sunDir = new Vector3().setFromSphericalCoords(
    1,
    MathUtils.degToRad(90 - SUN_ELEV_DEG),
    MathUtils.degToRad(SUN_AZ_DEG),
  );
  const u = sky.material.uniforms;
  u['turbidity']!.value = 4;
  u['rayleigh']!.value = 2.2;
  u['mieCoefficient']!.value = 0.006;
  u['mieDirectionalG']!.value = 0.82;
  (u['sunPosition']!.value as Vector3).copy(sunDir);
  scene.add(sky);

  // Environment: bake a scene containing only a sky clone.
  // Mesh.clone() shares geometry and material with `sky`, so the clone owns
  // no GPU resources of its own; they are freed once via `sky` below.
  const pmrem = new PMREMGenerator(renderer);
  const envScene = new Scene();
  const envSky = sky.clone();
  envScene.add(envSky);
  const envRT = pmrem.fromScene(envScene);
  envScene.remove(envSky);
  scene.environment = envRT.texture;
  // 0.35 (spec 01 said 0.6): the white horizon of the baked sky washed the meadow to pastel gray-green.
  scene.environmentIntensity = ENVIRONMENT_INTENSITY;

  // Sun
  const sun = new DirectionalLight(0xffd9a8, 2.4);
  sun.position.copy(sunDir).multiplyScalar(SUN_DISTANCE);
  sun.target.position.set(0, 0, 0);
  sun.castShadow = true;
  const size = shadowSizeFor(q);
  sun.shadow.mapSize.set(size, size);
  const cam = sun.shadow.camera;
  cam.left = -SHADOW_EXTENT;
  cam.right = SHADOW_EXTENT;
  cam.top = SHADOW_EXTENT;
  cam.bottom = -SHADOW_EXTENT;
  cam.near = 1;
  cam.far = 260;
  cam.updateProjectionMatrix();
  sun.shadow.bias = -0.0004;
  sun.shadow.normalBias = 0.04;

  // Hemisphere fill and fog
  const hemi = new HemisphereLight(0xa9c8f0, 0x5c7a3c, 0.9);
  const fog = new FogExp2(0xb9c9a8, 0.0065);
  scene.fog = fog;

  scene.add(sun, sun.target, hemi);

  function resize(next: ResolvedQuality): void {
    const n = shadowSizeFor(next);
    if (sun.shadow.mapSize.x === n && sun.shadow.mapSize.y === n) return;
    sun.shadow.map?.dispose();
    sun.shadow.map = null;
    sun.shadow.mapSize.set(n, n);
  }

  const dispose = once(() => {
    scene.remove(sky, sun, sun.target, hemi);
    if (scene.environment === envRT.texture) scene.environment = null;
    if (scene.fog === fog) scene.fog = null;
    // Shared by sky and envSky: dispose exactly once.
    sky.geometry.dispose();
    sky.material.dispose();
    envRT.dispose();
    pmrem.dispose();
    sun.dispose(); // also disposes sun.shadow (map + mapPass)
    hemi.dispose();
  });

  return { sun, hemi, resize, dispose };
}
