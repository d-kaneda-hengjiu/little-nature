#!/usr/bin/env node
// Headless WebGL smoke test for the built single-file app.
// Serves dist/index.html on localhost, loads it in headless Chromium (SwiftShader fallback),
// waits for #loading.ready, then drives window.__app through 4 viewpoints at both `high` and
// `low` quality inside one page.evaluate() call. Fails on console errors, page errors,
// WebGL/GLSL warnings, a near-uniform frame, or a draw call / triangle budget overrun. JPEG captures go to tmp/shots/.
// Also prints a box-counting fractal dimension estimate per shot; that report never fails the run.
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
