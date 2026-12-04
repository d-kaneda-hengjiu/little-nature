import {
  AdditiveBlending,
  BufferAttribute,
  BufferGeometry,
  CubeCamera,
  DirectionalLight,
  FogExp2,
  HalfFloatType,
  HemisphereLight,
  LinearFilter,
  LinearSRGBColorSpace,
  PMREMGenerator,
  Points,
  Scene,
  ShaderMaterial,
  Vector3,
  WebGLCubeRenderTarget,
  type Camera,
  type WebGLRenderer,
} from 'three';
import { Sky } from 'three/addons/objects/Sky.js';
import {
  createLook,
  makeStars,
  needsRebake,
  type EnvironmentLook,
  type SkyParams,
} from '../math/environmentLook';
import { envCompensation, skyBrightness, SUN_DISC_CAPTURE_ENERGY } from '../math/skyRadiance';
import { once, type ResolvedQuality, type SkyLighting } from './types';

const SKY_SCALE = 4500;
const SUN_DISTANCE = 90;
const SHADOW_EXTENT = 70;

/** Cube face size of the sky capture and of the PMREM (the old `fromScene` default). */
const ENV_CUBE_SIZE = 256;
/** Near and far of the sky capture, equal to the `fromScene` defaults used before spec 06. */
const ENV_NEAR = 0.1;
const ENV_FAR = 100;

export const STAR_COUNT_HIGH = 1600;
export const STAR_COUNT_LOW = 800;
export const STAR_RADIUS = 500;
const STAR_SEED = 0x5f3a91;
/** Base point size in CSS pixels; scaled by the brightness and the pixel ratio. */
const STAR_SIZE_PX = 1.6;

function shadowSizeFor(q: ResolvedQuality): number {
  return q === 'high' ? 2048 : 1024;
}

function starCountFor(q: ResolvedQuality): number {
  return q === 'high' ? STAR_COUNT_HIGH : STAR_COUNT_LOW;
}

export const ENVIRONMENT_INTENSITY = 0.35;

const STAR_VERTEX = /* glsl */ `
attribute float aBright;
uniform float uSize;
varying float vBright;
void main() {
  vBright = aBright;
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  gl_Position = projectionMatrix * mv;
  // Pin to the far end of the depth range so the field never clips against the camera far plane.
  gl_Position.z = gl_Position.w * 0.999999;
  gl_PointSize = uSize * (0.6 + 0.8 * aBright);
}
`;

const STAR_FRAGMENT = /* glsl */ `
uniform float uVisibility;
varying float vBright;
void main() {
  vec2 d = gl_PointCoord - 0.5;
  float r2 = dot(d, d);
  if (r2 > 0.25) discard;
  float a = (1.0 - r2 * 4.0) * vBright * uVisibility;
  gl_FragColor = vec4(vec3(0.86, 0.9, 1.0) * a, a);
}
`;

const SKY_OUTPUT = 'gl_FragColor = vec4( texColor, 1.0 );';
const SKY_DISC = 'float sundisc = clamp( ( cosTheta - sunAngularDiameterCos ) * 50000.0, 0.0, 1.0 ) * showSunDisc;';
/** cos of the soft capture disc radius (4°). */
const SOFT_DISC_COS = Math.cos((4 * Math.PI) / 180);
/**
 * Energy match: the hard disc covers 2π (1 - cos 0.53° - 1e-5) sr (half of its 2e-5 ramp), the
 * soft profile ((c - cS) / (1 - cS))² integrates to 2π (1 - cS) / 3. SUN_DISC_CAPTURE_ENERGY
 * matches what the 256² capture of the hard disc kept at the default sun, so the default look
 * stays put (boot luma within 0.1 of the pre-spec-06 capture).
 */
const SOFT_DISC_SCALE = (SUN_DISC_CAPTURE_ENERGY * (1 - 0.999956676946448 - 1e-5)) / ((1 - SOFT_DISC_COS) / 3);

/**
 * Adds `skyGain` and `skyFloor` to the three r187 Sky fragment shader. The floor is 1.8 times
 * brighter at and below the horizon than at the zenith (a faint horizon glow).
 */
export function patchSkyFragment(src: string): string {
  if (!src.includes(SKY_OUTPUT)) throw new Error('Sky shader layout changed: output line not found');
  if (!src.includes(SKY_DISC)) throw new Error('Sky shader layout changed: sun disc line not found');
  return (
    'uniform float skyGain;\nuniform vec3 skyFloor;\nuniform float discSoft;\n' +
    src
      .replace(
        SKY_DISC,
        // Environment capture only (discSoft = 1): the 0.53° disc is 2 to 3 cube texels wide, so
        // its captured energy flickers from bake to bake. A 4° cap with the same energy is
        // sampled cleanly and lights the scene the same way.
        'float sundisc = mix( clamp( ( cosTheta - sunAngularDiameterCos ) * 50000.0, 0.0, 1.0 ), ' +
          `${SOFT_DISC_SCALE.toExponential(8)} * pow( clamp( ( cosTheta - ${SOFT_DISC_COS.toFixed(12)} ) / ${(1 - SOFT_DISC_COS).toExponential(8)}, 0.0, 1.0 ), 2.0 ), ` +
          'discSoft ) * showSunDisc;',
      )
      .replace(
        SKY_OUTPUT,
        'gl_FragColor = vec4( texColor * skyGain + skyFloor * ( 1.8 - 0.8 * clamp( direction.y, 0.0, 1.0 ) ), 1.0 );',
      )
  );
}

/** GGX samples per texel of three r187's PMREM prefilter (`GGX_SAMPLES`). */
const PMREM_GGX_SAMPLES = 256;
/**
 * GGX samples per texel for re-bakes. The sharp prefilter levels dominate the bake (about
 * 4.8 ms per bake with 256 samples, measured in headless Chromium on Apple M5); the rough levels
 * use a separate integration pass and are unchanged.
 */
export const REBAKE_GGX_SAMPLES = 64;

/**
 * Lowers the GGX sample count of an r187 PMREMGenerator after its first bake (the material
 * exists from then on) and raises the source-mip bias by 0.5 log2(256 / samples), the term three
 * derives from its sample count, so fewer samples read a matching blurrier source mip instead of
 * aliasing. Relies on two private fields of the pinned three 0.187.0; if either is missing the
 * generator is left as it is (full quality, slower bakes). Returns true when patched.
 */
export function reduceRebakeSamples(pmrem: PMREMGenerator, samples = REBAKE_GGX_SAMPLES): boolean {
  const mat = (pmrem as unknown as { _ggxMaterial?: ShaderMaterial | null })._ggxMaterial;
  const define = `#define GGX_SAMPLES ${PMREM_GGX_SAMPLES}u`;
  if (!mat || typeof mat.fragmentShader !== 'string' || !mat.fragmentShader.includes(define)) return false;
  const bias = mat.uniforms['lodBias'];
  if (!bias || !(samples >= 1) || samples >= PMREM_GGX_SAMPLES) return false;
  mat.fragmentShader = mat.fragmentShader.replace(define, `#define GGX_SAMPLES ${Math.round(samples)}u`);
  mat.needsUpdate = true;
  // three writes lodBias before every GGX level (0 for the mirror level, which skips sampling).
  const extra = 0.5 * Math.log2(PMREM_GGX_SAMPLES / samples);
  let raw = bias.value as number;
  Object.defineProperty(bias, 'value', {
    configurable: true,
    enumerable: true,
    get: () => raw,
    set: (v: number) => {
      raw = v > 0 ? v + extra : v;
    },
  });
  return true;
}

function copySky(out: SkyParams, src: SkyParams): void {
  out.turbidity = src.turbidity;
  out.rayleigh = src.rayleigh;
  out.mieCoefficient = src.mieCoefficient;
  out.mieDirectionalG = src.mieDirectionalG;
  out.cloudCoverage = src.cloudCoverage;
  out.cloudDensity = src.cloudDensity;
  out.sunDir[0] = src.sunDir[0];
  out.sunDir[1] = src.sunDir[1];
  out.sunDir[2] = src.sunDir[2];
}

/**
 * Sky dome, key light (sun or moon), hemisphere fill, fog, the in-place PMREM environment and
 * the night star field. The build state equals the default Environment_Look, which reproduces the
 * pre-spec-06 constants (sun 2.4 `0xffd9a8` at 16° / 215°, hemi 0.9, fog 0.0065, environment 0.35).
 *
 * PMREM in place (three r187): `PMREMGenerator.fromCubemap(cubemap, renderTarget)` renders into
 * the given target and returns it, so `pmremTarget.texture` (bound as `scene.environment` and as
 * the water `envMap`) is the same object after every bake. The size stays 256 because the source
 * cube is always 256, so the target is never reallocated.
 */
export function buildSkyLighting(
  scene: Scene,
  renderer: WebGLRenderer,
  q: ResolvedQuality,
): SkyLighting {
  const look = createLook();

  // Sky dome
  const sky = new Sky();
  sky.scale.setScalar(SKY_SCALE);
  const u = sky.material.uniforms;
  const uTurbidity = u['turbidity']!;
  const uRayleigh = u['rayleigh']!;
  const uMie = u['mieCoefficient']!;
  const uMieG = u['mieDirectionalG']!;
  const uSunPos = u['sunPosition']!.value as Vector3;
  const uCoverage = u['cloudCoverage']!;
  const uDensity = u['cloudDensity']!;
  const uTime = u['time']!;
  // Sky gain (overcast dimming) and the night/twilight glow, applied before tone mapping. Patched
  // into the stock shader before its first compile; gain 1 and floor 0 leave the output unchanged.
  u['skyGain'] = { value: 1 };
  u['skyFloor'] = { value: new Vector3(0, 0, 0) };
  u['discSoft'] = { value: 0 };
  const uDiscSoft = u['discSoft'];
  const uSkyGain = u['skyGain'];
  const uSkyFloor = u['skyFloor'].value as Vector3;
  sky.material.fragmentShader = patchSkyFragment(sky.material.fragmentShader);
  scene.add(sky);

  function writeSky(p: SkyParams): void {
    uTurbidity.value = p.turbidity;
    uRayleigh.value = p.rayleigh;
    uMie.value = p.mieCoefficient;
    uMieG.value = p.mieDirectionalG;
    uCoverage.value = p.cloudCoverage;
    uDensity.value = p.cloudDensity;
    uSunPos.set(p.sunDir[0], p.sunDir[1], p.sunDir[2]);
  }
  writeSky(look.sky);

  // Environment: a sky-only scene captured by a reused CubeCamera and prefiltered in place.
  // Mesh.clone() shares geometry and material with `sky`, so the clone follows every uniform
  // write and owns no GPU resources of its own; they are freed once via `sky` below.
  const pmrem = new PMREMGenerator(renderer);
  const envScene = new Scene();
  const envSky = sky.clone();
  envScene.add(envSky);
  const cubeTarget = new WebGLCubeRenderTarget(ENV_CUBE_SIZE, {
    type: HalfFloatType,
    colorSpace: LinearSRGBColorSpace,
    generateMipmaps: false,
    minFilter: LinearFilter,
    magFilter: LinearFilter,
    depthBuffer: false,
  });
  const cubeCamera = new CubeCamera(ENV_NEAR, ENV_FAR, cubeTarget);
  envScene.add(cubeCamera);

  function capture(): void {
    const autoClear = renderer.autoClear;
    const autoClearColor = renderer.autoClearColor;
    const autoClearDepth = renderer.autoClearDepth;
    const autoClearStencil = renderer.autoClearStencil;
    renderer.autoClear = true;
    renderer.autoClearColor = true;
    renderer.autoClearDepth = true;
    renderer.autoClearStencil = true;
    uDiscSoft.value = 1;
    try {
      cubeCamera.update(renderer, envScene);
    } finally {
      uDiscSoft.value = 0;
      renderer.autoClear = autoClear;
      renderer.autoClearColor = autoClearColor;
      renderer.autoClearDepth = autoClearDepth;
      renderer.autoClearStencil = autoClearStencil;
    }
  }

  capture();
  const pmremTarget = pmrem.fromCubemap(cubeTarget.texture);
  // Re-bakes use a cheaper GGX pass so a bake stays within its 4 ms budget. The boot map is baked
  // once more with it, so the patched shader compiles during boot (not as a hitch on the first
  // re-bake) and every map, including the default one, comes from the same prefilter.
  if (reduceRebakeSamples(pmrem)) pmrem.fromCubemap(cubeTarget.texture, pmremTarget);
  const envTexture = pmremTarget.texture;
  scene.environment = envTexture;
  // 0.35 (spec 01 said 0.6): the white horizon of the baked sky washed the meadow to pastel gray-green.
  scene.environmentIntensity = ENVIRONMENT_INTENSITY;
  const bakedSky: SkyParams = { ...look.sky, sunDir: [0, 0, 0] };
  copySky(bakedSky, look.sky);
  let bakedBrightness = skyBrightness(look.sky, look.skyGain, look.skyFloor);
  /** proxy(now) / proxy(baked): keeps the environment term continuous between stepwise bakes. */
  let envComp = 1;
  let bakes = 1;
  let lastBakeSec = Number.NaN; // NaN: no bake on the frame clock yet, so the interval has passed
  let bakeBroken = false;

  /** Re-bakes into the same PMREM target. Returns false (and disables re-baking) on failure. */
  function bake(l: EnvironmentLook): boolean {
    if (bakeBroken) return false;
    const p = l.sky;
    try {
      writeSky(p);
      uSkyGain.value = l.skyGain;
      uSkyFloor.set(l.skyFloor[0], l.skyFloor[1], l.skyFloor[2]);
      capture();
      pmrem.fromCubemap(cubeTarget.texture, pmremTarget);
    } catch (err) {
      bakeBroken = true;
      console.warn('[skyLighting] environment re-bake failed; keeping the previous map', err);
      return false;
    }
    copySky(bakedSky, p);
    bakedBrightness = skyBrightness(p, l.skyGain, l.skyFloor);
    bakes++;
    return true;
  }

  // Key light: the sun by day, the moon (fixed direction) while the sun is at or below -5°.
  const sun = new DirectionalLight(0xffffff, 0);
  sun.target.position.set(0, 0, 0);
  sun.castShadow = true; // stays on for the moon (one shadow map either way)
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
  const hemi = new HemisphereLight(0xffffff, 0xffffff, 0);
  const fog = new FogExp2(0xffffff, 0);
  scene.fog = fog;

  scene.add(sun, sun.target, hemi);

  // Stars: camera-anchored, no texture, hidden while the star visibility is 0.
  const starData = makeStars(STAR_SEED, STAR_COUNT_HIGH);
  const starPos = new Float32Array(STAR_COUNT_HIGH * 3);
  const starBright = new Float32Array(STAR_COUNT_HIGH);
  for (let i = 0; i < STAR_COUNT_HIGH; i++) {
    starPos[i * 3] = starData[i * 4]! * STAR_RADIUS;
    starPos[i * 3 + 1] = starData[i * 4 + 1]! * STAR_RADIUS;
    starPos[i * 3 + 2] = starData[i * 4 + 2]! * STAR_RADIUS;
    starBright[i] = starData[i * 4 + 3]!;
  }
  const starGeometry = new BufferGeometry();
  starGeometry.setAttribute('position', new BufferAttribute(starPos, 3));
  starGeometry.setAttribute('aBright', new BufferAttribute(starBright, 1));
  const starMaterial = new ShaderMaterial({
    name: 'Stars',
    uniforms: {
      uSize: { value: STAR_SIZE_PX * renderer.getPixelRatio() },
      uVisibility: { value: 0 },
    },
    vertexShader: STAR_VERTEX,
    fragmentShader: STAR_FRAGMENT,
    transparent: true,
    depthWrite: false,
    blending: AdditiveBlending,
    fog: false,
  });
  const stars = new Points(starGeometry, starMaterial);
  stars.name = 'stars';
  stars.frustumCulled = false;
  stars.renderOrder = -1;
  stars.visible = false;
  scene.add(stars);
  const uStarSize = starMaterial.uniforms['uSize']!;
  const uStarVis = starMaterial.uniforms['uVisibility']!;

  function apply(l: EnvironmentLook, camera: Camera | null, dt = 0): void {
    writeSky(l.sky);
    uSkyGain.value = l.skyGain;
    uSkyFloor.set(l.skyFloor[0], l.skyFloor[1], l.skyFloor[2]);
    if (Number.isFinite(dt) && dt > 0) uTime.value = (uTime.value as number) + dt * l.cloudTimeRate;

    sun.position.set(l.keyDir[0], l.keyDir[1], l.keyDir[2]).multiplyScalar(SUN_DISTANCE);
    sun.color.setRGB(l.keyColor[0], l.keyColor[1], l.keyColor[2]);
    sun.intensity = l.keyIntensity;
    sun.shadow.intensity = l.shadowIntensity;

    hemi.intensity = l.hemiIntensity;
    hemi.color.setRGB(l.hemiSky[0], l.hemiSky[1], l.hemiSky[2]);
    hemi.groundColor.setRGB(l.hemiGround[0], l.hemiGround[1], l.hemiGround[2]);

    fog.color.setRGB(l.fogColor[0], l.fogColor[1], l.fogColor[2]);
    fog.density = l.fogDensity;
    envComp = bakeBroken ? 1 : envCompensation(bakedBrightness, skyBrightness(l.sky, l.skyGain, l.skyFloor));
    scene.environmentIntensity = l.envIntensity * envComp;

    const vis = l.starVisibility;
    stars.visible = vis > 0;
    uStarVis.value = vis;
    if (stars.visible && camera) stars.position.copy(camera.position);
  }

  function rebakeIfNeeded(l: EnvironmentLook, tSec: number, settled: boolean): boolean {
    if (bakeBroken) return false;
    const since = Number.isFinite(lastBakeSec) ? tSec - lastBakeSec : Number.POSITIVE_INFINITY;
    if (!needsRebake(bakedSky, l.sky, since, settled)) return false;
    if (!bake(l)) return false;
    lastBakeSec = tSec;
    envComp = 1;
    scene.environmentIntensity = l.envIntensity;
    return true;
  }

  function resize(next: ResolvedQuality): void {
    const n = shadowSizeFor(next);
    if (sun.shadow.mapSize.x === n && sun.shadow.mapSize.y === n) return;
    sun.shadow.map?.dispose();
    sun.shadow.map = null;
    sun.shadow.mapSize.set(n, n);
  }

  function setQuality(next: ResolvedQuality): void {
    resize(next);
    starGeometry.setDrawRange(0, starCountFor(next));
    uStarSize.value = STAR_SIZE_PX * renderer.getPixelRatio();
  }

  // Build state: the default look (today's constants) at the requested quality.
  apply(look, null);
  starGeometry.setDrawRange(0, starCountFor(q));

  const dispose = once(() => {
    scene.remove(sky, sun, sun.target, hemi, stars);
    if (scene.environment === envTexture) scene.environment = null;
    if (scene.fog === fog) scene.fog = null;
    envScene.remove(envSky, cubeCamera);
    // Shared by sky and envSky: dispose exactly once.
    sky.geometry.dispose();
    sky.material.dispose();
    cubeTarget.dispose();
    pmremTarget.dispose();
    pmrem.dispose();
    starGeometry.dispose();
    starMaterial.dispose();
    sun.dispose(); // also disposes sun.shadow (map + mapPass)
    hemi.dispose();
  });

  return {
    sun,
    hemi,
    stars,
    get environment() {
      return envTexture;
    },
    get bakes() {
      return bakes;
    },
    get envCompensation() {
      return envComp;
    },
    apply,
    rebakeIfNeeded,
    resize,
    setQuality,
    dispose,
  };
}
