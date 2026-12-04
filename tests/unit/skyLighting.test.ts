/**
 * Unit tests for `buildSkyLighting` (spec 06, task 9.2).
 *
 * Node has no WebGL, so the GPU-touching calls are stubbed on the real three classes:
 * `CubeCamera.prototype.update` becomes a no-op that records its instance, and
 * `PMREMGenerator.prototype.fromCubemap` returns (or reuses) a plain `WebGLRenderTarget`, which
 * constructs without a GL context. Everything else (Sky, lights, fog, Points, ShaderMaterial,
 * render targets) is the real three r187 code. What these tests cannot cover is the actual GPU
 * capture and prefilter output; `scripts/verify-webgl.mjs` covers that in a real browser.
 *
 * Validates: Requirements 6.5, 7.1, 7.6, 7.7
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CubeCamera,
  PMREMGenerator,
  PerspectiveCamera,
  Scene,
  ShaderMaterial,
  WebGLCubeRenderTarget,
  WebGLRenderTarget,
  type CubeTexture,
  type Texture,
  type WebGLRenderer,
} from 'three';
import {
  buildSkyLighting,
  ENVIRONMENT_INTENSITY,
  patchSkyFragment,
  reduceRebakeSamples,
  STAR_COUNT_HIGH,
  STAR_COUNT_LOW,
} from '../../src/scene/skyLighting';
import {
  createLook,
  deriveLook,
  MOON_COLOR,
  srgbHexToLinear,
  type EnvironmentLook,
} from '../../src/math/environmentLook';
import { createEnvironmentModel } from '../../src/math/environment';

function fakeRenderer(pixelRatio = 1): WebGLRenderer {
  return {
    autoClear: true,
    autoClearColor: true,
    autoClearDepth: true,
    autoClearStencil: true,
    getPixelRatio: () => pixelRatio,
  } as unknown as WebGLRenderer;
}

function lookAt(hours: number, weather: 'clear' | 'overcast' = 'clear'): EnvironmentLook {
  return deriveLook(createEnvironmentModel({ hours, weather }).state, createLook());
}

/**
 * The stubbed PMREM output: a plain WebGLRenderTarget (constructs without GL), typed as the
 * WebGLCubeRenderTarget that `fromCubemap` declares. The code under test only reads `.texture`.
 */
function plainTarget(w: number, h: number): WebGLCubeRenderTarget {
  return new WebGLRenderTarget(w, h) as unknown as WebGLCubeRenderTarget;
}
let cubeCameras: CubeCamera[];
let fromCubemap: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  cubeCameras = [];
  vi.spyOn(CubeCamera.prototype, 'update').mockImplementation(function (this: CubeCamera) {
    cubeCameras.push(this);
  });
  fromCubemap = vi
    .spyOn(PMREMGenerator.prototype, 'fromCubemap')
    .mockImplementation((_cube: CubeTexture, target?: WebGLCubeRenderTarget | null) => target ?? plainTarget(768, 1024));
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('buildSkyLighting: build and initial bake', () => {
  it('bakes once at build, binds the PMREM texture as scene.environment, uses a 256 cube', () => {
    const scene = new Scene();
    const sky = buildSkyLighting(scene, fakeRenderer(), 'high');
    expect(sky.bakes).toBe(1);
    expect(fromCubemap).toHaveBeenCalledTimes(1);
    const cube = fromCubemap.mock.calls[0]![0] as Texture;
    expect(cube.image).toBeDefined();
    expect(cubeCameras.length).toBe(1);
    expect(cubeCameras[0]!.renderTarget).toBeInstanceOf(WebGLCubeRenderTarget);
    expect(cubeCameras[0]!.renderTarget.width).toBe(256);
    expect(scene.environment).toBe(sky.environment);
    expect(scene.environmentIntensity).toBeCloseTo(ENVIRONMENT_INTENSITY, 10);
    sky.dispose();
  });

  it('restores the renderer autoClear flags after the capture', () => {
    const r = fakeRenderer();
    r.autoClear = false;
    r.autoClearDepth = false;
    const sky = buildSkyLighting(new Scene(), r, 'low');
    expect(r.autoClear).toBe(false);
    expect(r.autoClearDepth).toBe(false);
    expect(r.autoClearColor).toBe(true);
    sky.dispose();
  });
});

describe('buildSkyLighting: key light sun/moon switch (Req 6.1, 6.3)', () => {
  it('uses the warm sun at 17 h and the moon at 23 h, shadows on for both', () => {
    const sky = buildSkyLighting(new Scene(), fakeRenderer(), 'high');
    const day = lookAt(17);
    const night = lookAt(23);
    expect(day.keyIsMoon).toBe(false);
    expect(night.keyIsMoon).toBe(true);

    sky.apply(day, null);
    expect(sky.sun.intensity).toBeCloseTo(day.keyIntensity, 10);
    expect(sky.sun.intensity).toBeGreaterThan(1);
    expect(sky.sun.position.y).toBeGreaterThan(0);
    expect(sky.sun.position.length()).toBeCloseTo(90, 6);
    expect(sky.sun.castShadow).toBe(true);

    sky.apply(night, null);
    const moon = srgbHexToLinear(MOON_COLOR);
    expect(sky.sun.color.r).toBeCloseTo(moon[0], 5);
    expect(sky.sun.color.g).toBeCloseTo(moon[1], 5);
    expect(sky.sun.color.b).toBeCloseTo(moon[2], 5);
    expect(sky.sun.intensity).toBeLessThanOrEqual(0.35 + 1e-9);
    expect(sky.sun.intensity).toBeGreaterThan(0);
    expect(sky.sun.position.y).toBeGreaterThan(0); // the moon stays above the horizon
    expect(sky.sun.position.length()).toBeCloseTo(90, 6);
    expect(sky.sun.castShadow).toBe(true);
    sky.dispose();
  });
});

describe('buildSkyLighting: stars (Req 6.5)', () => {
  it('is one additive, fog-free, non-depth-writing Points of 1600 points, 800 drawn at Low', () => {
    const sky = buildSkyLighting(new Scene(), fakeRenderer(), 'low');
    const geo = sky.stars.geometry;
    const mat = sky.stars.material as import('three').ShaderMaterial;
    expect(sky.stars.isPoints).toBe(true);
    expect(geo.getAttribute('position').count).toBe(STAR_COUNT_HIGH);
    expect(STAR_COUNT_HIGH).toBe(1600);
    expect(STAR_COUNT_LOW).toBe(800);
    expect(geo.drawRange.count).toBe(800);
    expect(mat.fog).toBe(false);
    expect(mat.depthWrite).toBe(false);
    expect(mat.blending).toBe(2); // AdditiveBlending
    expect(Object.values(mat.uniforms).some((u) => (u.value as { isTexture?: boolean })?.isTexture)).toBe(false);

    sky.setQuality('high');
    expect(geo.drawRange.count).toBe(1600);
    sky.setQuality('low');
    expect(geo.drawRange.count).toBe(800);
    sky.dispose();
  });

  it('is hidden at star visibility 0 and shown and camera-anchored at night', () => {
    const sky = buildSkyLighting(new Scene(), fakeRenderer(), 'high');
    expect(sky.stars.visible).toBe(false); // build state is golden hour

    const day = lookAt(12);
    expect(day.starVisibility).toBe(0);
    sky.apply(day, null);
    expect(sky.stars.visible).toBe(false);

    const night = lookAt(23);
    expect(night.starVisibility).toBeGreaterThan(0);
    const cam = new PerspectiveCamera();
    cam.position.set(3, 2, -7);
    sky.apply(night, cam);
    expect(sky.stars.visible).toBe(true);
    expect(sky.stars.position.toArray()).toEqual([3, 2, -7]);

    const overcastNight = lookAt(23, 'overcast');
    expect(overcastNight.starVisibility).toBe(0);
    sky.apply(overcastNight, cam);
    expect(sky.stars.visible).toBe(false);
    sky.dispose();
  });

  it('scales the point size with the pixel ratio and sets the shadow map size per quality', () => {
    let ratio = 1;
    const r = { ...fakeRenderer(), getPixelRatio: () => ratio } as unknown as WebGLRenderer;
    const sky = buildSkyLighting(new Scene(), r, 'high');
    const uSize = (sky.stars.material as import('three').ShaderMaterial).uniforms['uSize']!;
    const base = uSize.value as number;
    expect(sky.sun.shadow.mapSize.x).toBe(2048);
    ratio = 1.75;
    sky.setQuality('low');
    expect(uSize.value as number).toBeCloseTo(base * 1.75, 10);
    expect(sky.sun.shadow.mapSize.x).toBe(1024);
    expect(sky.sun.shadow.mapSize.y).toBe(1024);
    sky.dispose();
  });
});

describe('buildSkyLighting: in-place re-bake (Req 7.1, 7.6, 7.7)', () => {
  it('re-bakes into the same PMREM target so the environment texture object never changes', () => {
    const scene = new Scene();
    const sky = buildSkyLighting(scene, fakeRenderer(), 'high');
    const env = sky.environment;
    const firstTarget = fromCubemap.mock.results[0]!.value as WebGLRenderTarget;
    expect(env).toBe(firstTarget.texture);

    expect(sky.rebakeIfNeeded(lookAt(12), 10, false)).toBe(true);
    expect(sky.bakes).toBe(2);
    expect(fromCubemap.mock.calls[1]![1]).toBe(firstTarget);
    expect(sky.environment).toBe(env);
    expect(scene.environment).toBe(env);

    // Throttle: 0.2 s later with a big sky change is still refused.
    expect(sky.rebakeIfNeeded(lookAt(23), 10.2, false)).toBe(false);
    expect(sky.bakes).toBe(2);
    expect(sky.rebakeIfNeeded(lookAt(23), 11, false)).toBe(true);
    expect(sky.bakes).toBe(3);
    expect(sky.environment).toBe(env);

    // Identical sky: no bake, even when settled.
    expect(sky.rebakeIfNeeded(lookAt(23), 20, true)).toBe(false);
    expect(sky.bakes).toBe(3);
    expect(fromCubemap).toHaveBeenCalledTimes(3);
    sky.dispose();
  });

  it('on a throwing bake keeps the previous map, warns once and stops re-baking', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const scene = new Scene();
    const sky = buildSkyLighting(scene, fakeRenderer(), 'high');
    const env = sky.environment;
    fromCubemap.mockImplementation(() => {
      throw new Error('context lost');
    });

    expect(sky.rebakeIfNeeded(lookAt(12), 5, false)).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(sky.bakes).toBe(1);
    expect(sky.environment).toBe(env);
    expect(scene.environment).toBe(env);

    // Even with a working generator again, re-baking stays off for the session.
    fromCubemap.mockImplementation((_c: CubeTexture, t?: WebGLCubeRenderTarget | null) => t ?? plainTarget(1, 1));
    const callsBefore = fromCubemap.mock.calls.length;
    expect(sky.rebakeIfNeeded(lookAt(23), 50, true)).toBe(false);
    expect(sky.rebakeIfNeeded(lookAt(6), 100, true)).toBe(false);
    expect(fromCubemap.mock.calls.length).toBe(callsBefore);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(sky.bakes).toBe(1);
    sky.dispose();
  });
});

describe('buildSkyLighting: dispose', () => {
  it('frees the cube target, PMREM target, generator, camera and star resources once', () => {
    const cubeDispose = vi.spyOn(WebGLCubeRenderTarget.prototype, 'dispose');
    const pmremDispose = vi.spyOn(PMREMGenerator.prototype, 'dispose');
    const scene = new Scene();
    const sky = buildSkyLighting(scene, fakeRenderer(), 'high');
    const pmremTarget = fromCubemap.mock.results[0]!.value as WebGLRenderTarget;
    const targetDispose = vi.spyOn(pmremTarget, 'dispose');
    const cubeCam = cubeCameras[0]!;
    expect(cubeCam.parent).not.toBeNull();
    const geoDispose = vi.spyOn(sky.stars.geometry, 'dispose');
    const matDispose = vi.spyOn(sky.stars.material as import('three').Material, 'dispose');

    sky.dispose();
    sky.dispose();

    expect(cubeDispose).toHaveBeenCalledTimes(1);
    expect(cubeDispose.mock.contexts[0]).toBe(cubeCam.renderTarget);
    expect(targetDispose).toHaveBeenCalledTimes(1);
    expect(pmremDispose).toHaveBeenCalledTimes(1);
    expect(geoDispose).toHaveBeenCalledTimes(1);
    expect(matDispose).toHaveBeenCalledTimes(1);
    expect(cubeCam.parent).toBeNull();
    expect(scene.environment).toBeNull();
    expect(scene.fog).toBeNull();
    expect(scene.children.includes(sky.stars)).toBe(false);
    expect(scene.children.includes(sky.sun)).toBe(false);
  });
});

describe('buildSkyLighting: sky gain, night glow and bake compensation (task 18)', () => {
  it('patches the Sky shader with skyGain, skyFloor and a capture-only soft sun disc', () => {
    const scene = new Scene();
    const sky = buildSkyLighting(scene, fakeRenderer(), 'high');
    const dome = scene.children.find((o) => (o as { isSky?: boolean }).isSky) as unknown as {
      material: { fragmentShader: string; uniforms: Record<string, { value: unknown }> };
    };
    expect(dome).toBeDefined();
    const fs = dome.material.fragmentShader;
    expect(fs).toContain('uniform float skyGain;');
    expect(fs).toContain('uniform vec3 skyFloor;');
    expect(fs).toContain('texColor * skyGain + skyFloor');
    expect(fs).toContain('discSoft');
    // Default: neutral gain and glow; the soft disc is off outside the capture.
    expect(dome.material.uniforms['skyGain']!.value).toBe(1);
    expect(dome.material.uniforms['discSoft']!.value).toBe(0);
    sky.dispose();
  });

  it('patchSkyFragment rejects an unknown shader layout', () => {
    expect(() => patchSkyFragment('void main() {}')).toThrow(/Sky shader layout changed/);
  });

  it('compensation is 1 at the default, follows the sky between bakes and resets on a bake', () => {
    const scene = new Scene();
    const sky = buildSkyLighting(scene, fakeRenderer(), 'high');
    expect(sky.envCompensation).toBe(1);
    expect(scene.environmentIntensity).toBe(ENVIRONMENT_INTENSITY);

    // The sun sets without a bake: the environment term follows the darker sky.
    const dusk = lookAt(17.9);
    sky.apply(dusk, null);
    expect(sky.envCompensation).toBeLessThan(1);
    expect(scene.environmentIntensity).toBeCloseTo(dusk.envIntensity * sky.envCompensation, 12);

    // After the bake the map matches the sky again.
    expect(sky.rebakeIfNeeded(dusk, 10, false)).toBe(true);
    expect(sky.envCompensation).toBe(1);
    expect(scene.environmentIntensity).toBe(dusk.envIntensity);
    sky.apply(dusk, null);
    expect(sky.envCompensation).toBe(1);
    sky.dispose();
  });
});

describe('reduceRebakeSamples (task 18, bake budget)', () => {
  const fakePmrem = (mat: ShaderMaterial | null): PMREMGenerator =>
    ({ _ggxMaterial: mat }) as unknown as PMREMGenerator;

  it('lowers the GGX sample count and biases the source mip by 0.5 log2(256 / samples)', () => {
    const mat = new ShaderMaterial({
      fragmentShader: '#define GGX_SAMPLES 256u\nvoid main() {}',
      uniforms: { lodBias: { value: 0 } },
    });
    expect(reduceRebakeSamples(fakePmrem(mat), 64)).toBe(true);
    expect(mat.fragmentShader).toContain('#define GGX_SAMPLES 64u');
    expect(mat.fragmentShader).not.toContain('256u');
    const bias = mat.uniforms['lodBias']!;
    bias.value = 3.25;
    expect(bias.value).toBeCloseTo(4.25, 12); // + 0.5 * log2(4)
    bias.value = 0; // the mirror level (no sampling) stays 0
    expect(bias.value).toBe(0);
  });

  it('leaves the generator alone when the private material or define is missing', () => {
    expect(reduceRebakeSamples(fakePmrem(null))).toBe(false);
    const other = new ShaderMaterial({ fragmentShader: 'void main() {}', uniforms: { lodBias: { value: 0 } } });
    expect(reduceRebakeSamples(fakePmrem(other))).toBe(false);
    expect(other.fragmentShader).toBe('void main() {}');
  });
});
