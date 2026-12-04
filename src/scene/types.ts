import type {
  DirectionalLight,
  HemisphereLight,
  InstancedMesh,
  Mesh,
  PerspectiveCamera,
  Points,
  Scene,
  Texture,
  WebGLRenderer,
} from 'three';

export type QualityMode = 'auto' | 'high' | 'low';
export type ResolvedQuality = 'high' | 'low';

/** `dispose()` must be idempotent: the second and later calls are no-ops. */
export interface Disposable {
  dispose(): void;
}

export interface SkyLighting extends Disposable {
  sun: DirectionalLight;
  hemi: HemisphereLight;
  /** Resize the sun shadow map for the given quality. */
  resize(q: ResolvedQuality): void;
}

export interface TerrainHandle extends Disposable {
  mesh: Mesh;
}

export interface WaterHandle extends Disposable {
  mesh: Mesh;
  update(tSec: number): void;
  setQuality(q: ResolvedQuality): void;
}

/** Procedural canvas textures (all `CanvasTexture`, `SRGBColorSpace`). `dispose()` frees all four once. */
export interface ProceduralTextures extends Disposable {
  bark: Texture;
  leaf: Texture;
  petal: Texture;
  glow: Texture;
}

/** Shared wind clock. `uniforms` is one object reused by every wind material. */
export interface WindHandle {
  readonly uniforms: { uWindTime: { value: number } };
  update(tSec: number): void;
  setMotionScale(s: number, immediate?: boolean): void;
  readonly motionTime: number;
}

export interface TreesHandle extends Disposable {
  trunks: Mesh;
  canopy: InstancedMesh;
  treeline: InstancedMesh;
  update(tSec: number): void;
  setQuality(q: ResolvedQuality): void;
}

export interface GrassHandle extends Disposable {
  grass: InstancedMesh;
  flowers: InstancedMesh;
  update(tSec: number): void;
  setQuality(q: ResolvedQuality): void;
}

export interface FaunaHandle extends Disposable {
  pebbles: InstancedMesh;
  rocks: InstancedMesh;
  butterflies: InstancedMesh;
  leaves: InstancedMesh;
  motes: Points;
  update(tSec: number): void;
  setQuality(q: ResolvedQuality): void;
  setMotionScale(s: number, immediate?: boolean): void;
}

export interface Metrics {
  fps: number;
  drawCalls: number;
  triangles: number;
  geometries: number;
  textures: number;
  quality: ResolvedQuality;
  pixelRatio: number;
  frame: number;
}

export interface AppContract {
  scene: Scene;
  camera: PerspectiveCamera;
  renderer: WebGLRenderer;
  stepFrame(timeMs: number): void;
  stopLoop(): void;
  startLoop(): void;
  setQuality(mode: QualityMode): void;
  getMetrics(): Metrics;
  ready: boolean;
}

declare global {
  interface Window {
    __app: AppContract;
  }
}

/** Wraps `fn` so it runs at most once; later calls do nothing. */
export function once(fn: () => void): () => void {
  let done = false;
  return () => {
    if (done) return;
    done = true;
    fn();
  };
}
