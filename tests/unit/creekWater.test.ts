import { describe, it, expect, vi } from 'vitest';
import {
  BufferAttribute,
  Color,
  HemisphereLight,
  MeshPhysicalMaterial,
  MeshStandardMaterial,
  Scene,
  Texture,
  type Material,
  type WebGLProgramParametersWithUniforms,
  type WebGLRenderer,
} from 'three';
import {
  buildCreekWater,
  RIBBON_ACROSS,
  RIBBON_SEGS,
  RIPPLE_MAX,
  WATER_CACHE_KEY,
  WATER_ENV_INTENSITY,
} from '../../src/scene/creekWater';
import { cxOf, WATER_Y } from '../../src/math/terrainHeight';

const ROWS = RIBBON_SEGS + 1;
const COLS = RIBBON_ACROSS + 1;
const MID = Math.floor(COLS / 2);

function positions(handle: ReturnType<typeof buildCreekWater>): Float32Array {
  const attr = handle.mesh.geometry.getAttribute('position') as BufferAttribute;
  return attr.array as Float32Array;
}

/** Minimal shader with the chunks the water injection targets. */
function stubShader(): WebGLProgramParametersWithUniforms {
  return {
    vertexShader: '#include <common>\nvoid main() {\n#include <project_vertex>\n}',
    fragmentShader:
      '#include <common>\nvoid main() {\n#include <normal_fragment_maps>\n#include <opaque_fragment>\n}',
    uniforms: {},
  } as unknown as WebGLProgramParametersWithUniforms;
}

/** Runs the material's onBeforeCompile on a stub shader and returns it. */
function runCompile(material: Material): WebGLProgramParametersWithUniforms {
  const shader = stubShader();
  material.onBeforeCompile(shader, null as unknown as WebGLRenderer);
  return shader;
}

describe('buildCreekWater', () => {
  it('builds 241 rows x 7 vertices whose row midpoints follow cxOf(z)', () => {
    const handle = buildCreekWater(new Scene(), 'low');
    const pos = positions(handle);
    expect(ROWS).toBe(241);
    expect(COLS).toBe(7);
    expect(pos.length).toBe(ROWS * COLS * 3);
    for (let r = 0; r < ROWS; r++) {
      const i = r * COLS + MID;
      const z = pos[3 * i + 2]!;
      expect(Math.abs(pos[3 * i]! - cxOf(z))).toBeLessThan(1e-5);
    }
    handle.dispose();
  });

  it('keeps every vertex within RIPPLE_MAX of WATER_Y after update(t)', () => {
    expect(RIPPLE_MAX).toBeCloseTo(0.042, 10);
    const handle = buildCreekWater(new Scene(), 'low');
    const pos = positions(handle);
    const times = [0, 0.016, 1.234, 7.5, 42, 123.456, 1000, 86400.5];
    for (const t of times) {
      handle.update(t);
      for (let i = 1; i < pos.length; i += 3) {
        expect(Math.abs(pos[i]! - WATER_Y)).toBeLessThanOrEqual(0.042);
      }
    }
    handle.dispose();
  });

  it('uses MeshPhysicalMaterial for high and a plain MeshStandardMaterial for low', () => {
    const high = buildCreekWater(new Scene(), 'high');
    expect(high.mesh.material).toBeInstanceOf(MeshPhysicalMaterial);
    high.dispose();

    const low = buildCreekWater(new Scene(), 'low');
    expect(low.mesh.material).toBeInstanceOf(MeshStandardMaterial);
    expect(low.mesh.material).not.toBeInstanceOf(MeshPhysicalMaterial);
    expect((low.mesh.material as MeshStandardMaterial).type).toBe('MeshStandardMaterial');
    low.dispose();
  });

  it('setQuality keeps the geometry and disposes the old material', () => {
    const handle = buildCreekWater(new Scene(), 'high');
    const geo = handle.mesh.geometry;
    const oldMat = handle.mesh.material as MeshPhysicalMaterial;
    const spy = vi.spyOn(oldMat, 'dispose');

    handle.setQuality('low');

    expect(handle.mesh.geometry).toBe(geo);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(handle.mesh.material).not.toBe(oldMat);
    expect(handle.mesh.material).not.toBeInstanceOf(MeshPhysicalMaterial);
    handle.dispose();
  });

  it('sets transmissionResolutionScale per quality and resets it on dispose', () => {
    const renderer = { transmissionResolutionScale: 1 };
    const handle = buildCreekWater(new Scene(), 'high', renderer);
    expect(renderer.transmissionResolutionScale).toBe(0.67);
    handle.setQuality('low');
    expect(renderer.transmissionResolutionScale).toBe(1.0);
    handle.setQuality('high');
    expect(renderer.transmissionResolutionScale).toBe(0.67);
    handle.dispose();
    expect(renderer.transmissionResolutionScale).toBe(1.0);

    const low = buildCreekWater(new Scene(), 'low', renderer);
    expect(renderer.transmissionResolutionScale).toBe(1.0);
    low.dispose();
  });

  it('injects the guarded ripple GLSL on both qualities and Fresnel rim only on low', () => {
    const handle = buildCreekWater(new Scene(), 'high');
    const high = runCompile(handle.mesh.material as Material);
    expect(high.vertexShader).toContain('varying vec3 vRipplePos;');
    expect(high.vertexShader).toMatch(/#include <project_vertex>\nvRipplePos = /);
    expect(high.fragmentShader).toContain('uniform float uRippleStrength;');
    expect(high.fragmentShader).toContain('#include <normal_fragment_maps>');
    expect(high.fragmentShader).toContain('if ( uRippleStrength > 0.0 )');
    expect(high.fragmentShader).not.toContain('uRimColor');
    expect(high.uniforms.uRippleStrength).toBe(handle.uniforms.uRippleStrength);
    expect(high.uniforms.uRippleTime).toBe(handle.uniforms.uRippleTime);
    expect((handle.mesh.material as Material).customProgramCacheKey()).toBe('creek-water-ripple');
    expect(WATER_CACHE_KEY.high).toBe('creek-water-ripple');

    handle.setQuality('low');
    const low = runCompile(handle.mesh.material as Material);
    expect(low.fragmentShader).toContain('if ( uRippleStrength > 0.0 )');
    expect(low.fragmentShader).toContain('#include <normal_fragment_maps>');
    expect(low.fragmentShader).toContain('uniform vec3 uRimColor;');
    expect(low.fragmentShader).toContain('#include <opaque_fragment>');
    expect(low.uniforms.uRimColor).toBe(handle.uniforms.uRimColor);
    expect((handle.mesh.material as Material).customProgramCacheKey()).toBe(
      'creek-water-ripple-fresnel',
    );
    handle.dispose();
  });

  it('keeps the same uniforms objects across low <-> high swaps', () => {
    const scene = new Scene();
    scene.environment = new Texture();
    const handle = buildCreekWater(scene, 'low');
    const u = handle.uniforms;
    const strength = u.uRippleStrength;
    const rim = u.uRimColor;
    handle.setLook(0.6, [0.2, 0.3, 0.4], 0.3);
    handle.setQuality('high');
    handle.setQuality('low');
    expect(handle.uniforms).toBe(u);
    expect(handle.uniforms.uRippleStrength).toBe(strength);
    expect(handle.uniforms.uRimColor).toBe(rim);
    expect(strength.value).toBeCloseTo(0.6, 10);
    const s = runCompile(handle.mesh.material as Material);
    expect(s.uniforms.uRippleStrength).toBe(strength);
    expect(s.uniforms.uRimColor).toBe(rim);
    expect((handle.mesh.material as MeshStandardMaterial).envMapIntensity).toBeCloseTo(0.3, 10);
    handle.dispose();
  });

  it('starts with ripple 0, rim 0xa9c8f0 (linear) and env intensity 0.22', () => {
    const scene = new Scene();
    scene.environment = new Texture();
    const handle = buildCreekWater(scene, 'low');
    expect(handle.uniforms.uRippleStrength.value).toBe(0);
    const expected = new Color(0xa9c8f0);
    const rim = handle.uniforms.uRimColor.value;
    expect(rim.r).toBeCloseTo(expected.r, 6);
    expect(rim.g).toBeCloseTo(expected.g, 6);
    expect(rim.b).toBeCloseTo(expected.b, 6);
    expect(WATER_ENV_INTENSITY).toBe(0.22);
    expect((handle.mesh.material as MeshStandardMaterial).envMapIntensity).toBe(0.22);
    handle.dispose();
  });

  it('update(t) advances uRippleTime and ignores non-finite times', () => {
    const handle = buildCreekWater(new Scene(), 'low');
    handle.update(12.5);
    expect(handle.uniforms.uRippleTime.value).toBe(12.5);
    handle.update(Number.NaN);
    expect(handle.uniforms.uRippleTime.value).toBe(12.5);
    handle.dispose();
  });

  it('setLook clamps ripple, writes the rim color and sets env intensity', () => {
    const scene = new Scene();
    scene.environment = new Texture();
    const handle = buildCreekWater(scene, 'low');
    const mat = () => handle.mesh.material as MeshStandardMaterial;

    handle.setLook(0.4, [0.1, 0.2, 0.3], 0.5);
    expect(handle.uniforms.uRippleStrength.value).toBeCloseTo(0.4, 10);
    expect(handle.uniforms.uRimColor.value.toArray()).toEqual([0.1, 0.2, 0.3]);
    expect(mat().envMapIntensity).toBeCloseTo(0.5, 10);

    handle.setLook(3, [0.1, 0.2, 0.3], 0.5);
    expect(handle.uniforms.uRippleStrength.value).toBe(1);
    handle.setLook(-2, [0.1, 0.2, 0.3], 0.5);
    expect(handle.uniforms.uRippleStrength.value).toBe(0);
    handle.setLook(0.7, [0.1, 0.2, 0.3], 0.5);
    handle.setLook(Number.NaN, [0.1, 0.2, 0.3], 0.5);
    expect(handle.uniforms.uRippleStrength.value).toBe(0);

    // A non-finite rim component leaves the previous color untouched.
    handle.setLook(0, [Number.NaN, 0.9, 0.9], 0.5);
    expect(handle.uniforms.uRimColor.value.toArray()).toEqual([0.1, 0.2, 0.3]);
    handle.dispose();
  });

  it('rim color follows the hemisphere sky color passed to setLook', () => {
    const handle = buildCreekWater(new Scene(), 'low');
    const hemi = new HemisphereLight(0x6f8fb8, 0x3a4a2a, 1);
    const sky = hemi.color; // linear working-space RGB
    handle.setLook(0, [sky.r, sky.g, sky.b], 0.22);
    const rim = handle.uniforms.uRimColor.value;
    expect(rim.r).toBeCloseTo(sky.r, 10);
    expect(rim.g).toBeCloseTo(sky.g, 10);
    expect(rim.b).toBeCloseTo(sky.b, 10);

    hemi.color.setRGB(0.05, 0.06, 0.12);
    handle.setLook(0, [hemi.color.r, hemi.color.g, hemi.color.b], 0.22);
    expect(rim.toArray()).toEqual([0.05, 0.06, 0.12]);
    handle.dispose();
  });

  it('keeps envMap === scene.environment after an in-place bake and rebinds on a new texture', () => {
    const scene = new Scene();
    const env = new Texture();
    scene.environment = env;
    const handle = buildCreekWater(scene, 'high');
    const mat = () => handle.mesh.material as MeshStandardMaterial;
    expect(mat().envMap).toBe(env);

    // Simulated re-bake: the same texture object is updated in place.
    env.needsUpdate = true;
    handle.setLook(0.2, [0.5, 0.6, 0.7], 0.25);
    expect(mat().envMap).toBe(scene.environment);
    expect(mat().envMap).toBe(env);

    handle.setQuality('low');
    expect(mat().envMap).toBe(env);
    expect(mat().envMapIntensity).toBeCloseTo(0.25, 10);

    const next = new Texture();
    scene.environment = next;
    handle.setLook(0.2, [0.5, 0.6, 0.7], 0.25);
    expect(mat().envMap).toBe(next);
    handle.dispose();
  });

  it('removes the mesh and tolerates a second dispose()', () => {
    const scene = new Scene();
    const handle = buildCreekWater(scene, 'low');
    expect(scene.children).toContain(handle.mesh);
    expect(() => {
      handle.dispose();
      handle.dispose();
    }).not.toThrow();
    expect(scene.children).not.toContain(handle.mesh);
  });
});
