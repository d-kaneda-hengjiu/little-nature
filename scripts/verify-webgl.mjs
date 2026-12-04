#!/usr/bin/env node
// Headless WebGL smoke test for the built single-file app.
// Serves dist/index.html on localhost, loads it in headless Chromium (SwiftShader fallback),
// waits for #loading.ready, then drives window.__app through 4 viewpoints at both `high` and
// `low` quality inside one page.evaluate() call. Fails on console errors, page errors,
// WebGL/GLSL warnings, a near-uniform frame, or a draw call / triangle budget overrun. JPEG captures go to tmp/shots/.
// Also prints a box-counting fractal dimension estimate per shot; that report never fails the run.
// Then runs the spec 03 glide checks: passive glide, reduced-motion Window_View (with a
// `high-window` capture) and resume, each 120 driven frames at 50 ms steps.
import { createServer } from 'node:http';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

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

const html = readFileSync(DIST_HTML);
const server = createServer((req, res) => {
  if (req.url === '/' || req.url === '/index.html') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(html);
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
  const page = await browser.newPage({ viewport: VIEWPORT, deviceScaleFactor: 1 });
  page.on('console', (msg) => {
    const type = msg.type();
    const text = msg.text();
    if (type === 'error') failures.push(`console.error: ${text}`);
    else if (type === 'warning' && GL_WARNING.test(text) && !GL_READBACK_NOTE.test(text)) {
      failures.push(`GL warning: ${text}`);
    }
  });
  page.on('pageerror', (err) => failures.push(`pageerror: ${err.message}`));
  page.on('request', (req) => {
    if (!req.url().startsWith(url) && !req.url().startsWith('data:')) {
      failures.push(`external request: ${req.url()}`);
    }
  });

  await page.goto(url, { waitUntil: 'load' });
  await page.waitForSelector('#loading.ready', { state: 'attached', timeout: READY_TIMEOUT_MS });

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

      /** Decodes a JPEG data URL and returns the luminance mean and standard deviation. */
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
        const n = w * h;
        for (let i = 0; i < px.length; i += 4) {
          const y = 0.2126 * px[i] + 0.7152 * px[i + 1] + 0.0722 * px[i + 2];
          sum += y;
          sumSq += y * y;
        }
        const mean = sum / n;
        let fractalD = null;
        try {
          fractalD = fractalDimension(px, w, h);
        } catch {
          fractalD = null; // the report is informational and never fails the run
        }
        return { mean, stddev: Math.sqrt(Math.max(0, sumSq / n - mean * mean)), fractalD };
      }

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
  exitCode = failures.length === 0 ? 0 : 1;
} catch (err) {
  failures.push(`script error: ${err instanceof Error ? err.message : String(err)}`);
} finally {
  await browser.close();
  server.close();
}

if (failures.length > 0) {
  console.error(`verify-webgl FAILED (${failures.length}):`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log('verify-webgl OK');
process.exit(exitCode);
