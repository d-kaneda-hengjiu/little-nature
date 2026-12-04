import type {
  Camera,
  Color,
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
import type { MicroBreakPhase } from '../math/microBreak';
import type { EnvironmentLook } from '../math/environmentLook';
import type {
  AutoMode,
  EnvironmentTargets,
  Mood,
  TimeBand,
  TimePreset,
  WeatherPreset,
} from '../math/environment';
import type { BirdActivity } from '../math/birdSong';

export type QualityMode = 'auto' | 'high' | 'low';
export type ResolvedQuality = 'high' | 'low';

/** `dispose()` must be idempotent: the second and later calls are no-ops. */
export interface Disposable {
  dispose(): void;
}

export interface SkyLighting extends Disposable {
  /** The single shadow-casting Key_Light: the sun by day, the moon while the sun is at or below -5°. */
  sun: DirectionalLight;
  hemi: HemisphereLight;
  /** Camera-anchored star field (1,600 High / 800 Low by draw range), hidden while invisible. */
  readonly stars: Points;
  /** The PMREM texture bound as `scene.environment`; the same object after every bake. */
  readonly environment: Texture;
  /** Completed environment bakes, including the initial bake at build. */
  readonly bakes: number;
  /**
   * Factor on the look's environment intensities until the next bake: sky brightness now over
   * the sky brightness of the baked map (1 right after a bake and at rest), so the environment
   * term changes continuously although the map is re-baked stepwise.
   */
  readonly envCompensation: number;
  /**
   * Writes the look: Sky uniforms (cloud `time` advances by `dt * cloudTimeRate`), Key_Light
   * direction at 90 units, color, intensity and shadow intensity, hemisphere, fog,
   * `scene.environmentIntensity`, and the star visibility and camera anchor. No allocation.
   */
  apply(look: EnvironmentLook, camera: Camera | null, dt?: number): void;
  /** Re-bakes the environment in place when `needsRebake` allows it; returns true after a bake. */
  rebakeIfNeeded(look: EnvironmentLook, tSec: number, settled: boolean): boolean;
  /** Resize the sun shadow map for the given quality. */
  resize(q: ResolvedQuality): void;
  /** Shadow map size, star draw range (1,600 / 800) and star point size for the given quality. */
  setQuality(q: ResolvedQuality): void;
}

export interface TerrainHandle extends Disposable {
  mesh: Mesh;
  /** Wet look: roughness 0.95 -> 0.70 and albedo x [1, 0.88] as wetness goes 0 -> 1. No allocation. */
  setWetness(w: number): void;
}

export interface WaterHandle extends Disposable {
  mesh: Mesh;
  /**
   * Uniform objects shared by both quality materials (survive `setQuality`): rain ripple strength
   * in [0, 1], ripple time in s (advanced by `update`), Low rim color (linear RGB).
   */
  readonly uniforms: {
    readonly uRippleStrength: { value: number };
    readonly uRippleTime: { value: number };
    readonly uRimColor: { value: Color };
  };
  update(tSec: number): void;
  setQuality(q: ResolvedQuality): void;
  /**
   * Rain-ring ripple strength (clamped to [0, 1]; 0 leaves the normal exactly unchanged), Low rim
   * color (linear RGB) and environment intensity. Keeps `scene.environment` as the bound `envMap`.
   */
  setLook(rippleStrength: number, rimColor: ArrayLike<number>, envIntensity: number): void;
}

/** Procedural canvas textures (all `CanvasTexture`, `SRGBColorSpace`). `dispose()` frees all five once. */
export interface ProceduralTextures extends Disposable {
  bark: Texture;
  leaf: Texture;
  /** Butterfly wing texture (spec 02). */
  petal: Texture;
  glow: Texture;
  /** 256 x 128 Flower_Atlas (spec 08): heads in cells 0 to 4, opaque white stem cell 5. */
  flowerAtlas: Texture;
}

/** Shared wind clock. `uniforms` is one object reused by every wind material. */
export interface WindHandle {
  /** `uWindTime`: rate-integrated wind phase. `uWindAmp`: windAmpGain(s) x reducedWindFactor(motion scale). */
  readonly uniforms: { uWindTime: { value: number }; uWindAmp: { value: number } };
  update(tSec: number): void;
  setMotionScale(s: number, immediate?: boolean): void;
  /** Wind_Strength in [0, 1] (clamped; non-finite ignored). 0.5 keeps today's wind exactly. */
  setStrength(s: number): void;
  readonly motionTime: number;
}

export interface TreesHandle extends Disposable {
  trunks: Mesh;
  canopy: InstancedMesh;
  treeline: InstancedMesh;
  update(tSec: number): void;
  setQuality(q: ResolvedQuality): void;
  /** Wet bark: roughness lowered by up to 0.20 and albedo x [1, 0.88]. No allocation. */
  setWetness(w: number): void;
  /** Linear-RGB multiplier on the unlit treeline colors; [1, 1, 1] keeps today's look. */
  setTreelineTint(rgb: readonly [number, number, number]): void;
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
  /** 64 additive fireflies; hidden while the firefly visibility is 0. */
  fireflies: Points;
  update(tSec: number): void;
  setQuality(q: ResolvedQuality): void;
  setMotionScale(s: number, immediate?: boolean): void;
  /** Wet look on rocks and pebbles (roughness and albedo), wetness in [0, 1]. */
  setWetness(w: number): void;
  /**
   * Wind_Strength in [0, 1], daylight factor (look.daylight, already includes 1 - rain),
   * firefly visibility in [0, 1] and rain in [0, 1].
   */
  setEnvironment(wind: number, daylight: number, fireflies: number, rain: number): void;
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
  /** Completed environment (PMREM) bakes, including the initial bake (diagnostic, spec 06). */
  envBakes: number;
}

/** Experience_Event names emitted by the ambient rig, in emission order during `update`. */
export type ExperienceEventType =
  | 'glide-paused'
  | 'reduced-motion'
  | 'microbreak-start'
  | 'microbreak-phase'
  | 'microbreak-complete'
  | 'microbreak-cancel'
  | 'mode-changed';

/** Camera mode: automatic glide, manual walk/look, or the smooth rejoin back to the glide. */
export type CameraMode = 'auto' | 'manual' | 'returning';

export interface ExperienceEvent {
  readonly type: ExperienceEventType;
  /** Present only on `microbreak-phase`. */
  readonly phase?: MicroBreakPhase;
}

export interface ExperienceState {
  readonly paused: boolean;
  readonly reduced: boolean;
  /** Current camera mode; every transition emits `mode-changed`. */
  readonly mode: CameraMode;
  /** Current glide speed in units/s. */
  readonly speed: number;
  /** Arc_Fraction in [0, 1). */
  readonly arcFraction: number;
  readonly exposure: number;
  readonly microBreak: {
    readonly active: boolean;
    readonly phase: MicroBreakPhase;
    readonly elapsed: number;
    readonly remaining: number;
  };
}

/** Experience_API handed to specs 04 and 05 through a module-scope variable in `main.ts`. */
export interface ExperienceApi {
  setGlidePaused(paused: boolean): void;
  isGlidePaused(): boolean;
  startMicroBreak(): void;
  cancelMicroBreak(): void;
  getState(): ExperienceState;
  /** Adds a listener; returns an unsubscribe closure. */
  subscribe(listener: (e: ExperienceEvent) => void): () => void;
}

export interface AmbientRigDeps {
  setMotionScale(s: number, immediate?: boolean): void;
}

export interface AmbientRig extends ExperienceApi, Disposable {
  /** Orchestrator: true while the user loop runs; the rig writes nothing while false. */
  setDriven(driven: boolean): void;
  /** Called from `stepFrame` with the clamped frame delta. */
  update(dt: number, tSec: number): void;
  /** The Experience_API view of this rig, stored by `main.ts`. */
  readonly api: ExperienceApi;
  /**
   * Rig_Exposure of the last written pose: 0.72 at rest, plus the micro-break swell, cancel ease
   * and Fade_Cut. The rig never writes `renderer.toneMappingExposure` (spec 06 Requirement 5.5).
   */
  readonly rigExposure: number;
}

/** Read-only view of the environment for spec 07 (Requirement 14.11). */
export interface EnvironmentSnapshot {
  readonly hours: number;
  readonly band: TimeBand;
  readonly sunElevationDeg: number;
  /** `clear = 1 - max(overcast, mist, rain)`. */
  readonly weather: { readonly overcast: number; readonly mist: number; readonly rain: number; readonly clear: number };
  readonly wind: number;
  readonly wetness: number;
  readonly targets: EnvironmentTargets;
  readonly auto: AutoMode;
  readonly transitioning: boolean;
  readonly birdActivity: BirdActivity;
}

export type EnvironmentEventType =
  | 'targets-changed'
  | 'auto-mode-changed'
  | 'transition-start'
  | 'transition-end'
  | 'band-changed';

export interface EnvironmentEvent {
  readonly type: EnvironmentEventType;
  /** Present only on `band-changed`. */
  readonly band?: TimeBand;
}

/** Environment_API handed from `boot()` to spec 07; NOT on AppContract (Requirement 14.1). */
export interface EnvironmentApi {
  getState(): EnvironmentSnapshot;
  /** Adds a listener; returns an unsubscribe closure. */
  subscribe(listener: (e: EnvironmentEvent) => void): () => void;
  /** Time_Preset or finite hours (wrapped into [0, 24)); switches the auto mode to `off`. */
  setTimeOfDay(t: TimePreset | number): void;
  setWeather(w: WeatherPreset): void;
  /** Finite strength, clamped to [0, 1]. */
  setWind(strength: number): void;
  setAutoMode(mode: AutoMode): void;
  applyMood(mood: Mood): void;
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
  /** Eases the environment to a Mood bundle; any value that is not a Mood is ignored. */
  setMood(mood: string): void;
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
