#!/usr/bin/env node
// Headless WebGL smoke test for the built single-file app.
// Serves dist/index.html on localhost, loads it in headless Chromium (SwiftShader fallback),
// waits for #loading.ready, then drives window.__app through 3 viewpoints at both `high` and
// `low` quality inside one page.evaluate() call. Fails on console errors, page errors,
// WebGL/GLSL warnings, or a near-uniform frame. JPEG captures go to tmp/shots/.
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
];
const QUALITIES = ['high', 'low'];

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
        return { mean, stddev: Math.sqrt(Math.max(0, sumSq / n - mean * mean)) };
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
    console.log(
      `[${s.quality}/${s.name}] resolved=${s.resolved} drawCalls=${s.drawCalls} ` +
        `triangles=${s.triangles} luma mean=${s.mean.toFixed(1)} stddev=${s.stddev.toFixed(2)} ` +
        `frame=${s.frame} -> tmp/shots/${s.quality}-${s.name}.jpg`,
    );
    if (s.resolved !== s.quality) failures.push(`${s.quality}/${s.name}: resolved quality ${s.resolved}`);
    if (s.glError !== 0) failures.push(`${s.quality}/${s.name}: gl.getError() = 0x${s.glError.toString(16)}`);
    if (!(s.stddev >= MIN_LUMA_STDDEV)) {
      failures.push(`${s.quality}/${s.name}: near-zero pixel variance (stddev ${s.stddev.toFixed(2)})`);
    }
    if (!(s.drawCalls > 0) || !(s.triangles > 0)) failures.push(`${s.quality}/${s.name}: nothing drawn`);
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
