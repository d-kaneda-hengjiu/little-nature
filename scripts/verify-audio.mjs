#!/usr/bin/env node
// Headless audio verification for the procedural soundscape (spec 04, Requirements 13.2-13.4).
//
// The soundscape is reachable only from inside the bundle (a module-scope export of main.ts,
// deliberately not on window.__app), and the single-file build exposes no modules to the page.
// So the checks are split in three parts, all in one headless Chromium launched WITHOUT any
// autoplay override (an OfflineAudioContext never needs one):
//
//   1. Built page, before a gesture (13.2): an init script wraps AudioContext/webkitAudioContext
//      before any page code runs and counts constructions. After #loading.ready and a settle
//      delay, the count must be 0 and no console warning/error may have fired.
//   2. Built page, after a gesture (13.3, end to end): a trusted Playwright click reaches
//      main.ts's one-shot gesture listeners, which call soundscape.unlock(). The wrapped context
//      must be the only one, reach state 'running', and have started its looped sources.
//      The same init script also counts source-node start() calls on the wrapped contexts.
//   3. Soundscape module page (13.3 via the real API, and 13.4): src/audio/soundscape.ts and
//      src/math/audioMath.ts are bundled on the fly with rolldown (Vite 8's bundler, always
//      installed with vite) into an IIFE and injected with page.addScriptTag. There a pointerdown
//      listener calls createSoundscape().unlock() from a trusted click, and getState().status
//      must become 'running'. Then buildAudioGraph renders into an OfflineAudioContext for
//      RENDER_SECONDS: the full mix at the worst case (all sliders 1) and each layer soloed,
//      with non-overlapping planned bird phrases scheduled back to back. Each render must have
//      peak <= 0.85 + 0.02, no NaN/Infinity, and every soloed layer must be non-silent.
//
// Any console warning or error anywhere fails the run, except the known Chromium
// "GPU stall due to ReadPixels" driver performance note. Any external request fails the run.
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { build } from 'rolldown';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DIST_HTML = resolve(ROOT, 'dist/index.html');
const SOUNDSCAPE_TS = resolve(ROOT, 'src/audio/soundscape.ts');
const AUDIO_MATH_TS = resolve(ROOT, 'src/math/audioMath.ts');

const READY_TIMEOUT_MS = 60_000;
/** Time after #loading.ready during which no AudioContext may appear (Requirement 13.2). */
const PRE_GESTURE_SETTLE_MS = 1500;
const RUNNING_TIMEOUT_MS = 5000;
/** Looped sources started by graph.start(): wind, creek and the two wind LFO tables. */
const MIN_STARTED_SOURCES = 4;

const RENDER_SECONDS = 4; // >= 3 s (Requirement 13.4)
const RENDER_SAMPLE_RATE = 48_000;
const MASTER_CEILING = 0.85;
const PEAK_MARGIN = 0.02;
/** A soloed layer counts as non-silent above this RMS (about -80 dBFS). */
const MIN_SOLO_RMS = 1e-4;
const RENDER_SEED = 0x5eed_04;
/** Gap between back-to-back bird phrases in the offline render, in seconds. */
const BIRD_GAP_S = 0.3;

const ALLOWED_NOTE = /GPU stall due to ReadPixels/;
const VIEWPORT = { width: 960, height: 540 };

/** @type {string[]} */
const failures = [];

// ---------------------------------------------------------------------------
// On-the-fly bundle of the soundscape module (IIFE exposing window.__lnAudio)
// ---------------------------------------------------------------------------

const VIRTUAL_ENTRY = '\0verify-audio-entry';
async function bundleSoundscape() {
  const entrySource = [
    `export { createSoundscape, buildAudioGraph, createLoopBuffers, scheduleBirdPhrase } from ${JSON.stringify(SOUNDSCAPE_TS)};`,
    `export { computeSafeMix, planBirdPhrases } from ${JSON.stringify(AUDIO_MATH_TS)};`,
  ].join('\n');
  const result = await build({
    input: VIRTUAL_ENTRY,
    cwd: ROOT,
    write: false,
    logLevel: 'warn',
    plugins: [
      {
        name: 'verify-audio-entry',
        resolveId(id) {
          return id === VIRTUAL_ENTRY ? id : null;
        },
        load(id) {
          return id === VIRTUAL_ENTRY ? entrySource : null;
        },
      },
    ],
    output: { format: 'iife', name: '__lnAudio' },
  });
  const chunk = result.output.find((o) => o.type === 'chunk');
  if (!chunk) throw new Error('rolldown produced no chunk for the soundscape bundle');
  return chunk.code;
}

// ---------------------------------------------------------------------------
// Local server: the built page plus a blank page for the module checks
// ---------------------------------------------------------------------------

const html = readFileSync(DIST_HTML);
const BLANK_HTML = '<!doctype html><html><head><meta charset="utf-8"><title>audio</title></head><body></body></html>';
const server = createServer((req, res) => {
  if (req.url === '/' || req.url === '/index.html') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(html);
  } else if (req.url === '/blank.html') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(BLANK_HTML);
  } else {
    failures.push(`unexpected request: ${req.method} ${req.url}`);
    res.writeHead(404);
    res.end();
  }
});

/**
 * Runs before any page script: wraps the AudioContext constructors to count and keep every
 * instance, and counts AudioScheduledSourceNode.start() calls on those instances.
 */
function audioProbeInit() {
  const probe = { constructed: 0, contexts: [], starts: 0 };
  Object.defineProperty(window, '__audioProbe', { value: probe });
  for (const name of ['AudioContext', 'webkitAudioContext']) {
    const Base = window[name];
    if (typeof Base !== 'function') continue;
    const Wrapped = class extends Base {
      constructor(...args) {
        super(...args);
        probe.constructed++;
        probe.contexts.push(this);
      }
    };
    Object.defineProperty(Wrapped, 'name', { value: name });
    window[name] = Wrapped;
  }
  // AudioBufferSourceNode declares its own start(when, offset, duration), shadowing the one on
  // AudioScheduledSourceNode, so patch every prototype that owns a start method.
  for (const name of ['AudioScheduledSourceNode', 'AudioBufferSourceNode', 'OscillatorNode', 'ConstantSourceNode']) {
    const proto = window[name] && window[name].prototype;
    if (!proto || !Object.prototype.hasOwnProperty.call(proto, 'start')) continue;
    const start = proto.start;
    proto.start = function (...args) {
      if (probe.contexts.includes(this.context)) probe.starts++;
      return start.apply(this, args);
    };
  }
}

function watchPage(page, label, baseUrl, consoleLog) {
  page.on('console', (msg) => {
    const type = msg.type();
    if (type !== 'warning' && type !== 'error') return;
    const text = msg.text();
    if (ALLOWED_NOTE.test(text)) return;
    consoleLog.push(`${label} console.${type}: ${text}`);
  });
  page.on('pageerror', (err) => failures.push(`${label} pageerror: ${err.message}`));
  page.on('request', (req) => {
    const u = req.url();
    if (!u.startsWith(baseUrl) && !u.startsWith('data:') && !u.startsWith('blob:')) {
      failures.push(`${label} external request: ${u}`);
    }
  });
}

const fmt = (v) => (typeof v === 'number' ? v.toFixed(5) : String(v));

// ---------------------------------------------------------------------------
// Part 1 and 2: built page, before and after a trusted gesture
// ---------------------------------------------------------------------------

async function checkBuiltPage(browser, url) {
  const consoleLog = [];
  const page = await browser.newPage({ viewport: VIEWPORT, deviceScaleFactor: 1 });
  watchPage(page, '[page]', url, consoleLog);
  await page.addInitScript(audioProbeInit);
  await page.goto(url, { waitUntil: 'load' });
  await page.waitForSelector('#loading.ready', { state: 'attached', timeout: READY_TIMEOUT_MS });
  await page.waitForTimeout(PRE_GESTURE_SETTLE_MS);

  // 13.2: no context and no warnings before the gesture.
  const before = await page.evaluate(() => ({ constructed: window.__audioProbe.constructed }));
  const warningsBefore = consoleLog.length;
  console.log(`[pre-gesture] AudioContext constructions=${before.constructed} console warnings/errors=${warningsBefore}`);
  if (before.constructed !== 0) failures.push(`pre-gesture: ${before.constructed} AudioContext(s) exist before any gesture`);
  for (const m of consoleLog) failures.push(`pre-gesture: ${m}`);

  // 13.3 end to end: a trusted click reaches main.ts's one-shot unlock listeners.
  await page.mouse.click(VIEWPORT.width / 2, VIEWPORT.height / 2);
  let live = null;
  try {
    await page.waitForFunction(
      (minStarts) => {
        const p = window.__audioProbe;
        return p.contexts.length === 1 && p.contexts[0].state === 'running' && p.starts >= minStarts;
      },
      MIN_STARTED_SOURCES,
      { timeout: RUNNING_TIMEOUT_MS, polling: 50 },
    );
  } catch {
    // Reported below from the probe values.
  }
  // A second gesture must not build another context (the listeners removed themselves).
  await page.mouse.click(VIEWPORT.width / 3, VIEWPORT.height / 3);
  await page.keyboard.press('a');
  await page.waitForTimeout(300);
  live = await page.evaluate(() => {
    const p = window.__audioProbe;
    const c = p.contexts[0];
    return {
      constructed: p.constructed,
      state: c ? c.state : 'none',
      sampleRate: c ? c.sampleRate : 0,
      starts: p.starts,
    };
  });
  console.log(
    `[gesture/page] constructions=${live.constructed} ctx.state=${live.state} sampleRate=${live.sampleRate} ` +
      `sources started=${live.starts}`,
  );
  if (live.constructed !== 1) failures.push(`gesture/page: expected 1 AudioContext after gestures, got ${live.constructed}`);
  if (live.state !== 'running') failures.push(`gesture/page: AudioContext state is '${live.state}', not 'running'`);
  if (!(live.starts >= MIN_STARTED_SOURCES)) {
    failures.push(`gesture/page: only ${live.starts} sources started (expected >= ${MIN_STARTED_SOURCES})`);
  }
  for (const m of consoleLog.slice(warningsBefore)) failures.push(`gesture/page: ${m}`);
  await page.close();
}

// ---------------------------------------------------------------------------
// Part 3: soundscape module, real API gesture check and offline renders
// ---------------------------------------------------------------------------

async function checkModule(browser, url, bundleCode) {
  const consoleLog = [];
  const page = await browser.newPage({ viewport: VIEWPORT, deviceScaleFactor: 1 });
  watchPage(page, '[module]', url, consoleLog);
  await page.addInitScript(audioProbeInit);
  await page.goto(`${url}blank.html`, { waitUntil: 'load' });
  await page.addScriptTag({ content: bundleCode });

  // 13.3 via the real Soundscape_API: unlock() from a trusted pointerdown.
  const locked = await page.evaluate(() => {
    const ss = window.__lnAudio.createSoundscape({ seed: 0x5eed_04 });
    window.__ss = ss;
    window.__ssStates = [];
    ss.subscribe((s) => window.__ssStates.push(s.status));
    window.addEventListener('pointerdown', () => ss.unlock(), { once: true });
    return { status: ss.getState().status, constructed: window.__audioProbe.constructed };
  });
  if (locked.status !== 'locked') failures.push(`gesture/api: status before the gesture is '${locked.status}', not 'locked'`);
  if (locked.constructed !== 0) failures.push(`gesture/api: AudioContext exists before the gesture`);
  await page.mouse.click(VIEWPORT.width / 2, VIEWPORT.height / 2);
  try {
    await page.waitForFunction(() => window.__ss.getState().status === 'running', undefined, {
      timeout: RUNNING_TIMEOUT_MS,
      polling: 50,
    });
  } catch {
    // Reported below.
  }
  const api = await page.evaluate(() => {
    const s = window.__ss.getState();
    const out = { status: s.status, sampleRate: s.sampleRate, transitions: window.__ssStates.slice() };
    window.__ss.dispose();
    return out;
  });
  console.log(
    `[gesture/api] before=${locked.status} after=${api.status} sampleRate=${api.sampleRate} ` +
      `transitions=${api.transitions.join(' -> ')}`,
  );
  if (api.status !== 'running') failures.push(`gesture/api: getState().status is '${api.status}', not 'running'`);

  // 13.4: offline renders of the shared graph builder.
  const renders = await page.evaluate(
    async ({ seconds, sampleRate, seed, gap }) => {
      const A = window.__lnAudio;
      const full = A.computeSafeMix({ wind: 1, creek: 1, birds: 1 }, false);
      const cases = [
        { name: 'full-mix', mix: full, birds: true },
        { name: 'solo-wind', mix: { master: full.master, wind: full.wind, creek: 0, birds: 0 }, birds: false },
        { name: 'solo-creek', mix: { master: full.master, wind: 0, creek: full.creek, birds: 0 }, birds: false },
        { name: 'solo-birds', mix: { master: full.master, wind: 0, creek: 0, birds: full.birds }, birds: true },
      ];
      const out = [];
      for (const c of cases) {
        const ctx = new OfflineAudioContext(2, Math.round(seconds * sampleRate), sampleRate);
        const graph = A.buildAudioGraph(ctx, A.createLoopBuffers(ctx, seed), { mix: c.mix });
        graph.start(0);
        let phrases = 0;
        if (c.birds) {
          // Planned phrases back to back (no two phrases overlap, as in the live 5-14 s plan),
          // so the echo tails stack up as densely as the bird bound allows.
          let t = 0.1;
          for (const p of A.planBirdPhrases(seed, 600)) {
            if (t > seconds - 0.5) break;
            const end = A.scheduleBirdPhrase(graph, p, t);
            if (end === null) continue;
            phrases++;
            t = end + gap;
          }
        }
        const buf = await ctx.startRendering();
        let peak = 0;
        let sumSq = 0;
        let nonFinite = 0;
        let n = 0;
        for (let ch = 0; ch < buf.numberOfChannels; ch++) {
          const d = buf.getChannelData(ch);
          for (let i = 0; i < d.length; i++) {
            const v = d[i];
            if (!Number.isFinite(v)) {
              nonFinite++;
              continue;
            }
            const a = Math.abs(v);
            if (a > peak) peak = a;
            sumSq += v * v;
            n++;
          }
        }
        out.push({
          name: c.name,
          solo: c.name.startsWith('solo-'),
          phrases,
          duration: buf.duration,
          sampleRate: buf.sampleRate,
          peak,
          rms: n > 0 ? Math.sqrt(sumSq / n) : 0,
          nonFinite,
        });
        graph.dispose();
      }
      return out;
    },
    { seconds: RENDER_SECONDS, sampleRate: RENDER_SAMPLE_RATE, seed: RENDER_SEED, gap: BIRD_GAP_S },
  );
  const peakLimit = MASTER_CEILING + PEAK_MARGIN;
  for (const r of renders) {
    const peakDb = r.peak > 0 ? 20 * Math.log10(r.peak) : -Infinity;
    const rmsDb = r.rms > 0 ? 20 * Math.log10(r.rms) : -Infinity;
    console.log(
      `[offline/${r.name}] ${r.duration.toFixed(2)} s @ ${r.sampleRate} Hz peak=${fmt(r.peak)} (${peakDb.toFixed(1)} dBFS) ` +
        `rms=${fmt(r.rms)} (${rmsDb.toFixed(1)} dBFS) NaN/Inf=${r.nonFinite}` +
        (r.phrases > 0 ? ` birdPhrases=${r.phrases}` : ''),
    );
    if (!(r.duration >= 3)) failures.push(`offline/${r.name}: rendered only ${r.duration} s`);
    if (r.nonFinite !== 0) failures.push(`offline/${r.name}: ${r.nonFinite} non-finite samples`);
    if (!(r.peak <= peakLimit)) failures.push(`offline/${r.name}: peak ${r.peak} exceeds ${peakLimit}`);
    if (r.solo && !(r.rms > MIN_SOLO_RMS)) failures.push(`offline/${r.name}: layer is silent (rms ${r.rms})`);
  }
  for (const m of consoleLog) failures.push(`module: ${m}`);
  await page.close();
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

await new Promise((r) => server.listen(0, '127.0.0.1', () => r(undefined)));
const addr = server.address();
const url = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}/`;

// No --autoplay-policy override: the gesture checks must prove that nothing starts without one.
const browser = await chromium.launch({
  headless: true,
  args: ['--ignore-gpu-blocklist', '--enable-unsafe-swiftshader', '--use-angle=default'],
});

try {
  const bundleCode = await bundleSoundscape();
  console.log(`[bundle] soundscape + audioMath IIFE: ${bundleCode.length} bytes`);
  await checkBuiltPage(browser, url);
  await checkModule(browser, url, bundleCode);
} catch (err) {
  failures.push(`script error: ${err instanceof Error ? err.stack || err.message : String(err)}`);
} finally {
  await browser.close();
  server.close();
}

if (failures.length > 0) {
  console.error(`verify-audio FAILED (${failures.length}):`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log('verify-audio OK');
process.exit(0);
