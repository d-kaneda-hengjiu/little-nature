// Capture_Script (spec 09 release): deterministic Playwright capture of the Media_Set.
// Serves dist/index.html on 127.0.0.1 (same pattern as scripts/verify-webgl.mjs), renders each shot
// with the loop stopped and a fixed __app.stepFrame clock, and writes docs/media/<name>.jpg at the
// highest JPEG quality (0.85 down to 0.55 in 0.05 steps) that keeps the file <= 256,000 bytes.
// Options: --only <name>[,<name>] captures a subset; --out <dir> writes elsewhere (e.g. tmp/media).
import { createServer } from 'node:http';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { build } from 'rolldown';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DIST_HTML = resolve(ROOT, 'dist/index.html');
const MAX_BYTES = 256_000;
const Q_START = 0.85;
const Q_MIN = 0.55;
const Q_STEP = 0.05;
const VIEWPORT = { width: 1600, height: 900 };
const READY_TIMEOUT_MS = 60_000;
const FRAMES = 60;
const STEP_MS = 50;
const T0 = 300_000;

const argv = process.argv.slice(2);
const argOf = (k) => {
  const i = argv.indexOf(k);
  return i >= 0 ? argv[i + 1] : undefined;
};
const OUT_DIR = resolve(ROOT, argOf('--out') ?? 'docs/media');
const ONLY = argOf('--only')?.split(',').filter(Boolean);

/** Opens the HUD panel through the "Settings" chip. */
async function openHud(page) {
  await page.mouse.move(800, 450);
  await page.click('#hud-chip');
  await page.waitForSelector('#hud-panel:not([hidden])', { timeout: 5_000 });
}

/**
 * Meadow pose (task 1.2): the spec 08 `meadow-drift` pose (corridor point 16, eye 1.2, 8 deg down
 * across the band) showed a trunk and no flowers here, so the pose is derived from the placement
 * instead. It finds the densest Flower_Drift (most High wildflowers within 3 units), then picks the
 * first of 16 headings whose camera, 4.5 units back from the drift centre, stands where vegetation is
 * allowed and sees no tree trunk within 3 units of the view ray over 30 units. Eye 1.2 above
 * terrainH, looking at the drift centre (about 15 deg down). Deterministic: placement is seeded.
 */
async function meadowPose(page) {
  await page.addScriptTag({ content: await mathBundle() });
  await page.evaluate(() => {
    const M = window.__lnMath;
    const trees = M.placeTrees();
    const fl = M.placeWildflowers(trees);
    let best = fl[0];
    let bestN = -1;
    for (const f of fl) {
      let n = 0;
      for (const g of fl) if ((g.x - f.x) ** 2 + (g.z - f.z) ** 2 < 9) n++;
      if (n > bestN) [best, bestN] = [f, n];
    }
    const BACK = 4.5;
    let cx = best.x - BACK;
    let cz = best.z;
    for (let k = 0; k < 16; k++) {
      const ang = (k / 16) * 2 * Math.PI;
      const dx = Math.cos(ang);
      const dz = Math.sin(ang);
      const px = best.x - dx * BACK;
      const pz = best.z - dz * BACK;
      if (!M.isVegetationAllowed(px, pz, 2.4)) continue;
      const blocked = trees.some((t) => {
        const ax = t.x - px;
        const az = t.z - pz;
        const along = ax * dx + az * dz;
        return along > -1 && along < 30 && Math.abs(ax * dz - az * dx) < 3;
      });
      if (!blocked) [cx, cz] = [px, pz];
      if (!blocked) break;
    }
    const y = M.terrainH(cx, cz) + 1.2;
    const cam = window.__app.camera;
    cam.position.set(cx, y, cz);
    cam.lookAt(best.x, M.terrainH(best.x, best.z), best.z);
    cam.updateMatrixWorld();
    window.__meadowPose = { cx, cz, fx: best.x, fz: best.z, n: bestN };
  });
  console.log('meadow pose', await page.evaluate(() => JSON.stringify(window.__meadowPose)));
}
/** @type {{ name: string, query: string, mode: 'canvas' | 'page', prepare?: (page: any) => Promise<void>, after?: (page: any) => Promise<void> }[]} */
const SHOTS = [
  { name: 'golden-hour', query: '', mode: 'canvas' },
  { name: 'morning', query: '?time=morning', mode: 'canvas' },
  { name: 'rain', query: '?mood=soft-rain', mode: 'canvas' },
  { name: 'misty-dawn', query: '?mood=misty-dawn', mode: 'canvas' },
  { name: 'dusk', query: '?time=dusk', mode: 'canvas' },
  { name: 'night', query: '?mood=quiet-night', mode: 'canvas' },
  { name: 'hud', query: '', mode: 'page', after: openHud },
  { name: 'meadow', query: '', mode: 'canvas', prepare: meadowPose },
];

let mathCode = null;
/** Bundles the pure math needed for the meadow pose into an IIFE exposing window.__lnMath. */
async function mathBundle() {
  if (mathCode) return mathCode;
  const ts = (p) => JSON.stringify(resolve(ROOT, p));
  const entry = '\0capture-media-math';
  const src = [
    `export { placeTrees, placeWildflowers } from ${ts('src/math/floraPlacement.ts')};`,
    `export { terrainH, isVegetationAllowed } from ${ts('src/math/terrainHeight.ts')};`,
  ].join('\n');
  const result = await build({
    input: entry,
    cwd: ROOT,
    write: false,
    logLevel: 'warn',
    plugins: [{ name: 'capture-media-math', resolveId: (id) => (id === entry ? id : null), load: (id) => (id === entry ? src : null) }],
    output: { format: 'iife', name: '__lnMath' },
  });
  const chunk = result.output.find((o) => o.type === 'chunk');
  if (!chunk) throw new Error('rolldown produced no chunk for the math bundle');
  mathCode = chunk.code;
  return mathCode;
}

const fail = (msg) => {
  console.error(`capture-media FAILED: ${msg}`);
  process.exit(1);
};

if (!existsSync(DIST_HTML)) fail('dist/index.html is missing; run npm run build first');
const shots = ONLY ? SHOTS.filter((s) => ONLY.includes(s.name)) : SHOTS;
if (ONLY && shots.length !== ONLY.length) fail(`unknown shot in --only ${ONLY.join(',')}`);
mkdirSync(OUT_DIR, { recursive: true });

const html = readFileSync(DIST_HTML);
/** @type {string[]} */
const errors = [];
const server = createServer((req, res) => {
  const path = (req.url ?? '').split('?')[0];
  if (path === '/' || path === '/index.html') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(html);
  } else {
    errors.push(`unexpected request: ${req.method} ${req.url}`);
    res.writeHead(404);
    res.end();
  }
});
await new Promise((r) => server.listen(0, '127.0.0.1', () => r(undefined)));
const addr = server.address();
const url = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}/`;
const browser = await chromium.launch({
  headless: true,
  args: [
    '--ignore-gpu-blocklist',
    '--enable-unsafe-swiftshader',
    process.env.VERIFY_SWIFTSHADER === '1' ? '--use-angle=swiftshader' : '--use-angle=default',
  ],
});

/** @type {Map<string, number>} */
const qualityOf = new Map();
let exitCode = 0;
let current = '';
try {
  for (const shot of shots) {
    current = shot.name;
    errors.length = 0;
    const page = await browser.newPage({ viewport: VIEWPORT, deviceScaleFactor: 1 });
    page.on('console', (m) => m.type() === 'error' && errors.push(`console.error: ${m.text()}`));
    page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
    await page.goto(url + shot.query, { waitUntil: 'load' });
    await page.waitForSelector('#loading.ready', { state: 'attached', timeout: READY_TIMEOUT_MS });
    await page.evaluate(() => window.__app.stopLoop());
    if (shot.prepare) await shot.prepare(page);
    // Renders the settled frames; canvas shots encode every quality in the same task as the last
    // stepFrame, before the drawing buffer is cleared.
    const qualities = [];
    for (let q = Q_START; q >= Q_MIN - 1e-9; q -= Q_STEP) qualities.push(Math.round(q * 100) / 100);
    const encoded = await page.evaluate(
      ({ frames, step, t0, mode, qualities }) => {
        const app = window.__app;
        for (let k = 0; k < frames; k++) app.stepFrame(t0 + k * step);
        if (mode !== 'canvas') return null;
        return qualities.map((q) => app.renderer.domElement.toDataURL('image/jpeg', q));
      },
      { frames: FRAMES, step: STEP_MS, t0: T0, mode: shot.mode, qualities },
    );
    if (shot.after) await shot.after(page);
    let saved = false;
    for (const [i, q] of qualities.entries()) {
      const buf = encoded
        ? Buffer.from(encoded[i].split(',')[1], 'base64')
        : await page.screenshot({ type: 'jpeg', quality: Math.round(q * 100) });
      if (buf.length <= MAX_BYTES) {
        writeFileSync(resolve(OUT_DIR, `${shot.name}.jpg`), buf);
        qualityOf.set(shot.name, q);
        saved = true;
        break;
      }
      if (i === qualities.length - 1) throw new Error(`${buf.length} bytes at quality ${q} exceeds ${MAX_BYTES}`);
    }
    if (!saved) throw new Error('no image written');
    if (errors.length > 0) throw new Error(errors.join('; '));
    await page.close();
  }
  current = '';
} catch (err) {
  console.error(`capture-media FAILED${current ? ` (${current})` : ''}: ${err instanceof Error ? err.message : String(err)}`);
  exitCode = 1;
} finally {
  await browser.close();
  server.close();
}
if (exitCode !== 0) process.exit(exitCode);

// Property 1: every file in the output directory is a JPEG of at most MAX_BYTES.
const bad = [];
for (const f of readdirSync(OUT_DIR).sort()) {
  const p = resolve(OUT_DIR, f);
  if (!statSync(p).isFile()) continue;
  const buf = readFileSync(p);
  const isJpeg = buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  const q = qualityOf.get(f.replace(/\.jpg$/, ''));
  console.log(`${f} ${buf.length} ${q === undefined ? '-' : q.toFixed(2)}`);
  if (!isJpeg || buf.length > MAX_BYTES) bad.push(`${f} (${isJpeg ? 'jpeg' : 'not jpeg'}, ${buf.length} bytes)`);
}
if (bad.length > 0) fail(`Property 1 violated: ${bad.join(', ')}`);
console.log(`capture-media OK (${shots.length} shot${shots.length === 1 ? '' : 's'} into ${OUT_DIR})`);
