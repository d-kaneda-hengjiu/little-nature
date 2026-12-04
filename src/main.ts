import { PerspectiveCamera, Scene, type WebGLRenderer } from 'three';
import { CORRIDOR_BOOT } from './math/cameraCorridor';
import { buildAmbientFauna } from './scene/ambientFauna';
import { buildCreekWater } from './scene/creekWater';
import { buildInstancedGrass } from './scene/instancedGrass';
import { createProceduralTextures } from './scene/proceduralTextures';
import { createRenderer, MAX_PIXEL_RATIO, resolveQuality } from './scene/renderer';
import { buildSkyLighting } from './scene/skyLighting';
import { buildTerrain } from './scene/terrainMesh';
import { buildTreesFoliage } from './scene/treesFoliage';
import {
  once,
  type AppContract,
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
  buildTerrain(scene);
  const water = buildCreekWater(scene, quality);
  const flora = buildFlora(scene, quality);

  function applyQuality(next: ResolvedQuality): void {
    if (next === quality) return;
    quality = next;
    water.setQuality(next);
    sky.resize(next);
    if (flora) {
      flora.trees.setQuality(next);
      flora.grass.setQuality(next);
      flora.fauna.setQuality(next);
    }
  }

  /**
   * Eases (or, with `immediate`, sets) the wind and fauna motion speed. Not on AppContract;
   * spec 03 calls it for prefers-reduced-motion.
   */
  function setMotionScale(s: number, immediate = false): void {
    if (!flora) return;
    flora.wind.setMotionScale(s, immediate);
    flora.fauna.setMotionScale(s, immediate);
  }
  const motion = { setMotionScale };
  void motion;

  if (flora) {
    const disposeFlora = once(() => {
      flora.fauna.dispose();
      flora.grass.dispose();
      flora.trees.dispose();
      flora.textures.dispose();
    });
    window.addEventListener('pagehide', (event) => {
      if (!event.persisted) disposeFlora();
    });
  }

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
    startLoop(): void {
      userWantsLoop = true;
      resumeIfWanted(); // while the context is lost, the restore handler starts it later
    },
    stopLoop(): void {
      userWantsLoop = false;
      haltLoop();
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
      };
    },
  };

  stepFrame(0); // warm-up frame: compiles shaders and fills the shadow map
  app.ready = true;
  loading?.classList.add('ready');
  window.__app = app;
  app.startLoop();
}

boot();
