/**
 * Web Audio graph for the Little Nature soundscape (spec 04).
 *
 * This file holds the context-agnostic graph builder (task 3.1) and the lifecycle state
 * machine with the `SoundscapeApi` (task 3.2, `createSoundscape`), plus the Experience
 * (micro-break) reaction and the per-frame creek `update` (task 3.3).
 *
 * Rules for this module:
 *   - Never imports `three` or `src/main.ts`. All DSP math comes from `src/math/audioMath.ts`.
 *   - The builder accepts any `BaseAudioContext`, so the same graph renders live in an
 *     `AudioContext` or headlessly in an `OfflineAudioContext` (D10).
 *   - Only AudioBufferSourceNode, BiquadFilterNode, GainNode, StereoPannerNode, ConvolverNode,
 *     IIRFilterNode, OscillatorNode, and DynamicsCompressorNode are created. No DelayNode, no
 *     ScriptProcessorNode, and no AudioWorklet (Requirement 13.1; spec 04b Requirement 7.7).
 *   - The bird echo of spec 04 is replaced by a ConvolverNode reverb with a procedural impulse
 *     from `generateReverbImpulse` (spec 04b, task 3.1).
 *   - Every BiquadFilterNode and OscillatorNode frequency is a `clampFrequency` result
 *     (Requirement 4.5).
 */
import type { ExperienceApi, ExperienceEvent } from '../scene/types';
import {
  DEFAULT_ENV_AUDIO,
  DEFAULT_LEVELS,
  HARMONIC_MAX_GAIN,
  WIND_FACTOR_MAX,
  WIND_FACTOR_MIN,
  windCutoffBase,
  type EnvAudio,
  MB_DUCK_TAU,
  PARAM_UPDATE_HZ,
  RAMP_TAU,
  clampLevel,
  creekControl,
  type CameraPose,
  type LayerLevels,
  type SoundLayer,
  type SoundscapeStatus,
  WIND_LFO_MAX_S,
  WIND_LFO_MIN_S,
  buildSeamlessLoop,
  clampFrequency,
  computeSafeMix,
  generateBrownNoise,
  generatePinkNoise,
  normalizePeak,
  safeRampTau,
  seamlessRawLength,
  windLfoWiring,
  type SafeMix,
  type WindFilter,
} from '../math/audioMath';
import {
  ACTIVITY_PROFILES,
  BIRD_EVENT_GAP_S,
  birdDistanceControl,
  completionCueSong,
  isBirdActivity,
  generateReverbImpulse,
  harmonicAllowed,
  onePoleCoefficient,
  planBirdEvents,
  syllableCurves,
  type BirdActivity,
  type BirdEvent,
  type BirdSong,
} from '../math/birdSong';
import { generateCricketLoop, generateRainLoop } from '../math/weatherAudio';

// ---------------------------------------------------------------------------
// Graph constants (values not pinned by the design are marked "not pinned")
// ---------------------------------------------------------------------------

/**
 * Lowpass Q in dB for a Butterworth (maximally flat) response: Q_linear = 1/sqrt(2),
 * 20*log10(1/sqrt(2)) ≈ -3.0103 dB. Web Audio lowpass Q is in dB and its default of 1 dB
 * peaks slightly above unity; a flat response keeps the unity-gain assumption behind the
 * WIND_PEAK / CREEK_PEAK bounds of D3.
 */
export const BUTTERWORTH_Q_DB = 20 * Math.log10(Math.SQRT1_2);
/** Wind bandpass Q (linear, not pinned). Wide (about 2 octaves), so the bed sounds airy. */
export const WIND_BANDPASS_Q = 0.5;
/** Creek lowpass cutoff in Hz (not pinned). A soft murmur with no hiss. */
export const CREEK_CUTOFF_HZ = 650;
/** Seed offset of the bird reverb impulse stream (not pinned), so it is independent of the noise beds. */
export const REVERB_SEED_SALT = 0x7e_7eb5;
/** Default wind LFO periods in seconds (not pinned), inside [WIND_LFO_MIN_S, WIND_LFO_MAX_S] and unequal so the two filters drift apart. */
export const DEFAULT_WIND_LFO_PERIODS: Readonly<Record<WindFilter, number>> = Object.freeze({
  bandpass: 17,
  lowpass: 13,
});
/** Default wind LFO start phases as cycle fractions in [0, 1) (not pinned). */
export const DEFAULT_WIND_LFO_PHASES: Readonly<Record<WindFilter, number>> = Object.freeze({
  bandpass: 0,
  lowpass: 0.37,
});
/** Samples in the one-cycle sine table that drives each wind LFO. */
export const LFO_TABLE_LEN = 1024;
/** Extra time after a song's last envelope point (0) before its oscillators stop, in seconds. */
export const BIRD_STOP_PAD_S = 0.02;
/** Default seed for the loop buffers (not pinned). */
export const DEFAULT_AUDIO_SEED = 0x5eed_04;
/** Weight of brown noise in each creek channel; the rest is pink, for a little sparkle (not pinned). */
export const CREEK_BROWN_WEIGHT = 0.75;
/** Seed offsets of the rain and cricket loop streams (spec 06, not pinned), independent of the beds. */
export const RAIN_SEED_SALT = 0x0a1f_5eed;
export const CRICKET_SEED_SALT = 0x0c71_c4e7;
/**
 * Time constant of every environment-driven change (spec 06 Requirements 11.5, 11.6): layer
 * gains and both wind filter bases. 95% settle is about 3 s, above MIN_RAMP_S.
 */
export const ENV_AUDIO_TAU = 1.0;

/** Compressor settings of the second safety stage (design D3, Requirement 3.5). */
export const COMPRESSOR_SETTINGS = Object.freeze({
  threshold: -18,
  knee: 12,
  ratio: 4,
  attack: 0.08,
  release: 0.4,
  makeupGain: 0,
});

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/**
 * Precomputed buffers: wind is mono, creek is stereo (Requirement 2.5); reverb is the
 * 2-channel, 1.2 s bird reverb impulse (each channel L1 <= REVERB_L1).
 */
export interface LoopBuffers {
  readonly wind: AudioBuffer;
  readonly creek: AudioBuffer;
  readonly reverb: AudioBuffer;
  /**
   * Spec 06 rain (6 s) and cricket (8 s) stereo loops. Optional: the live soundscape generates
   * them one task after unlock and attaches them with `graph.attachEnvironmentBuffers`.
   */
  readonly rain?: AudioBuffer;
  readonly crickets?: AudioBuffer;
}

/** The two spec 06 environment loops (stereo each). */
export interface EnvironmentBuffers {
  readonly rain: AudioBuffer;
  readonly crickets: AudioBuffer;
}

export interface LoopBufferOptions {
  /** Also generate the rain and cricket loops (default true). */
  readonly environment?: boolean;
}

/** One environment layer: its gain (always present) and its looped source (once attached). */
export interface EnvironmentLayer {
  readonly gain: GainNode;
  readonly source: AudioBufferSourceNode | null;
}

export interface GraphConfig {
  /** Initial node gains. Defaults to `computeSafeMix(DEFAULT_LEVELS, false)`. Pass all zeros to start silent and ramp up. */
  readonly mix?: SafeMix;
  /** Wind LFO periods in seconds, each clamped to [WIND_LFO_MIN_S, WIND_LFO_MAX_S]. */
  readonly lfoPeriodsSec?: Partial<Record<WindFilter, number>>;
  /** Wind LFO start phases as cycle fractions; wrapped into [0, 1). */
  readonly lfoPhases?: Partial<Record<WindFilter, number>>;
  /** Creek lowpass cutoff in Hz, passed through `clampFrequency`. */
  readonly creekCutoffHz?: number;
  /** Output node. Defaults to `ctx.destination`. */
  readonly destination?: AudioNode;
}

export interface WindLfo {
  /** Looped one-cycle sine table (amplitude 1) at rate 1/period. */
  readonly source: AudioBufferSourceNode;
  /** Depth gain, `(WIND_CUTOFF_MAX - WIND_CUTOFF_MIN) / 2`, connected to the filter frequency. */
  readonly depth: GainNode;
  readonly periodSec: number;
}

export interface AudioGraph {
  readonly ctx: BaseAudioContext;
  readonly master: GainNode;
  readonly compressor: DynamicsCompressorNode;
  readonly wind: {
    readonly source: AudioBufferSourceNode;
    readonly bandpass: BiquadFilterNode;
    readonly lowpass: BiquadFilterNode;
    readonly gain: GainNode;
    readonly lfos: Readonly<Record<WindFilter, WindLfo>>;
  };
  readonly creek: {
    readonly source: AudioBufferSourceNode;
    readonly lowpass: BiquadFilterNode;
    readonly panner: StereoPannerNode;
    readonly gain: GainNode;
  };
  readonly birds: {
    /** Layer gain; each song's dry path and the reverb return connect here. */
    readonly gain: GainNode;
    /** Shared reverb (`normalize = false`, buffer `LoopBuffers.reverb`); each song's send connects here. */
    readonly reverb: ConvolverNode;
  };
  /** Spec 06 rain layer: stereo loop -> rain gain -> master. */
  readonly rain: EnvironmentLayer;
  /** Spec 06 cricket layer: stereo loop -> cricket gain -> master. */
  readonly crickets: EnvironmentLayer;
  /**
   * Creates the rain and cricket sources from `buffers`, connects them to their gains and, if the
   * graph already started, starts them now. Runs once; returns false if already attached or disposed.
   */
  attachEnvironmentBuffers(buffers: EnvironmentBuffers): boolean;
  /** True once `start()` has run. */
  readonly started: boolean;
  /** True once `dispose()` has run. */
  readonly disposed: boolean;
  /** Starts the looped sources and LFOs at `when` (default `ctx.currentTime`). Runs once. */
  start(when?: number): void;
  /** Stops every source and bird voice, disconnects every node. Idempotent. Does not close the context. */
  dispose(): void;
}

// ---------------------------------------------------------------------------
// Param ramp helper (D6), shared with the lifecycle in task 3.2
// ---------------------------------------------------------------------------

/**
 * Glides `param` to `target` with `setTargetAtTime(target, now, tau)` after holding the
 * current value at `now` (D6, Requirement 7.1). Uses `cancelAndHoldAtTime` where available;
 * otherwise (older Firefox) falls back to `cancelScheduledValues(now)` followed by
 * `setValueAtTime(param.value, now)`, which re-pins the current value and so causes no step.
 * `tau` is raised to the MIN_RAMP_S floor by `safeRampTau`. A non-finite target maps to 0.
 */
export function rampParam(
  ctx: BaseAudioContext,
  param: AudioParam,
  target: number,
  tau: number = RAMP_TAU,
): void {
  const value = Number.isFinite(target) ? target : 0;
  const now = ctx.currentTime;
  if (typeof param.cancelAndHoldAtTime === 'function') {
    param.cancelAndHoldAtTime(now);
  } else {
    const held = param.value;
    param.cancelScheduledValues(now);
    param.setValueAtTime(held, now);
  }
  param.setTargetAtTime(value, now, safeRampTau(tau));
}

// ---------------------------------------------------------------------------
// Buffers
// ---------------------------------------------------------------------------

/** Copies `data` into channel `ch` of `buffer` (avoids `copyToChannel` typed-array variance issues). */
function fillChannel(buffer: AudioBuffer, ch: number, data: Float32Array): void {
  buffer.getChannelData(ch).set(data.subarray(0, buffer.length));
}

/**
 * Generates the seamless loop buffers at `ctx.sampleRate` (Requirement 2.5):
 *   - wind: mono pink-noise loop;
 *   - creek: stereo loop, each channel an independent brown/pink blend
 *     (CREEK_BROWN_WEIGHT brown), so the bed has width;
 *   - rain and crickets (spec 06): stereo loops from `createEnvironmentBuffers`, skipped with
 *     `{ environment: false }`.
 * O(samples); run once, post-gesture.
 */
export function createLoopBuffers(
  ctx: BaseAudioContext,
  seed: number = DEFAULT_AUDIO_SEED,
  options: LoopBufferOptions = {},
): LoopBuffers {
  const sr = ctx.sampleRate;
  const rawLen = seamlessRawLength(sr);
  const s = seed >>> 0;

  const windLoop = buildSeamlessLoop(generatePinkNoise(s, rawLen), sr);
  const wind = ctx.createBuffer(1, windLoop.length, sr);
  fillChannel(wind, 0, windLoop);

  const creekChannel = (chSeed: number): Float32Array => {
    const brown = generateBrownNoise(chSeed, rawLen);
    const pink = generatePinkNoise((chSeed ^ 0x9e37_79b9) >>> 0, rawLen);
    const blend = new Float64Array(rawLen);
    for (let i = 0; i < rawLen; i++) {
      blend[i] = CREEK_BROWN_WEIGHT * brown[i]! + (1 - CREEK_BROWN_WEIGHT) * pink[i]!;
    }
    return buildSeamlessLoop(normalizePeak(blend), sr);
  };
  const left = creekChannel((s + 0x1001) >>> 0);
  const right = creekChannel((s + 0x2002) >>> 0);
  const creek = ctx.createBuffer(2, left.length, sr);
  fillChannel(creek, 0, left);
  fillChannel(creek, 1, right);

  const [revL, revR] = generateReverbImpulse((s ^ REVERB_SEED_SALT) >>> 0, sr);
  const reverb = ctx.createBuffer(2, revL.length, sr);
  fillChannel(reverb, 0, revL);
  fillChannel(reverb, 1, revR);

  if (options.environment === false) return { wind, creek, reverb };
  return { wind, creek, reverb, ...createEnvironmentBuffers(ctx, s) };
}

function stereoBuffer(ctx: BaseAudioContext, [left, right]: readonly [Float32Array, Float32Array]): AudioBuffer {
  const buffer = ctx.createBuffer(2, left.length, ctx.sampleRate);
  fillChannel(buffer, 0, left);
  fillChannel(buffer, 1, right);
  return buffer;
}

/**
 * Generates the spec 06 rain (6 s seamless) and cricket (8 s) stereo loops at `ctx.sampleRate`
 * (Requirements 12.1, 12.2). Both are peak-normalized to 0.95 by `weatherAudio`, so
 * RAIN_PEAK = CRICKET_PEAK = 1 bound them. About 5 MB of Float32 and 30 to 45 ms at 48 kHz
 * (measured in Node on Apple silicon), so the live soundscape runs it one task after unlock.
 */
export function createEnvironmentBuffers(
  ctx: BaseAudioContext,
  seed: number = DEFAULT_AUDIO_SEED,
): EnvironmentBuffers {
  const s = seed >>> 0;
  const sr = ctx.sampleRate;
  return {
    rain: stereoBuffer(ctx, generateRainLoop((s ^ RAIN_SEED_SALT) >>> 0, sr)),
    crickets: stereoBuffer(ctx, generateCricketLoop((s ^ CRICKET_SEED_SALT) >>> 0, sr)),
  };
}

/** One full sine cycle of LFO_TABLE_LEN samples at `ctx.sampleRate`, amplitude 1, loops seamlessly. */
function createLfoTable(ctx: BaseAudioContext): AudioBuffer {
  const table = ctx.createBuffer(1, LFO_TABLE_LEN, ctx.sampleRate);
  const data = new Float32Array(LFO_TABLE_LEN);
  for (let i = 0; i < LFO_TABLE_LEN; i++) data[i] = Math.sin((2 * Math.PI * i) / LFO_TABLE_LEN);
  fillChannel(table, 0, data);
  return table;
}

// ---------------------------------------------------------------------------
// Graph builder (D10)
// ---------------------------------------------------------------------------

function clampRange(v: number | undefined, lo: number, hi: number, fallback: number): number {
  if (v === undefined || !Number.isFinite(v)) return fallback;
  return v < lo ? lo : v > hi ? hi : v;
}

function wrap01(v: number | undefined, fallback: number): number {
  if (v === undefined || !Number.isFinite(v)) return fallback;
  return v - Math.floor(v);
}

function nonNegative(v: number): number {
  return Number.isFinite(v) && v > 0 ? v : 0;
}

/** Internal state shared between the graph object and `scheduleBirdSong`. */
interface GraphInternals {
  readonly voices: Set<OscillatorNode>;
  /** Node list of every scheduled song not yet ended; `dispose()` disconnects them (Requirement 7.7). */
  readonly songs: Set<AudioNode[]>;
  disposed: boolean;
}
const internals = new WeakMap<AudioGraph, GraphInternals>();

/**
 * Wires the soundscape node graph on any BaseAudioContext (D10, design architecture):
 *
 *   wind:  pink loop -> bandpass -> lowpass -> wind gain -> master
 *          LFO_bp -> depth -> bandpass.frequency;  LFO_lp -> depth -> lowpass.frequency
 *   creek: stereo loop -> lowpass -> StereoPanner -> creek gain -> master
 *   birds: [per song: voice -> StereoPanner -> dry gain] -> bird gain -> master
 *          [per song: voice (mono) -> send gain] -> reverb (ConvolverNode) -> bird gain
 *   rain:  stereo loop -> rain gain -> master         (spec 06; source once buffers attach)
 *   crickets: stereo loop -> cricket gain -> master   (spec 06; source once buffers attach)
 *   master -> DynamicsCompressor -> destination
 *
 * Wind LFOs: each filter's `frequency.value` is the sweep base from `windLfoWiring` and a
 * GainNode of the sweep depth adds `depth * lfo(t)`, so the realized cutoff is exactly
 * [WIND_CUTOFF_MIN, WIND_CUTOFF_MAX]. The LFO signal is a looped one-cycle sine table played
 * by an AudioBufferSourceNode at playbackRate `LFO_TABLE_LEN / (sampleRate * period)`.
 * An OscillatorNode is not used here because a 12-20 s LFO runs at 0.05-0.083 Hz, and every
 * OscillatorNode frequency must be a `clampFrequency` result, which is at least FREQ_MIN
 * = 40 Hz (Requirement 4.5). The table source gives the same sine at the required rate.
 *
 * Bird reverb (spec 04b N4, N6): a ConvolverNode with `normalize = false` (set before
 * `buffer`, so the engine never rescales the impulse) and the 2-channel procedural impulse.
 * Its output is bounded by the impulse L1 norm (<= REVERB_L1 = 1 per channel) times the input
 * peak, so a song's worst case into the bird gain is `voice * (dry + send * REVERB_L1)`, which
 * BIRD_PEAK = 1.792 covers. With a mono send and a 2-channel impulse the convolver yields two
 * decorrelated output channels (a diffuse, centered tail); the panned dry path is separate.
 *
 * Compressor: threshold -18 dB, knee 12 dB, ratio 4, attack 0.08 s, release 0.4 s. The
 * standard DynamicsCompressorNode has no makeup-gain control (only some engines expose a
 * non-standard `makeupGain`), so the default behavior already equals 0 dB makeup. If a
 * `makeupGain` AudioParam exists it is set to 0 explicitly.
 *
 * Initial gains come from `config.mix` (default `computeSafeMix(DEFAULT_LEVELS, false)`).
 * Sources are created but not started; call `graph.start(when)`.
 */
export function buildAudioGraph(
  ctx: BaseAudioContext,
  buffers: LoopBuffers,
  config: GraphConfig = {},
): AudioGraph {
  const sr = ctx.sampleRate;
  const mix = config.mix ?? computeSafeMix(DEFAULT_LEVELS, false);

  // ---- master and safety stage ----
  const master = ctx.createGain();
  master.gain.value = nonNegative(mix.master);
  const compressor = ctx.createDynamicsCompressor();
  compressor.threshold.value = COMPRESSOR_SETTINGS.threshold;
  compressor.knee.value = COMPRESSOR_SETTINGS.knee;
  compressor.ratio.value = COMPRESSOR_SETTINGS.ratio;
  compressor.attack.value = COMPRESSOR_SETTINGS.attack;
  compressor.release.value = COMPRESSOR_SETTINGS.release;
  const makeup = (compressor as unknown as { makeupGain?: unknown }).makeupGain;
  if (makeup && typeof makeup === 'object' && 'value' in makeup) {
    (makeup as AudioParam).value = COMPRESSOR_SETTINGS.makeupGain;
  }
  master.connect(compressor);
  compressor.connect(config.destination ?? ctx.destination);

  // ---- wind ----
  const windSource = ctx.createBufferSource();
  windSource.buffer = buffers.wind;
  windSource.loop = true;
  const bandpass = ctx.createBiquadFilter();
  bandpass.type = 'bandpass';
  bandpass.Q.value = WIND_BANDPASS_Q;
  const lowpass = ctx.createBiquadFilter();
  lowpass.type = 'lowpass';
  lowpass.Q.value = BUTTERWORTH_Q_DB;
  const windGain = ctx.createGain();
  windGain.gain.value = nonNegative(mix.wind);
  windSource.connect(bandpass);
  bandpass.connect(lowpass);
  lowpass.connect(windGain);
  windGain.connect(master);

  const lfoTable = createLfoTable(ctx);
  const makeLfo = (which: WindFilter, filter: BiquadFilterNode): WindLfo => {
    const { base, depth } = windLfoWiring(which, sr);
    filter.frequency.value = clampFrequency(base, sr);
    const periodSec = clampRange(
      config.lfoPeriodsSec?.[which],
      WIND_LFO_MIN_S,
      WIND_LFO_MAX_S,
      DEFAULT_WIND_LFO_PERIODS[which],
    );
    const source = ctx.createBufferSource();
    source.buffer = lfoTable;
    source.loop = true;
    source.playbackRate.value = LFO_TABLE_LEN / (sr * periodSec);
    const depthGain = ctx.createGain();
    depthGain.gain.value = depth;
    source.connect(depthGain);
    depthGain.connect(filter.frequency);
    return { source, depth: depthGain, periodSec };
  };
  const lfos = {
    bandpass: makeLfo('bandpass', bandpass),
    lowpass: makeLfo('lowpass', lowpass),
  };

  // ---- creek ----
  const creekSource = ctx.createBufferSource();
  creekSource.buffer = buffers.creek;
  creekSource.loop = true;
  const creekLowpass = ctx.createBiquadFilter();
  creekLowpass.type = 'lowpass';
  creekLowpass.Q.value = BUTTERWORTH_Q_DB;
  creekLowpass.frequency.value = clampFrequency(config.creekCutoffHz ?? CREEK_CUTOFF_HZ, sr);
  const creekPanner = ctx.createStereoPanner();
  creekPanner.pan.value = 0;
  const creekGain = ctx.createGain();
  creekGain.gain.value = nonNegative(mix.creek);
  creekSource.connect(creekLowpass);
  creekLowpass.connect(creekPanner);
  creekPanner.connect(creekGain);
  creekGain.connect(master);

  // ---- birds ----
  const birdGain = ctx.createGain();
  birdGain.gain.value = nonNegative(mix.birds);
  const reverb = ctx.createConvolver();
  // Must precede `buffer`: normalization is applied when the buffer is assigned.
  reverb.normalize = false;
  reverb.buffer = buffers.reverb;
  reverb.connect(birdGain);
  birdGain.connect(master);

  // ---- environment layers (spec 06): looped stereo source -> layer gain -> master ----
  const rainGain = ctx.createGain();
  rainGain.gain.value = nonNegative(mix.rain);
  rainGain.connect(master);
  const cricketGain = ctx.createGain();
  cricketGain.gain.value = nonNegative(mix.crickets);
  cricketGain.connect(master);
  let rainSource: AudioBufferSourceNode | null = null;
  let cricketSource: AudioBufferSourceNode | null = null;

  const sources: AudioBufferSourceNode[] = [windSource, creekSource, lfos.bandpass.source, lfos.lowpass.source];
  const nodes: AudioNode[] = [
    master, compressor, windSource, bandpass, lowpass, windGain,
    lfos.bandpass.source, lfos.bandpass.depth, lfos.lowpass.source, lfos.lowpass.depth,
    creekSource, creekLowpass, creekPanner, creekGain,
    birdGain, reverb,
    rainGain, cricketGain,
  ];
  const state: GraphInternals = { voices: new Set(), songs: new Set(), disposed: false };
  let started = false;
  /** A looped environment source; attached after `start()` it starts at `currentTime`. */
  const loopSource = (buffer: AudioBuffer, gain: GainNode): AudioBufferSourceNode => {
    const src = ctx.createBufferSource();
    src.buffer = buffer;
    src.loop = true;
    src.connect(gain);
    sources.push(src);
    nodes.push(src);
    if (started) src.start(ctx.currentTime);
    return src;
  };
  const attachEnvironmentBuffers = (env: EnvironmentBuffers): boolean => {
    if (state.disposed || rainSource || cricketSource) return false;
    rainSource = loopSource(env.rain, rainGain);
    cricketSource = loopSource(env.crickets, cricketGain);
    return true;
  };

  const graph: AudioGraph = {
    ctx,
    master,
    compressor,
    wind: { source: windSource, bandpass, lowpass, gain: windGain, lfos },
    creek: { source: creekSource, lowpass: creekLowpass, panner: creekPanner, gain: creekGain },
    birds: { gain: birdGain, reverb },
    rain: {
      gain: rainGain,
      get source() {
        return rainSource;
      },
    },
    crickets: {
      gain: cricketGain,
      get source() {
        return cricketSource;
      },
    },
    attachEnvironmentBuffers,
    get started() {
      return started;
    },
    get disposed() {
      return state.disposed;
    },
    start(when?: number): void {
      if (started || state.disposed) return;
      started = true;
      const t = when !== undefined && Number.isFinite(when) ? Math.max(when, ctx.currentTime) : ctx.currentTime;
      windSource.start(t);
      creekSource.start(t);
      rainSource?.start(t);
      cricketSource?.start(t);
      for (const which of ['bandpass', 'lowpass'] as const) {
        const lfo = lfos[which];
        const phase = wrap01(config.lfoPhases?.[which], DEFAULT_WIND_LFO_PHASES[which]);
        // Offset is in buffer time: one cycle spans LFO_TABLE_LEN / sampleRate seconds.
        lfo.source.start(t, (phase * LFO_TABLE_LEN) / sr);
      }
    },
    dispose(): void {
      if (state.disposed) return;
      state.disposed = true;
      if (started) {
        for (const s of sources) {
          try {
            s.stop();
          } catch {
            // Already stopped; nothing to do.
          }
        }
      }
      for (const osc of state.voices) {
        try {
          osc.stop();
        } catch {
          // Not started or already stopped.
        }
        osc.onended = null;
        osc.disconnect();
      }
      state.voices.clear();
      for (const song of state.songs) {
        for (const n of song) n.disconnect();
      }
      state.songs.clear();
      for (const n of nodes) n.disconnect();
    },
  };
  internals.set(graph, state);
  if (buffers.rain && buffers.crickets) {
    attachEnvironmentBuffers({ rain: buffers.rain, crickets: buffers.crickets });
  }
  return graph;
}

// ---------------------------------------------------------------------------
// Bird songs (spec 04b design "scheduleBirdSong"; Requirements 3.3, 5.2, 5.3, 5.4)
// ---------------------------------------------------------------------------

/** Copies `curve` with every value passed through `clampFrequency(scale * v, sr)` (Requirement 5.2). */
function clampedFrequencyCurve(curve: Float32Array, scale: number, sr: number): Float32Array<ArrayBuffer> {
  const out = new Float32Array(curve.length);
  for (let i = 0; i < curve.length; i++) out[i] = clampFrequency(scale * curve[i]!, sr);
  return out;
}

/** Copies an envelope curve into a fresh array, each value clamped to [0, 1] (non-finite maps to 0). */
function safeGainCurve(curve: Float32Array): Float32Array<ArrayBuffer> {
  const out = new Float32Array(curve.length);
  for (let i = 0; i < curve.length; i++) {
    const v = curve[i]!;
    out[i] = Number.isFinite(v) ? (v < 0 ? 0 : v > 1 ? 1 : v) : 0;
  }
  return out;
}

/**
 * Schedules one bird song at absolute context time `startTime` (clamped to `ctx.currentTime`).
 *
 * Per song (spec 04b N2, N5, N6):
 *
 *   fundamental sine ---------------------------> env (GainNode, envelope curve)
 *   harmonic sine (2x) -> harmonic gain (h) -----^       |
 *                                                        v
 *                         IIRFilterNode one-pole air ([1 - p], [1, -p])
 *                           |-> StereoPanner -> dry gain -> birds.gain
 *                           '-> send gain -> birds.reverb (-> birds.gain)
 *
 * Every syllable is one `setValueCurveAtTime` segment on the fundamental frequency (each value
 * a `clampFrequency` result) and one on the envelope gain (first and last point exactly 0).
 * The Web Audio spec throws if another automation event lies inside a curve's interval
 * [start, start + duration], and inserts an implicit setValueAtTime of the last curve value at
 * the end; syllables are separated by gaps >= SYLLABLE_GAP_MIN_S = 15 ms, so segments never
 * touch. Between syllables both params simply hold their last curve value (gain exactly 0).
 *
 * The harmonic oscillator (only if `harmonicAllowed(song, sr)`, Requirement 5.3) plays 2x the
 * fundamental curve through a fixed gain of `harmonicGain` into the same envelope, so the voice
 * peak is `env * (1 + harmonicGain) <= BIRD_VOICE_PEAK`. The one-pole filter has a non-negative
 * impulse response with L1 norm 1 (peak gain exactly 1); dry and send follow
 * `birdDistanceControl`, so the song's worst case into `birds.gain` is within BIRD_PEAK.
 *
 * Oscillators start at the song start and stop BIRD_STOP_PAD_S after the last syllable; on the
 * fundamental's `ended` every node of the song disconnects. Oscillators are tracked in the graph
 * voice set so `dispose()` stops them, and the song's node list is tracked in the graph song set
 * (removed on `ended`) so `dispose()` disconnects every node of a still-playing song. If scheduling throws (for example an engine rejecting a
 * curve), the song's nodes are disconnected and `null` is returned, so a bad song is skipped.
 *
 * Returns the context time at which the last syllable ends, or `null` if the graph is disposed,
 * the song has no syllables, or scheduling failed.
 */
export function scheduleBirdSong(graph: AudioGraph, song: BirdSong, startTime: number): number | null {
  const state = internals.get(graph);
  if (!state || state.disposed || song.syllables.length === 0) return null;
  const { ctx } = graph;
  const sr = ctx.sampleRate;
  const t0 = Number.isFinite(startTime) ? Math.max(startTime, ctx.currentTime) : ctx.currentTime;

  const created: AudioNode[] = [];
  const oscillators: OscillatorNode[] = [];
  const teardown = (): void => {
    for (const osc of oscillators) {
      osc.onended = null;
      state.voices.delete(osc);
    }
    state.songs.delete(created);
    for (const n of created) n.disconnect();
  };
  state.songs.add(created);

  try {
    const dist = birdDistanceControl(song.distanceM);
    const p = onePoleCoefficient(dist.cutoffHz, sr);
    const air = ctx.createIIRFilter([1 - p], [1, -p]);
    const panner = ctx.createStereoPanner();
    panner.pan.value = Number.isFinite(song.pan) ? Math.max(-1, Math.min(1, song.pan)) : 0;
    const dry = ctx.createGain();
    dry.gain.value = dist.dryGain;
    const send = ctx.createGain();
    send.gain.value = dist.sendGain;
    const env = ctx.createGain();
    env.gain.value = 0;
    created.push(env, air, panner, dry, send);

    env.connect(air);
    air.connect(panner);
    panner.connect(dry);
    dry.connect(graph.birds.gain);
    air.connect(send);
    send.connect(graph.birds.reverb);

    const fundamental = ctx.createOscillator();
    fundamental.type = 'sine';
    created.push(fundamental);
    oscillators.push(fundamental);
    fundamental.connect(env);

    let harmonic: OscillatorNode | null = null;
    if (harmonicAllowed(song, sr)) {
      harmonic = ctx.createOscillator();
      harmonic.type = 'sine';
      const hGain = ctx.createGain();
      hGain.gain.value = Math.max(0, Math.min(HARMONIC_MAX_GAIN, song.harmonicGain));
      created.push(harmonic, hGain);
      oscillators.push(harmonic);
      harmonic.connect(hGain);
      hGain.connect(env);
    }

    let endTime = t0;
    let first = true;
    for (const syl of song.syllables) {
      const start = t0 + syl.startSec;
      const dur = syl.durationSec;
      if (!(Number.isFinite(start) && Number.isFinite(dur) && dur > 0)) continue;
      const curves = syllableCurves(syl);
      const freq = clampedFrequencyCurve(curves.freq, 1, sr);
      if (first) {
        fundamental.frequency.value = freq[0]!;
      }
      fundamental.frequency.setValueCurveAtTime(freq, start, dur);
      env.gain.setValueCurveAtTime(safeGainCurve(curves.gain), start, dur);
      if (harmonic) {
        const freq2 = clampedFrequencyCurve(curves.freq, 2, sr);
        if (first) harmonic.frequency.value = freq2[0]!;
        harmonic.frequency.setValueCurveAtTime(freq2, start, dur);
      }
      first = false;
      if (start + dur > endTime) endTime = start + dur;
    }
    if (first) {
      teardown();
      return null;
    }

    const stopAt = endTime + BIRD_STOP_PAD_S;
    for (const osc of oscillators) {
      state.voices.add(osc);
      osc.start(t0);
      osc.stop(stopAt);
    }
    // The fundamental and the harmonic share start and stop times; the fundamental ends the song.
    fundamental.onended = () => {
      teardown();
    };
    return endTime;
  } catch {
    for (const osc of oscillators) {
      try {
        osc.stop();
      } catch {
        // Not started; nothing to stop.
      }
    }
    teardown();
    return null;
  }
}

/**
 * Schedules every song of `event` at `startTime + song.onsetSec` (songs within an event never
 * overlap, design N3). Returns the latest song end time, or `null` if no song was scheduled.
 */
export function scheduleBirdEvent(graph: AudioGraph, event: BirdEvent, startTime: number): number | null {
  const base = Number.isFinite(startTime) ? startTime : graph.ctx.currentTime;
  let end: number | null = null;
  for (const song of event.songs) {
    const e = scheduleBirdSong(graph, song, base + song.onsetSec);
    if (e !== null && (end === null || e > end)) end = e;
  }
  return end;
}

// ---------------------------------------------------------------------------
// Lifecycle state machine and SoundscapeApi (task 3.2, D6, D7, D9)
// ---------------------------------------------------------------------------

/** Bird scheduler tick period in milliseconds (not pinned). */
export const SCHED_TICK_MS = 250;
/** Bird scheduler look-ahead in seconds of context time (not pinned); longer than one tick. */
export const SCHED_LOOKAHEAD_S = 1;
/** Length of one bird planning chunk in seconds (not pinned); chunks chain with in-range gaps. */
export const BIRD_PLAN_CHUNK_S = 600;
/** A planned event whose onset is more than this far in the past is dropped, never played late. */
export const LATE_PHRASE_TOLERANCE_S = 0.05;
/** Minimum context-time spacing of creek control updates (Requirement 7.4, PARAM_UPDATE_HZ = 10). */
export const CREEK_UPDATE_INTERVAL_S = 1 / PARAM_UPDATE_HZ;

// ---- Micro-break reaction (task 3.3, D8, Requirement 11) ----

/** Creek multiplier during the `still`/`swell` phases (D8: creek to 0.4x). */
export const MB_CREEK_DUCK = 0.4;
/** Bird multiplier during the `still`/`swell` phases (D8: birds to 0.2x). */
export const MB_BIRD_DUCK = 0.2;
/**
 * Wind multiplier during the `still`/`swell` phases (not pinned; D8 "slightly fuller").
 * The resulting node gain is capped at the full-level safe mix, so the ceiling proof holds.
 */
export const MB_WIND_BREATHE = 1.15;
/**
 * Window after a duck change during which creek updates keep using MB_DUCK_TAU, so the
 * 10 Hz creek ramps never shorten a long duck/restore glide (3 tau reaches ~95%).
 */
export const MB_TRANSITION_S = 3 * MB_DUCK_TAU;
/** Rain multiplier during the `still`/`swell` phases (spec 06 Requirement 11.8). */
export const MB_RAIN_DUCK = 0.4;
/** Cricket multiplier during the `still`/`swell` phases (spec 06 Requirement 11.8). */
export const MB_CRICKET_DUCK = 0.2;
/** Duck state for the `still`/`swell` phases. */
export const MB_DUCK: Readonly<{ wind: number; creek: number; birds: number; rain: number; crickets: number }> =
  Object.freeze({
    wind: MB_WIND_BREATHE,
    creek: MB_CREEK_DUCK,
    birds: MB_BIRD_DUCK,
    rain: MB_RAIN_DUCK,
    crickets: MB_CRICKET_DUCK,
  });

/** Completion cue: delay after the complete/cancel event, in seconds (lets the restore begin). */
export const CUE_DELAY_S = 1.5;
/** Completion cue: minimum silence after the end of an already scheduled song, in seconds. */
export const CUE_GAP_S = 0.5;

export interface SoundscapeState {
  readonly status: SoundscapeStatus;
  readonly muted: boolean;
  readonly levels: LayerLevels;
  /** Master_Level in [0, 1], default 1 (spec 07 Requirement 7.5). */
  readonly master: number;
  /** 0 while locked (Requirement 9.4). */
  readonly sampleRate: number;
}

/** Handed to spec 05 from `boot()`; NOT on AppContract (D9). */
export interface SoundscapeApi {
  getState(): SoundscapeState;
  subscribe(listener: (s: SoundscapeState) => void): () => void;
  unlock(): void;
  setMuted(muted: boolean): void;
  setLayerLevel(layer: SoundLayer, level: number): void;
  getLayerLevels(): LayerLevels;
  /**
   * Sets the Master_Level in [0, 1] (spec 07 Requirements 7.5 to 7.7), clamped with `clampLevel`.
   * Non-finite or unchanged values are ignored. Recorded while locked and applied at unlock;
   * while unlocked the master gain glides with RAMP_TAU.
   */
  setMasterLevel(level: number): void;
  /** The current Master_Level; 1 by default. */
  getMasterLevel(): number;
  /**
   * Sets the Bird_Activity (spec 04b Requirement 4). Invalid or unchanged values are ignored.
   * While locked the value is recorded and used when the bird scheduler starts; while unlocked
   * the following events are re-planned after any already scheduled bird sound ends.
   */
  setBirdActivity(activity: BirdActivity): void;
  /** The current Bird_Activity; `day` by default. */
  getBirdActivity(): BirdActivity;
  /**
   * Sets the environment audio (spec 06 Requirements 11.5 to 11.7). Each field is validated on
   * its own: a non-finite field uses its `DEFAULT_ENV_AUDIO` value, `windFactor` is clamped to
   * [0.4, 1.6], `rain` and `night` to [0, 1]. While locked the value is recorded and applied at
   * unlock; while unlocked every layer gain and both wind filter bases glide with ENV_AUDIO_TAU.
   * Wind strength for the filter bases is recovered from `windFactor = 0.4 + 1.2 s`.
   */
  setEnvironmentAudio(env: EnvAudio): void;
  /** The recorded environment audio (validated); `DEFAULT_ENV_AUDIO` by default. */
  getEnvironmentAudio(): EnvAudio;
}

export interface Soundscape extends SoundscapeApi {
  /** Per-frame creek proximity/pan update from stepFrame; a no-op while locked. Falls back to `getPose()` when `pose` is omitted. */
  update(dt: number, pose?: CameraPose): void;
  /** Stops the sources and closes the context. Idempotent. */
  dispose(): void;
}

export type AudioContextCtor = new (options?: AudioContextOptions) => AudioContext;

/** The slice of `Document` the lifecycle needs; injectable for tests. */
export interface VisibilitySource {
  readonly hidden: boolean;
  addEventListener(type: 'visibilitychange', listener: () => void): void;
  removeEventListener(type: 'visibilitychange', listener: () => void): void;
}

export interface SoundscapeOptions {
  /** Spec 03 Experience_API (consumed by the task 3.3 reaction). */
  readonly experience?: ExperienceApi | null;
  /** Current camera pose as plain numbers; used for the initial creek control at unlock. */
  readonly getPose?: () => CameraPose;
  /** Seed for the loop buffers and the bird plan. */
  readonly seed?: number;
  /**
   * AudioContext constructor. Omitted: `window.AudioContext ?? window.webkitAudioContext`.
   * `null` simulates a browser without Web Audio.
   */
  readonly audioContextCtor?: AudioContextCtor | null;
  /** Visibility source. Omitted: `document` when present. `null` disables visibility handling. */
  readonly visibility?: VisibilitySource | null;
}

/**
 * Layer gain multipliers applied on top of the safe mix (micro-break duck, task 3.3).
 * The resulting node gains are always capped at the full-level safe mix, so a multiplier
 * above 1 (the breeze "breathing" fuller) can never break the MASTER_CEILING proof.
 */
export interface DuckState {
  readonly wind: number;
  readonly creek: number;
  readonly birds: number;
  readonly rain: number;
  readonly crickets: number;
}

const LAYERS: readonly SoundLayer[] = ['wind', 'creek', 'birds'];
/** Slider levels of the per-layer node-gain caps (the full-level safe mix). */
const FULL_LEVELS: LayerLevels = Object.freeze({ wind: 1, creek: 1, birds: 1 });
const NO_DUCK: DuckState = Object.freeze({ wind: 1, creek: 1, birds: 1, rain: 1, crickets: 1 });

function sameDuck(a: DuckState, b: DuckState): boolean {
  return (
    a.wind === b.wind && a.creek === b.creek && a.birds === b.birds && a.rain === b.rain && a.crickets === b.crickets
  );
}

function envField(v: number, lo: number, hi: number, fallback: number): number {
  if (!Number.isFinite(v)) return fallback;
  return v <= lo ? lo : v > hi ? hi : v; // `<= lo` also maps -0 to +0 for lo = 0
}

/** Validates every EnvAudio field on its own (non-finite: default; out of range: clamped). */
function sanitizeEnvAudio(env: EnvAudio | null | undefined): EnvAudio {
  const e = (env ?? DEFAULT_ENV_AUDIO) as Partial<EnvAudio>;
  return Object.freeze({
    windFactor: envField(Number(e.windFactor), WIND_FACTOR_MIN, WIND_FACTOR_MAX, DEFAULT_ENV_AUDIO.windFactor),
    rain: envField(Number(e.rain), 0, 1, DEFAULT_ENV_AUDIO.rain),
    night: envField(Number(e.night), 0, 1, DEFAULT_ENV_AUDIO.night),
  });
}

/**
 * Wind strength from the EnvAudio wind factor, the inverse of `windLevelFactor`
 * (`f = 0.4 + 1.2 s`), clamped to [0, 1]. The default factor 1 maps to exactly 0.5, so the
 * default filter base stays 485 Hz.
 */
export function windStrengthOfFactor(windFactor: number): number {
  if (!Number.isFinite(windFactor) || windFactor === DEFAULT_ENV_AUDIO.windFactor) return 0.5;
  const s = (windFactor - WIND_FACTOR_MIN) / 1.2;
  return s <= 0 ? 0 : s > 1 ? 1 : s;
}

function capGain(v: number, max: number): number {
  if (!Number.isFinite(v) || v <= 0) return 0;
  return v > max ? max : v;
}

function nonNegFactor(v: number): number {
  return Number.isFinite(v) && v > 0 ? v : 0;
}

function resolveAudioContextCtor(): AudioContextCtor | undefined {
  if (typeof window === 'undefined') return undefined;
  const w = window as unknown as { AudioContext?: AudioContextCtor; webkitAudioContext?: AudioContextCtor };
  return w.AudioContext ?? w.webkitAudioContext;
}

function constructContext(Ctor: AudioContextCtor): AudioContext {
  try {
    // 'playback' favors power over latency, which suits a continuous ambient bed.
    return new Ctor({ latencyHint: 'playback' });
  } catch {
    // Older WebKit rejects the options bag; retry bare. A second throw propagates.
    return new Ctor();
  }
}

/** Calls `fn` and returns its promise; a missing promise or a synchronous throw becomes a promise. */
function asPromise(fn: () => Promise<void> | void): Promise<void> {
  try {
    return Promise.resolve(fn());
  } catch (err) {
    return Promise.reject(err);
  }
}

/**
 * Creates the soundscape in the `locked` state. No AudioContext exists until `unlock()`
 * (Requirement 10.1).
 *
 * Status (derived, never stored):
 *   - `locked`    no context (before unlock, or Web Audio unavailable);
 *   - `starting`  context created, the first `resume()` not yet settled;
 *   - `muted`     muted flag set (sources keep running, master ramped to 0);
 *   - `suspended` page hidden, or the context is not `running` (suspended or interrupted);
 *   - `running`   otherwise.
 *
 * Resume policy (Requirements 10.3, 10.4, 10.6): on `document.hidden` the context is suspended
 * and `resumePending` records whether it was running (or starting) right before. On visible it
 * resumes only if `resumePending` and not muted; if muted, `setMuted(false)` resumes it later.
 * A system suspension or iOS interruption (statechange) is only tracked; it is not auto-resumed,
 * except by a later `unlock()` call, which the HUD makes from a user gesture.
 *
 * Every control change goes through `rampParam` (cancelAndHoldAtTime, then setTargetAtTime;
 * Requirements 7.1, 7.3). Initial node values are assigned before the sources start, so they
 * are not steps during operation; the master starts at 0 and glides up.
 */
export function createSoundscape(options: SoundscapeOptions = {}): Soundscape {
  const seed = (options.seed ?? DEFAULT_AUDIO_SEED) >>> 0;
  const visibility: VisibilitySource | null =
    options.visibility !== undefined
      ? options.visibility
      : typeof document !== 'undefined'
        ? document
        : null;

  const levels: Record<SoundLayer, number> = { ...DEFAULT_LEVELS };
  let muted = false;
  /** Master_Level (spec 07 Requirement 7.5); recorded even while locked (7.6). */
  let masterLevel = 1;
  let ctx: AudioContext | null = null;
  let graph: AudioGraph | null = null;
  let starting = false;
  let hidden = false;
  let resumePending = false;
  let unavailable = false;
  let disposed = false;
  let frozen: SoundscapeState | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;

  // Creek control state (Requirements 7.4, 8.5).
  let creekFactor = 1;
  let lastCreekAt = Number.NEGATIVE_INFINITY;

  // Micro-break reaction (task 3.3). `duck` is recorded even while locked, so an unlock in the
  // middle of a micro-break builds the graph already ducked (layerTargets reads it).
  let duck: DuckState = NO_DUCK;
  let duckTransitionUntil = Number.NEGATIVE_INFINITY;
  let cueCount = 0;
  /** Context time at which the last scheduled bird song (planned or cue) ends. */
  let birdBusyUntil = Number.NEGATIVE_INFINITY;
  let unsubscribeExperience: (() => void) | null = null;

  // Bird scheduler cursor (Requirement 5.6).
  let birdPlan: BirdEvent[] = [];
  let birdCursor = 0;
  let birdEpoch = 0;
  let birdChunk = 0;
  /** Current Bird_Activity (spec 04b Requirement 4.3); recorded even while locked. */
  let activity: BirdActivity = 'day';

  // Environment audio (spec 06). Recorded even while locked (Requirement 11.7). `fullMix` is the
  // per-layer node-gain cap: the full-level safe mix for the current env, worst case <= 0.85.
  let envAudio: EnvAudio = DEFAULT_ENV_AUDIO;
  let fullMix: SafeMix = computeSafeMix(FULL_LEVELS, false, envAudio);
  /** Until this context time, creek updates keep ENV_AUDIO_TAU so they never shorten an env glide. */
  let envTransitionUntil = Number.NEGATIVE_INFINITY;
  /** Pending one-shot task that generates and attaches the rain and cricket loops after unlock. */
  let envBuffersTimer: ReturnType<typeof setTimeout> | null = null;

  const listeners = new Set<(s: SoundscapeState) => void>();
  let lastEmitted: SoundscapeState | null = null;
  const warned = new Set<string>();

  function warnOnce(key: string, message: string, err?: unknown): void {
    if (warned.has(key)) return;
    warned.add(key);
    if (err !== undefined) console.warn(`[soundscape] ${message}`, err);
    else console.warn(`[soundscape] ${message}`);
  }

  function computeStatus(): SoundscapeStatus {
    if (!ctx) return 'locked';
    if (starting) return 'starting';
    if (muted) return 'muted';
    if (hidden || (ctx.state as string) !== 'running') return 'suspended';
    return 'running';
  }

  function snapshot(): SoundscapeState {
    return Object.freeze({
      status: computeStatus(),
      muted,
      levels: Object.freeze({ wind: levels.wind, creek: levels.creek, birds: levels.birds }),
      master: masterLevel,
      sampleRate: ctx ? ctx.sampleRate : 0,
    });
  }

  function sameState(a: SoundscapeState, b: SoundscapeState): boolean {
    return (
      a.status === b.status &&
      a.muted === b.muted &&
      a.master === b.master &&
      a.sampleRate === b.sampleRate &&
      a.levels.wind === b.levels.wind &&
      a.levels.creek === b.levels.creek &&
      a.levels.birds === b.levels.birds
    );
  }

  /** Delivers the current state to subscribers if it changed (Requirement 9.2). */
  function emit(): void {
    if (disposed) return;
    const s = snapshot();
    if (lastEmitted && sameState(lastEmitted, s)) return;
    lastEmitted = s;
    for (const listener of [...listeners]) {
      try {
        listener(s);
      } catch (err) {
        // A faulty listener must not break the audio lifecycle; report it asynchronously.
        queueMicrotask(() => {
          throw err;
        });
      }
    }
  }

  // ---- mix ----

  /**
   * Node-gain targets: the env-aware safe mix times the duck multipliers (and the creek
   * proximity factor), each capped at the env-aware full-level mix. Every capped gain is at most
   * its `fullMix` field, so the worst case stays <= worstCaseAmplitude(fullMix) <= 0.85 for any
   * duck, including the wind breathe above 1 (spec 06 Requirement 13.5). With the default env
   * the wind, creek and bird targets equal spec 04's and rain and crickets are 0. The master is
   * the clamped Master_Level (spec 07 H8), so `fl(m * S) <= S` keeps the ceiling.
   */
  function layerTargets(): SafeMix {
    const mix = computeSafeMix(levels, false, envAudio, masterLevel);
    return {
      master: muted ? 0 : mix.master,
      wind: capGain(mix.wind * nonNegFactor(duck.wind), fullMix.wind),
      creek: capGain(mix.creek * nonNegFactor(duck.creek) * creekFactor, fullMix.creek),
      birds: capGain(mix.birds * nonNegFactor(duck.birds), fullMix.birds),
      rain: capGain(mix.rain * nonNegFactor(duck.rain), fullMix.rain),
      crickets: capGain(mix.crickets * nonNegFactor(duck.crickets), fullMix.crickets),
    };
  }

  /**
   * Ramps master and layer gains to the current targets (levels, muted, duck, creek factor,
   * env). `layerTau` lets the micro-break reaction (task 3.3) use MB_DUCK_TAU and the
   * environment use ENV_AUDIO_TAU for the layers; the master always uses RAMP_TAU. Rain and
   * crickets change only with the env or the duck, so they never glide faster than
   * ENV_AUDIO_TAU (a slider change does not speed up an env glide of those layers).
   */
  function applyMix(layerTau: number = RAMP_TAU): void {
    if (!ctx || !graph || disposed) return;
    const t = layerTargets();
    const envTau = Math.max(layerTau, ENV_AUDIO_TAU);
    rampParam(ctx, graph.master.gain, t.master, RAMP_TAU);
    rampParam(ctx, graph.wind.gain.gain, t.wind, layerTau);
    rampParam(ctx, graph.creek.gain.gain, t.creek, layerTau);
    rampParam(ctx, graph.birds.gain.gain, t.birds, layerTau);
    rampParam(ctx, graph.rain.gain.gain, t.rain, envTau);
    rampParam(ctx, graph.crickets.gain.gain, t.crickets, envTau);
  }

  /**
   * Moves both wind filter bases (the intrinsic `frequency` value the LFO depth adds to) to
   * `clampFrequency(windCutoffBase(s), sr)` (Requirement 11.6). The LFO depth stays fixed, so
   * the realized sweep is base ± 265 Hz, inside [123, 847] Hz. `tau` null sets the value
   * directly (before the sources start at unlock, so it is not a step during operation).
   */
  function applyWindFilterBase(tau: number | null): void {
    if (!ctx || !graph || disposed) return;
    const base = clampFrequency(windCutoffBase(windStrengthOfFactor(envAudio.windFactor)), ctx.sampleRate);
    for (const filter of [graph.wind.bandpass, graph.wind.lowpass]) {
      if (tau === null) filter.frequency.value = base;
      else rampParam(ctx, filter.frequency, base, tau);
    }
  }

  /**
   * Generates the rain and cricket loops one task after unlock (outside the gesture call stack,
   * so the resume and the first frame are not delayed by ~30-45 ms of synthesis) and attaches
   * them to the graph. Their gains already follow the env, so a recorded rain or night is heard
   * as soon as the sources start. A failure only leaves the two layers silent.
   */
  function scheduleEnvironmentBuffers(c: AudioContext, g: AudioGraph): void {
    envBuffersTimer = setTimeout(() => {
      envBuffersTimer = null;
      if (disposed || ctx !== c || graph !== g) return;
      try {
        g.attachEnvironmentBuffers(createEnvironmentBuffers(c, seed));
      } catch (err) {
        warnOnce('environment', 'The rain and cricket loops could not be built; those layers stay silent.', err);
      }
    }, 0);
  }

  function cancelEnvironmentBuffers(): void {
    if (envBuffersTimer !== null) {
      clearTimeout(envBuffersTimer);
      envBuffersTimer = null;
    }
  }

  /**
   * Sets the duck multipliers and glides the layers with `tau`. While locked only the state is
   * recorded (Requirement 11.5); the graph is later built from it at unlock.
   */
  function setDuck(next: DuckState, tau: number): void {
    if (disposed) return;
    if (sameDuck(duck, next)) return;
    duck = next;
    if (!ctx || !graph) return;
    duckTransitionUntil = ctx.currentTime + MB_TRANSITION_S;
    applyMix(tau);
  }

  /**
   * Throttled creek proximity and pan update (Requirements 7.4, 8.5): at most one update per
   * CREEK_UPDATE_INTERVAL_S of context time, both via `setTargetAtTime`. `force` bypasses the
   * throttle (initial pose at unlock). During a micro-break duck/restore glide the creek gain
   * keeps MB_DUCK_TAU, so the throttled updates never speed the long glide up.
   */
  function applyCreek(pose: CameraPose, force = false): void {
    if (!ctx || !graph || disposed) return;
    const now = ctx.currentTime;
    if (!force && now - lastCreekAt < CREEK_UPDATE_INTERVAL_S) return;
    lastCreekAt = now;
    const c = creekControl(pose);
    creekFactor = c.gainFactor;
    const gainTau = now < duckTransitionUntil ? MB_DUCK_TAU : now < envTransitionUntil ? ENV_AUDIO_TAU : RAMP_TAU;
    rampParam(ctx, graph.creek.panner.pan, c.pan);
    rampParam(ctx, graph.creek.gain.gain, layerTargets().creek, gainTau);
  }

  /**
   * Schedules one soft, slow completion song (D8; spec 04b `completionCueSong`) after any
   * already scheduled song has ended. Skipped while locked, hidden, or not running, so a
   * suspended clock never holds a cue back to play it late.
   */
  function scheduleCompletionCue(): void {
    if (!ctx || !graph || disposed || hidden) return;
    if ((ctx.state as string) !== 'running') return;
    const song = completionCueSong(seed, cueCount);
    cueCount++;
    const now = ctx.currentTime;
    const at = Math.max(now + CUE_DELAY_S, birdBusyUntil + CUE_GAP_S);
    const end = scheduleBirdSong(graph, song, at);
    if (end !== null) birdBusyUntil = Math.max(birdBusyUntil, end);
  }

  /**
   * Experience reaction (D8, Requirement 11):
   *   - `microbreak-phase` `still`/`swell`: duck creek and birds, let the wind breathe (MB_DUCK_TAU);
   *   - `microbreak-complete`/`microbreak-cancel`: restore (MB_DUCK_TAU) and add one soft cue;
   *   - every other event (`microbreak-start`, `settle`/`resume` phases, `glide-paused`,
   *     `reduced-motion`, `mode-changed`) leaves the mix unchanged. The `resume` phase keeps the duck; the
   *     design restores on complete/cancel only, which follows `resume` directly.
   */
  function onExperience(e: ExperienceEvent): void {
    if (disposed || !e) return;
    switch (e.type) {
      case 'microbreak-phase':
        if (e.phase === 'still' || e.phase === 'swell') setDuck(MB_DUCK, MB_DUCK_TAU);
        break;
      case 'microbreak-complete':
      case 'microbreak-cancel':
        setDuck(NO_DUCK, MB_DUCK_TAU);
        scheduleCompletionCue();
        break;
      default:
        break;
    }
  }

  function subscribeExperience(): void {
    const exp = options.experience;
    if (!exp) return;
    try {
      // Sync with a micro-break already under way (ducked through `still`, `swell`, `resume`).
      const mb = exp.getState?.().microBreak;
      if (mb && mb.active && (mb.phase === 'still' || mb.phase === 'swell' || mb.phase === 'resume')) {
        duck = MB_DUCK;
      }
    } catch {
      // A state read failure only skips the initial sync.
    }
    try {
      const unsub = exp.subscribe((e) => onExperience(e));
      unsubscribeExperience = typeof unsub === 'function' ? unsub : null;
    } catch (err) {
      warnOnce('experience', 'Could not subscribe to the Experience API; micro-breaks will not affect audio.', err);
    }
  }

  function readPose(): CameraPose {
    try {
      const p = options.getPose?.();
      if (p) return { x: p.x, z: p.z, yaw: p.yaw };
    } catch {
      // Fall through to the safe default.
    }
    return { x: Number.NaN, z: Number.NaN, yaw: Number.NaN };
  }

  // ---- bird scheduler ----

  /**
   * Replaces the plan with a new chunk whose onsets are offsets from `epoch` (context time).
   * Every chunk, whether chained at the end of a plan or started by a re-plan, gets a fresh
   * seed from the seed and the chunk counter, so the sequence is deterministic per seed and
   * call order. Planned with the current Bird_Activity.
   */
  function planChunk(epoch: number): void {
    const chunkSeed = (seed + 0x0b1d + Math.imul(birdChunk, 0x9e37_79b1)) >>> 0;
    birdChunk++;
    birdPlan = planBirdEvents(chunkSeed, BIRD_PLAN_CHUNK_S, activity);
    birdCursor = 0;
    birdEpoch = epoch;
  }

  /**
   * Schedules every planned event whose onset falls within [now, now + SCHED_LOOKAHEAD_S] and
   * advances the cursor (Requirement 5.6). Runs only while the context clock advances, so a
   * suspended or hidden page never accumulates events; an event already in the past (a stalled
   * timer) is dropped rather than played late, so events never burst. While muted the master
   * is at 0 and only the look-ahead window is scheduled.
   */
  function tickBirds(): void {
    if (!ctx || !graph || disposed || hidden) return;
    if ((ctx.state as string) !== 'running') return;
    const now = ctx.currentTime;
    const horizon = now + SCHED_LOOKAHEAD_S;
    for (;;) {
      if (birdCursor >= birdPlan.length) {
        const last = birdPlan[birdPlan.length - 1];
        // Chain from the last onset so the interval stays in the profile range. The first onset
        // of a chunk is >= epoch + ioiMin, so the epoch is also raised to lastEnd + gap - ioiMin:
        // with short dawn intervals (2.5 s) a long last event would otherwise overlap the next.
        // Restart at now after a long stall.
        const ioiMin = ACTIVITY_PROFILES[activity].ioiMinS;
        const chained = last
          ? Math.max(birdEpoch + last.onsetSec, birdEpoch + last.endSec + BIRD_EVENT_GAP_S - ioiMin)
          : now;
        planChunk(Math.max(chained, now));
        if (birdPlan.length === 0) return;
      }
      const event = birdPlan[birdCursor]!;
      const at = birdEpoch + event.onsetSec;
      if (at > horizon) return;
      birdCursor++;
      if (at < now - LATE_PHRASE_TOLERANCE_S) continue;
      // A planned event that would overlap a scheduled completion cue is dropped (planned
      // events alone never overlap: each starts >= BIRD_EVENT_GAP_S after the previous ends).
      if (at < birdBusyUntil) continue;
      const end = scheduleBirdEvent(graph, event, at);
      if (end !== null) birdBusyUntil = Math.max(birdBusyUntil, end);
    }
  }

  // ---- context control ----

  function resumeContext(): void {
    const c = ctx;
    if (!c || disposed) return;
    resumePending = false;
    asPromise(() => c.resume()).then(
      () => emit(),
      (err) => {
        warnOnce('resume', 'AudioContext.resume() failed; staying suspended.', err);
        emit();
      },
    );
  }

  function suspendContext(): void {
    const c = ctx;
    if (!c || disposed) return;
    asPromise(() => c.suspend()).then(
      () => emit(),
      () => emit(),
    );
  }

  const onStateChange = (): void => {
    // Track system suspension, iOS interruption, and our own transitions (Requirement 10.6).
    emit();
  };

  const onVisibility = (): void => {
    if (!ctx || disposed || !visibility) return;
    const nowHidden = visibility.hidden;
    if (nowHidden === hidden) return;
    hidden = nowHidden;
    if (hidden) {
      resumePending = starting || (ctx.state as string) === 'running';
      if (!starting) suspendContext();
    } else if (resumePending && !muted && !starting) {
      resumeContext();
    }
    emit();
  };

  function teardownFailedUnlock(c: AudioContext): void {
    c.removeEventListener('statechange', onStateChange);
    visibility?.removeEventListener('visibilitychange', onVisibility);
    cancelEnvironmentBuffers();
    graph?.dispose();
    graph = null;
    asPromise(() => c.close()).catch(() => undefined);
    ctx = null;
    starting = false;
    unavailable = true;
  }

  // ---- API ----

  function unlock(): void {
    if (disposed || unavailable) return;
    if (ctx) {
      // Already unlocked: a later gesture may resume a system-suspended or interrupted context.
      if (!starting && !hidden && !muted && (ctx.state as string) !== 'running') resumeContext();
      return;
    }

    const Ctor =
      options.audioContextCtor !== undefined ? options.audioContextCtor ?? undefined : resolveAudioContextCtor();
    if (!Ctor) {
      unavailable = true;
      warnOnce('unavailable', 'Web Audio is unavailable; the soundscape stays silent.');
      return;
    }
    let c: AudioContext;
    try {
      c = constructContext(Ctor);
    } catch (err) {
      unavailable = true;
      warnOnce('unavailable', 'AudioContext could not be created; the soundscape stays silent.', err);
      return;
    }

    ctx = c;
    starting = true;
    hidden = visibility?.hidden ?? false;
    c.addEventListener('statechange', onStateChange);
    visibility?.addEventListener('visibilitychange', onVisibility);

    // Resume synchronously inside the gesture call stack (autoplay policy), before the
    // O(samples) buffer generation below.
    const resumed = hidden ? Promise.resolve() : asPromise(() => c.resume());
    if (hidden) resumePending = true;
    emit(); // locked -> starting

    try {
      const pose = readPose();
      const initialCreek = creekControl(pose);
      creekFactor = initialCreek.gainFactor;
      // Wind mono, creek stereo at ctx.sampleRate; rain and crickets follow one task later.
      const buffers = createLoopBuffers(c, seed, { environment: false });
      const t = layerTargets(); // includes the env recorded while locked (11.7)
      // Master starts at 0 and glides to its target, so the first sound fades in.
      graph = buildAudioGraph(c, buffers, { mix: { ...t, master: 0 } });
      graph.creek.panner.pan.value = initialCreek.pan;
      applyWindFilterBase(null);
      lastCreekAt = c.currentTime;
      graph.start();
      scheduleEnvironmentBuffers(c, graph);
      applyMix();
      planChunk(c.currentTime);
      timer = setInterval(tickBirds, SCHED_TICK_MS);
      tickBirds();
    } catch (err) {
      teardownFailedUnlock(c);
      warnOnce('unavailable', 'The soundscape graph could not be built; staying silent.', err);
      emit();
      return;
    }

    resumed.then(
      () => {
        if (disposed || ctx !== c) return;
        starting = false;
        // Hidden during start-up: suspend now; the visibility handler resumes later.
        if (hidden) {
          resumePending = true;
          suspendContext();
        }
        emit();
      },
      (err) => {
        if (disposed || ctx !== c) return;
        starting = false;
        warnOnce('resume', 'AudioContext.resume() failed; staying suspended.', err);
        emit();
      },
    );
  }

  function setMuted(next: boolean): void {
    if (disposed) return;
    const m = next === true;
    if (m === muted) return;
    muted = m;
    if (ctx && graph) {
      applyMix(); // master glides to 0 or back to the safe mix; sources keep running (10.5)
      if (!m && !hidden && !starting && resumePending && (ctx.state as string) !== 'running') {
        resumeContext();
      }
    }
    emit();
  }

  function setLayerLevel(layer: SoundLayer, level: number): void {
    if (disposed || !LAYERS.includes(layer)) return;
    const v = clampLevel(level);
    if (levels[layer] === v) return;
    levels[layer] = v;
    applyMix();
    emit();
  }

  /**
   * Master_Level (spec 07 Requirements 7.5 to 7.7). Locked: recorded, and layerTargets uses it
   * when the graph is built at unlock. Unlocked: applyMix glides the master with RAMP_TAU.
   */
  function setMasterLevel(level: number): void {
    if (disposed || typeof level !== 'number' || !Number.isFinite(level)) return;
    const v = clampLevel(level);
    if (v === masterLevel) return;
    masterLevel = v;
    applyMix();
    emit();
  }

  function getMasterLevel(): number {
    return masterLevel;
  }

  /**
   * Bird activity (spec 04b Requirements 4.3 to 4.7, design N7). No gain changes, so no ramp.
   * While unlocked, the remaining plan is replaced by a chunk starting at
   * max(currentTime, birdBusyUntil + BIRD_EVENT_GAP_S); events already handed to the engine
   * (the look-ahead window) stay, and the first new onset is at least ioiMin after that origin,
   * so it cannot overlap them. Re-planning also happens while suspended or hidden: the clock
   * stands still then and the new plan starts when it advances again.
   */
  function setBirdActivity(next: BirdActivity): void {
    if (disposed || !isBirdActivity(next) || next === activity) return;
    activity = next;
    if (!ctx || !graph) return; // locked: recorded, used by planChunk at unlock (4.5)
    planChunk(Math.max(ctx.currentTime, birdBusyUntil + BIRD_EVENT_GAP_S));
  }

  function getBirdActivity(): BirdActivity {
    return activity;
  }

  /**
   * Environment audio (spec 06 Requirements 11.5 to 11.7, 13.1 to 13.6). Recomputes the
   * env-aware cap and, while unlocked, glides every layer gain and both wind filter bases with
   * ENV_AUDIO_TAU. During a micro-break duck glide the layers keep MB_DUCK_TAU, so an env push
   * never shortens it. Unchanged values are ignored.
   */
  function setEnvironmentAudio(next: EnvAudio): void {
    if (disposed) return;
    const e = sanitizeEnvAudio(next);
    if (e.windFactor === envAudio.windFactor && e.rain === envAudio.rain && e.night === envAudio.night) return;
    envAudio = e;
    fullMix = computeSafeMix(FULL_LEVELS, false, envAudio);
    if (!ctx || !graph) return; // locked: recorded, applied when the graph is built (11.7)
    const now = ctx.currentTime;
    envTransitionUntil = now + 3 * ENV_AUDIO_TAU;
    applyMix(now < duckTransitionUntil ? Math.max(MB_DUCK_TAU, ENV_AUDIO_TAU) : ENV_AUDIO_TAU);
    applyWindFilterBase(ENV_AUDIO_TAU);
  }

  function getEnvironmentAudio(): EnvAudio {
    return envAudio;
  }

  function getLayerLevels(): LayerLevels {
    return Object.freeze({ wind: levels.wind, creek: levels.creek, birds: levels.birds });
  }

  function getState(): SoundscapeState {
    return frozen ?? snapshot();
  }

  function subscribe(listener: (s: SoundscapeState) => void): () => void {
    if (disposed) return () => undefined;
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  /**
   * Per-frame creek proximity and pan (Requirements 8.5, 12.3). No-op while locked, after
   * dispose, or for a non-finite or non-positive `dt`. Uses `pose`, or `getPose()` when no pose
   * is passed; non-finite pose components are handled by `creekControl` (pan 0). Throttled to
   * PARAM_UPDATE_HZ on context time, which stands still while the context is suspended.
   */
  function update(dt: number, pose?: CameraPose): void {
    if (disposed || !ctx || !graph) return;
    if (!Number.isFinite(dt) || dt <= 0) return;
    const p = pose ? { x: pose.x, z: pose.z, yaw: pose.yaw } : readPose();
    applyCreek(p);
  }

  function dispose(): void {
    if (disposed) return;
    frozen = snapshot();
    disposed = true;
    if (unsubscribeExperience) {
      try {
        unsubscribeExperience();
      } catch {
        // The rig may already be disposed; nothing to undo.
      }
      unsubscribeExperience = null;
    }
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
    cancelEnvironmentBuffers();
    visibility?.removeEventListener('visibilitychange', onVisibility);
    const c = ctx;
    if (c) {
      c.removeEventListener('statechange', onStateChange);
      graph?.dispose(); // stops sources and bird voices
      asPromise(() => c.close()).catch(() => undefined);
    }
    graph = null;
    ctx = null;
    birdPlan = [];
    listeners.clear();
  }

  subscribeExperience();

  return {
    getState,
    subscribe,
    unlock,
    setMuted,
    setLayerLevel,
    getLayerLevels,
    setMasterLevel,
    getMasterLevel,
    setBirdActivity,
    getBirdActivity,
    setEnvironmentAudio,
    getEnvironmentAudio,
    update,
    dispose,
  };
}
