/**
 * Unit tests for the trees, canopy and treeline builder (src/scene/treesFoliage.ts).
 * Runs in Node with a plain Scene, stub textures and the real shared wind clock.
 * Validates: Requirements 7.1, 7.2, 7.3, 7.4, 7.5, 11.1, 11.4, 14.10
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  Color,
  DoubleSide,
  InstancedMesh,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
  MeshDepthMaterial,
  MeshLambertMaterial,
  MeshStandardMaterial,
  PlaneGeometry,
  Scene,
  Texture,
  type WebGLProgramParametersWithUniforms,
  type WebGLRenderer,
} from 'three';
import {
  COUNTS,
  canopyQuotas,
  cardCluster,
  placeCanopyCards,
  placeRocks,
  placeShrubs,
  placeTrees,
} from '../../src/math/floraPlacement';
import {
  BARK_ROUGHNESS,
  BARK_TINT,
  BOUNDS_PAD,
  LEAF_ALPHA_TEST,
  LEAF_SCALE,
  buildTreesFoliage,
  computePaddedBounds,
} from '../../src/scene/treesFoliage';
import { createWind } from '../../src/scene/wind';
import type { TreesHandle } from '../../src/scene/types';

/** Minimal shader with the chunks the canopy patches look for. */
function stubShader(): WebGLProgramParametersWithUniforms {
  return {
    vertexShader: 'void main() {\n#include <begin_vertex>\n}',
    fragmentShader: 'void main() {\n#include <normal_fragment_begin>\n}',
    uniforms: {},
  } as unknown as WebGLProgramParametersWithUniforms;
}

/** Reads the current `uLeafScale` value by running the material's onBeforeCompile on a stub shader. */
function leafScaleOf(material: MeshLambertMaterial | MeshDepthMaterial): number {
  const shader = stubShader();
  material.onBeforeCompile(shader, null as unknown as WebGLRenderer);
  return (shader.uniforms.uLeafScale as { value: number }).value;
}

describe('buildTreesFoliage', () => {
  const scene = new Scene();
  const bark = new Texture();
  const leaf = new Texture();
  const wind = createWind();
  let handle: TreesHandle;

  beforeAll(() => {
    handle = buildTreesFoliage(scene, { bark, leaf }, wind, 'high');
  });

  afterAll(() => {
    handle.dispose();
  });

  it('adds exactly the trunk, canopy and treeline meshes', () => {
    expect(scene.children).toHaveLength(3);
    expect(scene.children).toContain(handle.trunks);
    expect(scene.children).toContain(handle.canopy);
    expect(scene.children).toContain(handle.treeline);
    expect(handle.trunks).toBeInstanceOf(Mesh);
    expect(handle.canopy).toBeInstanceOf(InstancedMesh);
    expect(handle.treeline).toBeInstanceOf(InstancedMesh);
  });

  it('sizes the canopy at 23,600 and the treeline at 90 instances', () => {
    const canopy = handle.canopy as InstancedMesh;
    const treeline = handle.treeline as InstancedMesh;
    expect(canopy.instanceMatrix.count).toBe(23600);
    expect(canopy.count).toBe(23600);
    expect(COUNTS.canopy.high).toBe(23600);
    expect(treeline.instanceMatrix.count).toBe(90);
    expect(treeline.count).toBe(90);
  });

  it('writes the shrub card colors into the canopy instance colors', () => {
    const trees = placeTrees();
    const shrubs = placeShrubs(trees, placeRocks(trees));
    const cards = placeCanopyCards(trees, shrubs);
    const quotas = canopyQuotas(trees, shrubs);
    const clusters = cardCluster(cards);
    const colors = (handle.canopy as InstancedMesh).instanceColor!.array;
    let shrubCards = 0;
    for (let i = 0; i < cards.length; i++) {
      if (quotas[clusters[i]!]!.kind !== 'shrub') continue;
      shrubCards++;
      const c = cards[i]!.color;
      for (let k = 0; k < 3; k++) expect(Math.abs(colors[i * 3 + k]! - c[k]!)).toBeLessThan(1e-6);
    }
    expect(shrubCards).toBe(COUNTS.shrubCards);
  });

  it('uses an opaque, double-sided, alpha-tested canopy material', () => {
    const mat = (handle.canopy as InstancedMesh).material as MeshLambertMaterial;
    expect(mat.alphaTest).toBe(0.45);
    expect(LEAF_ALPHA_TEST).toBe(0.45);
    expect(mat.side).toBe(DoubleSide);
    expect(mat.transparent).toBe(false);
    expect(mat.map).toBe(leaf);
  });

  it('gives the canopy a custom depth material with alpha test 0.45 and wind', () => {
    const depth = handle.canopy.customDepthMaterial as MeshDepthMaterial;
    expect(depth).toBeInstanceOf(MeshDepthMaterial);
    expect(depth.alphaTest).toBe(0.45);
    expect(depth.map).toBe(leaf);
    const shader = stubShader();
    depth.onBeforeCompile(shader, null as unknown as WebGLRenderer);
    expect(shader.uniforms.uWindTime).toBe(wind.uniforms.uWindTime);
  });

  it('sets shadow flags on trunks, canopy and treeline', () => {
    expect(handle.trunks.castShadow).toBe(true);
    expect(handle.trunks.receiveShadow).toBe(true);
    expect(handle.canopy.castShadow).toBe(true);
    expect(handle.canopy.receiveShadow).toBe(true);
    expect(handle.treeline.castShadow).toBe(false);
  });

  it('renders the treeline unlit with fog and no tone mapping', () => {
    const mat = (handle.treeline as InstancedMesh).material as MeshBasicMaterial;
    expect(mat).toBeInstanceOf(MeshBasicMaterial);
    expect(mat.fog).toBe(true);
    expect(mat.toneMapped).toBe(false);
  });

  it('setQuality switches count and leaf scale without replacing buffers', () => {
    const canopy = handle.canopy as InstancedMesh;
    const mat = canopy.material as MeshLambertMaterial;
    const geometry = canopy.geometry;
    const matrix = canopy.instanceMatrix;
    const color = canopy.instanceColor;
    expect(leafScaleOf(mat)).toBe(1.0);

    handle.setQuality('low');
    expect(canopy.count).toBe(8260);
    expect(leafScaleOf(mat)).toBe(1.3);
    expect(leafScaleOf(canopy.customDepthMaterial as MeshDepthMaterial)).toBe(1.3);
    expect(LEAF_SCALE.low).toBe(1.3);
    expect(canopy.geometry).toBe(geometry);
    expect(canopy.instanceMatrix).toBe(matrix);
    expect(canopy.instanceColor).toBe(color);
    expect(mat.map).toBe(leaf);

    handle.setQuality('high');
    expect(canopy.count).toBe(23600);
    expect(leafScaleOf(mat)).toBe(1.0);
  });

  // Validates: spec 06 Requirement 9.5
  it('setWetness lowers bark roughness by 0.20 and darkens albedo by 12 %, exact at 0', () => {
    const mat = handle.trunks.material as MeshStandardMaterial;
    const dry = new Color(BARK_TINT);
    handle.setWetness(1);
    expect(mat.roughness).toBeCloseTo(BARK_ROUGHNESS - 0.2, 12);
    expect(mat.color.r).toBeCloseTo(dry.r * 0.88, 12);
    expect(mat.color.g).toBeCloseTo(dry.g * 0.88, 12);
    expect(mat.color.b).toBeCloseTo(dry.b * 0.88, 12);
    handle.setWetness(0);
    expect(mat.roughness).toBe(BARK_ROUGHNESS);
    expect(mat.color.equals(dry)).toBe(true);
  });

  // Validates: spec 06 Requirement 6.9
  it('setTreelineTint multiplies the treeline color; [1, 1, 1] restores today', () => {
    const mat = handle.treeline.material as MeshBasicMaterial;
    const color = mat.color;
    handle.setTreelineTint([0.2, 0.5, 1.25]);
    expect(mat.color).toBe(color);
    expect([color.r, color.g, color.b]).toEqual([0.2, 0.5, 1.25]);
    handle.setTreelineTint([Number.NaN, 1, 1]);
    expect([color.r, color.g, color.b]).toEqual([0.2, 0.5, 1.25]);
    handle.setTreelineTint([1, 1, 1]);
    expect([color.r, color.g, color.b]).toEqual([1, 1, 1]);
  });

  it('dispose() twice does not throw and removes the meshes', () => {
    const s = new Scene();
    const h = buildTreesFoliage(s, { bark, leaf }, wind, 'low');
    expect(s.children).toHaveLength(3);
    expect((h.canopy as InstancedMesh).count).toBe(8260);
    expect(() => h.dispose()).not.toThrow();
    expect(() => h.dispose()).not.toThrow();
    expect(s.children).toHaveLength(0);
  });
});
// Validates: spec 08 Requirement 6.1
describe('computePaddedBounds', () => {
  function meshWithTwoInstances(): InstancedMesh {
    const mesh = new InstancedMesh(new PlaneGeometry(1, 1), new MeshBasicMaterial(), 2);
    mesh.setMatrixAt(0, new Matrix4().makeTranslation(-3, 0, 0));
    mesh.setMatrixAt(1, new Matrix4().makeTranslation(3, 0, 0));
    mesh.count = 1;
    return mesh;
  }
  function rawRadius(capacity: number): number {
    const mesh = meshWithTwoInstances();
    mesh.count = capacity;
    mesh.computeBoundingSphere();
    return mesh.boundingSphere!.radius;
  }
  it('keeps the default pad of 0.5 and restores the count', () => {
    const mesh = meshWithTwoInstances();
    computePaddedBounds(mesh, 2);
    expect(BOUNDS_PAD).toBe(0.5);
    expect(mesh.boundingSphere!.radius).toBe(rawRadius(2) + 0.5);
    expect(mesh.count).toBe(1);
  });
  it('grows the radius by an explicit pad of 1.5', () => {
    const mesh = meshWithTwoInstances();
    computePaddedBounds(mesh, 2, 1.5);
    expect(mesh.boundingSphere!.radius).toBe(rawRadius(2) + 1.5);
    expect(mesh.count).toBe(1);
  });
});