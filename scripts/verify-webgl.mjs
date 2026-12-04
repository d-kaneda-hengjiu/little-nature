#!/usr/bin/env node
// Headless WebGL smoke test for the built single-file app.
// Serves dist/index.html on localhost, loads it in headless Chromium (SwiftShader fallback),
// waits for #loading.ready, then drives window.__app through 4 viewpoints at both `high` and
// `low` quality inside one page.evaluate() call. Fails on console errors, page errors,
// WebGL/GLSL warnings, a near-uniform frame, or a draw call / triangle budget overrun. JPEG captures go to tmp/shots/.
// Also prints a box-counting fractal dimension estimate per shot; that report never fails the run.
// Then runs the spec 03 glide checks: passive glide, reduced-motion Window_View (with a
// `high-window` capture) and resume, each 120 driven frames at 50 ms steps.
//
// Then runs the spec 05 checks (Requirements 2.1, 2.2, 3.5, 10.4-10.6): vegetation coverage shots
// at sampled corridor points (green-detail ratio, hard grass edge, budgets) at High and Low, and a
// scripted manual walk driven by synthetic keyboard and pointer events (forward motion, drag look,
// trunk push-out, band boundary, idle return to the glide). Corridor points, spline, trunk
// obstacles and corridor distance come from the real src/math modules, bundled on the fly with
// rolldown and injected into the page as window.__lnMath (the app bundle and AppContract are untouched).
//
// `--budget` (spec 05, Requirement 2.3-2.6) replaces all of the above with a measurement run:
// it adds an escalating synthetic triangle load to the real scene at High and Low, times
// synchronized frames, and reports the sustainable triangle count and a proposed shipped budget.
// It never changes the enforced budgets. The log is also written to tmp/budget.log.
//
// Spec 06 (Requirements 16.2, 16.4, 17.1-17.6): the default run also renders every Time_Preset and
// Weather_Preset through the URL query at High (night and rain also at Low): non-blank, budgets, no
// GL errors, night mean luma >= 14, rain >= 1,000 lines and a changing upper frame. Then it steps
// setMood('quiet-night') from the default at 50 ms for 40 s with the loop stopped and fails on a
// frame-to-frame mean luma change above 2.0 or a bake frame above 2 x its neighbours + 0.5. JPEGs go
// to tmp/shots/env-*.jpg. `--budget` adds the environment section (preset and transition p95 against
// the default, bake median) and appends it to tmp/budget.log.
//
// Spec 07 (Requirements 13.1, 13.4, 14.1, 14.4, 15.1-15.7): on a fresh page, the default run checks
// the App_Contract key set, #hud and every named control at #loading.ready, the auto-hide (hidden
// after Boot_Reveal + 1 s, shown after a 20 px mouse move), the trusted Space / Q / M / B keys
// (pause holds the camera, quality cycle, mute, micro-break), that Space and Q do nothing with
// #hud-wind focused, the soft-rain URL sync, and equal draw calls and triangles for the same stopped
// frame with the HUD shown and hidden. A second page forces getContext('webgl2') to null and
// checks the Fallback_Message, no #hud and no AudioContext after a click.
//
// Spec 08 (Requirements 12.1-12.3, 13.1, 13.2, 14.1-14.3, 16.1-16.4): on a fresh page, the default run
// renders the Meadow_Shots (meadow-path, meadow-tussock, meadow-drift; poses from window.__lnMath)
// at High and Low into tmp/shots/meadow-<name>-<quality>.jpg, fails on GL errors, near-uniform
// frames and budgets, and gates every Standard_Shot and Meadow_Shot against MEADOW_BASELINE (draw
// calls equal, triangles <= +0.5 %, boot luma +-4.0 and Green_Share +-0.02). It checks the mesh
// census (one `grass` of 25,000, one `wildflowers` of 800) and the wind motion of meadow-tussock at
// High over 500 ms of app clock, and prints Fractal_D before / now with `D regression` notes (never
// a failure), appending the D table to tmp/meadow-report.log. `--budget` adds, after the unchanged
// spec 06 section, a same-run p95 comparison of the default High page against the spec 07
// reference build (REFERENCE_COMMIT, built from `git archive` into tmp/budget-ref/ and cached by
// commit hash, served at /ref/): interleaved rounds on fresh pages, gated on the medians of the
// per-round p95 values at reference + max(0.5 ms, 8 %). Without a reference build it warns and
// falls back to the fixed BASELINE_P95_MS.
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { build } from 'rolldown';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DIST_HTML = resolve(ROOT, 'dist/index.html');
const SHOTS_DIR = resolve(ROOT, 'tmp/shots');
/** Minimum luminance standard deviation (0..255) for a frame to count as non-blank. */
const MIN_LUMA_STDDEV = 4;
const READY_TIMEOUT_MS = 60_000;
const VIEWPORT = { width: 960, height: 540 };
/** Console warnings matching this are treated as failures. */
const GL_WARNING = /webgl|glsl|shader|GL_INVALID|THREE\./i;
/**
 * Driver performance note caused by this script's own toDataURL() readback (seen on
 * SwiftShader). It is not an app error, so it is the only GL warning allowed through.
 */
const GL_READBACK_NOTE = /GL Driver Message \(OpenGL, Performance,.*GPU stall due to ReadPixels/;

// Viewpoints in world units (terrain spans x, z in [-120, 120], heights about [-1.05, 7.2]).
// `null` position keeps the boot pose set by main.ts.
const VIEWPOINTS = [
  { name: 'boot', position: null, target: null, t: 1000 },
  { name: 'overview', position: [0, 28, 70], target: [0, 0, 0], t: 2500 },
  { name: 'upstream', position: [-30, 12, -20], target: [0, 1.5, -80], t: 4000 },
  // Under the hero canopy, looking up into the crown (Prospect-Refuge "refuge" view).
  { name: 'refuge', position: [6.8, 2.0, -26], target: [14.9, 7.0, -22], t: 5500 },
];
const QUALITIES = ['high', 'low'];
/**
 * Per-frame budgets (spec 02, Requirement 13). getMetrics() reads renderer.info after one
 * stepFrame(); info.autoReset clears it at the start of render(), and the shadow and
 * transmission passes run inside that same render() call, so the counts cover a full frame.
 */
const DRAW_CALL_BUDGET = { high: 32, low: 20 };
const TRIANGLE_BUDGET = { high: 800_000, low: 260_000 };

// Glide checks (spec 03, Requirement 11). Each block runs inside one page.evaluate() so no
// requestAnimationFrame callback interleaves with the synthetic 50 ms steps.
const GLIDE_FRAMES = 120;
const GLIDE_STEP_MS = 50;
const GLIDE_QUALITY = 'high';
const GLIDE_MIN_DISPLACEMENT = 1.0;
const GLIDE_MAX_ROLL_RAD = 1e-6;
const GLIDE_MAX_FRAME_ROT_DEG = 1.0;
/**
 * Window_View from src/math/cameraMath.ts (corridor control point 5, yaw 70 deg, pitch 1.5 deg).
 * The .mjs script cannot import the TypeScript module, so the values are copied at full precision.
 */
const WINDOW_VIEW = {
  position: [6.75761132076989, 1.9496422705997989, -28],
  yawDeg: 70,
  pitchDeg: 1.5,
};
const WINDOW_POS_TOL = 1e-3;
const WINDOW_ANGLE_TOL_DEG = 0.01;
const EXPOSURE_BASELINE = 0.72;
const EXPOSURE_TOL = 1e-6;

// Budget measurement mode (spec 05, Task 1.1). Opt-in via `--budget`; the default run ignores it.
const BUDGET_MODE = process.argv.includes('--budget');
const BUDGET_LOG = resolve(ROOT, 'tmp/budget.log');
/** A typical laptop window; DPR 2 is clamped to the shipped 1.75 cap by main.ts. */
const BUDGET_VIEWPORT = { width: 1440, height: 900 };
const BUDGET_DPR = 2;
/** 60 fps with 40 % headroom: a frame must finish within 60 % of 16.67 ms. */
const BUDGET_TARGET_MS = (1000 / 60) * 0.6;
/** Weaker integrated GPUs are assumed this many times slower than the dev machine (design.md). */
const BUDGET_SAFETY_FACTOR = 3;
const BUDGET_DEV_MACHINE = 'Apple M5';
/** Synthetic blade: 3 stacked quads = 6 triangles, like a spec 02 grass blade. */
const BUDGET_TRIS_PER_BLADE = 6;
/** Synthetic triangles submitted per draw (before the shadow and transmission passes repeat it). */
const BUDGET_STEPS = [0, 100_000, 200_000, 400_000, 600_000, 800_000, 1_200_000, 1_600_000, 2_400_000, 3_200_000, 4_800_000];
const BUDGET_MAX_SYNTHETIC = BUDGET_STEPS[BUDGET_STEPS.length - 1];
const BUDGET_BISECT_ITERS = 4;
const BUDGET_WARMUP_FRAMES = 8;
const BUDGET_TIMED_FRAMES = 90;
const TRANSMISSION_FINDING = [
  'Transmission pass (three r187, WebGLRenderer.js): renderTransmissionPass(opaqueObjects, ..., camera)',
  '  re-renders every opaque object with the same camera as the main pass (line 1795); the only',
  '  per-object filter in both passes is object.layers.test(camera.layers) (lines 1877, 2104, 2158), and no',
  '  callback runs between the two passes, so there is no clean per-object opt-out: a mesh cannot be in',
  '  the main image but skipped by the transmission re-render.',
  '  renderer.transmissionResolutionScale (lines 298, 2057) only scales the transmission render target, so it',
  '  saves fill rate but leaves submitted geometry and renderer.info.triangles unchanged.',
  '  Decision D2: keep transmission in High (Requirement 2.6); Low uses MeshStandardMaterial water and has',
  '  no transmission pass.',
];

/**
 * Runs `frames` driven frames in the page: startLoop() (Driven_Mode on, `last` reset so the first
 * delta is 0), synchronous stepFrame() calls at strictly increasing synthetic times 50 ms apart,
 * then stopLoop(). The animation loop's own rAF callback cannot run inside this synchronous block.
 * Returns pose statistics and, with `capture`, a JPEG of the last frame plus its metrics.
 */
async function driveFrames(page, { frames, stepMs, quality, capture }) {
  return page.evaluate(
    async ({ frames, stepMs, quality, capture }) => {
      const app = window.__app;
      const cam = app.camera;
      const gl = app.renderer.getContext();
      app.setQuality(quality);
      /** View angles from a quaternion in three's 'YXZ' Euler order (yaw Y, pitch X, roll Z). */
      function anglesYXZ(q) {
        const { x, y, z, w } = q;
        const m13 = 2 * (x * z + w * y);
        const m33 = 1 - 2 * (x * x + y * y);
        const m23 = 2 * (y * z - w * x);
        const m21 = 2 * (x * y + w * z);
        const m22 = 1 - 2 * (x * x + z * z);
        return {
          yaw: Math.atan2(m13, m33),
          pitch: Math.asin(-Math.max(-1, Math.min(1, m23))),
          roll: Math.atan2(m21, m22),
        };
      }
      app.startLoop();
      const t0 = performance.now();
      // Frame 0 has delta 0: the rig rewrites its own pose over any manual pose left by the
      // viewpoint captures, so all statistics are measured from this first driven frame.
      app.stepFrame(t0);
      const start = cam.position.clone();
      let prevQ = cam.quaternion.clone();
      let maxRotDeg = 0;
      let maxRoll = 0;
      let glError = 0;
      let dataUrl = null;
      let metrics = null;
      for (let i = 1; i <= frames; i++) {
        app.stepFrame(t0 + i * stepMs);
        const q = cam.quaternion;
        const dot = Math.min(1, Math.abs(prevQ.dot(q)));
        maxRotDeg = Math.max(maxRotDeg, (2 * Math.acos(dot) * 180) / Math.PI);
        maxRoll = Math.max(maxRoll, Math.abs(anglesYXZ(q).roll));
        prevQ = q.clone();
        const e = gl.getError();
        if (e !== 0 && glError === 0) glError = e;
      }
      if (capture) {
        // Same task as the last render, before the drawing buffer is cleared.
        dataUrl = app.renderer.domElement.toDataURL('image/jpeg', 0.85);
        metrics = app.getMetrics();
      }
      const exposure = app.renderer.toneMappingExposure;
      app.stopLoop();
      const end = cam.position;
      const a = anglesYXZ(cam.quaternion);
      let stddev = null;
      if (dataUrl) {
        const img = new Image();
        img.src = dataUrl;
        await img.decode();
        const w = 240;
        const h = Math.max(1, Math.round((img.height / img.width) * w));
        const c = document.createElement('canvas');
        c.width = w;
        c.height = h;
        const ctx = c.getContext('2d', { willReadFrequently: true });
        ctx.drawImage(img, 0, 0, w, h);
        const px = ctx.getImageData(0, 0, w, h).data;
        let sum = 0;
        let sumSq = 0;
        for (let i = 0; i < px.length; i += 4) {
          const l = 0.2126 * px[i] + 0.7152 * px[i + 1] + 0.0722 * px[i + 2];
          sum += l;
          sumSq += l * l;
        }
        const n = w * h;
        stddev = Math.sqrt(Math.max(0, sumSq / n - (sum / n) ** 2));
      }
      return {
        start: [start.x, start.y, start.z],
        end: [end.x, end.y, end.z],
        displacement: start.distanceTo(end),
        yawDeg: (a.yaw * 180) / Math.PI,
        pitchDeg: (a.pitch * 180) / Math.PI,
        maxRotDeg,
        maxRoll,
        exposure,
        glError,
        dataUrl,
        metrics,
        stddev,
      };
    },
    { frames, stepMs, quality, capture },
  );
}

function logGlide(name, r) {
  console.log(
    `[glide/${name}] displacement=${r.displacement.toFixed(3)} maxFrameRot=${r.maxRotDeg.toFixed(4)}deg ` +
      `maxRoll=${r.maxRoll.toExponential(2)}rad end=(${r.end.map((v) => v.toFixed(4)).join(', ')}) ` +
      `yaw=${r.yawDeg.toFixed(4)}deg pitch=${r.pitchDeg.toFixed(4)}deg exposure=${r.exposure.toFixed(6)}`,
  );
  if (r.glError !== 0) failures.push(`glide/${name}: gl.getError() = 0x${r.glError.toString(16)}`);
  if (!(r.maxRoll <= GLIDE_MAX_ROLL_RAD)) {
    failures.push(`glide/${name}: roll ${r.maxRoll.toExponential(2)} rad exceeds ${GLIDE_MAX_ROLL_RAD}`);
  }
}

/** Glide, reduced-motion Window_View and resume checks (spec 03, Requirements 11.1-11.5). */
async function runGlideChecks(page) {
  const opts = { frames: GLIDE_FRAMES, stepMs: GLIDE_STEP_MS, quality: GLIDE_QUALITY };

  // 11.1: the passive glide moves the camera, never rolls and turns slowly.
  const glide = await driveFrames(page, { ...opts, capture: false });
  logGlide('passive', glide);
  if (!(glide.displacement >= GLIDE_MIN_DISPLACEMENT)) {
    failures.push(`glide/passive: displacement ${glide.displacement.toFixed(3)} below ${GLIDE_MIN_DISPLACEMENT}`);
  }
  if (!(glide.maxRotDeg <= GLIDE_MAX_FRAME_ROT_DEG)) {
    failures.push(`glide/passive: per-frame rotation ${glide.maxRotDeg.toFixed(4)} deg exceeds ${GLIDE_MAX_FRAME_ROT_DEG}`);
  }

  // 11.2, 11.3: reduced motion runs the Fade_Cut (3 s) and then holds the Window_View.
  // The cut frame is exempt from the per-frame rotation cap (design D6), so it is only logged.
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const reduced = await driveFrames(page, { ...opts, capture: true });
  logGlide('reduced', reduced);
  const posErr = Math.hypot(...reduced.end.map((v, i) => v - WINDOW_VIEW.position[i]));
  const yawErr = Math.abs(((reduced.yawDeg - WINDOW_VIEW.yawDeg + 540) % 360) - 180);
  const pitchErr = Math.abs(reduced.pitchDeg - WINDOW_VIEW.pitchDeg);
  console.log(
    `[glide/reduced] window view error: position=${posErr.toExponential(2)} yaw=${yawErr.toExponential(2)}deg ` +
      `pitch=${pitchErr.toExponential(2)}deg exposure=${Math.abs(reduced.exposure - EXPOSURE_BASELINE).toExponential(2)}`,
  );
  if (!(posErr <= WINDOW_POS_TOL)) failures.push(`glide/reduced: position off the Window_View by ${posErr}`);
  if (!(yawErr <= WINDOW_ANGLE_TOL_DEG)) failures.push(`glide/reduced: yaw off the Window_View by ${yawErr} deg`);
  if (!(pitchErr <= WINDOW_ANGLE_TOL_DEG)) failures.push(`glide/reduced: pitch off the Window_View by ${pitchErr} deg`);
  if (!(Math.abs(reduced.exposure - EXPOSURE_BASELINE) <= EXPOSURE_TOL)) {
    failures.push(`glide/reduced: exposure ${reduced.exposure} is not ${EXPOSURE_BASELINE}`);
  }
  // 11.3: the window shot passes the same draw-call, triangle and non-blank checks.
  const shot = `${GLIDE_QUALITY}-window`;
  writeFileSync(resolve(SHOTS_DIR, `${shot}.jpg`), Buffer.from(reduced.dataUrl.split(',')[1] ?? '', 'base64'));
  const m = reduced.metrics;
  const callBudget = DRAW_CALL_BUDGET[GLIDE_QUALITY];
  const triBudget = TRIANGLE_BUDGET[GLIDE_QUALITY];
  console.log(
    `[${shot}] resolved=${m.quality} drawCalls=${m.drawCalls}/${callBudget} triangles=${m.triangles}/${triBudget} ` +
      `luma stddev=${reduced.stddev.toFixed(2)} frame=${m.frame} -> tmp/shots/${shot}.jpg`,
  );
  if (m.quality !== GLIDE_QUALITY) failures.push(`${shot}: resolved quality ${m.quality}`);
  if (!(reduced.stddev >= MIN_LUMA_STDDEV)) {
    failures.push(`${shot}: near-zero pixel variance (stddev ${reduced.stddev.toFixed(2)})`);
  }
  if (!(m.drawCalls > 0) || !(m.triangles > 0)) failures.push(`${shot}: nothing drawn`);
  if (!(m.drawCalls <= callBudget)) failures.push(`${shot}: ${m.drawCalls} draw calls exceed budget ${callBudget}`);
  if (!(m.triangles <= triBudget)) failures.push(`${shot}: ${m.triangles} triangles exceed budget ${triBudget}`);

  // 11.4: clearing the preference resumes the glide away from the Window_View.
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  const resume = await driveFrames(page, { ...opts, capture: false });
  logGlide('resume', resume);
  const fromWindow = Math.hypot(...resume.end.map((v, i) => v - WINDOW_VIEW.position[i]));
  console.log(`[glide/resume] distance from window view=${fromWindow.toFixed(3)}`);
  if (!(fromWindow >= GLIDE_MIN_DISPLACEMENT)) {
    failures.push(`glide/resume: moved only ${fromWindow.toFixed(3)} from the Window_View`);
  }
  if (!(resume.maxRotDeg <= GLIDE_MAX_FRAME_ROT_DEG)) {
    failures.push(`glide/resume: per-frame rotation ${resume.maxRotDeg.toFixed(4)} deg exceeds ${GLIDE_MAX_FRAME_ROT_DEG}`);
  }
}

// ---------------------------------------------------------------------------------------------
// Spec 05: corridor coverage shots and the scripted manual walk
// ---------------------------------------------------------------------------------------------

/** Corridor control points sampled for coverage: leg A (2, 5), the far turn, leg B and the near turn. */
const COVERAGE_POINTS = [2, 5, 8, 10, 12, 14, 16, 18];
/**
 * Green-detail ratio (design.md, Verifier): over the lower 55 % of the frame, the fraction of pixels
 * that are green-dominant (G > 1.04 R and G > 1.04 B) AND sit on visible detail (Sobel magnitude of
 * the 0-255 luma above 40). Measured on the raw drawing buffer (gl.readPixels, no JPEG artifacts)
 * at full resolution. Flat green fog or a bare lawn has little gradient; blades, leaves and shrubs
 * have a lot. Bare leg-B shots measured 0.057-0.074 in the design probe, vegetated shots 0.20-0.60.
 */
const GREEN_DETAIL_MIN = 0.12;
/**
 * The threshold is calibrated on High (the design probe's bare/vegetated numbers are High shots).
 * Low draws an 8,000-blade prefix of the 25,000 High blades (32 % density), so its ratio is only
 * reported; Low shots still get the hard-edge and budget checks.
 */
const GREEN_DETAIL_GATED = new Set(['high']);
const GREEN_DOMINANCE = 1.04;
const SOBEL_DETAIL_MIN = 40;
const COVERAGE_LOWER_FRACTION = 0.55;
/**
 * Hard grass edge (design.md): the lower region is split into 10-px horizontal bands and the
 * green-detail ratio is computed per band. A disk-style hard edge shows up as adjacent bands where
 * one is dense (> 0.3) and the other is bare (< 0.03). Checked in both directions.
 */
const EDGE_BAND_PX = 10;
const EDGE_DENSE = 0.3;
const EDGE_BARE = 0.03;

// Manual walk (design.md, Verifier; Requirement 10.6). Every value below that has a source of truth
// in src/math is read from the injected bundle instead; these are only test-script settings.
const WALK_STEP_MS = 50;
const WALK_QUALITY = 'low'; // the kinematics are quality-independent; Low keeps SwiftShader runs short
const WALK_FORWARD_FRAMES = 40; // 2 s holding W
const WALK_MIN_FORWARD = 1.0;
const WALK_STOP_FRAMES = 40; // after key-up: 1 s decelerate + 1 s hold; manual mode stays put
const WALK_STILL_MAX = 1e-3; // max displacement in the hold second (auto would glide ~0.6 units)
const WALK_DRAG_PX = 100; // total horizontal drag
const WALK_DRAG_FRAMES = 10;
const WALK_MIN_DRAG_YAW = 0.2; // rad (100 px x 0.004 rad/px = 0.4 rad expected)
const WALK_STEER_PX_MAX = 30; // per-frame steering drag (30 px x 0.004 = 0.12 rad < 9 deg/frame cap)
const WALK_TRUNK_PRESS_S = 3; // keep pushing into the trunk after reaching it
const WALK_TRUNK_REACH_TOL = 0.3; // final distance must be within radius + this (actually reached)
const WALK_BAND_MAX_S = 30;
const WALK_BAND_PRESS_S = 3;
const WALK_BAND_MIN_REACH = 15; // must actually reach the boundary zone (limit 16)
const WALK_IDLE_EXTRA_S = 60; // return budget after the idle timeout (a 180 deg rejoin takes ~22.5 s)
const WALK_RESUME_S = 3; // glide frames checked after the rejoin
const WALK_ON_SPLINE_TOL = 1e-3; // xz distance to the spline and y to the guarded height
const WALK_MAX_FRAME_MOVE = 0.15; // units per 50 ms frame (3 u/s; walk 1.2, rejoin <= 1.5 + glide 0.65)
const WALK_ROT_EPS_DEG = 1e-3;
const WALK_RESUME_MIN = 0.5; // units glided in WALK_RESUME_S after the rejoin (cruise is 0.50-0.65 u/s)

const VIRTUAL_MATH_ENTRY = '\0verify-webgl-math';
/** Bundles the pure math modules (no three, no DOM) into an IIFE exposing window.__lnMath. */
async function bundleMath() {
  const ts = (p) => JSON.stringify(resolve(ROOT, p));
  const entrySource = [
    `export { CORRIDOR_POINTS, corridorDistance, corridorNearest, sampleCorridor } from ${ts('src/math/cameraCorridor.ts')};`,
    `export { buildCameraSpline, knotArc, KNOTS_PER_SEGMENT, LOOK_AHEAD, GAZE_DROP, sampleSplineByArc, splineTangent } from ${ts('src/math/cameraMath.ts')};`,
    `export { guardedPosition, VIEW_RATE_MAX, MAX_DT } from ${ts('src/math/rigMath.ts')};`,
    `export { buildTrunkObstacles, nearestArc, MANUAL_BAND_LIMIT, MANUAL_BAND_TOL, MANUAL_IDLE_S, RETURN_RAMP_S, MANUAL_WALK_SPEED } from ${ts('src/math/manualCamera.ts')};`,
    `export { placeTrees } from ${ts('src/math/floraPlacement.ts')};`,
    // Spec 08 Meadow_Shots: eye heights above the terrain and the step from the creek onto the grass.
    `export { terrainH, isVegetationAllowed } from ${ts('src/math/terrainHeight.ts')};`,
  ].join('\n');
  const result = await build({
    input: VIRTUAL_MATH_ENTRY,
    cwd: ROOT,
    write: false,
    logLevel: 'warn',
    plugins: [
      {
        name: 'verify-webgl-math',
        resolveId(id) {
          return id === VIRTUAL_MATH_ENTRY ? id : null;
        },
        load(id) {
          return id === VIRTUAL_MATH_ENTRY ? entrySource : null;
        },
      },
    ],
    output: { format: 'iife', name: '__lnMath' },
  });
  const chunk = result.output.find((o) => o.type === 'chunk');
  if (!chunk) throw new Error('rolldown produced no chunk for the math bundle');
  if (/from\s*["']three["']|require\(["']three["']\)/.test(chunk.code)) throw new Error('math bundle pulled in three');
  return chunk.code;
}

/**
 * Coverage shots (Requirements 2.1, 2.2, 3.5, 10.4, 10.5). With the loop stopped the rig writes
 * nothing, so each manual pose survives the render. The pose is the glide's own view at corridor
 * point i: the guarded spline position at that control point's knot, looking at the guarded point
 * LOOK_AHEAD further along the arc, GAZE_DROP lower (the rig's Look_Target).
 */
async function captureCoverage(page) {
  return page.evaluate(
    async (o) => {
      const app = window.__app;
      const M = window.__lnMath;
      if (!M) throw new Error('window.__lnMath is missing');
      app.stopLoop();
      const cam = app.camera;
      const gl = app.renderer.getContext();
      const spline = M.buildCameraSpline();
      const W = gl.drawingBufferWidth;
      const H = gl.drawingBufferHeight;
      const px = new Uint8Array(W * H * 4);

      /** Green-detail metrics of the current drawing buffer (read in the render task). */
      function analyze() {
        gl.readPixels(0, 0, W, H, gl.RGBA, gl.UNSIGNED_BYTE, px);
        // Flip to top-down rows; luma and green-dominance per pixel.
        const luma = new Float32Array(W * H);
        const green = new Uint8Array(W * H);
        for (let y = 0; y < H; y++) {
          const src = (H - 1 - y) * W * 4;
          for (let x = 0; x < W; x++) {
            const i = src + x * 4;
            const r = px[i], g = px[i + 1], b = px[i + 2];
            const j = y * W + x;
            luma[j] = 0.2126 * r + 0.7152 * g + 0.0722 * b;
            green[j] = g > o.dominance * r && g > o.dominance * b ? 1 : 0;
          }
        }
        const y0 = Math.max(1, Math.floor(H * (1 - o.lowerFraction)));
        const bands = [];
        let hits = 0;
        let total = 0;
        let bandHits = 0;
        let bandTotal = 0;
        for (let y = y0; y < H - 1; y++) {
          for (let x = 1; x < W - 1; x++) {
            const i = y * W + x;
            total++;
            bandTotal++;
            if (green[i]) {
              const tl = luma[i - W - 1], tc = luma[i - W], tr = luma[i - W + 1];
              const ml = luma[i - 1], mr = luma[i + 1];
              const bl = luma[i + W - 1], bc = luma[i + W], br = luma[i + W + 1];
              const gx = tr + 2 * mr + br - tl - 2 * ml - bl;
              const gy = bl + 2 * bc + br - tl - 2 * tc - tr;
              if (Math.hypot(gx, gy) > o.sobelMin) {
                hits++;
                bandHits++;
              }
            }
          }
          if ((y - y0 + 1) % o.bandPx === 0) {
            bands.push(bandHits / bandTotal);
            bandHits = 0;
            bandTotal = 0;
          }
        }
        if (bandTotal > 0) bands.push(bandHits / bandTotal);
        let maxJump = 0;
        let hardEdges = 0;
        for (let k = 1; k < bands.length; k++) {
          const a = bands[k - 1], b = bands[k];
          maxJump = Math.max(maxJump, Math.abs(a - b));
          if (Math.max(a, b) > o.dense && Math.min(a, b) < o.bare) hardEdges++;
        }
        return {
          ratio: hits / total,
          bandMin: Math.min(...bands),
          bandMax: Math.max(...bands),
          maxJump,
          hardEdges,
        };
      }

      const shots = [];
      let t = 50_000;
      for (const q of o.qualities) {
        app.setQuality(q);
        for (const i of o.points) {
          const arc = M.knotArc(spline, i * M.KNOTS_PER_SEGMENT);
          const p = M.guardedPosition(spline, arc);
          const a = M.guardedPosition(spline, arc + M.LOOK_AHEAD);
          cam.position.set(p.x, p.y, p.z);
          cam.lookAt(a.x, a.y - M.GAZE_DROP, a.z);
          cam.updateMatrixWorld();
          app.stepFrame((t += 1000));
          const metrics = analyze(); // same task as the render, before the buffer is cleared
          const dataUrl = app.renderer.domElement.toDataURL('image/jpeg', 0.85);
          const m = app.getMetrics();
          const cp = M.CORRIDOR_POINTS[i];
          shots.push({
            quality: q,
            resolved: m.quality,
            point: i,
            corridor: [cp.x, cp.y, cp.z],
            position: [p.x, p.y, p.z],
            target: [a.x, a.y - M.GAZE_DROP, a.z],
            drawCalls: m.drawCalls,
            triangles: m.triangles,
            glError: gl.getError(),
            ...metrics,
            dataUrl,
          });
        }
      }
      return { size: [W, H], shots };
    },
    {
      qualities: QUALITIES,
      points: COVERAGE_POINTS,
      dominance: GREEN_DOMINANCE,
      sobelMin: SOBEL_DETAIL_MIN,
      lowerFraction: COVERAGE_LOWER_FRACTION,
      bandPx: EDGE_BAND_PX,
      dense: EDGE_DENSE,
      bare: EDGE_BARE,
    },
  );
}

function reportCoverage(r) {
  console.log(`[coverage] drawing buffer ${r.size.join('x')}; lower ${Math.round(COVERAGE_LOWER_FRACTION * 100)}% analyzed`);
  for (const s of r.shots) {
    const nn = String(s.point).padStart(2, '0');
    const name = `coverage-p${nn}-${s.quality}`;
    writeFileSync(resolve(SHOTS_DIR, `${name}.jpg`), Buffer.from(s.dataUrl.split(',')[1] ?? '', 'base64'));
    const callBudget = DRAW_CALL_BUDGET[s.quality];
    const triBudget = TRIANGLE_BUDGET[s.quality];
    console.log(
      `[${name}] corridor=(${s.corridor.map((v) => v.toFixed(2)).join(', ')}) ` +
        `greenDetail=${s.ratio.toFixed(3)}${GREEN_DETAIL_GATED.has(s.quality) ? `/${GREEN_DETAIL_MIN}` : ' (report only)'} bands=[${s.bandMin.toFixed(3)}..${s.bandMax.toFixed(3)}] ` +
        `maxBandJump=${s.maxJump.toFixed(3)} hardEdges=${s.hardEdges} ` +
        `drawCalls=${s.drawCalls}/${callBudget} triangles=${s.triangles}/${triBudget} -> tmp/shots/${name}.jpg`,
    );
    if (s.resolved !== s.quality) failures.push(`${name}: resolved quality ${s.resolved}`);
    if (s.glError !== 0) failures.push(`${name}: gl.getError() = 0x${s.glError.toString(16)}`);
    if (GREEN_DETAIL_GATED.has(s.quality) && !(s.ratio >= GREEN_DETAIL_MIN)) {
      failures.push(`${name}: green-detail ratio ${s.ratio.toFixed(3)} below ${GREEN_DETAIL_MIN}`);
    }
    if (s.hardEdges > 0) {
      failures.push(`${name}: ${s.hardEdges} hard grass edge(s) (adjacent bands > ${EDGE_DENSE} and < ${EDGE_BARE})`);
    }
    if (!(s.drawCalls > 0) || !(s.triangles > 0)) failures.push(`${name}: nothing drawn`);
    if (!(s.drawCalls <= callBudget)) failures.push(`${name}: ${s.drawCalls} draw calls exceed budget ${callBudget}`);
    if (!(s.triangles <= triBudget)) failures.push(`${name}: ${s.triangles} triangles exceed budget ${triBudget}`);
  }
}

/**
 * Scripted manual walk (Requirement 10.6). One synchronous page.evaluate(): startLoop() (driven,
 * first delta 0), then synthetic KeyboardEvent / PointerEvent dispatches interleaved with
 * stepFrame() calls 50 ms apart, so no rAF callback interleaves. The rig's mode is not on the
 * AppContract, so it is inferred from the pose: manual mode holds still without input (the glide
 * would not), and the return to `auto` is the first frame back on the guarded spline.
 */
async function runManualWalk(page) {
  return page.evaluate(
    (o) => {
      const app = window.__app;
      const M = window.__lnMath;
      if (!M) throw new Error('window.__lnMath is missing');
      const cam = app.camera;
      const canvas = app.renderer.domElement;
      const gl = app.renderer.getContext();
      const spline = M.buildCameraSpline();
      const obstacles = M.buildTrunkObstacles(M.placeTrees());
      const dt = o.stepMs / 1000;
      const capDeg = (M.VIEW_RATE_MAX * dt * 180) / Math.PI + o.rotEpsDeg;
      const bandHard = M.MANUAL_BAND_LIMIT + M.MANUAL_BAND_TOL;
      app.setQuality(o.quality);

      function angles() {
        const { x, y, z, w } = cam.quaternion;
        return {
          yaw: Math.atan2(2 * (x * z + w * y), 1 - 2 * (x * x + y * y)),
          pitch: Math.asin(-Math.max(-1, Math.min(1, 2 * (y * z - w * x)))),
          roll: Math.atan2(2 * (x * y + w * z), 1 - 2 * (x * x + z * z)),
        };
      }
      const wrap = (a) => Math.atan2(Math.sin(a), Math.cos(a));
      const key = (type, code) =>
        document.dispatchEvent(new KeyboardEvent(type, { code, key: code, bubbles: true, cancelable: true }));
      const rect = canvas.getBoundingClientRect();
      const ptr = { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2, id: 41 };
      const pointer = (type, x, y) =>
        canvas.dispatchEvent(
          new PointerEvent(type, {
            pointerId: ptr.id,
            pointerType: 'mouse',
            isPrimary: true,
            button: type === 'pointermove' ? -1 : 0,
            buttons: type === 'pointerup' ? 0 : 1,
            clientX: x,
            clientY: y,
            bubbles: true,
            cancelable: true,
          }),
        );
      function dragBy(dx, dy) {
        ptr.x += dx;
        ptr.y += dy;
        pointer('pointermove', ptr.x, ptr.y);
      }

      // Per-frame stats over the whole walk.
      let t = performance.now();
      let maxRoll = 0;
      let glError = 0;
      let prevPos = null;
      let prevQ = null;
      let lastMove = 0;
      let lastRotDeg = 0;
      let minTrunkGap = Infinity; // min over frames and obstacles of distance - radius
      let maxBand = 0;
      function frame() {
        app.stepFrame((t += o.stepMs));
        const p = cam.position;
        maxRoll = Math.max(maxRoll, Math.abs(angles().roll));
        lastMove = prevPos ? p.distanceTo(prevPos) : 0;
        lastRotDeg = prevQ ? (2 * Math.acos(Math.min(1, Math.abs(prevQ.dot(cam.quaternion)))) * 180) / Math.PI : 0;
        prevPos = p.clone();
        prevQ = cam.quaternion.clone();
        for (const ob of obstacles) minTrunkGap = Math.min(minTrunkGap, Math.hypot(p.x - ob.x, p.z - ob.z) - ob.radius);
        maxBand = Math.max(maxBand, M.corridorDistance(p.x, p.z));
        const e = gl.getError();
        if (e !== 0 && glError === 0) glError = e;
      }
      /** Per-frame drag toward a world yaw (closed loop on the written camera yaw). */
      function steerTo(yaw) {
        const d = wrap(yaw - angles().yaw);
        const px = Math.max(-o.steerPxMax, Math.min(o.steerPxMax, d / 0.004));
        if (Math.abs(px) > 1e-3) dragBy(px, 0);
      }
      /** Camera-forward yaw that heads from the camera toward (x, z): forward = (-sin yaw, -cos yaw). */
      const yawToward = (x, z) => Math.atan2(-(x - cam.position.x), -(z - cam.position.z));

      app.startLoop();
      frame(); // delta 0: the rig writes its auto pose
      const out = {};

      // 1. Forward: hold W for 2 s.
      const a0 = angles();
      const p0 = cam.position.clone();
      key('keydown', 'KeyW');
      for (let i = 0; i < o.forwardFrames; i++) frame();
      key('keyup', 'KeyW');
      const p1 = cam.position.clone();
      const fwd = { x: -Math.sin(a0.yaw), z: -Math.cos(a0.yaw) };
      out.forward = {
        displacement: p1.distanceTo(p0),
        along: (p1.x - p0.x) * fwd.x + (p1.z - p0.z) * fwd.z,
        dy: p1.y - p0.y,
      };
      // Released: decelerate (0.5 s), then manual mode must hold still (no glide).
      for (let i = 0; i < o.stopFrames / 2; i++) frame();
      const p2 = cam.position.clone();
      for (let i = 0; i < o.stopFrames / 2; i++) frame();
      out.forward.holdDrift = cam.position.distanceTo(p2);

      // 2. Drag look: 100 px to the right over 10 frames (grab style: yaw increases).
      const yawBefore = angles().yaw;
      const rollBeforeDrag = maxRoll;
      pointer('pointerdown', ptr.x, ptr.y);
      for (let i = 0; i < o.dragFrames; i++) {
        dragBy(o.dragPx / o.dragFrames, 0);
        frame();
      }
      pointer('pointerup', ptr.x, ptr.y);
      frame();
      out.drag = { yawChange: wrap(angles().yaw - yawBefore), roll: Math.max(rollBeforeDrag, maxRoll) };

      // 3. Trunk: walk straight into the nearest trunk inside the walkable band.
      let target = null;
      for (const ob of obstacles) {
        if (M.corridorDistance(ob.x, ob.z) > M.MANUAL_BAND_LIMIT - 1) continue;
        const d = Math.hypot(ob.x - cam.position.x, ob.z - cam.position.z);
        if (!target || d < target.d) target = { ...ob, d };
      }
      if (!target) throw new Error('manual walk: no trunk obstacle inside the walkable band');
      pointer('pointerdown', ptr.x, ptr.y);
      for (let i = 0; i < 20; i++) {
        steerTo(yawToward(target.x, target.z)); // turn in place first
        frame();
      }
      key('keydown', 'KeyW');
      const trunkGapBefore = minTrunkGap;
      minTrunkGap = Infinity;
      let reachedAt = null;
      const trunkMaxFrames = Math.ceil((target.d / M.MANUAL_WALK_SPEED + 4 + o.trunkPressS) / dt);
      for (let i = 0; i < trunkMaxFrames; i++) {
        steerTo(yawToward(target.x, target.z));
        frame();
        const g = Math.hypot(cam.position.x - target.x, cam.position.z - target.z) - target.radius;
        if (reachedAt === null && g <= o.trunkReachTol) reachedAt = i;
        if (reachedAt !== null && i - reachedAt >= o.trunkPressS / dt) break;
      }
      const finalGap = Math.hypot(cam.position.x - target.x, cam.position.z - target.z) - target.radius;
      out.trunk = {
        target: { x: target.x, z: target.z, radius: target.radius, startDistance: target.d },
        reached: reachedAt !== null,
        finalGap,
        minGapAll: minTrunkGap,
      };
      minTrunkGap = Math.min(trunkGapBefore, minTrunkGap);

      // 4. Band: fixed heading mostly outward (45 deg off the outward normal, on the side away from
      // the trunk), held until the boundary has been pressed for a few seconds.
      const nb = M.corridorNearest(cam.position.x, cam.position.z);
      const q = M.sampleCorridor(nb.u);
      let ox = cam.position.x - q.x;
      let oz = cam.position.z - q.z;
      const ol = Math.hypot(ox, oz) || 1;
      ox /= ol;
      oz /= ol;
      const tx = target.x - cam.position.x;
      const tz = target.z - cam.position.z;
      const c = Math.SQRT1_2;
      const h1 = { x: c * ox - c * oz, z: c * ox + c * oz };
      const h2 = { x: c * ox + c * oz, z: -c * ox + c * oz };
      const h = h1.x * tx + h1.z * tz < h2.x * tx + h2.z * tz ? h1 : h2;
      const headingYaw = Math.atan2(-h.x, -h.z);
      maxBand = 0;
      let pressedAt = null;
      for (let i = 0; i < o.bandMaxS / dt; i++) {
        steerTo(headingYaw);
        frame();
        if (pressedAt === null && M.corridorDistance(cam.position.x, cam.position.z) >= o.bandMinReach) pressedAt = i;
        if (pressedAt !== null && i - pressedAt >= o.bandPressS / dt) break;
      }
      key('keyup', 'KeyW');
      pointer('pointerup', ptr.x, ptr.y);
      out.band = { maxDistance: maxBand, limit: bandHard, reached: pressedAt !== null, seconds: null };

      // 5. Idle: no input. Manual mode holds, then after MANUAL_IDLE_S the rejoin eases back to the
      // spline (`returning`), then the glide resumes (`auto`).
      // The idle timer starts at the last input frame (the final steering drag, just above). The
      // viewer first decelerates and the soft band push may draw it inward; the rejoin start is the
      // first movement after at least 1 s of standing still.
      const idleStart = t;
      const idleFrames = Math.ceil((M.MANUAL_IDLE_S + o.idleExtraS) / dt);
      let stillFrames = 0;
      let firstMove = null;
      let rejoined = null;
      let maxRotReturn = 0;
      let maxMoveReturn = 0;
      let rollReturn = 0;
      let i = 0;
      for (; i < idleFrames; i++) {
        frame();
        maxRotReturn = Math.max(maxRotReturn, lastRotDeg);
        maxMoveReturn = Math.max(maxMoveReturn, lastMove);
        rollReturn = Math.max(rollReturn, Math.abs(angles().roll));
        const p = cam.position;
        if (firstMove === null) {
          if (lastMove <= 1e-7 && lastRotDeg <= 1e-7) stillFrames++;
          else if (stillFrames >= 1 / dt) firstMove = (t - idleStart) / 1000 - dt;
          else stillFrames = 0;
        }
        if (firstMove !== null) {
          const arc = M.nearestArc(spline, p.x, p.z);
          const g = M.guardedPosition(spline, arc);
          const off = Math.max(Math.hypot(g.x - p.x, g.z - p.z), Math.abs(g.y - p.y));
          if (off <= o.onSplineTol) {
            rejoined = { seconds: (t - idleStart) / 1000, arc, off };
            break;
          }
        }
      }
      // Glide resumed: keeps moving along the guarded spline with the same caps.
      let resumeOff = 0;
      const resumeStart = cam.position.clone();
      if (rejoined) {
        for (let k = 0; k < o.resumeS / dt; k++) {
          frame();
          maxRotReturn = Math.max(maxRotReturn, lastRotDeg);
          maxMoveReturn = Math.max(maxMoveReturn, lastMove);
          rollReturn = Math.max(rollReturn, Math.abs(angles().roll));
          const p = cam.position;
          const g = M.guardedPosition(spline, M.nearestArc(spline, p.x, p.z));
          resumeOff = Math.max(resumeOff, Math.hypot(g.x - p.x, g.z - p.z), Math.abs(g.y - p.y));
        }
      }
      out.idle = {
        idleS: M.MANUAL_IDLE_S,
        firstMoveS: firstMove,
        rejoined,
        maxRotDeg: maxRotReturn,
        capDeg,
        maxFrameMove: maxMoveReturn,
        roll: rollReturn,
        resumeDisplacement: rejoined ? cam.position.distanceTo(resumeStart) : 0,
        resumeOff,
      };
      app.stopLoop();
      out.maxRoll = maxRoll;
      out.minTrunkGap = minTrunkGap;
      out.glError = glError;
      out.obstacles = obstacles.length;
      return out;
    },
    {
      quality: WALK_QUALITY,
      stepMs: WALK_STEP_MS,
      forwardFrames: WALK_FORWARD_FRAMES,
      stopFrames: WALK_STOP_FRAMES,
      dragPx: WALK_DRAG_PX,
      dragFrames: WALK_DRAG_FRAMES,
      steerPxMax: WALK_STEER_PX_MAX,
      trunkPressS: WALK_TRUNK_PRESS_S,
      trunkReachTol: WALK_TRUNK_REACH_TOL,
      bandMaxS: WALK_BAND_MAX_S,
      bandPressS: WALK_BAND_PRESS_S,
      bandMinReach: WALK_BAND_MIN_REACH,
      idleExtraS: WALK_IDLE_EXTRA_S,
      resumeS: WALK_RESUME_S,
      onSplineTol: WALK_ON_SPLINE_TOL,
      rotEpsDeg: WALK_ROT_EPS_DEG,
    },
  );
}

function reportManualWalk(r) {
  const f = r.forward;
  console.log(
    `[walk/forward] displacement=${f.displacement.toFixed(3)} alongView=${f.along.toFixed(3)} dy=${f.dy.toFixed(3)} ` +
      `holdDrift=${f.holdDrift.toExponential(2)} (manual mode holds still without input)`,
  );
  if (!(f.along >= WALK_MIN_FORWARD)) failures.push(`walk/forward: moved ${f.along.toFixed(3)} along the view, below ${WALK_MIN_FORWARD}`);
  if (!(f.holdDrift <= WALK_STILL_MAX)) {
    failures.push(`walk/forward: drifted ${f.holdDrift.toFixed(4)} without input (not in manual mode?)`);
  }
  console.log(`[walk/drag] yawChange=${r.drag.yawChange.toFixed(4)}rad roll=${r.drag.roll.toExponential(2)}rad`);
  if (!(r.drag.yawChange >= WALK_MIN_DRAG_YAW)) {
    failures.push(`walk/drag: yaw changed ${r.drag.yawChange.toFixed(4)} rad, expected >= ${WALK_MIN_DRAG_YAW} (turn left)`);
  }
  const tr = r.trunk;
  console.log(
    `[walk/trunk] target=(${tr.target.x.toFixed(2)}, ${tr.target.z.toFixed(2)}) radius=${tr.target.radius.toFixed(3)} ` +
      `start=${tr.target.startDistance.toFixed(2)} reached=${tr.reached} finalGap=${tr.finalGap.toExponential(2)} ` +
      `minGap(all ${r.obstacles} trunks, whole walk)=${r.minTrunkGap.toExponential(2)}`,
  );
  if (!tr.reached) failures.push('walk/trunk: never reached the target trunk');
  if (!(r.minTrunkGap >= -1e-6)) failures.push(`walk/trunk: camera entered a trunk disc (gap ${r.minTrunkGap})`);
  const b = r.band;
  console.log(`[walk/band] maxCorridorDistance=${b.maxDistance.toFixed(3)}/${b.limit} reachedZone=${b.reached}`);
  if (!b.reached) failures.push(`walk/band: never reached corridor distance ${WALK_BAND_MIN_REACH}`);
  if (!(b.maxDistance <= b.limit)) failures.push(`walk/band: corridor distance ${b.maxDistance.toFixed(3)} exceeds ${b.limit}`);
  const id = r.idle;
  console.log(
    `[walk/idle] firstMove=${id.firstMoveS === null ? 'never' : `${id.firstMoveS.toFixed(2)}s`} (idle ${id.idleS}s) ` +
      `rejoined=${id.rejoined ? `${id.rejoined.seconds.toFixed(2)}s off=${id.rejoined.off.toExponential(2)}` : 'no'} ` +
      `maxFrameRot=${id.maxRotDeg.toFixed(4)}/${id.capDeg.toFixed(4)}deg maxFrameMove=${id.maxFrameMove.toFixed(4)}/${WALK_MAX_FRAME_MOVE} ` +
      `roll=${id.roll.toExponential(2)} resume: displacement=${id.resumeDisplacement.toFixed(3)} maxOff=${id.resumeOff.toExponential(2)}`,
  );
  if (id.firstMoveS === null || !(id.firstMoveS >= id.idleS - 0.5)) {
    failures.push(`walk/idle: return started at ${id.firstMoveS}s, before the ${id.idleS}s idle timeout`);
  }
  if (!id.rejoined) failures.push('walk/idle: never returned to the spline');
  if (!(id.maxRotDeg <= id.capDeg)) failures.push(`walk/idle: per-frame rotation ${id.maxRotDeg.toFixed(4)} deg exceeds ${id.capDeg.toFixed(4)}`);
  if (!(id.maxFrameMove <= WALK_MAX_FRAME_MOVE)) failures.push(`walk/idle: position jump ${id.maxFrameMove.toFixed(4)} per frame`);
  if (id.rejoined && !(id.resumeDisplacement >= WALK_RESUME_MIN)) {
    failures.push(`walk/idle: glide did not resume (moved ${id.resumeDisplacement.toFixed(3)} in ${WALK_RESUME_S}s)`);
  }
  if (id.rejoined && !(id.resumeOff <= WALK_ON_SPLINE_TOL)) failures.push(`walk/idle: left the spline after the rejoin (${id.resumeOff})`);
  console.log(`[walk] maxRoll=${r.maxRoll.toExponential(2)}rad`);
  if (!(r.maxRoll <= GLIDE_MAX_ROLL_RAD)) failures.push(`walk: roll ${r.maxRoll.toExponential(2)} rad exceeds ${GLIDE_MAX_ROLL_RAD}`);
  if (r.glError !== 0) failures.push(`walk: gl.getError() = 0x${r.glError.toString(16)}`);
}

/**
 * Budget measurement (spec 05, Requirements 2.3-2.6). Runs inside one page.evaluate() with the
 * loop stopped, so no rAF callback interleaves. A synthetic InstancedMesh of 6-triangle blades
 * (castShadow on, opaque MeshStandardMaterial) is added to the real scene in front of the camera,
 * so the shadow pass and, at High, the transmission pass repeat it like real foliage. Each frame
 * is app.stepFrame() followed by a 1-pixel gl.readPixels(), which blocks until the GPU has
 * finished the frame, so the wall time is CPU + GPU time. The mesh is removed and disposed after.
 */
async function measureBudget(page) {
  return page.evaluate(
    async (o) => {
      const app = window.__app;
      if (!app || !app.ready) throw new Error('window.__app is missing or not ready');
      app.stopLoop();
      const { renderer, scene, camera } = app;
      const gl = renderer.getContext();
      const ext = gl.getExtension('WEBGL_debug_renderer_info');
      const glInfo = {
        version: gl.getParameter(gl.VERSION),
        renderer: ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER),
        drawingBuffer: [gl.drawingBufferWidth, gl.drawingBufferHeight],
        pixelRatio: renderer.getPixelRatio(),
      };

      // The page bundles three; reach its classes through live scene objects (no second copy).
      let instanced = null;
      let stdMaterial = null;
      scene.traverse((obj) => {
        if (!instanced && obj.isInstancedMesh) instanced = obj;
        const m = obj.material;
        if (!stdMaterial && obj.isMesh && m && !Array.isArray(m) && m.type === 'MeshStandardMaterial') {
          stdMaterial = m;
        }
      });
      if (!instanced || !stdMaterial) throw new Error('budget: no InstancedMesh or MeshStandardMaterial in scene');
      const InstancedMesh = instanced.constructor;
      const BufferGeometry = instanced.geometry.constructor;
      const BufferAttribute = Object.getPrototypeOf(instanced.instanceMatrix.constructor); // InstancedBufferAttribute's base
      const Matrix4 = instanced.matrix.constructor;
      const Vector3 = camera.position.constructor;
      const MeshStandardMaterial = stdMaterial.constructor;

      // One blade: 3 stacked tapered quads (8 vertices, 6 triangles), 0.12 wide and 0.9 tall.
      const pos = [];
      const levels = [0, 0.3, 0.6, 0.9];
      const halfW = [0.06, 0.05, 0.035, 0.012];
      for (let i = 0; i < levels.length; i++) pos.push(-halfW[i], levels[i], 0, halfW[i], levels[i], 0);
      const index = [];
      for (let i = 0; i < 3; i++) {
        const a = 2 * i;
        index.push(a, a + 1, a + 2, a + 1, a + 3, a + 2);
      }
      const geometry = new BufferGeometry();
      geometry.setAttribute('position', new BufferAttribute(new Float32Array(pos), 3));
      geometry.setIndex(index);
      geometry.computeVertexNormals();
      const material = new MeshStandardMaterial({ color: 0x5f8a3a, roughness: 0.9, side: 2 /* DoubleSide */ });
      const capacity = Math.ceil(o.maxSynthetic / o.trisPerBlade);
      const mesh = new InstancedMesh(geometry, material, capacity);
      mesh.name = 'budget-synthetic-load';
      mesh.frustumCulled = false;
      mesh.castShadow = true;
      mesh.receiveShadow = true;

      // Scatter blades in the view frustum, 2-60 units ahead, at about ground level.
      const pose = { position: camera.position.clone(), quaternion: camera.quaternion.clone() };
      const fwd = camera.getWorldDirection(new Vector3());
      const yaw0 = Math.atan2(fwd.x, fwd.z);
      let seed = 0x9e3779b9;
      const rnd = () => {
        seed = (seed + 0x6d2b79f5) | 0;
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
      };
      const m4 = new Matrix4();
      const halfFov = (40 * Math.PI) / 180;
      for (let i = 0; i < capacity; i++) {
        const d = 2 + 58 * Math.pow(rnd(), 0.7);
        const a = yaw0 + (2 * rnd() - 1) * halfFov;
        m4.makeRotationY(rnd() * Math.PI * 2);
        m4.setPosition(
          pose.position.x + Math.sin(a) * d,
          pose.position.y - 1.7 + rnd() * 0.3,
          pose.position.z + Math.cos(a) * d,
        );
        mesh.setMatrixAt(i, m4);
      }
      mesh.instanceMatrix.needsUpdate = true;
      mesh.count = 0;
      scene.add(mesh);

      const pixel = new Uint8Array(4);
      let tMs = 10_000_000;
      let glError = 0;
      function frame() {
        tMs += 1000 / 60;
        app.stepFrame(tMs);
        gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel); // GPU sync point
        const e = gl.getError();
        if (e !== 0 && glError === 0) glError = e;
      }
      const pct = (sorted, p) => sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];
      function measure(synthetic) {
        mesh.count = Math.round(synthetic / o.trisPerBlade);
        for (let i = 0; i < o.warmup; i++) frame();
        const times = [];
        for (let i = 0; i < o.frames; i++) {
          const t0 = performance.now();
          frame();
          times.push(performance.now() - t0);
        }
        times.sort((x, y) => x - y);
        const info = renderer.info.render;
        const median = pct(times, 0.5);
        const p95 = pct(times, 0.95);
        return {
          synthetic: mesh.count * o.trisPerBlade,
          triangles: info.triangles,
          drawCalls: info.calls,
          median,
          p95,
          pass: p95 <= o.targetMs,
        };
      }

      const results = {};
      const baseline = {};
      for (const q of o.qualities) {
        app.setQuality(q);
        mesh.count = 0;
        camera.position.copy(pose.position);
        camera.quaternion.copy(pose.quaternion);
        camera.updateMatrixWorld();
        const rows = [];
        let lastPass = null;
        let firstFail = null;
        for (const s of o.steps) {
          const r = measure(s);
          rows.push(r);
          if (r.pass) lastPass = r;
          else {
            firstFail = r;
            break;
          }
        }
        // Bisect between the last passing and the first failing load.
        if (lastPass && firstFail) {
          let lo = lastPass.synthetic;
          let hi = firstFail.synthetic;
          for (let i = 0; i < o.bisectIters; i++) {
            const mid = Math.round((lo + hi) / 2 / o.trisPerBlade) * o.trisPerBlade;
            if (mid <= lo || mid >= hi) break;
            const r = measure(mid);
            r.bisect = true;
            rows.push(r);
            if (r.pass) {
              lo = mid;
              lastPass = r;
            } else hi = mid;
          }
        }
        results[q] = { rows, sustained: lastPass, capped: firstFail === null, quality: app.getMetrics().quality };
      }

      // Remove the load and confirm the scene is back to its unloaded counts.
      scene.remove(mesh);
      mesh.dispose();
      geometry.dispose();
      material.dispose();
      camera.position.copy(pose.position);
      camera.quaternion.copy(pose.quaternion);
      camera.updateMatrixWorld();
      for (const q of o.qualities) {
        app.setQuality(q);
        frame();
        const m = app.getMetrics();
        baseline[q] = { triangles: m.triangles, drawCalls: m.drawCalls, quality: m.quality };
      }
      let leftover = false;
      scene.traverse((obj) => {
        if (obj.name === 'budget-synthetic-load') leftover = true;
      });
      return {
        glInfo,
        results,
        baseline,
        leftover,
        glError,
        transmissionResolutionScale: renderer.transmissionResolutionScale,
        cameraPosition: [pose.position.x, pose.position.y, pose.position.z],
      };
    },
    {
      qualities: QUALITIES,
      steps: BUDGET_STEPS,
      maxSynthetic: BUDGET_MAX_SYNTHETIC,
      trisPerBlade: BUDGET_TRIS_PER_BLADE,
      bisectIters: BUDGET_BISECT_ITERS,
      warmup: BUDGET_WARMUP_FRAMES,
      frames: BUDGET_TIMED_FRAMES,
      targetMs: BUDGET_TARGET_MS,
    },
  );
}

/** Prints the budget report, writes tmp/budget.log, and records failures for broken runs. */
function reportBudget(r) {
  const lines = [];
  const log = (s) => {
    lines.push(s);
    console.log(s);
  };
  const fmt = (n) => n.toLocaleString('en-US');
  log(`verify-webgl --budget (spec 05, Task 1.1) ${new Date().toISOString()}`);
  log(`WebGL: ${r.glInfo.version} | ${r.glInfo.renderer}`);
  log(
    `Dev machine: ${BUDGET_DEV_MACHINE}; viewport ${BUDGET_VIEWPORT.width}x${BUDGET_VIEWPORT.height} CSS px, ` +
      `deviceScaleFactor ${BUDGET_DPR}, renderer pixelRatio ${r.glInfo.pixelRatio}, drawing buffer ` +
      `${r.glInfo.drawingBuffer.join('x')}; camera at (${r.cameraPosition.map((v) => v.toFixed(2)).join(', ')})`,
  );
  log('');
  log('Method:');
  log(`  - Synthetic load: one InstancedMesh of ${BUDGET_TRIS_PER_BLADE}-triangle grass-like blades (opaque`);
  log('    MeshStandardMaterial, DoubleSide, castShadow + receiveShadow) added to the real scene, scattered');
  log('    2-60 units ahead of the camera inside the view; removed and disposed after the run.');
  log('  - Each frame = app.stepFrame(t) (scene update + renderer.render, incl. shadow and transmission');
  log('    passes) + a 1-px gl.readPixels() that blocks until the GPU finishes, timed with performance.now().');
  log(`  - ${BUDGET_WARMUP_FRAMES} warm-up + ${BUDGET_TIMED_FRAMES} timed frames per load; median and p95 reported.`);
  log(
    `  - Pass rule: p95 <= ${BUDGET_TARGET_MS.toFixed(2)} ms (60 fps with 40 % headroom = 0.6 x 16.67 ms). ` +
      `Escalating steps, then ${BUDGET_BISECT_ITERS} bisection steps between the last pass and the first fail.`,
  );
  log('  - "triangles" is renderer.info.render.triangles for the whole frame (what the budgets measure);');
  log('    "synthetic" is the submitted synthetic geometry, repeated by the shadow and transmission passes.');
  log('Caveats:');
  log('  - Headless Chromium (ANGLE Metal on the real GPU); readPixels sync removes CPU/GPU overlap and adds an');
  log('    IPC round trip, and compositing/present is not timed, so results are conservative but not vsync fps.');
  log('  - performance.now() is coarsened (~0.1 ms) without cross-origin isolation.');
  log('  - Synthetic blades are small and opaque; real alpha-tested canopy cards cost more fill per triangle.');
  log('  - One machine, one camera pose, one run; thermal state and background load are uncontrolled.');
  log('');
  for (const q of QUALITIES) {
    const res = r.results[q];
    log(`[budget/${q}] resolved=${res.quality}`);
    log('  synthetic    triangles  draws  median ms   p95 ms  result');
    for (const row of res.rows) {
      log(
        `  ${fmt(row.synthetic).padStart(9)}  ${fmt(row.triangles).padStart(11)}  ${String(row.drawCalls).padStart(5)}  ` +
          `${row.median.toFixed(2).padStart(9)}  ${row.p95.toFixed(2).padStart(7)}  ${row.pass ? 'pass' : 'FAIL'}` +
          (row.bisect ? ' (bisect)' : ''),
      );
    }
    if (res.quality !== q) failures.push(`budget/${q}: resolved quality ${res.quality}`);
  }
  log('');
  log(`Current scene (no synthetic load), enforced budgets unchanged (Requirement 2.5):`);
  for (const q of QUALITIES) {
    const b = r.baseline[q];
    log(
      `  ${q}: triangles=${fmt(b.triangles)}/${fmt(TRIANGLE_BUDGET[q])} drawCalls=${b.drawCalls}/${DRAW_CALL_BUDGET[q]}`,
    );
  }
  log(`  renderer.transmissionResolutionScale=${r.transmissionResolutionScale}`);
  log('');
  log(`Sustainable load and proposed shipped budget (sustained / ${BUDGET_SAFETY_FACTOR} for weaker devices; NOT applied):`);
  for (const q of QUALITIES) {
    const res = r.results[q];
    if (!res.sustained) {
      log(`  ${q}: even the unloaded scene misses ${BUDGET_TARGET_MS.toFixed(2)} ms p95; no budget proposed`);
      continue;
    }
    const s = res.sustained.triangles;
    const proposed = Math.floor(s / BUDGET_SAFETY_FACTOR / 10_000) * 10_000;
    log(
      `  ${q}: sustained ${res.capped ? '>= ' : ''}${fmt(s)} triangles/frame ` +
        `(p95 ${res.sustained.p95.toFixed(2)} ms, ${fmt(res.sustained.synthetic)} synthetic)` +
        `${res.capped ? ' [hit the synthetic cap; real limit is higher]' : ''}; ` +
        `proposed ${fmt(proposed)} (current ${fmt(TRIANGLE_BUDGET[q])})`,
    );
  }
  log('');
  for (const l of TRANSMISSION_FINDING) log(l);

  if (r.glError !== 0) failures.push(`budget: gl.getError() = 0x${r.glError.toString(16)}`);
  if (r.leftover) failures.push('budget: synthetic load mesh still in the scene');
  for (const q of QUALITIES) {
    const before = r.results[q].rows[0];
    const after = r.baseline[q];
    if (before.triangles !== after.triangles || before.drawCalls !== after.drawCalls) {
      failures.push(
        `budget/${q}: counts after removing the load (${after.triangles}, ${after.drawCalls}) differ from the ` +
          `unloaded run (${before.triangles}, ${before.drawCalls})`,
      );
    }
  }
  mkdirSync(dirname(BUDGET_LOG), { recursive: true });
  writeFileSync(BUDGET_LOG, `${lines.join('\n')}\n`);
  console.log(`-> ${BUDGET_LOG.slice(ROOT.length + 1)}`);
}

// ---------------------------------------------------------------------------------------------
// Spec 06: environment presets, the quiet-night transition and the environment budget
// ---------------------------------------------------------------------------------------------

/** Time_Presets and Weather_Presets rendered through the URL query (Requirement 17.1). */
const ENV_TIME_PRESETS = ['dawn', 'morning', 'noon', 'golden-hour', 'dusk', 'night'];
const ENV_WEATHER_PRESETS = ['clear', 'overcast', 'mist', 'rain'];
/** Presets also rendered at Low. */
const ENV_LOW_PRESETS = new Set(['time=night', 'weather=rain']);
/** Night mean luma floor, 0-255 (Requirement 17.2). */
const ENV_NIGHT_LUMA_MIN = 14;
/** Rain must draw at least this many line primitives (Requirement 17.3). */
const ENV_RAIN_MIN_LINES = 1000;
/** Upper part of the frame compared between two rain steps (top 45 %). */
const ENV_UPPER_FRACTION = 0.45;
/** A pixel counts as changed when its 0-255 luma moved by at least this much. */
const ENV_UPPER_PIXEL_DELTA = 2;
/** At least this fraction of the upper pixels must change between the two rain steps. */
const ENV_UPPER_CHANGED_MIN = 0.001;
/** Stepped quiet-night transition (Requirements 17.5, 17.6). */
const ENV_TRANSITION_STEP_MS = 50;
const ENV_TRANSITION_S = 40;
const ENV_MAX_LUMA_STEP = 2.0;
const ENV_BAKE_POP_FACTOR = 2;
const ENV_BAKE_POP_SLACK = 0.5;
/** Every Nth transition frame is saved as a JPEG. */
const ENV_TRANSITION_SHOT_EVERY = 40;
/** --budget environment section (Requirement 16.4). */
const ENV_BUDGET_WARMUP = 60; // page-load work (GC, late compiles) settles within the first second
const ENV_BUDGET_FRAMES = 240;
const ENV_BUDGET_PRESET_SLACK = { ms: 1.0, rel: 0.1 };
const ENV_BUDGET_TRANSITION_SLACK = { ms: 1.5, rel: 0.15 };
const ENV_BUDGET_TRANSITION_S = 25;
const ENV_BAKE_MEDIAN_MAX_MS = 4;

/** Attaches the failure listeners (console errors, GL warnings, page errors, requests). */
function watchPage(page, tag = '') {
  const prefix = tag ? `${tag}: ` : '';
  page.on('console', (msg) => {
    const type = msg.type();
    const text = msg.text();
    if (type === 'error') failures.push(`${prefix}console.error: ${text}`);
    else if (type === 'warning' && GL_WARNING.test(text) && !GL_READBACK_NOTE.test(text)) {
      failures.push(`${prefix}GL warning: ${text}`);
    }
  });
  page.on('pageerror', (err) => failures.push(`${prefix}pageerror: ${err.message}`));
  page.on('request', (req) => {
    if (!req.url().startsWith(url) && !req.url().startsWith('data:')) {
      failures.push(`${prefix}external request: ${req.url()}`);
    }
  });
}

/** Opens the app with a query in a fresh, watched page and waits for #loading.ready. */
async function openApp(query, tag, pageOptions = { viewport: VIEWPORT, deviceScaleFactor: 1 }, base = url) {
  const page = await browser.newPage(pageOptions);
  watchPage(page, tag);
  await page.goto(`${base}${query ? `?${query}` : ''}`, { waitUntil: 'load' });
  await page.waitForSelector('#loading.ready', { state: 'attached', timeout: READY_TIMEOUT_MS });
  return page;
}

/**
 * Renders one preset (loop stopped, boot pose): two steps 50 ms apart, the second captured as a
 * JPEG in the same task. Reports luma mean / stddev of the JPEG, budgets, line count, GL error
 * and the fraction of upper-frame pixels that changed between the two steps (raw drawing buffer).
 */
async function capturePreset(page, quality) {
  return page.evaluate(
    async (o) => {
      const app = window.__app;
      if (!app || !app.ready) throw new Error('window.__app is missing or not ready');
      app.stopLoop();
      app.setQuality(o.quality);
      const gl = app.renderer.getContext();
      const W = gl.drawingBufferWidth;
      const H = gl.drawingBufferHeight;
      const rows = Math.max(1, Math.floor(H * o.upperFraction));
      const y0 = H - rows; // GL rows count from the bottom; the upper part is the top rows
      const a = new Uint8Array(W * rows * 4);
      const b = new Uint8Array(W * rows * 4);
      const t0 = 100_000;
      app.stepFrame(t0);
      app.stepFrame(t0 + 50); // settle: first frame after setQuality may compile
      gl.readPixels(0, y0, W, rows, gl.RGBA, gl.UNSIGNED_BYTE, a);
      app.stepFrame(t0 + 100);
      gl.readPixels(0, y0, W, rows, gl.RGBA, gl.UNSIGNED_BYTE, b);
      const dataUrl = app.renderer.domElement.toDataURL('image/jpeg', 0.85);
      const m = app.getMetrics();
      const lines = app.renderer.info.render.lines;
      const glError = gl.getError();
      let changed = 0;
      for (let i = 0; i < a.length; i += 4) {
        const la = 0.2126 * a[i] + 0.7152 * a[i + 1] + 0.0722 * a[i + 2];
        const lb = 0.2126 * b[i] + 0.7152 * b[i + 1] + 0.0722 * b[i + 2];
        if (Math.abs(la - lb) >= o.pixelDelta) changed++;
      }
      const img = new Image();
      img.src = dataUrl;
      await img.decode();
      const w = 240;
      const h = Math.max(1, Math.round((img.height / img.width) * w));
      const c = document.createElement('canvas');
      c.width = w;
      c.height = h;
      const ctx = c.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(img, 0, 0, w, h);
      const px = ctx.getImageData(0, 0, w, h).data;
      let sum = 0;
      let sumSq = 0;
      for (let i = 0; i < px.length; i += 4) {
        const l = 0.2126 * px[i] + 0.7152 * px[i + 1] + 0.0722 * px[i + 2];
        sum += l;
        sumSq += l * l;
      }
      const n = w * h;
      const mean = sum / n;
      return {
        resolved: m.quality,
        drawCalls: m.drawCalls,
        triangles: m.triangles,
        lines,
        glError,
        exposure: app.renderer.toneMappingExposure,
        mean,
        stddev: Math.sqrt(Math.max(0, sumSq / n - mean * mean)),
        upperChanged: changed / (W * rows),
        dataUrl,
      };
    },
    { quality, upperFraction: ENV_UPPER_FRACTION, pixelDelta: ENV_UPPER_PIXEL_DELTA },
  );
}

/** Checks the frame budgets of one metrics record. */
function checkBudgets(name, quality, m) {
  const callBudget = DRAW_CALL_BUDGET[quality];
  const triBudget = TRIANGLE_BUDGET[quality];
  if (!(m.drawCalls > 0) || !(m.triangles > 0)) failures.push(`${name}: nothing drawn`);
  if (!(m.drawCalls <= callBudget)) failures.push(`${name}: ${m.drawCalls} draw calls exceed budget ${callBudget}`);
  if (!(m.triangles <= triBudget)) failures.push(`${name}: ${m.triangles} triangles exceed budget ${triBudget}`);
}

/** Requirements 16.2, 17.1-17.3: each preset through the query, night and rain also at Low. */
async function runEnvironmentPresets() {
  const jobs = [
    ...ENV_TIME_PRESETS.map((p) => `time=${p}`),
    ...ENV_WEATHER_PRESETS.map((p) => `weather=${p}`),
  ];
  for (const query of jobs) {
    const qualities = ENV_LOW_PRESETS.has(query) ? ['high', 'low'] : ['high'];
    const page = await openApp(query, `env/${query}`);
    try {
      for (const q of qualities) {
        const r = await capturePreset(page, q);
        const slug = query.replace('=', '-');
        const name = `env-${slug}-${q}`;
        writeFileSync(resolve(SHOTS_DIR, `${name}.jpg`), Buffer.from(r.dataUrl.split(',')[1] ?? '', 'base64'));
        console.log(
          `[${name}] resolved=${r.resolved} drawCalls=${r.drawCalls}/${DRAW_CALL_BUDGET[q]} ` +
            `triangles=${r.triangles}/${TRIANGLE_BUDGET[q]} lines=${r.lines} luma mean=${r.mean.toFixed(2)} ` +
            `stddev=${r.stddev.toFixed(2)} exposure=${r.exposure.toFixed(4)} ` +
            `upperChanged=${(r.upperChanged * 100).toFixed(2)}% -> tmp/shots/${name}.jpg`,
        );
        if (r.resolved !== q) failures.push(`${name}: resolved quality ${r.resolved}`);
        if (r.glError !== 0) failures.push(`${name}: gl.getError() = 0x${r.glError.toString(16)}`);
        if (!(r.stddev >= MIN_LUMA_STDDEV)) failures.push(`${name}: near-zero pixel variance (stddev ${r.stddev.toFixed(2)})`);
        checkBudgets(name, q, r);
        if (query === 'time=night' && !(r.mean >= ENV_NIGHT_LUMA_MIN)) {
          failures.push(`${name}: mean luma ${r.mean.toFixed(2)} below ${ENV_NIGHT_LUMA_MIN}`);
        }
        if (query === 'weather=rain') {
          if (!(r.lines >= ENV_RAIN_MIN_LINES)) failures.push(`${name}: ${r.lines} lines drawn, expected >= ${ENV_RAIN_MIN_LINES}`);
          if (!(r.upperChanged >= ENV_UPPER_CHANGED_MIN)) {
            failures.push(
              `${name}: upper frame did not change between steps (${(r.upperChanged * 100).toFixed(3)}% of pixels)`,
            );
          }
        }
      }
    } finally {
      await page.close();
    }
  }
}

/**
 * Requirements 17.5, 17.6 (and 16.2 on every frame): from the default boot, loop stopped,
 * setMood('quiet-night') and 40 s of frames 50 ms apart. Per frame: mean luma of the raw drawing
 * buffer (every second pixel and row), whether a PMREM bake happened (envBakes), budgets.
 */
async function runEnvironmentTransition() {
  const page = await openApp('', 'env/transition');
  try {
    const r = await page.evaluate(
      (o) => {
        const app = window.__app;
        if (!app || !app.ready) throw new Error('window.__app is missing or not ready');
        app.stopLoop();
        app.setQuality('high');
        const gl = app.renderer.getContext();
        const W = gl.drawingBufferWidth;
        const H = gl.drawingBufferHeight;
        const px = new Uint8Array(W * H * 4);
        function luma() {
          gl.readPixels(0, 0, W, H, gl.RGBA, gl.UNSIGNED_BYTE, px);
          let s = 0;
          let n = 0;
          for (let y = 0; y < H; y += 2) {
            for (let x = 0; x < W; x += 2) {
              const i = (y * W + x) * 4;
              s += 0.2126 * px[i] + 0.7152 * px[i + 1] + 0.0722 * px[i + 2];
              n++;
            }
          }
          return s / n;
        }
        let t = 200_000;
        app.stepFrame(t);
        app.stepFrame((t += o.stepMs)); // first frame of the run has delta 0; this one settles
        const startExposure = app.renderer.toneMappingExposure;
        const startLuma = luma();
        const bakesBefore = app.getMetrics().envBakes;
        app.setMood('quiet-night');
        const frames = Math.round((o.seconds * 1000) / o.stepMs);
        const rows = [];
        const shots = [];
        let prev = startLuma;
        let glError = 0;
        let maxCalls = 0;
        let maxTris = 0;
        let bakes = bakesBefore;
        for (let i = 1; i <= frames; i++) {
          app.stepFrame((t += o.stepMs));
          const l = luma();
          const m = app.getMetrics();
          const bake = m.envBakes !== bakes;
          bakes = m.envBakes;
          maxCalls = Math.max(maxCalls, m.drawCalls);
          maxTris = Math.max(maxTris, m.triangles);
          rows.push({ d: l - prev, l, bake, exposure: app.renderer.toneMappingExposure });
          prev = l;
          if (i % o.shotEvery === 0 || i === 1) {
            shots.push({ i, dataUrl: app.renderer.domElement.toDataURL('image/jpeg', 0.85) });
          }
          const e = gl.getError();
          if (e !== 0 && glError === 0) glError = e;
        }
        return { startLuma, startExposure, rows, shots, glError, maxCalls, maxTris, bakes: bakes - bakesBefore };
      },
      { stepMs: ENV_TRANSITION_STEP_MS, seconds: ENV_TRANSITION_S, shotEvery: ENV_TRANSITION_SHOT_EVERY },
    );
    for (const s of r.shots) {
      const name = `env-transition-f${String(s.i).padStart(3, '0')}`;
      writeFileSync(resolve(SHOTS_DIR, `${name}.jpg`), Buffer.from(s.dataUrl.split(',')[1] ?? '', 'base64'));
    }
    let maxStep = 0;
    let maxAt = -1;
    let worstPop = null; // largest |bake change| - allowance
    const rows = r.rows;
    for (let i = 0; i < rows.length; i++) {
      const a = Math.abs(rows[i].d);
      if (a > maxStep) {
        maxStep = a;
        maxAt = i + 1;
      }
      if (!rows[i].bake) continue;
      // The four nearest non-bake frames around the bake frame (two on each side when possible).
      const near = [];
      for (let k = 1; near.length < 4 && (i - k >= 0 || i + k < rows.length); k++) {
        for (const j of [i - k, i + k]) {
          if (near.length < 4 && j >= 0 && j < rows.length && !rows[j].bake) near.push(Math.abs(rows[j].d));
        }
      }
      const allowance = ENV_BAKE_POP_FACTOR * Math.max(0, ...near) + ENV_BAKE_POP_SLACK;
      const excess = a - allowance;
      if (!worstPop || excess > worstPop.excess) worstPop = { frame: i + 1, change: rows[i].d, allowance, excess };
    }
    const last = rows[rows.length - 1];
    console.log(
      `[env/transition] quiet-night from default: ${rows.length} frames x ${ENV_TRANSITION_STEP_MS} ms, ` +
        `luma ${r.startLuma.toFixed(2)} -> ${last.l.toFixed(2)}, exposure ${r.startExposure.toFixed(4)} -> ` +
        `${last.exposure.toFixed(4)}, bakes=${r.bakes}, maxFrameLumaChange=${maxStep.toFixed(3)}/${ENV_MAX_LUMA_STEP} ` +
        `(frame ${maxAt}), maxDrawCalls=${r.maxCalls}/${DRAW_CALL_BUDGET.high} maxTriangles=${r.maxTris}/${TRIANGLE_BUDGET.high}`,
    );
    if (worstPop) {
      console.log(
        `[env/transition] worst bake frame ${worstPop.frame}: change=${worstPop.change.toFixed(3)} ` +
          `allowance=${worstPop.allowance.toFixed(3)} (2 x max of 4 neighbouring non-bake changes + 0.5)`,
      );
    }
    console.log(`[env/transition] shots -> tmp/shots/env-transition-f*.jpg (every ${ENV_TRANSITION_SHOT_EVERY} frames)`);
    if (r.glError !== 0) failures.push(`env/transition: gl.getError() = 0x${r.glError.toString(16)}`);
    if (!(Math.abs(r.startExposure - EXPOSURE_BASELINE) <= EXPOSURE_TOL)) {
      failures.push(`env/transition: default boot exposure ${r.startExposure} is not ${EXPOSURE_BASELINE}`);
    }
    if (!(maxStep <= ENV_MAX_LUMA_STEP)) {
      failures.push(`env/transition: frame ${maxAt} mean luma changed by ${maxStep.toFixed(3)} (> ${ENV_MAX_LUMA_STEP})`);
    }
    if (worstPop && worstPop.excess > 0) {
      failures.push(
        `env/transition: bake frame ${worstPop.frame} luma change ${worstPop.change.toFixed(3)} exceeds ` +
          `${worstPop.allowance.toFixed(3)}`,
      );
    }
    if (!(r.bakes > 0)) failures.push('env/transition: no PMREM bake happened during the transition');
    if (!(last.l >= ENV_NIGHT_LUMA_MIN)) failures.push(`env/transition: final night luma ${last.l.toFixed(2)} below ${ENV_NIGHT_LUMA_MIN}`);
    checkBudgets('env/transition', 'high', { drawCalls: r.maxCalls, triangles: r.maxTris });
  } finally {
    await page.close();
  }
}

/**
 * Times synchronized High frames (stepFrame + 1-px readPixels) in a page: `frames` frames 1/60 s
 * apart after a warm-up, optionally after setMood(). Returns sorted times, bake flags and stats.
 */
async function timeEnvironmentFrames(page, { frames, warmup, mood }) {
  return page.evaluate(
    (o) => {
      const app = window.__app;
      if (!app || !app.ready) throw new Error('window.__app is missing or not ready');
      app.stopLoop();
      app.setQuality('high');
      const gl = app.renderer.getContext();
      const pixel = new Uint8Array(4);
      let t = 10_000_000;
      const step = () => {
        app.stepFrame((t += 1000 / 60));
        gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
      };
      for (let i = 0; i < o.warmup; i++) step();
      if (o.mood) app.setMood(o.mood);
      const times = [];
      const bakeTimes = [];
      const plainTimes = [];
      let bakes = app.getMetrics().envBakes;
      for (let i = 0; i < o.frames; i++) {
        const t0 = performance.now();
        step();
        const dt = performance.now() - t0;
        times.push(dt);
        const b = app.getMetrics().envBakes;
        (b !== bakes ? bakeTimes : plainTimes).push(dt);
        bakes = b;
      }
      const pct = (arr, p) => {
        const s = [...arr].sort((x, y) => x - y);
        return s.length ? s[Math.min(s.length - 1, Math.floor(p * s.length))] : Number.NaN;
      };
      return {
        median: pct(times, 0.5),
        p95: pct(times, 0.95),
        bakes: bakeTimes.length,
        bakeFrameMedian: pct(bakeTimes, 0.5),
        plainMedian: pct(plainTimes, 0.5),
        glError: gl.getError(),
      };
    },
    { frames, warmup, mood: mood ?? null },
  );
}

/** Requirement 16.4: the --budget environment section. Returns the log lines. */
async function measureEnvironmentBudget() {
  const lines = [];
  const log = (s) => {
    lines.push(s);
    console.log(s);
  };
  const opts = { viewport: BUDGET_VIEWPORT, deviceScaleFactor: BUDGET_DPR };
  const run = async (query, timing) => {
    const page = await openApp(query, `env-budget/${query || 'default'}`, opts);
    try {
      return await timeEnvironmentFrames(page, timing);
    } finally {
      await page.close();
    }
  };
  log('');
  log(`Environment (spec 06, Requirement 16.4): High, ${ENV_BUDGET_WARMUP} warm-up + ${ENV_BUDGET_FRAMES} timed frames per preset`);
  const base = await run('', { frames: ENV_BUDGET_FRAMES, warmup: ENV_BUDGET_WARMUP });
  log(`  default            median ${base.median.toFixed(2)} ms  p95 ${base.p95.toFixed(2)} ms`);
  const presetLimit = base.p95 + Math.max(ENV_BUDGET_PRESET_SLACK.ms, ENV_BUDGET_PRESET_SLACK.rel * base.p95);
  const queries = [...ENV_TIME_PRESETS.map((p) => `time=${p}`), ...ENV_WEATHER_PRESETS.map((p) => `weather=${p}`)];
  for (const q of queries) {
    const r = await run(q, { frames: ENV_BUDGET_FRAMES, warmup: ENV_BUDGET_WARMUP });
    const ok = r.p95 <= presetLimit;
    log(`  ${q.padEnd(18)} median ${r.median.toFixed(2)} ms  p95 ${r.p95.toFixed(2)} ms  limit ${presetLimit.toFixed(2)}  ${ok ? 'pass' : 'FAIL'}`);
    if (!ok) failures.push(`env-budget/${q}: p95 ${r.p95.toFixed(2)} ms exceeds ${presetLimit.toFixed(2)} ms`);
    if (r.glError !== 0) failures.push(`env-budget/${q}: gl.getError() = 0x${r.glError.toString(16)}`);
  }
  // Time transition with re-bakes: quiet-night from the default at 60 fps.
  const frames = Math.round(ENV_BUDGET_TRANSITION_S * 60);
  const tr = await run('', { frames, warmup: ENV_BUDGET_WARMUP, mood: 'quiet-night' });
  const trLimit = base.p95 + Math.max(ENV_BUDGET_TRANSITION_SLACK.ms, ENV_BUDGET_TRANSITION_SLACK.rel * base.p95);
  const trOk = tr.p95 <= trLimit;
  log(
    `  transition         median ${tr.median.toFixed(2)} ms  p95 ${tr.p95.toFixed(2)} ms  limit ${trLimit.toFixed(2)}  ` +
      `${trOk ? 'pass' : 'FAIL'} (setMood('quiet-night'), ${frames} frames at 60 fps, ${tr.bakes} bakes)`,
  );
  if (!trOk) failures.push(`env-budget/transition: p95 ${tr.p95.toFixed(2)} ms exceeds ${trLimit.toFixed(2)} ms`);
  if (!(tr.bakes > 0)) failures.push('env-budget/transition: no bake happened');
  // Bake cost: median bake-frame time minus the median plain frame time of the same run.
  const bakeMs = Math.max(0, tr.bakeFrameMedian - tr.plainMedian);
  const bakeOk = bakeMs <= ENV_BAKE_MEDIAN_MAX_MS;
  log(
    `  bake               median ${bakeMs.toFixed(2)} ms (bake frame ${tr.bakeFrameMedian.toFixed(2)} - plain frame ` +
      `${tr.plainMedian.toFixed(2)})  limit ${ENV_BAKE_MEDIAN_MAX_MS.toFixed(2)}  ${bakeOk ? 'pass' : 'FAIL'}`,
  );
  if (!bakeOk) failures.push(`env-budget/bake: median ${bakeMs.toFixed(2)} ms exceeds ${ENV_BAKE_MEDIAN_MAX_MS} ms`);
  if (tr.glError !== 0) failures.push(`env-budget/transition: gl.getError() = 0x${tr.glError.toString(16)}`);
  return lines;
}

// ---------------------------------------------------------------------------------------------
// Spec 08: meadow section (Meadow_Shots, Baseline_Table, Fractal_D report)
// ---------------------------------------------------------------------------------------------

/**
 * Meadow_Shots (design.md, Headless verification). Poses are computed in the page from
 * window.__lnMath: the eye stands `eye` units above terrainH at corridor control point `point`;
 * `heading` 'along' looks along the corridor tangent (central difference of the neighbouring
 * control points, direction of travel), 'across' looks along its left normal (-tz, tx), i.e. across
 * the vegetation band; `pitchDeg` tilts the view down. With 30 deg at eye 0.9 the tussock frame
 * covers the ground from about 0.6 to 20 units ahead, with the 2 to 4 unit strip in its middle.
 * `toBank`: corridor point 2 (the boot pose) lies over the creek bed, so the eye steps along the
 * corridor normal in 0.05-unit steps (both sides, nearer side first, left on a tie) to the first
 * point where isVegetationAllowed(x, z, MEADOW_BANK_CLEARANCE) holds, i.e. the grass edge (user
 * decision, spec 08 task 1). The view direction is unchanged.
 */
const MEADOW_SHOTS = [
  { name: 'meadow-path', point: 2, eye: 0.9, pitchDeg: 12, heading: 'along', toBank: true },
  { name: 'meadow-tussock', point: 14, eye: 0.9, pitchDeg: 30, heading: 'along' },
  { name: 'meadow-drift', point: 16, eye: 1.2, pitchDeg: 8, heading: 'across' },
];
const MEADOW_REPORT_LOG = resolve(ROOT, 'tmp/meadow-report.log');
/** Grass clearance of placeGrass (spec 02); the bank step stops where grass may grow. */
const MEADOW_BANK_CLEARANCE = 2.4;
const MEADOW_BANK_STEP = 0.05;
const MEADOW_BANK_MAX = 15;

/**
 * Baseline_Table (spec 08 task 1, Requirements 12.1, 12.2, 13.1, 13.2, 14.1): every Standard_Shot
 * and Meadow_Shot measured by this script on the code before spec 08 (default verify:webgl run,
 * 960 x 540, DPR 1). Luma is the JPEG mean (0-255) and greenShare the mean G / (R + G + B), both on
 * the 240-px-wide JPEG decode used by lumaStats; fractalD is the box-counting estimate. The boot
 * luma (124.0 / 134.0) and the Standard_Shot fractalD values are the spec 02 / spec 07 checkpoint
 * values (tmp/checkpoint7/verify-webgl.log); the run measured 124.1 / 134.1 and D within 0.01 of them.
 * Measured in two runs (tmp/verify-08-task1-run1.log, run2.log), identical to 0.0001 in greenShare.
 * Task 1 recorded this table; task 8 gates against it (reportMeadow, measureMeadowBudget).
 */
const MEADOW_BASELINE = {
  high: {
    boot: { drawCalls: 27, triangles: 777_392, luma: 124.0, greenShare: 0.4102, fractalD: 1.58 },
    overview: { drawCalls: 27, triangles: 777_392, luma: 142.1, greenShare: 0.4119, fractalD: 1.5 },
    upstream: { drawCalls: 27, triangles: 777_392, luma: 125.2, greenShare: 0.4332, fractalD: 1.57 },
    refuge: { drawCalls: 27, triangles: 777_392, luma: 138.1, greenShare: 0.4008, fractalD: 1.55 },
    'meadow-path': { drawCalls: 27, triangles: 777_392, luma: 132.7, greenShare: 0.411, fractalD: 1.59 },
    'meadow-tussock': { drawCalls: 27, triangles: 777_392, luma: 95.1, greenShare: 0.4905, fractalD: 1.61 },
    'meadow-drift': { drawCalls: 27, triangles: 777_392, luma: 137.5, greenShare: 0.4169, fractalD: 1.61 },
  },
  low: {
    boot: { drawCalls: 15, triangles: 209_112, luma: 134.0, greenShare: 0.4002, fractalD: 1.6 },
    overview: { drawCalls: 15, triangles: 209_112, luma: 144.3, greenShare: 0.4104, fractalD: 1.49 },
    upstream: { drawCalls: 15, triangles: 209_112, luma: 127.9, greenShare: 0.43, fractalD: 1.55 },
    refuge: { drawCalls: 15, triangles: 209_112, luma: 139.8, greenShare: 0.3961, fractalD: 1.54 },
    'meadow-path': { drawCalls: 15, triangles: 209_112, luma: 136.2, greenShare: 0.4024, fractalD: 1.65 },
    'meadow-tussock': { drawCalls: 15, triangles: 209_112, luma: 100.0, greenShare: 0.481, fractalD: 1.53 },
    'meadow-drift': { drawCalls: 15, triangles: 209_112, luma: 140.4, greenShare: 0.4121, fractalD: 1.6 },
  },
};
/**
 * Spec 06 default High p95 frame time from tmp/budget.log. Printed for information next to the
 * same-run reference; the gate uses it only when no reference build can be made (fallback).
 */
const BASELINE_P95_MS = 6.5;
/** Requirement 12.3: allowed p95 growth over the reference p95 = max(ms, rel x reference). */
const MEADOW_P95_SLACK = { ms: 0.5, rel: 0.08 };
/** Requirement 12.3: the last committed spec 07 build, measured in the same --budget run. */
const REFERENCE_COMMIT = '630b88f';
/** Cache of reference bundles: tmp/budget-ref/<full commit hash>/index.html. */
const REFERENCE_DIR = resolve(ROOT, 'tmp/budget-ref');
/** URL path of the reference bundle on the local server. */
const REFERENCE_PATH = 'ref/';
/** Interleaved rounds (reference and current once each per round, order alternating). */
const MEADOW_P95_ROUNDS = 5;
/** Requirement 12.2: triangles may exceed the Baseline_Table by at most this share. */
const MEADOW_TRI_ALLOWANCE = 0.005;
/** Requirements 13.1, 13.2: the `boot` Boot_Luma (0-255) and Green_Share tolerances. */
const MEADOW_BOOT_LUMA_TOL = 4.0;
const MEADOW_BOOT_GREEN_TOL = 0.02;
/** Requirement 14.2: a Fractal_D rise above this prints a `D regression` note (never a failure). */
const MEADOW_D_REGRESSION = 0.02;
/** Requirement 16.4: mesh name -> instance capacity; exactly one mesh of each name. */
const MEADOW_CENSUS = { grass: 25_000, wildflowers: 800 };
/**
 * Requirement 16.3: two raw frames of `shot` 500 ms of app clock apart (stepFrame in 50 ms steps);
 * at least `minShare` of the pixels in the lower `lowerShare` of the frame change luma by `minDelta`.
 */
const MEADOW_WIND = { shot: 'meadow-tussock', quality: 'high', intervalMs: 500, stepMs: 50, lowerShare: 0.55, minDelta: 2, minShare: 0.02 };

/**
 * Runs in the page (passed to page.evaluate): installs window.__lnShotStats with lumaStats(dataUrl),
 * which decodes a JPEG data URL at 240 px wide and returns the luma mean and stddev, the
 * Green_Share (mean G / (R + G + B); a black pixel counts as 1/3) and the Fractal_D estimate.
 */
function installShotStats() {
  /**
   * Box-counting fractal dimension estimate (spec 02, Requirement 13.4, non-blocking).
   * Sobel gradient magnitude of the luma image, edges = magnitude above the 80th
   * percentile, box counts at 2, 4, 8, 16, 32 px, D = least-squares slope of
   * log N against log(1 / size). Returns null when the estimate is undefined.
   */
  function fractalDimension(px, w, h) {
    const luma = new Float32Array(w * h);
    for (let i = 0, j = 0; j < luma.length; i += 4, j++) {
      luma[j] = 0.2126 * px[i] + 0.7152 * px[i + 1] + 0.0722 * px[i + 2];
    }
    const mag = new Float32Array(w * h);
    for (let y = 1; y < h - 1; y++) {
      for (let x = 1; x < w - 1; x++) {
        const i = y * w + x;
        const tl = luma[i - w - 1], tc = luma[i - w], tr = luma[i - w + 1];
        const ml = luma[i - 1], mr = luma[i + 1];
        const bl = luma[i + w - 1], bc = luma[i + w], br = luma[i + w + 1];
        const gx = tr + 2 * mr + br - tl - 2 * ml - bl;
        const gy = bl + 2 * bc + br - tl - 2 * tc - tr;
        mag[i] = Math.hypot(gx, gy);
      }
    }
    const sorted = Float32Array.from(mag).sort();
    const threshold = sorted[Math.min(sorted.length - 1, Math.floor(0.8 * sorted.length))];
    const edge = new Uint8Array(w * h);
    let edgeCount = 0;
    for (let i = 0; i < mag.length; i++) {
      if (mag[i] > threshold) {
        edge[i] = 1;
        edgeCount++;
      }
    }
    if (edgeCount === 0) return null;
    const xs = [];
    const ys = [];
    for (const size of [2, 4, 8, 16, 32]) {
      const bw = Math.ceil(w / size);
      const occupied = new Uint8Array(bw * Math.ceil(h / size));
      let count = 0;
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          if (!edge[y * w + x]) continue;
          const b = Math.floor(y / size) * bw + Math.floor(x / size);
          if (!occupied[b]) {
            occupied[b] = 1;
            count++;
          }
        }
      }
      xs.push(Math.log(1 / size));
      ys.push(Math.log(count));
    }
    const k = xs.length;
    const mx = xs.reduce((a, b) => a + b, 0) / k;
    const my = ys.reduce((a, b) => a + b, 0) / k;
    let num = 0;
    let den = 0;
    for (let i = 0; i < k; i++) {
      num += (xs[i] - mx) * (ys[i] - my);
      den += (xs[i] - mx) ** 2;
    }
    const d = num / den;
    return Number.isFinite(d) ? d : null;
  }

  async function lumaStats(dataUrl) {
    const img = new Image();
    img.src = dataUrl;
    await img.decode();
    const w = 240;
    const h = Math.max(1, Math.round((img.height / img.width) * w));
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(img, 0, 0, w, h);
    const px = ctx.getImageData(0, 0, w, h).data;
    let sum = 0;
    let sumSq = 0;
    let green = 0;
    const n = w * h;
    for (let i = 0; i < px.length; i += 4) {
      const y = 0.2126 * px[i] + 0.7152 * px[i + 1] + 0.0722 * px[i + 2];
      sum += y;
      sumSq += y * y;
      const rgb = px[i] + px[i + 1] + px[i + 2];
      green += rgb > 0 ? px[i + 1] / rgb : 1 / 3;
    }
    const mean = sum / n;
    let fractalD = null;
    try {
      fractalD = fractalDimension(px, w, h);
    } catch {
      fractalD = null; // the report is informational and never fails the run
    }
    return { mean, stddev: Math.sqrt(Math.max(0, sumSq / n - mean * mean)), greenShare: green / n, fractalD };
  }

  window.__lnShotStats = { lumaStats, fractalDimension };
}

/**
 * Requirement 16.1, 16.2: renders the Meadow_Shots at High and Low on a fresh default page with
 * the loop stopped (the rig writes nothing, so the manual pose survives the render). Each shot
 * renders a settle frame (the first frame after setQuality may compile) and then the captured frame
 * at a fixed synthetic time, so the wind phase is the same on every run.
 */
async function runMeadowShots(mathCode) {
  const page = await openApp('', 'meadow');
  try {
    await page.addScriptTag({ content: mathCode });
    await page.evaluate(installShotStats);
    return await page.evaluate(
      async (o) => {
        const app = window.__app;
        const M = window.__lnMath;
        if (!app || !app.ready) throw new Error('window.__app is missing or not ready');
        if (!M || typeof M.terrainH !== 'function') throw new Error('window.__lnMath.terrainH is missing');
        app.stopLoop();
        const cam = app.camera;
        const gl = app.renderer.getContext();
        const P = M.CORRIDOR_POINTS;
        const N = P.length;
        function pose(s) {
          const p = P[s.point];
          const a = P[(s.point - 1 + N) % N];
          const b = P[(s.point + 1) % N];
          const len = Math.hypot(b.x - a.x, b.z - a.z);
          let fx = (b.x - a.x) / len;
          let fz = (b.z - a.z) / len;
          let x = p.x;
          let z = p.z;
          let bankOffset = 0;
          if (s.toBank && !M.isVegetationAllowed(x, z, o.bank.clearance)) {
            const nx = -fz;
            const nz = fx;
            let found = false;
            for (let d = o.bank.step; d <= o.bank.max && !found; d += o.bank.step) {
              for (const sign of [1, -1]) {
                if (M.isVegetationAllowed(p.x + sign * d * nx, p.z + sign * d * nz, o.bank.clearance)) {
                  x = p.x + sign * d * nx;
                  z = p.z + sign * d * nz;
                  bankOffset = sign * d;
                  found = true;
                  break;
                }
              }
            }
            if (!found) throw new Error(`${s.name}: no grass within ${o.bank.max} units of corridor point ${s.point}`);
          }
          if (s.heading === 'across') [fx, fz] = [-fz, fx];
          const ground = M.terrainH(x, z);
          const pitch = (s.pitchDeg * Math.PI) / 180;
          const eye = [x, ground + s.eye, z];
          const dir = [fx * Math.cos(pitch), -Math.sin(pitch), fz * Math.cos(pitch)];
          return { eye, ground, dir, bankOffset };
        }
        const shots = [];
        for (const q of o.qualities) {
          app.setQuality(q);
          for (const [k, s] of o.shots.entries()) {
            const { eye, ground, dir, bankOffset } = pose(s);
            cam.position.set(eye[0], eye[1], eye[2]);
            cam.lookAt(eye[0] + dir[0], eye[1] + dir[1], eye[2] + dir[2]);
            cam.updateMatrixWorld();
            const t = 300_000 + k * 10_000;
            app.stepFrame(t);
            app.stepFrame(t + 50);
            // Capture in the same task as the render, before the drawing buffer is cleared.
            const dataUrl = app.renderer.domElement.toDataURL('image/jpeg', 0.85);
            const m = app.getMetrics();
            const glError = gl.getError();
            shots.push({
              quality: q,
              resolved: m.quality,
              name: s.name,
              eye,
              ground,
              dir,
              bankOffset,
              drawCalls: m.drawCalls,
              triangles: m.triangles,
              glError,
              ...(await window.__lnShotStats.lumaStats(dataUrl)),
              dataUrl,
            });
          }
        }

        // Requirement 16.4: mesh census by name; capacity = instanceMatrix.count (the drawn
        // `count` follows the quality, the attribute keeps the High capacity).
        const census = {};
        for (const name of o.census) census[name] = [];
        app.scene.traverse((obj) => {
          if (obj.isMesh && Object.prototype.hasOwnProperty.call(census, obj.name)) {
            census[obj.name].push({
              instanced: obj.isInstancedMesh === true,
              capacity: obj.isInstancedMesh ? obj.instanceMatrix.count : null,
            });
          }
        });

        // Requirement 16.3: meadow-tussock at High, two raw frames 500 ms of app clock apart.
        // The clock advances through stepFrame in 50 ms steps (the dt clamp), so the wind phase
        // moves by the full 500 ms and the result does not depend on wall time.
        app.setQuality(o.wind.quality);
        const ws = o.shots.find((s) => s.name === o.wind.shot);
        const wp = pose(ws);
        cam.position.set(wp.eye[0], wp.eye[1], wp.eye[2]);
        cam.lookAt(wp.eye[0] + wp.dir[0], wp.eye[1] + wp.dir[1], wp.eye[2] + wp.dir[2]);
        cam.updateMatrixWorld();
        const W = gl.drawingBufferWidth;
        const H = gl.drawingBufferHeight;
        const rows = Math.floor(H * o.wind.lowerShare); // readPixels row 0 is the bottom of the frame
        const lumaRows = () => {
          const px = new Uint8Array(W * rows * 4);
          gl.readPixels(0, 0, W, rows, gl.RGBA, gl.UNSIGNED_BYTE, px);
          const l = new Float32Array(W * rows);
          for (let i = 0, j = 0; j < l.length; i += 4, j++) l[j] = 0.2126 * px[i] + 0.7152 * px[i + 1] + 0.0722 * px[i + 2];
          return l;
        };
        let wt = 900_000;
        app.stepFrame(wt);
        app.stepFrame((wt += o.wind.stepMs)); // settle (first frame after setQuality may compile)
        const before = lumaRows();
        const steps = Math.round(o.wind.intervalMs / o.wind.stepMs);
        for (let i = 0; i < steps; i++) app.stepFrame((wt += o.wind.stepMs));
        const after = lumaRows();
        let changed = 0;
        for (let i = 0; i < before.length; i++) if (Math.abs(after[i] - before[i]) >= o.wind.minDelta) changed++;
        const wind = {
          quality: app.getMetrics().quality,
          width: W,
          rows,
          height: H,
          steps,
          advancedMs: steps * o.wind.stepMs,
          changedShare: before.length > 0 ? changed / before.length : 0,
          glError: gl.getError(),
        };
        return { shots, census, wind };
      },
      {
        qualities: QUALITIES,
        shots: MEADOW_SHOTS,
        bank: { clearance: MEADOW_BANK_CLEARANCE, step: MEADOW_BANK_STEP, max: MEADOW_BANK_MAX },
        census: Object.keys(MEADOW_CENSUS),
        wind: MEADOW_WIND,
      },
    );
  } finally {
    await page.close();
  }
}

/**
 * Requirements 14.1, 16.1, 16.2 (report part): saves the Meadow_Shot JPEGs, fails on GL errors,
 * resolved quality, near-uniform frames and the frame budgets as the other sections do, and prints
 * per Standard_Shot and Meadow_Shot the draw calls, triangles, luma, Green_Share and Fractal_D next
 * to the Baseline_Table with deltas. Appends the before / now table to tmp/meadow-report.log.
 * Gates (Requirements 12.1, 12.2, 13.1, 13.2, 16.3, 16.4): draw calls equal to the table,
 * triangles at most +0.5 % over it and within the frame budget, the `boot` Boot_Luma within 4.0
 * and Green_Share within 0.02, the mesh census and the wind motion. Fractal_D only reports.
 */
function reportMeadow(standardShots, meadow) {
  const { shots: meadowShots, census, wind } = meadow;
  for (const s of meadowShots) {
    const file = `${s.name}-${s.quality}.jpg`;
    writeFileSync(resolve(SHOTS_DIR, file), Buffer.from(s.dataUrl.split(',')[1] ?? '', 'base64'));
    const name = `${s.name}-${s.quality}`;
    console.log(
      `[${name}] eye=(${s.eye.map((v) => v.toFixed(2)).join(', ')}) terrainH=${s.ground.toFixed(3)} bankOffset=${s.bankOffset.toFixed(2)} ` +
        `dir=(${s.dir.map((v) => v.toFixed(3)).join(', ')}) luma stddev=${s.stddev.toFixed(2)} -> tmp/shots/${file}`,
    );
    if (s.resolved !== s.quality) failures.push(`${name}: resolved quality ${s.resolved}`);
    if (s.glError !== 0) failures.push(`${name}: gl.getError() = 0x${s.glError.toString(16)}`);
    if (!(s.stddev >= MIN_LUMA_STDDEV)) failures.push(`${name}: near-zero pixel variance (stddev ${s.stddev.toFixed(2)})`);
    checkBudgets(name, s.quality, s);
  }

  const fin = (v) => typeof v === 'number' && Number.isFinite(v);
  const fmt = (v, d) => (fin(v) ? v.toFixed(d) : 'n/a');
  const delta = (v, b, d) => (fin(v) && fin(b) ? `${v - b >= 0 ? '+' : ''}${(v - b).toFixed(d)}` : 'n/a');
  const rows = [...standardShots, ...meadowShots].map((s) => ({
    quality: s.quality,
    name: s.name,
    drawCalls: s.drawCalls,
    triangles: s.triangles,
    luma: s.mean,
    greenShare: s.greenShare,
    fractalD: fin(s.fractalD) ? s.fractalD : null,
    base: MEADOW_BASELINE[s.quality]?.[s.name] ?? null,
  }));
  const lines = [];
  const log = (l) => {
    lines.push(l);
    console.log(l);
  };
  log(
    `[meadow] Baseline_Table gates (spec 08): drawCalls equal, triangles <= base x ${1 + MEADOW_TRI_ALLOWANCE} and budget, ` +
      `boot luma +-${MEADOW_BOOT_LUMA_TOL.toFixed(1)}, boot greenShare +-${MEADOW_BOOT_GREEN_TOL}; D report only (note above +${MEADOW_D_REGRESSION})`,
  );
  for (const r of rows) {
    const b = r.base ?? {};
    const id = `meadow/${r.quality}/${r.name}`;
    const triLimit = fin(b.triangles) ? Math.floor(b.triangles * (1 + MEADOW_TRI_ALLOWANCE)) : null;
    const dDelta = fin(r.fractalD) && fin(b.fractalD) ? r.fractalD - b.fractalD : null;
    log(
      `[${id}] drawCalls=${r.drawCalls} (base ${b.drawCalls ?? 'n/a'}) ` +
        `triangles=${r.triangles} (base ${b.triangles ?? 'n/a'}, limit ${triLimit ?? 'n/a'}/${TRIANGLE_BUDGET[r.quality]}) ` +
        `luma=${fmt(r.luma, 1)} (base ${fmt(b.luma, 1)}, ${delta(r.luma, b.luma, 1)}) ` +
        `greenShare=${fmt(r.greenShare, 4)} (base ${fmt(b.greenShare, 4)}, ${delta(r.greenShare, b.greenShare, 4)}) ` +
        `D=${fmt(r.fractalD, 2)} (base ${fmt(b.fractalD, 2)}, ${delta(r.fractalD, b.fractalD, 2)})` +
        (dDelta !== null && dDelta > MEADOW_D_REGRESSION + 1e-9 ? '  D regression' : ''),
    );
    if (!r.base) {
      failures.push(`${id}: no Baseline_Table entry`);
      continue;
    }
    // Requirement 12.1: draw calls equal to the Baseline_Table.
    if (r.drawCalls !== b.drawCalls) failures.push(`${id}: ${r.drawCalls} draw calls differ from the baseline ${b.drawCalls}`);
    // Requirement 12.2: triangles within +0.5 % of the baseline and within the frame budget.
    if (!(r.triangles <= triLimit)) {
      failures.push(`${id}: ${r.triangles} triangles exceed the baseline ${b.triangles} + ${MEADOW_TRI_ALLOWANCE * 100} % (${triLimit})`);
    }
    if (!(r.triangles <= TRIANGLE_BUDGET[r.quality])) {
      failures.push(`${id}: ${r.triangles} triangles exceed the ${r.quality} budget ${TRIANGLE_BUDGET[r.quality]}`);
    }
    // Requirements 13.1, 13.2: the boot frame keeps its brightness and hue.
    if (r.name === 'boot') {
      if (!(Math.abs(r.luma - b.luma) <= MEADOW_BOOT_LUMA_TOL)) {
        failures.push(`${id}: Boot_Luma ${fmt(r.luma, 1)} differs from the baseline ${b.luma.toFixed(1)} by more than ${MEADOW_BOOT_LUMA_TOL}`);
      }
      if (!(Math.abs(r.greenShare - b.greenShare) <= MEADOW_BOOT_GREEN_TOL)) {
        failures.push(
          `${id}: Green_Share ${fmt(r.greenShare, 4)} differs from the baseline ${b.greenShare.toFixed(4)} by more than ${MEADOW_BOOT_GREEN_TOL}`,
        );
      }
    }
  }

  // Requirement 16.4: exactly one mesh per name, instanced, with the shipped capacity.
  for (const [name, capacity] of Object.entries(MEADOW_CENSUS)) {
    const found = census[name] ?? [];
    const caps = found.map((m) => (m.instanced ? m.capacity : 'not instanced'));
    const ok = found.length === 1 && found[0].instanced && found[0].capacity === capacity;
    log(`[meadow/census] ${name}: ${found.length} mesh(es), capacity ${caps.join(', ') || 'n/a'} (expected 1 x ${capacity}) ${ok ? 'pass' : 'FAIL'}`);
    if (!ok) failures.push(`meadow/census: ${name} has ${found.length} mesh(es) with capacity ${caps.join(', ') || 'n/a'}, expected one with ${capacity}`);
  }

  // Requirement 16.3: wind moves the grass between two frames 500 ms of app clock apart.
  const windOk = wind.changedShare >= MEADOW_WIND.minShare;
  log(
    `[meadow/wind] ${MEADOW_WIND.shot} ${wind.quality}: ${wind.steps} x ${MEADOW_WIND.stepMs} ms = ${wind.advancedMs} ms app clock, ` +
      `lower ${wind.rows}/${wind.height} rows x ${wind.width} px, changed (|dL| >= ${MEADOW_WIND.minDelta}) ` +
      `${(wind.changedShare * 100).toFixed(2)} % (min ${(MEADOW_WIND.minShare * 100).toFixed(1)} %) ${windOk ? 'pass' : 'FAIL'}`,
  );
  if (wind.quality !== MEADOW_WIND.quality) failures.push(`meadow/wind: resolved quality ${wind.quality}`);
  if (wind.glError !== 0) failures.push(`meadow/wind: gl.getError() = 0x${wind.glError.toString(16)}`);
  if (!windOk) {
    failures.push(`meadow/wind: only ${(wind.changedShare * 100).toFixed(2)} % of the lower-frame pixels changed (min ${MEADOW_WIND.minShare * 100} %)`);
  }

  // tmp/meadow-report.log: the before (Baseline_Table) and now Fractal_D per shot (Requirement 14.3).
  const table = [
    `verify-webgl meadow report ${new Date().toISOString()}`,
    '  quality  shot             D before  D now  delta',
    ...rows.map(
      (r) =>
        `  ${r.quality.padEnd(7)}  ${r.name.padEnd(15)}  ${fmt(r.base?.fractalD, 2).padStart(8)}  ` +
        `${fmt(r.fractalD, 2).padStart(5)}  ${delta(r.fractalD, r.base?.fractalD, 2).padStart(5)}` +
        (fin(r.fractalD) && fin(r.base?.fractalD) && r.fractalD - r.base.fractalD > MEADOW_D_REGRESSION + 1e-9 ? '  D regression' : ''),
    ),
    '',
  ];
  mkdirSync(dirname(MEADOW_REPORT_LOG), { recursive: true });
  appendFileSync(MEADOW_REPORT_LOG, `${table.join('\n')}\n`);
  console.log(`[meadow] -> ${MEADOW_REPORT_LOG.slice(ROOT.length + 1)} (appended)`);
}

/**
 * Requirement 12.3: builds (or reuses) the reference bundle of REFERENCE_COMMIT, the last committed
 * spec 07 build. The source is exported with `git archive` into a scratch directory under
 * tmp/budget-ref/ (no worktree, no branch, nothing in the user's working tree changes), node_modules
 * is a symlink to the project's, and `npm run build` runs there. The bundle is cached as
 * tmp/budget-ref/<full hash>/index.html; the scratch directory is always removed.
 * Returns { commit, html, cached } or { error } (not a git checkout, unknown commit, build failure).
 */
function prepareReferenceBundle() {
  let commit;
  try {
    commit = execFileSync('git', ['-C', ROOT, 'rev-parse', '--verify', '--quiet', `${REFERENCE_COMMIT}^{commit}`], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  } catch (err) {
    return { error: `cannot resolve commit ${REFERENCE_COMMIT} (${err instanceof Error ? err.message.split('\n')[0] : err})` };
  }
  const cacheDir = resolve(REFERENCE_DIR, commit);
  const cacheFile = resolve(cacheDir, 'index.html');
  if (existsSync(cacheFile)) return { commit, html: readFileSync(cacheFile), cached: true };
  const srcDir = resolve(REFERENCE_DIR, `${commit}-src`);
  const tarFile = resolve(REFERENCE_DIR, `${commit}.tar`);
  const link = resolve(srcDir, 'node_modules');
  const cleanup = () => {
    // Unlink the node_modules symlink first so the recursive removal can never reach the real one.
    try {
      unlinkSync(link);
    } catch {
      // not created
    }
    rmSync(srcDir, { recursive: true, force: true });
    rmSync(tarFile, { force: true });
  };
  try {
    cleanup();
    mkdirSync(srcDir, { recursive: true });
    execFileSync('git', ['-C', ROOT, 'archive', '--format=tar', '-o', tarFile, commit], { stdio: ['ignore', 'pipe', 'pipe'] });
    execFileSync('tar', ['-xf', tarFile, '-C', srcDir], { stdio: ['ignore', 'pipe', 'pipe'] });
    symlinkSync(resolve(ROOT, 'node_modules'), link, 'dir');
    console.log(`[meadow-budget] building reference ${commit.slice(0, 7)} in ${srcDir.slice(ROOT.length + 1)} ...`);
    execFileSync('npm', ['run', 'build'], { cwd: srcDir, stdio: ['ignore', 'pipe', 'pipe'] });
    mkdirSync(cacheDir, { recursive: true });
    copyFileSync(resolve(srcDir, 'dist/index.html'), cacheFile);
    return { commit, html: readFileSync(cacheFile), cached: false };
  } catch (err) {
    const detail = err && typeof err === 'object' && 'stderr' in err && err.stderr ? String(err.stderr).trim().split('\n').slice(-3).join(' | ') : '';
    return { error: `reference build of ${commit.slice(0, 7)} failed: ${err instanceof Error ? err.message.split('\n')[0] : err}${detail ? ` (${detail})` : ''}` };
  } finally {
    cleanup();
  }
}

/**
 * Requirement 12.3: the `--budget` meadow section. Times the default High page the same way as the
 * spec 06 `default` row (fresh page, BUDGET_VIEWPORT at DPR 2, ENV_BUDGET_WARMUP + ENV_BUDGET_FRAMES
 * synchronized frames), for the current bundle and for the spec 07 reference bundle (`ref`, served
 * at /ref/) in MEADOW_P95_ROUNDS interleaved rounds (order R C, C R, R C, ... so slow drift of the
 * machine load hits both alike). It compares the medians of the per-round p95 values and fails when
 * current > reference + max(0.5 ms, 8 % of reference). Without a reference it warns and gates the
 * current median p95 against BASELINE_P95_MS instead. It is a separate run, so the spec 06
 * environment section stays unchanged. Returns the log lines.
 */
async function measureMeadowBudget(ref) {
  const lines = [];
  const log = (s) => {
    lines.push(s);
    console.log(s);
  };
  const opts = { viewport: BUDGET_VIEWPORT, deviceScaleFactor: BUDGET_DPR };
  const timing = { frames: ENV_BUDGET_FRAMES, warmup: ENV_BUDGET_WARMUP };
  const time = async (which) => {
    const base = which === 'reference' ? `${url}${REFERENCE_PATH}` : url;
    const page = await openApp('', `meadow-budget/${which}`, opts, base);
    try {
      return await timeEnvironmentFrames(page, timing);
    } finally {
      await page.close();
    }
  };
  const median = (arr) => {
    const s = [...arr].sort((x, y) => x - y);
    const m = s.length >> 1;
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
  };
  const hasRef = !ref.error;
  log('');
  log(
    `Meadow (spec 08, Requirement 12.3): default High, ${ENV_BUDGET_WARMUP} warm-up + ${ENV_BUDGET_FRAMES} timed frames, ` +
      `${MEADOW_P95_ROUNDS} interleaved rounds on fresh pages ${new Date().toISOString()}`,
  );
  if (hasRef) {
    log(`  reference: spec 07 build ${ref.commit.slice(0, 7)} (${ref.cached ? 'cached' : 'built'} tmp/budget-ref/${ref.commit}/index.html)`);
  } else {
    log(`  WARNING: no reference build (${ref.error}); falling back to the fixed baseline ${BASELINE_P95_MS.toFixed(2)} ms`);
  }
  const rows = { reference: [], current: [] };
  for (let i = 0; i < MEADOW_P95_ROUNDS; i++) {
    const order = !hasRef ? ['current'] : i % 2 === 0 ? ['reference', 'current'] : ['current', 'reference'];
    const parts = [];
    for (const which of order) {
      const r = await time(which);
      rows[which].push(r);
      parts.push(`${which} median ${r.median.toFixed(2)} p95 ${r.p95.toFixed(2)}`);
      if (r.glError !== 0) failures.push(`meadow-budget/${which}: gl.getError() = 0x${r.glError.toString(16)}`);
    }
    log(`  round ${i + 1}: ${parts.join('  |  ')}`);
  }
  const curP95 = median(rows.current.map((r) => r.p95));
  const curMedian = median(rows.current.map((r) => r.median));
  const refP95 = hasRef ? median(rows.reference.map((r) => r.p95)) : BASELINE_P95_MS;
  const limit = refP95 + Math.max(MEADOW_P95_SLACK.ms, MEADOW_P95_SLACK.rel * refP95);
  const delta = curP95 - refP95;
  const ok = curP95 <= limit;
  const refLabel = hasRef ? 'reference' : 'baseline (fallback)';
  if (hasRef) {
    const refMedian = median(rows.reference.map((r) => r.median));
    log(`  reference          median ${refMedian.toFixed(2)} ms  p95 ${refP95.toFixed(2)} ms (median of rounds)`);
  }
  log(`  current            median ${curMedian.toFixed(2)} ms  p95 ${curP95.toFixed(2)} ms (median of rounds)`);
  log(
    `  delta ${delta >= 0 ? '+' : ''}${delta.toFixed(2)} ms (${((delta / refP95) * 100).toFixed(1)} %) against ${refLabel} ` +
      `${refP95.toFixed(2)} ms  limit ${limit.toFixed(2)} ms  ${ok ? 'pass' : 'FAIL'}`,
  );
  if (hasRef) log(`  (info) fixed spec 06 baseline ${BASELINE_P95_MS.toFixed(2)} ms, not gated`);
  if (!ok) {
    failures.push(
      `meadow-budget/default: p95 ${curP95.toFixed(2)} ms exceeds ${limit.toFixed(2)} ms (${refLabel} ${refP95.toFixed(2)} ms)`,
    );
  }
  return lines;
}

// ---------------------------------------------------------------------------------------------
// Spec 07: HUD presence, auto-hide, trusted keys, focus guard, URL sync, draw-call identity, fallback
// ---------------------------------------------------------------------------------------------

/** App_Contract fields (Requirement 13.4): the HUD adds none. */
const HUD_CONTRACT_KEYS = [
  'camera', 'getMetrics', 'ready', 'renderer', 'scene', 'setMood', 'setQuality', 'startLoop', 'stepFrame', 'stopLoop',
];
/** Controls of Requirements 3.1, 6 and 7.1 plus the Settings_Chip (Requirement 15.1). */
const HUD_CONTROLS = [
  '#hud-chip',
  ...['dawn', 'morning', 'noon', 'golden-hour', 'dusk', 'night'].map((p) => `#hud button[data-time="${p}"]`),
  '#hud-time',
  ...['off', 'day-cycle', 'real-clock'].map((v) => `#hud-auto-${v}`),
  ...ENV_WEATHER_PRESETS.map((v) => `#hud-weather-${v}`),
  '#hud-wind',
  ...['golden-calm', 'fresh-morning', 'misty-dawn', 'soft-rain', 'quiet-night', 'living-day'].map((v) => `#hud-mood-${v}`),
  '#hud-pause',
  '#hud-break',
  ...['auto', 'high', 'low'].map((v) => `#hud-quality-${v}`),
  '#hud-mute',
  ...['master', 'wind', 'creek', 'birds'].map((v) => `#hud-vol-${v}`),
];
const HUD_LEGENDS = ['Mood', 'Time', 'Weather', 'Wind', 'Camera', 'Quality', 'Sound'];
/** Boot_Reveal (6,000 ms) plus 1,000 ms without input (Requirement 15.2). */
const HUD_HIDE_WAIT_MS = 6000 + 1000;
/** Idle_Timeout (4,000 ms) plus slack, for waiting on a hide after input. */
const HUD_IDLE_WAIT_MS = 4000 + 2000;
const HUD_MOVE_PX = 20;
/** Paused glide: after 4 s the camera must move less than 0.05 units in 1 s (task 8). */
const HUD_PAUSE_SETTLE_MS = 4000;
const HUD_PAUSE_WINDOW_MS = 1000;
const HUD_PAUSE_MAX_MOVE = 0.05;
/** Resumed glide: must move at least this far in HUD_RESUME_WINDOW_MS. */
const HUD_RESUME_WINDOW_MS = 4000;
const HUD_RESUME_MIN_MOVE = 0.1;
/** URL_Sync is 1,000 ms after the last environment event; the check allows 1,500 ms. */
const HUD_URL_TIMEOUT_MS = 1500;
const HUD_STATE_TIMEOUT_MS = 1000;
const HUD_FALLBACK_TEXT = 'Little Nature needs WebGL 2, which this browser or device does not provide.';

/** Reads the HUD state from the DOM and the App_Contract (design H13). */
async function hudState(page) {
  return page.evaluate(() => {
    const q = (s) => document.querySelector(s);
    const cam = window.__app.camera.position;
    return {
      state: q('#hud')?.dataset.state ?? null,
      expanded: q('#hud-chip')?.getAttribute('aria-expanded') ?? null,
      paused: q('#hud-pause')?.getAttribute('aria-pressed') ?? null,
      breakOn: q('#hud-break')?.getAttribute('aria-pressed') ?? null,
      breakDisabled: q('#hud-break')?.getAttribute('aria-disabled') ?? null,
      muted: q('#hud-mute')?.getAttribute('aria-pressed') ?? null,
      quality: q('input[name="hud-quality"]:checked')?.value ?? null,
      resolved: window.__app.getMetrics().quality,
      wind: q('#hud-wind')?.value ?? null,
      search: location.search,
      cam: [cam.x, cam.y, cam.z],
    };
  });
}

/** Waits for a predicate on hudState(); returns the last state and whether it held in time. */
async function waitHud(page, pred, timeoutMs = HUD_STATE_TIMEOUT_MS) {
  const t0 = Date.now();
  let s = await hudState(page);
  while (!pred(s) && Date.now() - t0 < timeoutMs) {
    await page.waitForTimeout(50);
    s = await hudState(page);
  }
  return { s, ok: pred(s), ms: Date.now() - t0 };
}

const dist3 = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

/** Moves the mouse HUD_MOVE_PX px in small button-less steps (a Reveal_Activity). */
async function hudMouseMove(page, from) {
  await page.mouse.move(from.x, from.y);
  await page.mouse.move(from.x + HUD_MOVE_PX, from.y, { steps: 5 });
  return { x: from.x + HUD_MOVE_PX, y: from.y };
}

/** Requirements 13.1, 13.4, 14.1, 14.4, 15.1-15.6 on a fresh page (no spec 05 input history). */
async function runHudChecks() {
  const page = await openApp('', 'hud');
  try {
    // 15.1, 13.1, 13.4: contract unchanged, #hud present at ready, every control named.
    const s0 = await page.evaluate(
      ({ controls, legends }) => {
        /** Accessible name: aria-label, aria-labelledby, a label element, or the visible text. */
        function name(el) {
          const aria = el.getAttribute('aria-label')?.trim();
          if (aria) return aria;
          const by = el.getAttribute('aria-labelledby');
          if (by) {
            const t = by.split(/\s+/).map((id) => document.getElementById(id)?.textContent ?? '').join(' ').trim();
            if (t) return t;
          }
          if (el.labels && el.labels.length) {
            const t = [...el.labels].map((l) => l.textContent ?? '').join(' ').trim();
            if (t) return t;
          }
          return el.tagName === 'BUTTON' ? (el.textContent ?? '').trim() : '';
        }
        const missing = [];
        const unnamed = [];
        const names = {};
        for (const sel of controls) {
          const el = document.querySelector(sel);
          if (!el) missing.push(sel);
          else {
            const n = name(el);
            names[sel] = n;
            if (!n) unnamed.push(sel);
          }
        }
        const root = document.querySelector('#hud');
        const foundLegends = [...document.querySelectorAll('#hud fieldset > legend')].map((l) => l.textContent.trim());
        return {
          ready: document.querySelector('#loading')?.classList.contains('ready') ?? false,
          keys: Object.keys(window.__app).sort(),
          hud: !!root,
          hudCount: document.querySelectorAll('#hud').length,
          rootLabel: root?.getAttribute('aria-label') ?? null,
          state: root?.dataset.state ?? null,
          panelHidden: document.querySelector('#hud-panel')?.hidden ?? null,
          missing,
          unnamed,
          count: Object.keys(names).length,
          missingLegends: legends.filter((l) => !foundLegends.includes(l)),
        };
      },
      { controls: HUD_CONTROLS, legends: HUD_LEGENDS },
    );
    const keysOk = JSON.stringify(s0.keys) === JSON.stringify(HUD_CONTRACT_KEYS);
    console.log(
      `[hud/structure] ready=${s0.ready} #hud=${s0.hudCount} label="${s0.rootLabel}" state=${s0.state} ` +
        `panelHidden=${s0.panelHidden} controls=${s0.count}/${HUD_CONTROLS.length} named, missing=${s0.missing.length} ` +
        `unnamed=${s0.unnamed.length} legends missing=${s0.missingLegends.length} contractKeys=${keysOk ? 'unchanged' : s0.keys.join(',')}`,
    );
    if (!keysOk) failures.push(`hud/structure: App_Contract keys changed: ${s0.keys.join(', ')}`);
    if (!s0.ready || s0.hudCount !== 1) failures.push(`hud/structure: expected 1 #hud at #loading.ready, found ${s0.hudCount}`);
    if (s0.rootLabel !== 'Scene controls') failures.push(`hud/structure: #hud aria-label is "${s0.rootLabel}"`);
    if (s0.state !== 'shown') failures.push(`hud/structure: boot data-state is ${s0.state}, expected shown`);
    if (s0.panelHidden !== true) failures.push('hud/structure: the Panel is not collapsed at boot');
    for (const sel of s0.missing) failures.push(`hud/structure: missing control ${sel}`);
    for (const sel of s0.unnamed) failures.push(`hud/structure: control ${sel} has no accessible name`);
    for (const l of s0.missingLegends) failures.push(`hud/structure: missing fieldset legend "${l}"`);

    // 15.2: hidden after Boot_Reveal + 1 s without input, shown after a 20 px mouse move.
    await page.waitForTimeout(HUD_HIDE_WAIT_MS);
    const idle = await hudState(page);
    const center = { x: VIEWPORT.width / 2, y: VIEWPORT.height / 2 };
    let mouse = await hudMouseMove(page, center);
    const moved = await waitHud(page, (s) => s.state === 'shown');
    console.log(`[hud/visibility] after ${HUD_HIDE_WAIT_MS} ms idle: ${idle.state}; after a ${HUD_MOVE_PX} px move: ${moved.s.state}`);
    if (idle.state !== 'hidden') failures.push(`hud/visibility: data-state ${idle.state} after ${HUD_HIDE_WAIT_MS} ms without input`);
    if (!moved.ok) failures.push(`hud/visibility: data-state ${moved.s.state} after a ${HUD_MOVE_PX} px mouse move`);

    // 15.3: trusted keys. Space pauses and holds the camera, then resumes.
    await page.keyboard.press('Space');
    const paused = await waitHud(page, (s) => s.paused === 'true');
    await page.waitForTimeout(HUD_PAUSE_SETTLE_MS);
    const holdA = (await hudState(page)).cam;
    await page.waitForTimeout(HUD_PAUSE_WINDOW_MS);
    const holdB = (await hudState(page)).cam;
    const holdMove = dist3(holdA, holdB);
    await page.keyboard.press('Space');
    const resumed = await waitHud(page, (s) => s.paused === 'false');
    const runA = resumed.s.cam;
    await page.waitForTimeout(HUD_RESUME_WINDOW_MS);
    const runMove = dist3(runA, (await hudState(page)).cam);
    console.log(
      `[hud/keys] Space: aria-pressed ${paused.s.paused}, moved ${holdMove.toExponential(2)}/${HUD_PAUSE_MAX_MOVE} in ` +
        `${HUD_PAUSE_WINDOW_MS} ms after ${HUD_PAUSE_SETTLE_MS} ms; Space again: aria-pressed ${resumed.s.paused}, ` +
        `moved ${runMove.toFixed(3)} in ${HUD_RESUME_WINDOW_MS} ms (>= ${HUD_RESUME_MIN_MOVE})`,
    );
    if (!paused.ok) failures.push(`hud/keys: Space left #hud-pause aria-pressed=${paused.s.paused}`);
    if (!(holdMove < HUD_PAUSE_MAX_MOVE)) failures.push(`hud/keys: paused camera moved ${holdMove.toFixed(4)} in ${HUD_PAUSE_WINDOW_MS} ms`);
    if (!resumed.ok) failures.push(`hud/keys: second Space left #hud-pause aria-pressed=${resumed.s.paused}`);
    if (!(runMove >= HUD_RESUME_MIN_MOVE)) failures.push(`hud/keys: resumed glide moved only ${runMove.toFixed(4)}`);

    // Q steps Auto -> High -> Low -> Auto; getMetrics().quality follows at High and Low.
    const q0 = await hudState(page);
    const steps = [];
    for (const want of ['high', 'low', 'auto']) {
      await page.keyboard.press('KeyQ');
      const r = await waitHud(page, (s) => s.quality === want);
      steps.push(`${r.s.quality}(${r.s.resolved})`);
      if (!r.ok) failures.push(`hud/keys: Q checked quality ${r.s.quality}, expected ${want}`);
      if (want !== 'auto' && r.s.resolved !== want) failures.push(`hud/keys: Q to ${want}: getMetrics().quality ${r.s.resolved}`);
    }
    console.log(`[hud/keys] Q: ${q0.quality} -> ${steps.join(' -> ')}`);
    if (q0.quality !== 'auto') failures.push(`hud/keys: boot quality radio ${q0.quality}, expected auto`);

    // M toggles mute (and back).
    await page.keyboard.press('KeyM');
    const m1 = await waitHud(page, (s) => s.muted === 'true');
    await page.keyboard.press('KeyM');
    const m2 = await waitHud(page, (s) => s.muted === 'false');
    console.log(`[hud/keys] M: aria-pressed ${m1.s.muted} -> ${m2.s.muted}`);
    if (!m1.ok || !m2.ok) failures.push(`hud/keys: M did not toggle #hud-mute (${m1.s.muted}, ${m2.s.muted})`);

    // B starts and cancels the micro-break (the rig is in `auto` mode: no drag or walk on this page).
    const b0 = await hudState(page);
    await page.keyboard.press('KeyB');
    const b1 = await waitHud(page, (s) => s.breakOn === 'true');
    await page.keyboard.press('KeyB');
    const b2 = await waitHud(page, (s) => s.breakOn === 'false');
    console.log(
      `[hud/keys] B: aria-disabled ${b0.breakDisabled}, aria-pressed ${b0.breakOn} -> ${b1.s.breakOn} -> ${b2.s.breakOn}`,
    );
    if (b0.breakDisabled !== 'false') failures.push(`hud/keys: #hud-break aria-disabled=${b0.breakDisabled} in auto mode`);
    if (!b1.ok) failures.push(`hud/keys: B did not start the micro-break (aria-pressed ${b1.s.breakOn})`);
    if (!b2.ok) failures.push(`hud/keys: second B did not cancel the micro-break (aria-pressed ${b2.s.breakOn})`);

    // Open the Panel with the Settings_Chip (the sliders are not focusable while it is collapsed).
    mouse = await hudMouseMove(page, { x: mouse.x - HUD_MOVE_PX, y: mouse.y });
    await waitHud(page, (s) => s.state === 'shown');
    await page.click('#hud-chip');
    const open = await waitHud(page, (s) => s.expanded === 'true');
    if (!open.ok) failures.push(`hud/panel: Settings_Chip left aria-expanded=${open.s.expanded}`);

    // 15.4: Space and Q do nothing while #hud-wind has focus.
    await page.focus('#hud-wind');
    const f0 = await hudState(page);
    await page.keyboard.press('Space');
    await page.keyboard.press('KeyQ');
    await page.waitForTimeout(300);
    const f1 = await hudState(page);
    const focused = await page.evaluate(() => document.activeElement?.id ?? null);
    await page.evaluate(() => document.activeElement instanceof HTMLElement && document.activeElement.blur());
    const guardOk = f0.paused === f1.paused && f0.quality === f1.quality && f0.wind === f1.wind;
    console.log(
      `[hud/focus] focused=#${focused}: pause ${f0.paused} -> ${f1.paused}, quality ${f0.quality} -> ${f1.quality}, ` +
        `wind ${f0.wind} -> ${f1.wind}`,
    );
    if (focused !== 'hud-wind') failures.push(`hud/focus: focus is on #${focused}, expected #hud-wind`);
    if (!guardOk) failures.push('hud/focus: Space or Q changed the pause state, quality or wind with #hud-wind focused');

    // 15.5: select soft-rain in the Panel; the URL carries weather=rain and auto=off within 1.5 s.
    const search0 = (await hudState(page)).search;
    await page.check('#hud-mood-soft-rain');
    const url = await waitHud(
      page,
      (s) => s.search.includes('weather=rain') && s.search.includes('auto=off'),
      HUD_URL_TIMEOUT_MS,
    );
    console.log(`[hud/url] soft-rain: "${search0}" -> "${url.s.search}" after ${url.ms} ms`);
    if (!url.ok) failures.push(`hud/url: search "${url.s.search}" lacks weather=rain and auto=off after ${HUD_URL_TIMEOUT_MS} ms`);

    // 14.1, 15.6: the same stopped frame with the HUD shown (panel open) and hidden draws the same.
    // Release both Holds first: focus leaves the radio and the pointer leaves the HUD_Root.
    await page.evaluate(() => document.activeElement instanceof HTMLElement && document.activeElement.blur());
    await hudMouseMove(page, center);
    const frame = (label) =>
      page.evaluate(
        ({ label }) => {
          const app = window.__app;
          const gl = app.renderer.getContext();
          if (label === 'shown') {
            app.stopLoop();
            app.setQuality('high');
            app.stepFrame(900_000);
          }
          app.stepFrame(900_000); // same time: dt 0, the same frame
          const m = app.getMetrics();
          return {
            state: document.querySelector('#hud')?.dataset.state ?? null,
            panelOpen: document.querySelector('#hud-panel')?.hidden === false,
            drawCalls: m.drawCalls,
            triangles: m.triangles,
            quality: m.quality,
            glError: gl.getError(),
          };
        },
        { label },
      );
    const shown = await frame('shown');
    const hiddenWait = await waitHud(page, (s) => s.state === 'hidden', HUD_IDLE_WAIT_MS);
    const hidden = await frame('hidden');
    await page.evaluate(() => window.__app.startLoop());
    console.log(
      `[hud/render] shown (panel open=${shown.panelOpen}): drawCalls=${shown.drawCalls} triangles=${shown.triangles}; ` +
        `${hidden.state}: drawCalls=${hidden.drawCalls} triangles=${hidden.triangles} (${shown.quality})`,
    );
    if (shown.state !== 'shown' || !shown.panelOpen) failures.push(`hud/render: shown frame had state ${shown.state}, panel open ${shown.panelOpen}`);
    if (!hiddenWait.ok || hidden.state !== 'hidden') failures.push(`hud/render: HUD did not hide (state ${hidden.state})`);
    if (shown.drawCalls !== hidden.drawCalls || shown.triangles !== hidden.triangles) {
      failures.push(
        `hud/render: shown ${shown.drawCalls} calls / ${shown.triangles} tris differs from hidden ` +
          `${hidden.drawCalls} / ${hidden.triangles}`,
      );
    }
    for (const r of [shown, hidden]) {
      if (r.glError !== 0) failures.push(`hud/render: gl.getError() = 0x${r.glError.toString(16)}`);
    }
    checkBudgets('hud/render', 'high', shown);
  } finally {
    await page.close();
  }
}

/** Requirement 15.7: getContext('webgl2') forced to null shows the Fallback_Message and no #hud. */
async function runHudFallback() {
  const page = await browser.newPage({ viewport: VIEWPORT, deviceScaleFactor: 1 });
  watchPage(page, 'hud/fallback');
  try {
    await page.addInitScript(() => {
      const orig = HTMLCanvasElement.prototype.getContext;
      HTMLCanvasElement.prototype.getContext = function getContext(type, ...rest) {
        return type === 'webgl2' ? null : orig.call(this, type, ...rest);
      };
      let contexts = 0;
      for (const name of ['AudioContext', 'webkitAudioContext']) {
        const C = window[name];
        if (typeof C !== 'function') continue;
        window[name] = class extends C {
          constructor(...a) {
            super(...a);
            contexts++;
          }
        };
      }
      Object.defineProperty(window, '__fallbackAudioContexts', { get: () => contexts });
    });
    await page.goto(url, { waitUntil: 'load' });
    let ok = true;
    try {
      await page.waitForFunction((text) => document.querySelector('#loading')?.textContent?.trim() === text, HUD_FALLBACK_TEXT, {
        timeout: READY_TIMEOUT_MS,
      });
    } catch {
      ok = false;
    }
    // A trusted click must not create an AudioContext on this path (no gesture listener, 9.3).
    await page.mouse.click(VIEWPORT.width / 2, VIEWPORT.height / 2);
    await page.waitForTimeout(200);
    const r = await page.evaluate(() => {
      const l = document.querySelector('#loading');
      return {
        text: l?.textContent?.trim() ?? null,
        role: l?.getAttribute('role') ?? null,
        ready: l?.classList.contains('ready') ?? null,
        hud: document.querySelectorAll('#hud').length,
        app: typeof window.__app,
        audioContexts: window.__fallbackAudioContexts,
      };
    });
    console.log(
      `[hud/fallback] #loading role=${r.role} ready=${r.ready} text="${r.text}" #hud=${r.hud} __app=${r.app} ` +
        `audioContexts after a click=${r.audioContexts}`,
    );
    if (!ok || r.text !== HUD_FALLBACK_TEXT) failures.push(`hud/fallback: #loading text is "${r.text}"`);
    if (r.role !== 'status') failures.push(`hud/fallback: #loading role=${r.role}`);
    if (r.ready !== false) failures.push('hud/fallback: #loading has the class ready');
    if (r.hud !== 0) failures.push(`hud/fallback: ${r.hud} #hud element(s) exist without WebGL 2`);
    if (r.audioContexts !== 0) failures.push(`hud/fallback: ${r.audioContexts} AudioContext(s) created without WebGL 2`);
  } finally {
    await page.close();
  }
}

const html = readFileSync(DIST_HTML);
/** --budget only: the spec 07 reference bundle (Requirement 12.3), served at /ref/. */
const reference = BUDGET_MODE ? prepareReferenceBundle() : null;
if (reference?.error) console.warn(`WARNING: ${reference.error}; the meadow p95 gate falls back to ${BASELINE_P95_MS} ms`);
const server = createServer((req, res) => {
  const path = (req.url ?? '').split('?')[0]; // the spec 06 preview uses ?time=&weather=
  if (path === '/' || path === '/index.html') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(html);
  } else if (reference?.html && (path === `/${REFERENCE_PATH}` || path === `/${REFERENCE_PATH}index.html`)) {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(reference.html);
  } else {
    // The bundle must not request anything else; record it as a failure.
    failures.push(`unexpected request: ${req.method} ${req.url}`);
    res.writeHead(404);
    res.end();
  }
});

/** @type {string[]} */
const failures = [];
await new Promise((r) => server.listen(0, '127.0.0.1', () => r(undefined)));
const addr = server.address();
const url = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}/`;

const browser = await chromium.launch({
  headless: true,
  // Use the GPU when present; otherwise Chromium falls back to SwiftShader for WebGL 2.
  // VERIFY_SWIFTSHADER=1 forces the software path (as on GPU-less CI machines).
  args: [
    '--ignore-gpu-blocklist',
    '--enable-unsafe-swiftshader',
    process.env.VERIFY_SWIFTSHADER === '1' ? '--use-angle=swiftshader' : '--use-angle=default',
  ],
});

let exitCode = 1;
try {
  const page = await browser.newPage(
    BUDGET_MODE
      ? { viewport: BUDGET_VIEWPORT, deviceScaleFactor: BUDGET_DPR }
      : { viewport: VIEWPORT, deviceScaleFactor: 1 },
  );
  watchPage(page);

  await page.goto(url, { waitUntil: 'load' });
  await page.waitForSelector('#loading.ready', { state: 'attached', timeout: READY_TIMEOUT_MS });

  if (BUDGET_MODE) {
    reportBudget(await measureBudget(page));
    await page.close();
    const envLines = await measureEnvironmentBudget();
    appendFileSync(BUDGET_LOG, `${envLines.join('\n')}\n`);
    console.log(`-> ${BUDGET_LOG.slice(ROOT.length + 1)} (environment section appended)`);
    const meadowLines = await measureMeadowBudget(reference ?? { error: 'not in --budget mode' });
    appendFileSync(BUDGET_LOG, `${meadowLines.join('\n')}\n`);
    console.log(`-> ${BUDGET_LOG.slice(ROOT.length + 1)} (meadow section appended)`);
    exitCode = failures.length === 0 ? 0 : 1;
  } else {
    await page.evaluate(installShotStats);
    const result = await page.evaluate(
      async ({ viewpoints, qualities }) => {
        const app = window.__app;
        if (!app || !app.ready) throw new Error('window.__app is missing or not ready');
        app.stopLoop();
        const gl = app.renderer.getContext();
        const glInfo = {
          version: gl.getParameter(gl.VERSION),
          renderer: (() => {
            const ext = gl.getExtension('WEBGL_debug_renderer_info');
            return ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
          })(),
        };
        const cam = app.camera;
        const bootPos = cam.position.clone();
        const bootQuat = cam.quaternion.clone();
        const { lumaStats } = window.__lnShotStats;

        const shots = [];
        for (const q of qualities) {
          app.setQuality(q);
          for (const vp of viewpoints) {
            if (vp.position) {
              cam.position.set(...vp.position);
              cam.lookAt(...vp.target);
            } else {
              cam.position.copy(bootPos);
              cam.quaternion.copy(bootQuat);
            }
            cam.updateMatrixWorld();
            app.stepFrame(vp.t);
            // Capture in the same task as the render, before the drawing buffer is cleared.
            const dataUrl = app.renderer.domElement.toDataURL('image/jpeg', 0.85);
            const m = app.getMetrics();
            const glError = gl.getError();
            shots.push({
              quality: q,
              resolved: m.quality,
              name: vp.name,
              drawCalls: m.drawCalls,
              triangles: m.triangles,
              frame: m.frame,
              glError,
              ...(await lumaStats(dataUrl)),
              dataUrl,
            });
          }
        }
        return { glInfo, shots };
      },
      { viewpoints: VIEWPOINTS, qualities: QUALITIES },
    );

    mkdirSync(SHOTS_DIR, { recursive: true });
    console.log(`WebGL: ${result.glInfo.version} | ${result.glInfo.renderer}`);
    for (const s of result.shots) {
      const file = resolve(SHOTS_DIR, `${s.quality}-${s.name}.jpg`);
      writeFileSync(file, Buffer.from(s.dataUrl.split(',')[1] ?? '', 'base64'));
      const callBudget = DRAW_CALL_BUDGET[s.quality];
      const triBudget = TRIANGLE_BUDGET[s.quality];
      console.log(
        `[${s.quality}/${s.name}] resolved=${s.resolved} drawCalls=${s.drawCalls}/${callBudget} ` +
          `triangles=${s.triangles}/${triBudget} luma mean=${s.mean.toFixed(1)} stddev=${s.stddev.toFixed(2)} ` +
          `greenShare=${s.greenShare.toFixed(4)} ` +
          `frame=${s.frame} -> tmp/shots/${s.quality}-${s.name}.jpg`,
      );
      // Non-blocking fractal report (Requirement 13.4): printed only, never a failure.
      const d = typeof s.fractalD === 'number' && Number.isFinite(s.fractalD) ? s.fractalD : null;
      console.log(
        `[${s.quality}/${s.name}] ` +
          (d === null
            ? 'D=n/a'
            : `D=${d.toFixed(2)} (target 1.3-1.5: ${d >= 1.3 && d <= 1.5 ? 'in band' : 'out of band'})`),
      );
      if (s.resolved !== s.quality) failures.push(`${s.quality}/${s.name}: resolved quality ${s.resolved}`);
      if (s.glError !== 0) failures.push(`${s.quality}/${s.name}: gl.getError() = 0x${s.glError.toString(16)}`);
      if (!(s.stddev >= MIN_LUMA_STDDEV)) {
        failures.push(`${s.quality}/${s.name}: near-zero pixel variance (stddev ${s.stddev.toFixed(2)})`);
      }
      if (!(s.drawCalls > 0) || !(s.triangles > 0)) failures.push(`${s.quality}/${s.name}: nothing drawn`);
      if (!(s.drawCalls <= callBudget)) {
        failures.push(`${s.quality}/${s.name}: ${s.drawCalls} draw calls exceed budget ${callBudget}`);
      }
      if (!(s.triangles <= triBudget)) {
        failures.push(`${s.quality}/${s.name}: ${s.triangles} triangles exceed budget ${triBudget}`);
      }
    }
    await runGlideChecks(page);
    // Spec 05: inject the pure math bundle (inline script, no request), then coverage and walk.
    const mathCode = await bundleMath();
    await page.addScriptTag({ content: mathCode });
    console.log(`[bundle] src/math IIFE (window.__lnMath): ${mathCode.length} bytes`);
    reportCoverage(await captureCoverage(page));
    reportManualWalk(await runManualWalk(page));
    await page.close();
    // Spec 08: Meadow_Shots on a fresh page, then the meadow report against the Baseline_Table.
    reportMeadow(result.shots, await runMeadowShots(mathCode));
    // Spec 06: presets through the query, then the stepped quiet-night transition. The default
    // boot exposure at the Window_View (Requirement 17.4) is the glide/reduced check above.
    await runEnvironmentPresets();
    await runEnvironmentTransition();
    // Spec 07: the HUD on a fresh page (trusted keys and mouse), then the WebGL 2 fallback page.
    await runHudChecks();
    await runHudFallback();
    exitCode = failures.length === 0 ? 0 : 1;
  }
} catch (err) {
  failures.push(`script error: ${err instanceof Error ? err.message : String(err)}`);
} finally {
  await browser.close();
  server.close();
}

if (failures.length > 0) {
  console.error(`verify-webgl${BUDGET_MODE ? ' --budget' : ''} FAILED (${failures.length}):`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`verify-webgl${BUDGET_MODE ? ' --budget' : ''} OK`);
process.exit(exitCode);
