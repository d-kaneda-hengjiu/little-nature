/**
 * Unit tests for the grass blades (src/scene/instancedGrass.ts). Runs in Node, no renderer.
 * Validates: Requirements 8.1, 8.2, 8.3, 8.4, 11.2, 11.4
 */
import { describe, expect, it } from 'vitest';
import {
  DoubleSide,
  Scene,
  Texture,
  type MeshLambertMaterial,
  type WebGLProgramParametersWithUniforms,
  type WebGLRenderer,
} from 'three';
import { COUNTS, placeGrass } from '../../src/math/floraPlacement';
import {
  BLADE_AO_BASE,
  BLADE_AO_TIP,
  BLADE_HEIGHT,
  BLADE_WIDTH_SCALE,
  buildBladeGeometry,
  buildGrass,
  buildInstancedGrass,
} from '../../src/scene/instancedGrass';
import { createWind } from '../../src/scene/wind';

function stubShader(): WebGLProgramParametersWithUniforms {
  return {
    vertexShader: 'void main() {\n#include <begin_vertex>\n}',
    fragmentShader: 'void main() {\n#include <normal_fragment_begin>\n}',
    uniforms: {},
  } as unknown as WebGLProgramParametersWithUniforms;
}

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

  it('starts Low with the Low count and injects the shared wind and uBladeWidth', () => {
    const part = buildGrass(wind, 'low');
    expect(part.mesh.count).toBe(COUNTS.grass.low);
    const shader = stubShader();
    part.material.onBeforeCompile(shader, null as unknown as WebGLRenderer);
    expect(shader.uniforms.uWindTime).toBe(wind.uniforms.uWindTime);
    expect(shader.uniforms.uBladeWidth).toBe(part.uBladeWidth);
    expect(part.uBladeWidth.value).toBe(BLADE_WIDTH_SCALE.low);
    expect(shader.vertexShader).toContain('transformed.x *= uBladeWidth;');
    expect(shader.vertexShader.indexOf('transformed.x *= uBladeWidth')).toBeLessThan(shader.vertexShader.indexOf('windAt(instPos'));
    expect(part.material.customProgramCacheKey()).toMatch(/^grass:wind:/);
    part.mesh.dispose();
    part.geometry.dispose();
    part.material.dispose();
  });
});

describe('buildInstancedGrass', () => {
  it('adds grass and flowers, switches quality without reallocation and disposes once', () => {
    const scene = new Scene();
    const wind = createWind();
    const petal = new Texture();
    const h = buildInstancedGrass(scene, { petal }, wind, 'high');
    expect(scene.children).toContain(h.grass);
    expect(scene.children).toContain(h.flowers);
    expect(h.flowers.instanceMatrix.count).toBe(COUNTS.wildflowers.high);
    expect(h.flowers.count).toBe(COUNTS.wildflowers.high);
    expect(h.flowers.castShadow).toBe(false);
    expect(h.flowers.receiveShadow).toBe(true);
    const mat = h.flowers.material as MeshLambertMaterial;
    expect(mat.map).toBe(petal);
    expect(mat.alphaTest).toBe(0.45);
    expect(mat.transparent).toBe(false);

    // Both materials must reference the one shared uWindTime object after onBeforeCompile.
    const flowerShader = stubShader();
    mat.onBeforeCompile(flowerShader, null as unknown as WebGLRenderer);
    expect(flowerShader.vertexShader).toContain('float hf = position.y;');
    const grassShader = stubShader();
    (h.grass.material as MeshLambertMaterial).onBeforeCompile(grassShader, null as unknown as WebGLRenderer);
    expect(grassShader.uniforms.uWindTime).toBe(wind.uniforms.uWindTime);
    expect(flowerShader.uniforms.uWindTime).toBe(wind.uniforms.uWindTime);
    expect(grassShader.uniforms.uWindTime).toBe(flowerShader.uniforms.uWindTime);
    const uBladeWidth = grassShader.uniforms.uBladeWidth as { value: number };
    expect(uBladeWidth.value).toBe(BLADE_WIDTH_SCALE.high);

    const buffersOf = () => [
      h.grass.instanceMatrix,
      h.grass.instanceMatrix.array,
      h.grass.instanceColor,
      h.flowers.instanceMatrix,
      h.flowers.instanceMatrix.array,
      h.flowers.instanceColor,
    ];
    const before = buffersOf();
    h.setQuality('low');
    expect(h.grass.count).toBe(COUNTS.grass.low);
    expect(h.flowers.count).toBe(COUNTS.wildflowers.low);
    expect(uBladeWidth.value).toBe(1.35);
    buffersOf().forEach((b, i) => expect(b).toBe(before[i]));
    h.setQuality('high');
    expect(h.grass.count).toBe(COUNTS.grass.high);
    expect(h.flowers.count).toBe(COUNTS.wildflowers.high);
    expect(uBladeWidth.value).toBe(1.0);

    h.dispose();
    h.dispose();
    expect(scene.children).not.toContain(h.grass);
    expect(scene.children).not.toContain(h.flowers);
  });
});
