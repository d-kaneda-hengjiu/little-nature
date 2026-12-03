import type {
  DirectionalLight,
  HemisphereLight,
  Mesh,
  PerspectiveCamera,
  Scene,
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
