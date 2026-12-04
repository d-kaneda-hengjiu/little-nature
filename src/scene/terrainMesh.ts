import {
  BufferAttribute,
  Mesh,
  MeshStandardMaterial,
  PlaneGeometry,
  type Scene,
} from 'three';
import { mulberry32 } from '../math/prng';
import {
  WORLD_SIZE,
  distanceToCreek,
  smoothstep,
  terrainH,
} from '../math/terrainHeight';
import { WET_ROUGHNESS, wetAlbedo, wetLook } from '../math/environmentLook';
import { once, type TerrainHandle } from './types';

/** Plane subdivisions per side: 181 x 181 = 32,761 vertices, 64,800 triangles. */
export const TERRAIN_SEGMENTS = 180;
const TINT_SEED = 0x7e44a1;

type RGB = readonly [number, number, number];

// Linear-space colors (not sRGB): written straight into the vertex color attribute.
const BED_DARK: RGB = [0.06, 0.055, 0.04]; // wet riverbed silt
const SAND_WARM: RGB = [0.42, 0.33, 0.2]; // warm creek-side sand
const MEADOW_DARK: RGB = [0.05, 0.12, 0.025]; // shaded grass
const MEADOW_LIGHT: RGB = [0.16, 0.26, 0.06]; // sunlit grass

const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;
const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v);

/** Builds the displaced, vertex-colored terrain mesh and adds it to `scene`. */
export function buildTerrain(scene: Scene): TerrainHandle {
  const geo = new PlaneGeometry(WORLD_SIZE, WORLD_SIZE, TERRAIN_SEGMENTS, TERRAIN_SEGMENTS);
  geo.rotateX(-Math.PI / 2);

  const pos = geo.getAttribute('position');
  const colors = new Float32Array(pos.count * 3);
  const rng = mulberry32(TINT_SEED);

  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i);
    const z = pos.getZ(i);
    pos.setY(i, terrainH(x, z));

    const d = distanceToCreek(x, z);
    const tMeadow = smoothstep(2.4, 7.0, d);
    // Dark wet bed at the channel center, warm sand toward the shoreline.
    const tBed = smoothstep(0, 1, 1 - smoothstep(0.0, 2.4, d));

    let n = 0.5 + 0.5 * Math.sin(x * 0.11) * Math.cos(z * 0.09);
    n = lerp(n, rng(), 0.15);

    for (let c = 0; c < 3; c++) {
      const meadow = lerp(MEADOW_DARK[c]!, MEADOW_LIGHT[c]!, n);
      const shore = lerp(SAND_WARM[c]!, BED_DARK[c]!, tBed);
      colors[i * 3 + c] = clamp01(lerp(shore, meadow, tMeadow));
    }
  }
  pos.needsUpdate = true;

  geo.setAttribute('color', new BufferAttribute(colors, 3));
  geo.computeVertexNormals();
  geo.computeBoundingSphere();
  geo.computeBoundingBox();

  const mat = new MeshStandardMaterial({ vertexColors: true, roughness: 0.95, metalness: 0 });
  const mesh = new Mesh(geo, mat);
  mesh.name = 'terrain';
  mesh.receiveShadow = true;
  mesh.castShadow = false;
  scene.add(mesh);

  const wet = WET_ROUGHNESS.terrain;
  return {
    mesh,
    setWetness(w: number): void {
      // Vertex colors stay untouched: the white material color is the albedo multiplier.
      mat.roughness = wetLook(w, wet.base, wet.delta, wet.floor);
      const a = wetAlbedo(w);
      mat.color.setRGB(a, a, a);
    },
    dispose: once(() => {
      scene.remove(mesh);
      geo.dispose();
      mat.dispose();
    }),
  };
}
