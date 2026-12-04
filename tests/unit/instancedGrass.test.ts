/**
 * Unit tests for the grass blades and wildflowers (src/scene/instancedGrass.ts). Runs in Node, no renderer.
 * Validates: Requirements 6.1, 6.2, 6.3, 6.4, 6.5, 6.6, 6.7, 7.6, 11.1, 11.2, 11.3, 11.4, 11.5, 12.4,
 * 13.5, 15.2, 15.3, 15.4 (spec 08) and Requirements 8.1, 8.2, 8.3, 8.4, 11.2, 11.4 (spec 02)
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DoubleSide,
  InstancedBufferAttribute,
  ShaderLib,
  Texture,
  Scene,
  type BufferAttribute,
  type InstancedMesh,
  type MeshLambertMaterial,
  type WebGLProgramParametersWithUniforms,
  type WebGLRenderer,
} from 'three';
import { COUNTS, placeGrass, placeTrees, placeWildflowers } from '../../src/math/floraPlacement';
import {
  BLADE_AO_BASE,
  BLADE_AO_TIP,
  BLADE_ATTRIBUTE,
  BLADE_HEIGHT,
  BLADE_NORMAL_CHUNK,
  BLADE_SHAPE_CHUNK,
  BLADE_TIP_CHUNK,
  BLADE_WIDTH_SCALE,
  FLOWER_ATTRIBUTE,
  FLOWER_TILT_CHUNK,
  FLOWER_UV_CHUNK,
  FLOWER_WIND,
  GRASS_WIND,
  HEAD_ATTRIBUTE,
  buildBladeGeometry,
  buildFlowers,
  buildGrass,
  buildInstancedGrass,
} from '../../src/scene/instancedGrass';
import { createWind, windCacheKey } from '../../src/scene/wind';

const BEGIN_VERTEX = '#include <begin_vertex>';
const BEGINNORMAL_VERTEX = '#include <beginnormal_vertex>';
const COLOR_VERTEX = '#include <color_vertex>';
const UV_VERTEX = '#include <uv_vertex>';
/** First line of the shared wind chunk (src/scene/wind.ts). */
const WIND_MARK = 'windAt(instPos';
const noRenderer = null as unknown as WebGLRenderer;

/** The real `MeshLambertMaterial` shader source, so anchor and order checks are realistic. */
function lambertShader(): WebGLProgramParametersWithUniforms {
  return {
    vertexShader: ShaderLib.lambert.vertexShader,
    fragmentShader: ShaderLib.lambert.fragmentShader,
    uniforms: {},
  } as unknown as WebGLProgramParametersWithUniforms;
}

/** A shader with only `begin_vertex` and `normal_fragment_begin`: the other anchors are missing. */
function stubShader(): WebGLProgramParametersWithUniforms {
  return {
    vertexShader: 'void main() {\n#include <begin_vertex>\n}',
    fragmentShader: 'void main() {\n#include <normal_fragment_begin>\n}',
    uniforms: {},
  } as unknown as WebGLProgramParametersWithUniforms;
}

const triangles = (mesh: InstancedMesh) => mesh.geometry.getIndex()!.count / 3;

afterEach(() => {
  vi.restoreAllMocks();
});

describe('buildBladeGeometry', () => {
  const geo = buildBladeGeometry();
  const pos = geo.getAttribute('position');
  const col = geo.getAttribute('color');
  const nor = geo.getAttribute('normal');
  const uv = geo.getAttribute('uv');

  it('has 8 vertices and 6 triangles with the base at y = 0', () => {
    expect(pos.count).toBe(8);
    expect(geo.getIndex()!.count / 3).toBe(6);
    geo.computeBoundingBox();
    expect(geo.boundingBox!.min.y).toBeCloseTo(0, 6);
    expect(geo.boundingBox!.max.y).toBeCloseTo(BLADE_HEIGHT, 6);
  });

  it('tapers, curves, shades AO from 0.35 to 1.0 and softens normals toward +Y', () => {
    for (let i = 0; i < pos.count; i++) {
      const v = uv.getY(i);
      expect(pos.getY(i) / BLADE_HEIGHT).toBeCloseTo(v, 6);
      expect(Math.abs(pos.getX(i))).toBeCloseTo(0.0425 * (1 - 0.85 * v), 6);
      expect(pos.getZ(i)).toBeCloseTo(0.12 * v * v, 6);
      expect(col.getX(i)).toBeCloseTo(BLADE_AO_BASE + (BLADE_AO_TIP - BLADE_AO_BASE) * v, 6);
      expect(col.getX(i)).toBe(col.getY(i));
      expect(Math.hypot(nor.getX(i), nor.getY(i), nor.getZ(i))).toBeCloseTo(1, 5);
      expect(nor.getY(i)).toBeGreaterThan(0.5);
    }
  });
});

describe('buildGrass', () => {
  const wind = createWind();

  it('builds a 25,000-capacity instanced mesh from placeGrass with the right flags', () => {
    const part = buildGrass(wind, 'high');
    expect(part.mesh.instanceMatrix.count).toBe(COUNTS.grass.high);
    expect(part.mesh.count).toBe(COUNTS.grass.high);
    expect(triangles(part.mesh)).toBe(6);
    expect(part.mesh.castShadow).toBe(false);
    expect(part.mesh.receiveShadow).toBe(true);
    expect(part.material.vertexColors).toBe(true);
    expect(part.material.side).toBe(DoubleSide);
    expect(part.mesh.instanceColor).not.toBeNull();
    const g = placeGrass()[123]!;
    const a = part.mesh.instanceMatrix.array;
    expect(a[123 * 16 + 12]).toBeCloseTo(g.x, 4);
    expect(a[123 * 16 + 13]).toBeCloseTo(g.y, 4);
    expect(a[123 * 16 + 14]).toBeCloseTo(g.z, 4);
    part.mesh.dispose();
    part.geometry.dispose();
    part.material.dispose();
  });

  it('stores (widthK, lean, bend, tipDry) of every placed blade in aBlade', () => {
    const part = buildGrass(wind, 'high');
    const attr = part.geometry.getAttribute(BLADE_ATTRIBUTE) as InstancedBufferAttribute;
    expect(attr).toBeInstanceOf(InstancedBufferAttribute);
    expect(attr.itemSize).toBe(4);
    expect(attr.count).toBe(COUNTS.grass.high);
    const blades = placeGrass();
    expect(blades.length).toBe(attr.count);
    const d = attr.array;
    blades.forEach((b, i) => {
      const s = b.shape;
      const o = i * 4;
      if (d[o] !== Math.fround(s.widthK) || d[o + 1] !== Math.fround(s.lean)
        || d[o + 2] !== Math.fround(s.bend) || d[o + 3] !== Math.fround(s.tipDry)) {
        throw new Error(`aBlade mismatch at blade ${i}`);
      }
    });
    part.mesh.dispose();
    part.geometry.dispose();
    part.material.dispose();
  });

  it('patches the real Lambert shader: shape before wind, normal and tip tint after their anchors', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const part = buildGrass(wind, 'low');
    expect(part.mesh.count).toBe(COUNTS.grass.low);
    expect(part.uBladeWidth.value).toBe(BLADE_WIDTH_SCALE.low);
    const shader = lambertShader();
    part.material.onBeforeCompile(shader, noRenderer);
    const vs = shader.vertexShader;
    expect(warn).not.toHaveBeenCalled();
    expect(vs).toContain('attribute vec4 aBlade;');
    expect(vs).toContain('vec3 bladeSpine(float v, float lean, float bend)');
    expect(vs).toContain(`${BEGIN_VERTEX}\n${BLADE_SHAPE_CHUNK}`);
    expect(vs).toContain('transformed.x *= uBladeWidth;');
    expect(vs.indexOf(BLADE_SHAPE_CHUNK)).toBeGreaterThan(vs.indexOf(BEGIN_VERTEX));
    expect(vs.indexOf(BLADE_SHAPE_CHUNK)).toBeLessThan(vs.indexOf(WIND_MARK));
    expect(vs).toContain(`${BEGINNORMAL_VERTEX}\n${BLADE_NORMAL_CHUNK}`);
    expect(vs).toContain(`${COLOR_VERTEX}\n${BLADE_TIP_CHUNK}`);
    expect(shader.uniforms.uWindTime).toBe(wind.uniforms.uWindTime);
    expect(shader.uniforms.uWindAmp).toBe(wind.uniforms.uWindAmp);
    expect(shader.uniforms.uBladeWidth).toBe(part.uBladeWidth);
    const key = part.material.customProgramCacheKey();
    expect(key).toBe(`grass:shape1:${windCacheKey(GRASS_WIND)}`);
    expect(part.material.customProgramCacheKey()).toBe(key);
    part.mesh.dispose();
    part.geometry.dispose();
    part.material.dispose();
  });

  it('skips the parts whose anchors are missing and warns once', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const part = buildGrass(wind, 'high');
    const shader = stubShader();
    part.material.onBeforeCompile(shader, noRenderer);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![0]).toContain(BEGINNORMAL_VERTEX);
    expect(warn.mock.calls[0]![0]).toContain(COLOR_VERTEX);
    expect(shader.vertexShader).not.toContain(BLADE_NORMAL_CHUNK);
    expect(shader.vertexShader).not.toContain(BLADE_TIP_CHUNK);
    expect(shader.vertexShader).toContain(BLADE_SHAPE_CHUNK);
    expect(shader.uniforms.uWindTime).toBe(wind.uniforms.uWindTime);
    part.mesh.dispose();
    part.geometry.dispose();
    part.material.dispose();
  });
});

describe('buildFlowers', () => {
  const wind = createWind();
  const flowerAtlas = new Texture();

  it('stores cell and tilt per flower, marks head vertices and keeps 4 triangles', () => {
    const part = buildFlowers({ flowerAtlas }, wind, 'high');
    expect(part.mesh.instanceMatrix.count).toBe(COUNTS.wildflowers.high);
    expect(triangles(part.mesh)).toBe(4);
    const head = part.geometry.getAttribute(HEAD_ATTRIBUTE) as BufferAttribute;
    expect(Array.from(head.array)).toEqual([0, 0, 0, 0, 1, 1, 1, 1]);
    const attr = part.geometry.getAttribute(FLOWER_ATTRIBUTE) as InstancedBufferAttribute;
    expect(attr).toBeInstanceOf(InstancedBufferAttribute);
    expect(attr.itemSize).toBe(2);
    expect(attr.count).toBe(COUNTS.wildflowers.high);
    const flowers = placeWildflowers(placeTrees());
    expect(flowers.length).toBe(attr.count);
    flowers.forEach((fl, i) => {
      expect(attr.array[i * 2]).toBe(fl.cell);
      expect(attr.array[i * 2 + 1]).toBe(Math.fround(fl.tilt));
    });
    expect(part.material.map).toBe(flowerAtlas);
    expect(part.material.alphaTest).toBe(0.45);
    expect(part.material.transparent).toBe(false);
    expect(part.material.side).toBe(DoubleSide);
    part.mesh.dispose();
    part.geometry.dispose();
    part.material.dispose();
  });

  it('patches the real Lambert shader: tilt before wind, atlas UV after uv_vertex', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const part = buildFlowers({ flowerAtlas }, wind, 'high');
    const shader = lambertShader();
    part.material.onBeforeCompile(shader, noRenderer);
    const vs = shader.vertexShader;
    expect(warn).not.toHaveBeenCalled();
    expect(vs).toContain('attribute vec2 aFlower;');
    expect(vs).toContain('attribute float aHead;');
    expect(vs).toContain('float hf = position.y;');
    expect(vs).toContain(`${BEGIN_VERTEX}\n${FLOWER_TILT_CHUNK}`);
    expect(vs.indexOf(FLOWER_TILT_CHUNK)).toBeLessThan(vs.indexOf(WIND_MARK));
    expect(vs).toContain(`${UV_VERTEX}\n${FLOWER_UV_CHUNK}`);
    expect(shader.uniforms.uWindTime).toBe(wind.uniforms.uWindTime);
    expect(shader.uniforms.uWindAmp).toBe(wind.uniforms.uWindAmp);
    const key = part.material.customProgramCacheKey();
    expect(key).toBe(`flowers:atlas1:${windCacheKey(FLOWER_WIND)}`);
    expect(part.material.customProgramCacheKey()).toBe(key);
    part.mesh.dispose();
    part.geometry.dispose();
    part.material.dispose();
  });

  it('skips the parts whose anchors are missing and warns once', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const part = buildFlowers({ flowerAtlas }, wind, 'high');
    const shader = stubShader();
    part.material.onBeforeCompile(shader, noRenderer);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![0]).toContain(UV_VERTEX);
    expect(shader.vertexShader).not.toContain(FLOWER_UV_CHUNK);
    expect(shader.vertexShader).toContain(FLOWER_TILT_CHUNK);
    part.mesh.dispose();
    part.geometry.dispose();
    part.material.dispose();
  });
});

describe('buildInstancedGrass', () => {
  it('adds both meshes, switches quality without reallocation, updates nothing and disposes once', () => {
    const scene = new Scene();
    const wind = createWind();
    const flowerAtlas = new Texture();
    const h = buildInstancedGrass(scene, { flowerAtlas }, wind, 'high');
    expect(scene.children).toContain(h.grass);
    expect(scene.children).toContain(h.flowers);
    expect(h.flowers.count).toBe(COUNTS.wildflowers.high);
    expect(h.flowers.castShadow).toBe(false);
    expect(h.flowers.receiveShadow).toBe(true);

    const grassShader = lambertShader();
    (h.grass.material as MeshLambertMaterial).onBeforeCompile(grassShader, noRenderer);
    const flowerShader = lambertShader();
    (h.flowers.material as MeshLambertMaterial).onBeforeCompile(flowerShader, noRenderer);
    expect(grassShader.uniforms.uWindTime).toBe(flowerShader.uniforms.uWindTime);
    expect(grassShader.uniforms.uWindAmp).toBe(flowerShader.uniforms.uWindAmp);
    const uBladeWidth = grassShader.uniforms.uBladeWidth as { value: number };
    expect(uBladeWidth.value).toBe(BLADE_WIDTH_SCALE.high);
    const keys = () => [h.grass.material, h.flowers.material].map((m) => (m as MeshLambertMaterial).customProgramCacheKey());
    const keysBefore = keys();

    // Every buffer: geometry attributes (incl. aBlade, aFlower, aHead), index, instance matrix and colour.
    const buffers = () => [h.grass, h.flowers].flatMap((m) => [
      ...Object.values(m.geometry.attributes),
      m.geometry.getIndex()!,
      m.instanceMatrix,
      m.instanceColor!,
    ]) as BufferAttribute[];
    const before = buffers();
    const arrays = before.map((b) => b.array);
    const versions = before.map((b) => b.version);
    const unchanged = () => {
      const now = buffers();
      expect(now.length).toBe(before.length);
      now.forEach((b, i) => {
        expect(b).toBe(before[i]);
        expect(b.array).toBe(arrays[i]);
        expect(b.version).toBe(versions[i]);
      });
    };

    h.update(1.25);
    h.update(7.5);
    unchanged();

    h.setQuality('low');
    expect(h.grass.count).toBe(COUNTS.grass.low);
    expect(h.flowers.count).toBe(COUNTS.wildflowers.low);
    expect(uBladeWidth.value).toBe(BLADE_WIDTH_SCALE.low);
    unchanged();
    expect(keys()).toEqual(keysBefore);
    h.setQuality('high');
    expect(h.grass.count).toBe(COUNTS.grass.high);
    expect(h.flowers.count).toBe(COUNTS.wildflowers.high);
    expect(uBladeWidth.value).toBe(BLADE_WIDTH_SCALE.high);
    unchanged();

    // Dispose: geometries (which own the instanced attributes) and materials once; textures untouched.
    const disposed = new Map<string, number>();
    const count = (name: string) => () => disposed.set(name, (disposed.get(name) ?? 0) + 1);
    h.grass.geometry.addEventListener('dispose', count('grassGeo'));
    h.flowers.geometry.addEventListener('dispose', count('flowerGeo'));
    (h.grass.material as MeshLambertMaterial).addEventListener('dispose', count('grassMat'));
    (h.flowers.material as MeshLambertMaterial).addEventListener('dispose', count('flowerMat'));
    flowerAtlas.addEventListener('dispose', count('atlas'));
    const grassGeometry = h.grass.geometry;
    const flowerGeometry = h.flowers.geometry;

    h.dispose();
    h.dispose();
    expect(scene.children).not.toContain(h.grass);
    expect(scene.children).not.toContain(h.flowers);
    expect(Object.fromEntries(disposed)).toEqual({ grassGeo: 1, flowerGeo: 1, grassMat: 1, flowerMat: 1 });
    expect(grassGeometry.getAttribute(BLADE_ATTRIBUTE)).toBeInstanceOf(InstancedBufferAttribute);
    expect(flowerGeometry.getAttribute(FLOWER_ATTRIBUTE)).toBeInstanceOf(InstancedBufferAttribute);
  });
});
