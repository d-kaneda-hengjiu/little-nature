#!/usr/bin/env node
// Headless audio verification for the procedural soundscape (spec 04, Requirements 13.2-13.4;
// spec 04b, Requirement 8.1).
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
//      the HUD's trusted-gesture listeners (src/ui/hud.ts), which call soundscape.unlock(). The wrapped context
//      must be the only one, reach state 'running', and have started its looped sources.
//      The same init script also counts source-node start() calls on the wrapped contexts.
//   3. Soundscape module page (13.3 via the real API, and 13.4): src/audio/soundscape.ts,
//      src/math/audioMath.ts and src/math/birdSong.ts are bundled on the fly with rolldown (Vite 8's bundler, always
//      installed with vite) into an IIFE and injected with page.addScriptTag. There a pointerdown
//      listener calls createSoundscape().unlock() from a trusted click, and getState().status
//      must become 'running'. Then buildAudioGraph renders into an OfflineAudioContext for
//      RENDER_SECONDS: the full mix at the worst case (all sliders 1) and each layer soloed,
//      with planned `day` Bird_Events (planBirdEvents + scheduleBirdEvent) scheduled back to
//      back. Each render must have peak <= 0.85 + 0.02 = 0.87, no NaN/Infinity, and every soloed
//      layer (the bird solo included) must be non-silent.
//      Spec 06 (Requirement 17.7) adds three renders at the worst-case environment (rain 1,
//      night 1, wind strength 1, all sliders 1): the full mix and solos of the rain and cricket
//      layers, with the same peak, NaN/Infinity and non-silent-solo checks. As in the live
//      soundscape, their graphs are built without the environment loops, started, and the rain
//      and cricket buffers are attached from a setTimeout(0) task; rendering starts only after
//      that task ran and both sources exist. The wind filter bases are set to
//      windCutoffBase(1), as the live applyWindFilterBase does before the sources start.
//      Spec 07 (Requirement 15.9) renders the same worst-case full mix at Master_Level 1, 0.5
//      and 0 (computeSafeMix's fourth argument): each peak <= 0.87 with no NaN/Infinity, the
//      0.5 render non-silent and neither its peak nor its RMS above the 1 render's, and the
//      0 render's peak <= 1e-6.
//   Spec 07 (Requirements 8.4 and 15.8) adds the Audio_Hint to parts 1 and 2: before the
//   gesture, after the Hint_Delay and a button-less mouse move that reveals the HUD (the boot
//   reveal may already have ended), `#hud-audio` must be shown while 0 contexts exist; after the
//   trusted canvas click it must be hidden. A fresh page where only the hint's "Play sound"
//   button is clicked must reach exactly 1 context in state 'running'.
//   4. Bird spectral check (spec 04b, Requirement 8.2), in Node on a mono downmix of the bird
//      solo: 1024-point Hann FFT frames, hop 512; enough voiced frames, a wide p10-p90 spread
//      of the dominant frequency, and enough adjacent voiced frames whose dominant bin moves.
//      A built-in self-test runs the same check on a steady 3 kHz sine, which must fail.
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
const BIRD_SONG_TS = resolve(ROOT, 'src/math/birdSong.ts');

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
/** Bird_Activity of the planned events in the offline renders (the live default). */
const BIRD_ACTIVITY = 'day';
/** Planning horizon for the offline renders, in seconds (only the first few events are used). */
const BIRD_PLAN_HORIZON_S = 600;
/**
 * Spec 06 worst-case environment (Requirement 17.7): rain 1, night 1, wind strength 1, all
 * sliders 1. The bird events stay `day` (the densest plan), a louder case than the live night plan.
 */
const WORST_ENV = { rain: 1, night: 1, windStrength: 1 };
/** Spec 07 Master_Level renders of the worst-case full mix (Requirement 15.9). */
const MASTER_LEVELS = [1, 0.5, 0];
/** The Master_Level 0 render counts as silent at or below this peak. */
const MASTER_ZERO_PEAK = 1e-6;

/** Spec 07 Hint_Delay (src/math/hudMath.ts HINT_DELAY_MS) and the wait for the hint after it. */
const HINT_DELAY_MS = 1200;
const HINT_TIMEOUT_MS = HINT_DELAY_MS + 2000;
/** Button-less mouse move that reveals the HUD (> the 8 px Reveal_Move), away from the HUD. */
const REVEAL_MOVE = { from: [720, 60], to: [744, 60] };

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
    `export { createSoundscape, buildAudioGraph, createLoopBuffers, createEnvironmentBuffers, scheduleBirdEvent } from ${JSON.stringify(SOUNDSCAPE_TS)};`,
    `export { computeSafeMix, windLevelFactor, windCutoffBase, clampFrequency } from ${JSON.stringify(AUDIO_MATH_TS)};`,
    `export { planBirdEvents, BIRD_EVENT_GAP_S } from ${JSON.stringify(BIRD_SONG_TS)};`,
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

/** Audio_Hint and HUD state on the built page: the hint counts as shown only while the HUD is shown. */
function readHint(page) {
  return page.evaluate(() => {
    const hud = document.getElementById('hud');
    const hint = document.getElementById('hud-audio');
    const hudState = hud ? hud.dataset.state ?? 'none' : 'none';
    const hintHidden = hint ? hint.hidden : true;
    return {
      hudState,
      hintExists: hint !== null,
      hintHidden,
      hintShown: hint !== null && !hintHidden && hudState === 'shown',
      constructed: window.__audioProbe.constructed,
    };
  });
}

/**
 * Reveals the HUD with a button-less mouse move (pointermove with buttons 0, which is no
 * gesture), then waits until the Audio_Hint is shown. Returns the final hint state.
 */
async function revealAndWaitForHint(page) {
  await page.mouse.move(REVEAL_MOVE.from[0], REVEAL_MOVE.from[1]);
  await page.mouse.move(REVEAL_MOVE.to[0], REVEAL_MOVE.to[1], { steps: 4 });
  try {
    await page.waitForFunction(
      () => {
        const hud = document.getElementById('hud');
        const hint = document.getElementById('hud-audio');
        return hud !== null && hud.dataset.state === 'shown' && hint !== null && !hint.hidden;
      },
      undefined,
      { timeout: HINT_TIMEOUT_MS, polling: 50 },
    );
  } catch {
    // Reported by the caller from the returned state.
  }
  return readHint(page);
}

// ---------------------------------------------------------------------------
// Bird spectral sanity check (spec 04b, Requirement 8.2), run in Node on the solo-birds render
// ---------------------------------------------------------------------------

const FFT_SIZE = 1024;
const FFT_HOP = 512;
/** A frame is voiced at or above this RMS (about -46 dBFS) with its dominant bin in the band. */
const VOICED_RMS = 0.005;
const VOICED_BAND_HZ = [1000, 8000];
/** Consecutive voiced frames "move" when their dominant bins differ by at least this. */
const MOVE_BINS = 2;
// Thresholds, calibrated once on the seeded solo-birds render (RENDER_SEED, `day`, 4 s at
// 48 kHz, 3 songs), which measured 95 voiced frames, a 1828 Hz p10-p90 spread (2578-4406 Hz)
// and 31/82 = 37.8% moving pairs. Each threshold is about two thirds of the measured value
// (63, 1219 Hz, 25.2%), never above it, and never below the Requirement 8.2 minimums
// (20 frames, 600 Hz, 25%).
const MIN_VOICED_FRAMES = 60;
const MIN_SPREAD_HZ = 1200;
const MIN_MOVING_FRACTION = 0.25;
/** Steady-tone self-test: a 3 kHz sine at the bird solo's RMS must fail the check. */
const SELF_TEST_TONE_HZ = 3000;

/** In-place iterative radix-2 FFT; `re` and `im` have a power-of-two length. */
function fftInPlace(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wr = Math.cos(ang);
    const wi = Math.sin(ang);
    const half = len >> 1;
    for (let i = 0; i < n; i += len) {
      let cr = 1;
      let ci = 0;
      for (let k = 0; k < half; k++) {
        const a = i + k;
        const b = a + half;
        const tr = re[b] * cr - im[b] * ci;
        const ti = re[b] * ci + im[b] * cr;
        re[b] = re[a] - tr;
        im[b] = im[a] - ti;
        re[a] += tr;
        im[a] += ti;
        const ncr = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = ncr;
      }
    }
  }
}

/** Nearest-rank percentile of an ascending array. */
function percentile(sorted, p) {
  if (sorted.length === 0) return NaN;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return sorted[idx];
}

/**
 * Frames `samples` (1024-point Hann, hop 512). A frame is voiced when its unwindowed RMS is
 * >= VOICED_RMS and its dominant bin (largest magnitude, DC excluded) lies in VOICED_BAND_HZ.
 * Reverb tails count as frames like any other. A "pair" is two adjacent hop frames both voiced.
 */
function analyzeBirdSpectrum(samples, sampleRate) {
  const binHz = sampleRate / FFT_SIZE;
  const hann = new Float64Array(FFT_SIZE);
  for (let i = 0; i < FFT_SIZE; i++) hann[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (FFT_SIZE - 1));
  const re = new Float64Array(FFT_SIZE);
  const im = new Float64Array(FFT_SIZE);
  /** Dominant bin per frame, or -1 when unvoiced. */
  const bins = [];
  for (let start = 0; start + FFT_SIZE <= samples.length; start += FFT_HOP) {
    let sumSq = 0;
    for (let i = 0; i < FFT_SIZE; i++) {
      const v = samples[start + i];
      sumSq += v * v;
      re[i] = v * hann[i];
      im[i] = 0;
    }
    if (Math.sqrt(sumSq / FFT_SIZE) < VOICED_RMS) {
      bins.push(-1);
      continue;
    }
    fftInPlace(re, im);
    let best = 1;
    let bestMag = -1;
    for (let k = 1; k <= FFT_SIZE / 2; k++) {
      const m = re[k] * re[k] + im[k] * im[k];
      if (m > bestMag) {
        bestMag = m;
        best = k;
      }
    }
    const hz = best * binHz;
    bins.push(hz >= VOICED_BAND_HZ[0] && hz <= VOICED_BAND_HZ[1] ? best : -1);
  }
  const voiced = bins.filter((b) => b >= 0);
  const freqs = voiced.map((b) => b * binHz).sort((a, b) => a - b);
  let pairs = 0;
  let moving = 0;
  for (let i = 1; i < bins.length; i++) {
    if (bins[i] < 0 || bins[i - 1] < 0) continue;
    pairs++;
    if (Math.abs(bins[i] - bins[i - 1]) >= MOVE_BINS) moving++;
  }
  const p10 = percentile(freqs, 0.1);
  const p90 = percentile(freqs, 0.9);
  return {
    frames: bins.length,
    voiced: voiced.length,
    p10,
    p90,
    spreadHz: freqs.length > 0 ? p90 - p10 : 0,
    pairs,
    moving,
    movingFraction: pairs > 0 ? moving / pairs : 0,
    binHz,
  };
}

function formatSpectral(s) {
  return (
    `frames=${s.frames} voiced=${s.voiced} (min ${MIN_VOICED_FRAMES}) ` +
    `p10=${s.p10.toFixed(0)} Hz p90=${s.p90.toFixed(0)} Hz spread=${s.spreadHz.toFixed(0)} Hz (min ${MIN_SPREAD_HZ}) ` +
    `moving=${s.moving}/${s.pairs}=${(100 * s.movingFraction).toFixed(1)}% (min ${100 * MIN_MOVING_FRACTION}%, ` +
    `>= ${MOVE_BINS} bins = ${(MOVE_BINS * s.binHz).toFixed(1)} Hz)`
  );
}

/** Returns the list of Requirement 8.2 violations (empty when the check passes). */
function spectralFailures(s) {
  const out = [];
  if (!(s.voiced >= MIN_VOICED_FRAMES)) out.push(`only ${s.voiced} voiced frames (min ${MIN_VOICED_FRAMES})`);
  if (!(s.spreadHz >= MIN_SPREAD_HZ)) out.push(`p10-p90 spread ${s.spreadHz.toFixed(0)} Hz (min ${MIN_SPREAD_HZ})`);
  if (!(s.movingFraction >= MIN_MOVING_FRACTION)) {
    out.push(`moving fraction ${(100 * s.movingFraction).toFixed(1)}% (min ${100 * MIN_MOVING_FRACTION}%)`);
  }
  return out;
}

/** Negative control: a steady tone at `rms` for `seconds` must fail the spectral check. */
function spectralSelfTest(sampleRate, seconds, rms) {
  const n = Math.round(sampleRate * seconds);
  const x = new Float64Array(n);
  const amp = rms * Math.SQRT2;
  for (let i = 0; i < n; i++) x[i] = amp * Math.sin((2 * Math.PI * SELF_TEST_TONE_HZ * i) / sampleRate);
  const s = analyzeBirdSpectrum(x, sampleRate);
  console.log(`[spectral/self-test ${SELF_TEST_TONE_HZ} Hz sine rms=${rms.toFixed(3)}] ${formatSpectral(s)}`);
  if (spectralFailures(s).length === 0) failures.push('spectral/self-test: a steady tone passed the bird spectral check');
}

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

  // Spec 07 (8.4, 15.8): the Hint_Delay has passed (settle >= 1,200 ms); a button-less move
  // reveals the HUD, the Audio_Hint shows, and still no context exists (a move is no gesture).
  const hint = await revealAndWaitForHint(page);
  console.log(
    `[pre-gesture/hint] #hud data-state=${hint.hudState} #hud-audio shown=${hint.hintShown} ` +
      `AudioContext constructions=${hint.constructed}`,
  );
  if (!hint.hintExists) failures.push('pre-gesture/hint: #hud-audio is missing');
  else if (!hint.hintShown) {
    failures.push(`pre-gesture/hint: #hud-audio not shown after the Hint_Delay (hud=${hint.hudState}, hidden=${hint.hintHidden})`);
  }
  if (hint.constructed !== 0) failures.push(`pre-gesture/hint: ${hint.constructed} AudioContext(s) after a mouse move`);

  // 13.3 end to end: a trusted click on the canvas reaches the HUD's trusted-gesture unlock listeners.
  const center = { x: VIEWPORT.width / 2, y: VIEWPORT.height / 2 };
  const target = await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.tagName ?? 'none', center);
  if (target !== 'CANVAS') failures.push(`gesture/page: the click point hits <${target}>, not the canvas`);
  await page.mouse.click(center.x, center.y);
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
  // Spec 07 (15.8): the Audio_Hint is hidden once the sound runs (the click also revealed the HUD).
  const after = await readHint(page);
  console.log(`[gesture/hint] #hud data-state=${after.hudState} #hud-audio hidden=${after.hintHidden}`);
  if (!after.hintHidden) failures.push('gesture/hint: #hud-audio is still shown after the unlock');
  for (const m of consoleLog.slice(warningsBefore)) failures.push(`gesture/page: ${m}`);
  await page.close();
}

// ---------------------------------------------------------------------------
// Spec 07: a fresh built page unlocked only by the Audio_Hint "Play sound" button (15.8)
// ---------------------------------------------------------------------------

async function checkPlayButton(browser, url) {
  const consoleLog = [];
  const page = await browser.newPage({ viewport: VIEWPORT, deviceScaleFactor: 1 });
  watchPage(page, '[play-button]', url, consoleLog);
  await page.addInitScript(audioProbeInit);
  // Registered before any page script, so it runs before the HUD's window capture listener.
  await page.addInitScript(() => {
    const targets = [];
    Object.defineProperty(window, '__pointerDownTargets', { value: targets });
    window.addEventListener(
      'pointerdown',
      (e) => targets.push(e.target instanceof Element ? e.target.id || e.target.tagName : String(e.target)),
      { capture: true, passive: true },
    );
  });
  await page.goto(url, { waitUntil: 'load' });
  await page.waitForSelector('#loading.ready', { state: 'attached', timeout: READY_TIMEOUT_MS });
  await page.waitForTimeout(PRE_GESTURE_SETTLE_MS);
  const hint = await revealAndWaitForHint(page);
  if (!hint.hintShown) {
    failures.push(`play-button: #hud-audio not shown before the click (hud=${hint.hudState}, hidden=${hint.hintHidden})`);
  }
  if (hint.constructed !== 0) failures.push(`play-button: ${hint.constructed} AudioContext(s) before the click`);
  // Rest the pointer on the button first, as a user would: a button-less move (no gesture) that
  // reveals the HUD and starts a Hold, so the boot reveal or idle timeout cannot hide the hint
  // between Playwright's hit test and the click.
  const box = await page.locator('#hud-audio-play').boundingBox();
  if (box) {
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 6 });
    await page.waitForTimeout(100);
  }
  const held = await readHint(page);
  if (!held.hintShown) failures.push(`play-button: #hud-audio not shown with the pointer on it (hud=${held.hudState})`);
  if (held.constructed !== 0) failures.push(`play-button: ${held.constructed} AudioContext(s) after mouse moves`);
  // The only gesture on this page: a trusted click on the "Play sound" button. A raw mouse click
  // is used instead of page.click(): the HUD's window pointerdown listener already unlocks on the
  // press, so the hint hides before pointerup and Playwright's hit-target check would retry
  // against the canvas. The init script records the pointerdown target to prove the button got it.
  if (box) await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  else failures.push('play-button: #hud-audio-play has no bounding box');
  try {
    await page.waitForFunction(
      () => {
        const p = window.__audioProbe;
        return p.contexts.length === 1 && p.contexts[0].state === 'running';
      },
      undefined,
      { timeout: RUNNING_TIMEOUT_MS, polling: 50 },
    );
  } catch {
    // Reported below from the probe values.
  }
  await page.waitForTimeout(300);
  const res = await page.evaluate(() => {
    const p = window.__audioProbe;
    const c = p.contexts[0];
    const h = document.getElementById('hud-audio');
    return {
      constructed: p.constructed,
      state: c ? c.state : 'none',
      hintHidden: h ? h.hidden : true,
      downTargets: window.__pointerDownTargets.slice(),
    };
  });
  console.log(
    `[play-button] pointerdown targets=${res.downTargets.join(',') || 'none'} constructions=${res.constructed} ` +
      `ctx.state=${res.state} #hud-audio hidden=${res.hintHidden}`,
  );
  if (res.downTargets.length !== 1 || res.downTargets[0] !== 'hud-audio-play') {
    failures.push(`play-button: expected one pointerdown on #hud-audio-play, got [${res.downTargets.join(', ')}]`);
  }
  if (res.constructed !== 1) failures.push(`play-button: expected 1 AudioContext, got ${res.constructed}`);
  if (res.state !== 'running') failures.push(`play-button: AudioContext state is '${res.state}', not 'running'`);
  if (!res.hintHidden) failures.push('play-button: #hud-audio is still shown after the unlock');
  for (const m of consoleLog) failures.push(`play-button: ${m}`);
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
    async ({ seconds, sampleRate, seed, activity, horizon, worstEnv, masterLevels }) => {
      const A = window.__lnAudio;
      const sliders = { wind: 1, creek: 1, birds: 1 };
      const full = A.computeSafeMix(sliders, false);
      const envAudio = {
        windFactor: A.windLevelFactor(worstEnv.windStrength),
        rain: worstEnv.rain,
        night: worstEnv.night,
      };
      const env = A.computeSafeMix(sliders, false, envAudio);
      const silent = { master: env.master, wind: 0, creek: 0, birds: 0, rain: 0, crickets: 0 };
      const cases = [
        { name: 'full-mix', mix: full, birds: true },
        { name: 'solo-wind', mix: { master: full.master, wind: full.wind, creek: 0, birds: 0 }, birds: false },
        { name: 'solo-creek', mix: { master: full.master, wind: 0, creek: full.creek, birds: 0 }, birds: false },
        { name: 'solo-birds', mix: { master: full.master, wind: 0, creek: 0, birds: full.birds }, birds: true },
        // Spec 06 worst-case environment (Requirement 17.7).
        { name: 'env-full-mix', mix: env, birds: true, env: true },
        { name: 'solo-rain', mix: { ...silent, rain: env.rain }, birds: false, env: true },
        { name: 'solo-crickets', mix: { ...silent, crickets: env.crickets }, birds: false, env: true },
        // Spec 07 Master_Level renders of the worst-case full mix (Requirement 15.9).
        ...masterLevels.map((m) => ({
          name: `env-master-${m}`,
          master: m,
          mix: A.computeSafeMix(sliders, false, envAudio, m),
          birds: true,
          env: true,
        })),
      ];
      const out = [];
      for (const c of cases) {
        const ctx = new OfflineAudioContext(2, Math.round(seconds * sampleRate), sampleRate);
        let graph;
        let envAttached = null;
        if (c.env) {
          // Live path: graph without the environment loops, wind filter bases for the env's
          // wind strength, start, then attach the rain and cricket loops one task later and
          // wait for that task before rendering.
          graph = A.buildAudioGraph(ctx, A.createLoopBuffers(ctx, seed, { environment: false }), { mix: c.mix });
          const base = A.clampFrequency(A.windCutoffBase(worstEnv.windStrength), sampleRate);
          graph.wind.bandpass.frequency.value = base;
          graph.wind.lowpass.frequency.value = base;
          graph.start(0);
          envAttached = await new Promise((resolve) => {
            setTimeout(() => resolve(graph.attachEnvironmentBuffers(A.createEnvironmentBuffers(ctx, seed))), 0);
          });
          envAttached = envAttached && graph.rain.source !== null && graph.crickets.source !== null;
        } else {
          graph = A.buildAudioGraph(ctx, A.createLoopBuffers(ctx, seed), { mix: c.mix });
          graph.start(0);
        }
        let events = 0;
        let songs = 0;
        if (c.birds) {
          // The live day plan leaves 5-14 s between onsets, which would leave a 4 s render
          // mostly silent. So the planned events are re-timed back to back: each starts
          // BIRD_EVENT_GAP_S after the previous one ends (events never overlap, as in the live
          // plan), and the reverb tails of consecutive songs stack as densely as the live
          // scheduler allows.
          let t = 0.1;
          for (const e of A.planBirdEvents(seed, horizon, activity)) {
            if (t > seconds - 0.5) break;
            const end = A.scheduleBirdEvent(graph, e, t);
            if (end === null) continue;
            events++;
            songs += e.songs.length;
            t = end + A.BIRD_EVENT_GAP_S;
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
        // The bird solo is also returned as a mono (L+R)/2 downmix for the spectral check.
        let mono = null;
        if (c.name === 'solo-birds') {
          const l = buf.getChannelData(0);
          const r = buf.numberOfChannels > 1 ? buf.getChannelData(1) : l;
          mono = new Array(l.length);
          for (let i = 0; i < l.length; i++) mono[i] = 0.5 * (l[i] + r[i]);
        }
        out.push({
          name: c.name,
          masterLevel: c.master ?? null,
          master: c.mix.master,
          mono,
          solo: c.name.startsWith('solo-'),
          envAttached,
          gains: c.env ? { rain: c.mix.rain, crickets: c.mix.crickets, wind: c.mix.wind, birds: c.mix.birds } : null,
          events,
          songs,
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
    {
      seconds: RENDER_SECONDS,
      sampleRate: RENDER_SAMPLE_RATE,
      seed: RENDER_SEED,
      activity: BIRD_ACTIVITY,
      horizon: BIRD_PLAN_HORIZON_S,
      worstEnv: WORST_ENV,
      masterLevels: MASTER_LEVELS,
    },
  );
  const peakLimit = MASTER_CEILING + PEAK_MARGIN;
  for (const r of renders) {
    const peakDb = r.peak > 0 ? 20 * Math.log10(r.peak) : -Infinity;
    const rmsDb = r.rms > 0 ? 20 * Math.log10(r.rms) : -Infinity;
    console.log(
      `[offline/${r.name}] ${r.duration.toFixed(2)} s @ ${r.sampleRate} Hz peak=${fmt(r.peak)} (${peakDb.toFixed(1)} dBFS) ` +
        `rms=${fmt(r.rms)} (${rmsDb.toFixed(1)} dBFS) NaN/Inf=${r.nonFinite}` +
        (r.masterLevel !== null ? ` Master_Level=${r.masterLevel} master gain=${fmt(r.master)}` : '') +
        (r.events > 0 ? ` birdEvents=${r.events} birdSongs=${r.songs}` : '') +
        (r.gains
          ? ` env(rain=${WORST_ENV.rain} night=${WORST_ENV.night} wind=${WORST_ENV.windStrength}) ` +
            `gains rain=${fmt(r.gains.rain)} crickets=${fmt(r.gains.crickets)} wind=${fmt(r.gains.wind)} birds=${fmt(r.gains.birds)} ` +
            `envAttached=${r.envAttached}`
          : ''),
    );
    if (r.envAttached === false) failures.push(`offline/${r.name}: rain and cricket loops were not attached before rendering`);
    if (!(r.duration >= 3)) failures.push(`offline/${r.name}: rendered only ${r.duration} s`);
    if (r.nonFinite !== 0) failures.push(`offline/${r.name}: ${r.nonFinite} non-finite samples`);
    if (!(r.peak <= peakLimit)) failures.push(`offline/${r.name}: peak ${r.peak} exceeds ${peakLimit}`);
    if (r.name === 'solo-birds' && r.events === 0) failures.push(`offline/${r.name}: no bird event was scheduled`);
    if (r.solo && !(r.rms > MIN_SOLO_RMS)) failures.push(`offline/${r.name}: layer is silent (rms ${r.rms})`);
    if (r.mono) {
      const s = analyzeBirdSpectrum(Float64Array.from(r.mono), r.sampleRate);
      console.log(`[spectral/${r.name}] ${formatSpectral(s)}`);
      for (const f of spectralFailures(s)) failures.push(`spectral/${r.name}: ${f}`);
      spectralSelfTest(r.sampleRate, r.duration, r.rms);
    }
  }
  // Spec 07 (15.9): Master_Level ordering and silence. Same seed and graph, so only the master differs.
  const byLevel = new Map(renders.filter((r) => r.masterLevel !== null).map((r) => [r.masterLevel, r]));
  const m1 = byLevel.get(1);
  const mHalf = byLevel.get(0.5);
  const m0 = byLevel.get(0);
  if (!m1 || !mHalf || !m0) {
    failures.push('offline/master: a Master_Level render is missing');
  } else {
    console.log(
      `[offline/master] peak 1=${fmt(m1.peak)} 0.5=${fmt(mHalf.peak)} 0=${m0.peak.toExponential(2)} ` +
        `rms 1=${fmt(m1.rms)} 0.5=${fmt(mHalf.rms)} 0=${m0.rms.toExponential(2)}`,
    );
    if (!(mHalf.rms > MIN_SOLO_RMS)) failures.push(`offline/master: the Master_Level 0.5 render is silent (rms ${mHalf.rms})`);
    if (!(mHalf.peak <= m1.peak)) {
      failures.push(`offline/master: Master_Level 0.5 peak ${mHalf.peak} is above the Master_Level 1 peak ${m1.peak}`);
    }
    if (!(mHalf.rms <= m1.rms)) {
      failures.push(`offline/master: Master_Level 0.5 rms ${mHalf.rms} is above the Master_Level 1 rms ${m1.rms}`);
    }
    if (!(m0.peak <= MASTER_ZERO_PEAK)) {
      failures.push(`offline/master: Master_Level 0 peak ${m0.peak} exceeds ${MASTER_ZERO_PEAK}`);
    }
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
  console.log(`[bundle] soundscape + audioMath + birdSong IIFE: ${bundleCode.length} bytes`);
  await checkBuiltPage(browser, url);
  await checkPlayButton(browser, url);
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
