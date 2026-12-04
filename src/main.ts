import { Euler, PerspectiveCamera, Scene, type Camera, type WebGLRenderer } from 'three';
import { createSoundscape, type SoundscapeApi } from './audio/soundscape';
import { createAmbientRig } from './camera/ambientRig';
import type { CameraPose } from './math/audioMath';
import { CORRIDOR_BOOT } from './math/cameraCorridor';
import { isMood, localClockHours, parseEnvironmentQuery } from './math/environment';
import { composeExposure } from './math/environmentLook';
import { buildAmbientFauna } from './scene/ambientFauna';
import { buildCreekWater } from './scene/creekWater';
import { createEnvironment } from './scene/environment';
import { buildInstancedGrass } from './scene/instancedGrass';
import { createProceduralTextures } from './scene/proceduralTextures';
import { createRenderer, MAX_PIXEL_RATIO, resolveQuality } from './scene/renderer';
import { buildSkyLighting } from './scene/skyLighting';
import { buildTerrain } from './scene/terrainMesh';
import { buildTreesFoliage } from './scene/treesFoliage';
import { createWeatherFx } from './scene/weatherFx';
import {
  once,
  type AppContract,
  type EnvironmentApi,
  type ExperienceApi,
  type FaunaHandle,
  type GrassHandle,
  type Metrics,
  type ProceduralTextures,
  type QualityMode,
  type ResolvedQuality,
  type TreesHandle,
  type WindHandle,
} from './scene/types';
import { createWind } from './scene/wind';

/** Largest frame delta fed to the simulation, in seconds. */
const MAX_DT = 0.05;
/** Weight of the newest sample in the frame-rate moving average. */
const FPS_EMA_ALPHA = 0.05;
/** Frame-rate estimate used before any real frames have been timed. */
const INITIAL_FPS = 60;
/** In `auto` mode, fps below this for DOWNGRADE_AFTER_S continuous seconds forces `low`. */
const DOWNGRADE_FPS = 40;
const DOWNGRADE_AFTER_S = 3;
/**
 * Loop time ignored by the downgrade timer after each loop (re)start, so shader compiles,
 * shadow-map fills and the first frames after a resume cannot start the countdown.
 */
const DOWNGRADE_SETTLE_S = 0.5;

/**
 * Experience_API of the ambient rig, set once boot() has created the rig (null before that,
 * or when WebGL 2 is unavailable). Deliberately not on `window.__app`. Later specs (06, 07) should
 * receive this handle from boot() by injection, as the soundscape does, rather than importing this entry module, which
 * would create an import cycle and re-run boot().
 */
export let experience: ExperienceApi | null = null;

/**
 * Soundscape_API of the procedural soundscape (spec 04), set once boot() has created it (null
 * before that, or when WebGL 2 is unavailable). Deliberately not on `window.__app`; like
 * `experience`, spec 06 should receive it from boot() by injection rather than importing this
 * entry module.
 */
export let soundscape: SoundscapeApi | null = null;

/**
 * Environment_API (spec 06: time of day, weather, wind), set once boot() has created the
 * environment (null before that, or when WebGL 2 is unavailable). Deliberately not on
 * `window.__app` (only the thin `setMood` is); spec 07 receives it from boot() by injection.
 */
export let environment: EnvironmentApi | null = null;

/** The wall clock is read at most once per this many milliseconds (real-clock auto mode). */
const CLOCK_READ_INTERVAL_MS = 1000;

/**
 * Local wall-clock hours, re-read at most once per second. Between reads the cached value is
 * returned; the hours channel glides toward it, so a 1 s step of 1/3600 h is invisible.
 */
function createClockHours(): () => number {
  let readAt = Number.NEGATIVE_INFINITY;
  let hours = Number.NaN;
  return () => {
    const now = Date.now();
    if (now - readAt >= CLOCK_READ_INTERVAL_MS || now < readAt) {
      readAt = now;
      hours = localClockHours(now, new Date(now).getTimezoneOffset());
    }
    return hours;
  };
}

/** User gestures that may unlock Web Audio under browser autoplay policies. */
const UNLOCK_EVENTS = ['pointerdown', 'keydown', 'touchend'] as const;

/** Scratch Euler reused by readYaw, so the per-frame pose read allocates nothing. */
const scratchEuler = new Euler(0, 0, 0, 'YXZ');

/**
 * Camera yaw in radians about world +Y (YXZ order, yaw 0 looking toward -Z), matching the
 * convention of rigMath.ts and audioMath.creekControl.
 */
function readYaw(camera: Camera): number {
  return scratchEuler.setFromQuaternion(camera.quaternion, 'YXZ').y;
}

const FALLBACK_TEXT =
  'Little Nature needs WebGL 2, which this browser or device does not provide.';

function showFallback(loading: HTMLElement | null): void {
  if (loading) loading.textContent = FALLBACK_TEXT;
}

/**
 * True when the browser can create a WebGL 2 context. Probes a throwaway canvas so the
 * stage canvas's context is created only once, by WebGLRenderer, with its own attributes.
 */
function hasWebGL2(): boolean {
  try {
    const gl = document.createElement('canvas').getContext('webgl2');
    if (!gl) return false;
    gl.getExtension('WEBGL_lose_context')?.loseContext();
    return true;
  } catch {
    return false;
  }
}

interface Flora {
  textures: ProceduralTextures;
  wind: WindHandle;
  trees: TreesHandle;
  grass: GrassHandle;
  fauna: FaunaHandle;
}

/**
 * Builds the flora and fauna layers. Returns null (after one warning) when the procedural
 * textures cannot be created, so the spec 01 scene still boots without them.
 */
function buildFlora(scene: Scene, q: ResolvedQuality): Flora | null {
  let textures: ProceduralTextures;
  try {
    textures = createProceduralTextures();
  } catch (err) {
    console.warn(`flora disabled: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
  const wind = createWind();
  const trees = buildTreesFoliage(scene, textures, wind, q);
  const grass = buildInstancedGrass(scene, textures, wind, q);
  const fauna = buildAmbientFauna(scene, textures, q);
  return { textures, wind, trees, grass, fauna };
}

function boot(): void {
  const canvas = document.querySelector<HTMLCanvasElement>('#stage');
  const loading = document.querySelector<HTMLElement>('#loading');
  if (!canvas || !hasWebGL2()) {
    showFallback(loading);
    return;
  }

  let renderer: WebGLRenderer;
  try {
    renderer = createRenderer(canvas);
  } catch {
    showFallback(loading);
    return;
  }
  const gl = renderer.getContext() as WebGL2RenderingContext;

  const scene = new Scene();
  const camera = new PerspectiveCamera(55, 1, 0.1, 600);
  camera.position.set(...CORRIDOR_BOOT.position); // same pose as spec 01
  camera.lookAt(...CORRIDOR_BOOT.target);

  // Quality state. `mode` is the requested mode; the auto-downgrade only applies to `auto`.
  let mode: QualityMode = 'auto';
  let fpsEma = INITIAL_FPS;
  let quality: ResolvedQuality = resolveQuality(mode, gl, fpsEma);
  // One-way latch: once set, `auto` always resolves to `low` (no flapping back to `high`).
  let autoDowngraded = false;
  let lowFpsSeconds = 0; // continuous loop time with fpsEma below DOWNGRADE_FPS
  let settleSeconds = 0; // loop time since the last (re)start, capped at DOWNGRADE_SETTLE_S

  const sky = buildSkyLighting(scene, renderer, quality);
  const terrain = buildTerrain(scene);
  const water = buildCreekWater(scene, quality, renderer); // also sets the transmission scale
  const flora = buildFlora(scene, quality);
  const weatherFx = createWeatherFx(scene, quality); // rain streaks, hidden while dry

  function applyQuality(next: ResolvedQuality): void {
    if (next === quality) return;
    quality = next;
    water.setQuality(next);
    env.setQuality(next); // sky (shadow map, stars) and the rain draw range
    if (flora) {
      flora.trees.setQuality(next);
      flora.grass.setQuality(next);
      flora.fauna.setQuality(next);
    }
  }

  /**
   * Eases (or, with `immediate`, sets) the wind and fauna motion speed. Not on AppContract;
   * the ambient rig calls it for prefers-reduced-motion. A no-op when flora is disabled.
   */
  function setMotionScale(s: number, immediate = false): void {
    // The rain fall speed follows directly (the rig may call this from its constructor, before
    // the environment exists; the environment's own setMotionScale only forwards to weatherFx).
    weatherFx.setMotionScale(s);
    if (!flora) return;
    flora.wind.setMotionScale(s, immediate);
    flora.fauna.setMotionScale(s, immediate);
  }

  // The rig writes the boot pose (or the Window_View under reduced motion) at construction and
  // records its Rig_Exposure; main composes it with the environment exposure (below), so the
  // warm-up frame already renders the first glide pose at the right exposure.
  const rig = createAmbientRig(camera, renderer, { setMotionScale });
  experience = rig.api;

  // Plain-number camera pose for the soundscape (which never imports three). One mutable object
  // is reused every frame; the soundscape copies the fields it reads.
  const pose: { x: number; z: number; yaw: number } = { x: 0, z: 0, yaw: 0 };
  function getPose(): CameraPose {
    pose.x = camera.position.x;
    pose.z = camera.position.z;
    pose.yaw = readYaw(camera);
    return pose;
  }

  // Created `locked`: no AudioContext exists until unlock() runs inside a user gesture.
  const sound = createSoundscape({ experience: rig.api, getPose });
  soundscape = sound;

  // Environment (spec 06). Only the handles that exist are passed (flora may be disabled). The URL
  // query (?time=&weather=&wind=&auto=&mood=) is the initial state at rest; the parser is total.
  let search = '';
  try {
    search = window.location.search;
  } catch {
    // keep the default environment
  }
  const env = createEnvironment({
    sky,
    water,
    terrain,
    weatherFx,
    ...(flora ? { wind: flora.wind, trees: flora.trees, fauna: flora.fauna } : {}),
    soundscape: sound,
    clockHours: createClockHours(),
    initial: parseEnvironmentQuery(search),
  });
  environment = env.api;
  /** Last environment exposure written to the renderer (see stepFrame). */
  let writtenEnvExposure = env.exposure;
  renderer.toneMappingExposure = composeExposure(env.exposure, rig.rigExposure);

  // TODO(spec 07): replace these temporary one-shot gesture listeners with the HUD audio hint,
  // which calls soundscape.unlock() itself. They listen on window in the capture phase and never
  // stop propagation, so the gesture that unlocks audio (e.g. a WASD press or a canvas drag) still
  // reaches the rig's manual-camera input.
  function removeUnlockListeners(): void {
    for (const type of UNLOCK_EVENTS) window.removeEventListener(type, onFirstGesture, true);
  }
  function onFirstGesture(): void {
    removeUnlockListeners();
    sound.unlock();
  }
  for (const type of UNLOCK_EVENTS) {
    window.addEventListener(type, onFirstGesture, { capture: true, passive: true });
  }

  const disposeAll = once(() => {
    removeUnlockListeners();
    env.dispose(); // before the handles it writes; also disposes the rain streaks
    weatherFx.dispose(); // idempotent
    environment = null;
    sound.dispose(); // before the rig, so the Experience subscription is released first
    rig.dispose();
    if (flora) {
      flora.fauna.dispose();
      flora.grass.dispose();
      flora.trees.dispose();
      flora.textures.dispose();
    }
  });
  window.addEventListener('pagehide', (event) => {
    if (!event.persisted) disposeAll();
  });

  function resize(): void {
    const w = Math.max(1, canvas!.clientWidth);
    const h = Math.max(1, canvas!.clientHeight);
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, MAX_PIXEL_RATIO));
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
  }
  new ResizeObserver(resize).observe(canvas);
  resize();

  // Loop state.
  let last: number | null = null;
  let running = false;
  let userWantsLoop = true; // false after an explicit stopLoop() from the contract
  let contextLost = false;
  let frame = 0;

  /**
   * Counts continuous low-fps loop time and latches the downgrade after DOWNGRADE_AFTER_S.
   * Only frames driven by the running animation loop count: manual stepFrame calls while
   * stopped (headless scripts) measure the caller's cadence, not rendering speed.
   */
  function trackAutoDowngrade(dt: number): void {
    if (autoDowngraded) return;
    if (mode !== 'auto') {
      lowFpsSeconds = 0; // leaving `auto` breaks the continuous low-fps stretch
      return;
    }
    if (!running || dt <= 0) return;
    if (settleSeconds < DOWNGRADE_SETTLE_S) {
      settleSeconds += dt;
      return;
    }
    if (fpsEma >= DOWNGRADE_FPS) {
      lowFpsSeconds = 0;
      return;
    }
    lowFpsSeconds += dt;
    if (lowFpsSeconds >= DOWNGRADE_AFTER_S) {
      autoDowngraded = true;
      app.setQuality(mode); // re-resolves `auto`, which the latch now pins to `low`
    }
  }

  function stepFrame(timeMs: number): void {
    const dt = last === null ? 0 : Math.min(Math.max((timeMs - last) / 1000, 0), MAX_DT);
    last = timeMs;
    if (dt > 0) fpsEma += (1 / dt - fpsEma) * FPS_EMA_ALPHA;
    trackAutoDowngrade(dt);
    const tSec = timeMs / 1000;
    rig.update(dt, tSec); // writes the camera and updates rigExposure only while driven (user loop on)
    env.update(dt, tSec, camera); // advances the environment and applies its look
    // Composed exposure, after the rig and the environment. While driven (the rig mirrors
    // `userWantsLoop` via setDriven) it is written every frame. After stopLoop() it is written only
    // when the environment exposure changed, so an exposure set by a script for a manual pose
    // survives stepFrame() as before, while a scripted environment transition still shows.
    if (userWantsLoop || env.exposure !== writtenEnvExposure) {
      writtenEnvExposure = env.exposure;
      renderer.toneMappingExposure = composeExposure(env.exposure, rig.rigExposure);
    }
    sound.update(dt, getPose()); // creek proximity and pan; a no-op while locked or dt is 0
    water.update(tSec);
    if (flora) {
      flora.wind.update(tSec);
      flora.trees.update(tSec);
      flora.grass.update(tSec);
      flora.fauna.update(tSec);
    }
    renderer.render(scene, camera);
    frame++;
  }

  function runLoop(): void {
    if (running || contextLost) return;
    running = true;
    last = null; // no catch-up delta after a pause
    lowFpsSeconds = 0; // the downgrade needs 3 s of continuous low fps within one run
    settleSeconds = 0;
    renderer.setAnimationLoop(stepFrame);
  }

  function haltLoop(): void {
    running = false;
    renderer.setAnimationLoop(null);
  }

  /** Runs the loop only if the user has not stopped it, the tab is visible and GL is alive. */
  function resumeIfWanted(): void {
    if (userWantsLoop && !document.hidden) runLoop();
  }

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) haltLoop();
    else resumeIfWanted();
  });

  // WebGLRenderer also listens for these (it calls preventDefault and rebuilds its GL state on
  // restore); we only manage the loop. Restore does not override a user stopLoop() or a hidden tab.
  canvas.addEventListener('webglcontextlost', (event) => {
    event.preventDefault();
    contextLost = true;
    haltLoop();
  });
  canvas.addEventListener('webglcontextrestored', () => {
    contextLost = false;
    resumeIfWanted();
  });

  const app: AppContract = {
    scene,
    camera,
    renderer,
    ready: false,
    stepFrame,
    // Driven_Mode follows the user's loop intent only; visibility and context-loss halts keep
    // it on, and runLoop() resets `last` so the first delta after any resume is 0.
    startLoop(): void {
      userWantsLoop = true;
      rig.setDriven(true);
      resumeIfWanted(); // while the context is lost, the restore handler starts it later
    },
    stopLoop(): void {
      userWantsLoop = false;
      haltLoop();
      rig.setDriven(false); // manual poses set after stopLoop() are not overwritten
    },
    setQuality(m: QualityMode): void {
      mode = m;
      applyQuality(mode === 'auto' && autoDowngraded ? 'low' : resolveQuality(mode, gl, fpsEma));
    },
    getMetrics(): Metrics {
      // info.autoReset is on, so render counts cover the last render() call, including its
      // shadow and transmission passes.
      const { render, memory } = renderer.info;
      return {
        fps: fpsEma,
        drawCalls: render.calls,
        triangles: render.triangles,
        geometries: memory.geometries,
        textures: memory.textures,
        quality,
        pixelRatio: renderer.getPixelRatio(),
        frame,
        envBakes: env.bakes,
      };
    },
    setMood(mood: string): void {
      if (isMood(mood)) env.applyMood(mood); // any other value is ignored
    },
  };

  rig.setDriven(userWantsLoop); // the loop starts right after warm-up
  stepFrame(0); // warm-up frame (dt 0, boot pose): compiles shaders and fills the shadow map
  app.ready = true;
  loading?.classList.add('ready');
  window.__app = app;
  app.startLoop();
}

boot();
