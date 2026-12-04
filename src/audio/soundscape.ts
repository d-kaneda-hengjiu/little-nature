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
 *   - Only AudioBufferSourceNode, BiquadFilterNode, GainNode, StereoPannerNode, DelayNode,
 *     OscillatorNode, and DynamicsCompressorNode are created. No ScriptProcessorNode and
 *     no AudioWorklet (Requirement 13.1).
 *   - Every BiquadFilterNode and OscillatorNode frequency is a `clampFrequency` result
 *     (Requirement 4.5).
 */
import type { ExperienceApi, ExperienceEvent } from '../scene/types';
import {
  DEFAULT_LEVELS,
  MB_DUCK_TAU,
  BIRD_IOI_MAX_S,
  PARAM_UPDATE_HZ,
  RAMP_TAU,
  clampLevel,
  creekControl,
  planBirdPhrases,
  type CameraPose,
  type LayerLevels,
  type SoundLayer,
  type SoundscapeStatus,
  WIND_LFO_MAX_S,
  WIND_LFO_MIN_S,
  birdNoteEnvelope,
  buildSeamlessLoop,
  clampDelayFeedback,
  clampFrequency,
  computeSafeMix,
  generateBrownNoise,
  generatePinkNoise,
  normalizePeak,
  safeRampTau,
  seamlessRawLength,
  windLfoWiring,
  type BirdPhrase,
  type SafeMix,
  type WindFilter,
} from '../math/audioMath';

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
/** Default bird delay feedback (not pinned); clamped to DELAY_FEEDBACK_MAX = 0.45. */
export const DEFAULT_DELAY_FEEDBACK = 0.35;
/** Default bird delay time in seconds (not pinned); a short woodland echo. */
export const DEFAULT_DELAY_TIME_S = 0.27;
/** DelayNode capacity in seconds; `delayTime` is clamped to it. */
export const DELAY_MAX_S = 1;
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
/** Upward pitch glide across one bird note, as a frequency ratio (not pinned). */
export const BIRD_GLIDE_RATIO = 1.06;
/** Extra time after a note's envelope reaches 0 before its oscillator stops, in seconds. */
export const BIRD_STOP_PAD_S = 0.02;
/** Default seed for the loop buffers (not pinned). */
export const DEFAULT_AUDIO_SEED = 0x5eed_04;
/** Weight of brown noise in each creek channel; the rest is pink, for a little sparkle (not pinned). */
export const CREEK_BROWN_WEIGHT = 0.75;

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

/** Loop buffers for the noise beds: wind is mono, creek is stereo (Requirement 2.5). */
export interface LoopBuffers {
  readonly wind: AudioBuffer;
  readonly creek: AudioBuffer;
}

export interface GraphConfig {
  /** Initial node gains. Defaults to `computeSafeMix(DEFAULT_LEVELS, false)`. Pass all zeros to start silent and ramp up. */
  readonly mix?: SafeMix;
  /** Bird delay feedback; always passed through `clampDelayFeedback` (<= 0.45). */
  readonly delayFeedback?: number;
  /** Bird delay time in seconds, clamped to (0, DELAY_MAX_S]. */
  readonly delayTimeSec?: number;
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
    /** Layer gain; bird voices connect here. */
    readonly gain: GainNode;
    readonly delay: DelayNode;
    /** Feedback gain in the delay loop; value <= DELAY_FEEDBACK_MAX. */
    readonly feedback: GainNode;
    /** Echo return gain, equal to the feedback value (see `buildAudioGraph`). */
    readonly wet: GainNode;
    readonly bus: GainNode;
  };
  /** The clamped feedback value applied to `birds.feedback` and `birds.wet`. */
  readonly feedbackGain: number;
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
 *     (CREEK_BROWN_WEIGHT brown), so the bed has width.
 * O(samples); run once, post-gesture.
 */
export function createLoopBuffers(ctx: BaseAudioContext, seed: number = DEFAULT_AUDIO_SEED): LoopBuffers {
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

  return { wind, creek };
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

/** Internal state shared between the graph object and `scheduleBirdPhrase`. */
interface GraphInternals {
  readonly voices: Set<OscillatorNode>;
  disposed: boolean;
}
const internals = new WeakMap<AudioGraph, GraphInternals>();

/**
 * Wires the soundscape node graph on any BaseAudioContext (D10, design architecture):
 *
 *   wind:  pink loop -> bandpass -> lowpass -> wind gain -> master
 *          LFO_bp -> depth -> bandpass.frequency;  LFO_lp -> depth -> lowpass.frequency
 *   creek: stereo loop -> lowpass -> StereoPanner -> creek gain -> master
 *   birds: [voices: osc -> envelope gain -> StereoPanner] -> bird gain -> bus -> master
 *          bird gain -> delay -> feedback -> delay;  delay -> wet -> bus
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
 * Echo return: the delay output goes through `wet` (gain = feedback value) to the bus. With
 * dry gain 1, the bird bus worst-case sum is `1 + fb * (1 + fb + fb^2 + ...) = 1 / (1 - fb)`,
 * which matches BIRD_PEAK = BIRD_VOICE_PEAK / (1 - DELAY_FEEDBACK_MAX) used by
 * `computeSafeMix` (D3, D4). Tapping the delay output at unity would give `1 + 1/(1 - fb)`
 * and break the proven ceiling.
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
  const feedbackGain = clampDelayFeedback(config.delayFeedback ?? DEFAULT_DELAY_FEEDBACK);
  const delayTime = clampRange(config.delayTimeSec, 0.01, DELAY_MAX_S, DEFAULT_DELAY_TIME_S);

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
  const delay = ctx.createDelay(DELAY_MAX_S);
  delay.delayTime.value = delayTime;
  const feedback = ctx.createGain();
  feedback.gain.value = feedbackGain;
  const wet = ctx.createGain();
  wet.gain.value = feedbackGain;
  const bus = ctx.createGain();
  bus.gain.value = 1;
  birdGain.connect(bus);
  birdGain.connect(delay);
  delay.connect(feedback);
  feedback.connect(delay);
  delay.connect(wet);
  wet.connect(bus);
  bus.connect(master);

  const sources: AudioBufferSourceNode[] = [windSource, creekSource, lfos.bandpass.source, lfos.lowpass.source];
  const nodes: AudioNode[] = [
    master, compressor, windSource, bandpass, lowpass, windGain,
    lfos.bandpass.source, lfos.bandpass.depth, lfos.lowpass.source, lfos.lowpass.depth,
    creekSource, creekLowpass, creekPanner, creekGain,
    birdGain, delay, feedback, wet, bus,
  ];
  const state: GraphInternals = { voices: new Set(), disposed: false };
  let started = false;

  const graph: AudioGraph = {
    ctx,
    master,
    compressor,
    wind: { source: windSource, bandpass, lowpass, gain: windGain, lfos },
    creek: { source: creekSource, lowpass: creekLowpass, panner: creekPanner, gain: creekGain },
    birds: { gain: birdGain, delay, feedback, wet, bus },
    feedbackGain,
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
      for (const n of nodes) n.disconnect();
    },
  };
  internals.set(graph, state);
  return graph;
}

// ---------------------------------------------------------------------------
// Bird voices (Requirement 5.6 scheduling primitive)
// ---------------------------------------------------------------------------

/**
 * Schedules one planned bird phrase at absolute context time `startTime` (clamped to
 * `ctx.currentTime`). Per phrase: one StereoPannerNode at `phrase.pan`; per note: a sine
 * OscillatorNode at `clampFrequency(note.freqHz)` gliding up to
 * `clampFrequency(note.freqHz * BIRD_GLIDE_RATIO)`, through an envelope GainNode that follows
 * `birdNoteEnvelope` exactly (setValueAtTime(0) then linear ramps; it starts and ends at 0).
 * Voices connect to `graph.birds.gain`, so the layer gain and the echo apply. Each oscillator
 * stops BIRD_STOP_PAD_S after its envelope ends and disconnects itself on `ended`; the panner
 * disconnects after its last note. Works on OfflineAudioContext. Returns the context time at
 * which the phrase's last note ends, or `null` if the graph is disposed or the phrase is empty.
 *
 * The envelope `setValueAtTime(0, ...)` calls schedule a fresh per-note node from silence;
 * they are not control-param steps (Requirement 7.3 concerns the persistent control gains).
 */
export function scheduleBirdPhrase(graph: AudioGraph, phrase: BirdPhrase, startTime: number): number | null {
  const state = internals.get(graph);
  if (!state || state.disposed || phrase.notes.length === 0) return null;
  const { ctx } = graph;
  const sr = ctx.sampleRate;
  const t0 = Number.isFinite(startTime) ? Math.max(startTime, ctx.currentTime) : ctx.currentTime;

  const panner = ctx.createStereoPanner();
  panner.pan.value = Number.isFinite(phrase.pan) ? Math.max(-1, Math.min(1, phrase.pan)) : 0;
  panner.connect(graph.birds.gain);

  let pending = 0;
  let endTime = t0;
  for (const note of phrase.notes) {
    const env = birdNoteEnvelope(note);
    const first = env[0];
    const last = env[env.length - 1];
    if (!first || !last) continue;
    const noteStart = t0 + first.timeSec;
    const noteEnd = t0 + last.timeSec;

    const osc = ctx.createOscillator();
    osc.type = 'sine';
    const f0 = clampFrequency(note.freqHz, sr);
    const f1 = clampFrequency(note.freqHz * BIRD_GLIDE_RATIO, sr);
    osc.frequency.value = f0;
    osc.frequency.setValueAtTime(f0, noteStart);
    osc.frequency.exponentialRampToValueAtTime(f1, noteEnd);

    const gain = ctx.createGain();
    gain.gain.value = 0;
    gain.gain.setValueAtTime(0, noteStart);
    for (let i = 1; i < env.length; i++) {
      const p = env[i]!;
      gain.gain.linearRampToValueAtTime(Math.max(0, Math.min(1, p.gain)), t0 + p.timeSec);
    }

    osc.connect(gain);
    gain.connect(panner);
    state.voices.add(osc);
    pending++;
    osc.onended = () => {
      state.voices.delete(osc);
      osc.disconnect();
      gain.disconnect();
      pending--;
      if (pending === 0) panner.disconnect();
    };
    osc.start(noteStart);
    osc.stop(noteEnd + BIRD_STOP_PAD_S);
    if (noteEnd > endTime) endTime = noteEnd;
  }
  if (pending === 0) {
    panner.disconnect();
    return null;
  }
  return endTime;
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
/** A planned phrase whose onset is more than this far in the past is dropped, never played late. */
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
/** Duck state for the `still`/`swell` phases. */
export const MB_DUCK: Readonly<{ wind: number; creek: number; birds: number }> = Object.freeze({
  wind: MB_WIND_BREATHE,
  creek: MB_CREEK_DUCK,
  birds: MB_BIRD_DUCK,
});

/** Completion cue: peak-gain scale relative to a planned phrase (softer). */
export const CUE_GAIN_SCALE = 0.6;
/** Completion cue: time stretch of note durations and spacing (slower). */
export const CUE_TIME_SCALE = 1.5;
/** Completion cue: pan scale, so the cue sits near the center. */
export const CUE_PAN_SCALE = 0.5;
/** Completion cue: delay after the complete/cancel event, in seconds (lets the restore begin). */
export const CUE_DELAY_S = 1.5;
/** Completion cue: minimum silence after the end of an already scheduled phrase, in seconds. */
export const CUE_GAP_S = 0.5;
/** Seed offset of the completion-cue phrase stream (separate from the planned birdsong). */
export const CUE_SEED_SALT = 0xc0_ffee;

/**
 * The deterministic completion cue for `seed` and cue index `index` (D8): the first phrase of
 * a separate `planBirdPhrases` stream, re-timed to start at onset 0, with every note's
 * `startSec` and `durationSec` stretched by CUE_TIME_SCALE (slower, notes still never
 * overlap), `peakGain` scaled by CUE_GAIN_SCALE (softer, still in (0, 1]), and the pan scaled
 * by CUE_PAN_SCALE. Pitches stay as planned, inside [BIRD_FREQ_MIN, BIRD_FREQ_MAX].
 */
export function completionCuePhrase(seed: number, index = 0): BirdPhrase | null {
  const s = ((seed >>> 0) ^ CUE_SEED_SALT) + Math.imul(index >>> 0, 0x9e37_79b1);
  const base = planBirdPhrases(s >>> 0, BIRD_IOI_MAX_S)[0];
  if (!base) return null;
  return {
    onsetSec: 0,
    pan: base.pan * CUE_PAN_SCALE,
    notes: base.notes.map((n) => ({
      startSec: n.startSec * CUE_TIME_SCALE,
      durationSec: n.durationSec * CUE_TIME_SCALE,
      freqHz: n.freqHz,
      peakGain: n.peakGain * CUE_GAIN_SCALE,
    })),
  };
}

export interface SoundscapeState {
  readonly status: SoundscapeStatus;
  readonly muted: boolean;
  readonly levels: LayerLevels;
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
}

const LAYERS: readonly SoundLayer[] = ['wind', 'creek', 'birds'];
/** Per-layer node-gain caps: the safe mix at full levels, whose worst case is <= MASTER_CEILING. */
const FULL_MIX: SafeMix = computeSafeMix({ wind: 1, creek: 1, birds: 1 }, false);
const NO_DUCK: DuckState = Object.freeze({ wind: 1, creek: 1, birds: 1 });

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
  /** Context time at which the last scheduled bird phrase (planned or cue) ends. */
  let birdBusyUntil = Number.NEGATIVE_INFINITY;
  let unsubscribeExperience: (() => void) | null = null;

  // Bird scheduler cursor (Requirement 5.6).
  let birdPlan: BirdPhrase[] = [];
  let birdCursor = 0;
  let birdEpoch = 0;
  let birdChunk = 0;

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
      sampleRate: ctx ? ctx.sampleRate : 0,
    });
  }

  function sameState(a: SoundscapeState, b: SoundscapeState): boolean {
    return (
      a.status === b.status &&
      a.muted === b.muted &&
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

  function layerTargets(): SafeMix {
    const mix = computeSafeMix(levels, false);
    return {
      master: muted ? 0 : mix.master,
      wind: capGain(mix.wind * nonNegFactor(duck.wind), FULL_MIX.wind),
      creek: capGain(mix.creek * nonNegFactor(duck.creek) * creekFactor, FULL_MIX.creek),
      birds: capGain(mix.birds * nonNegFactor(duck.birds), FULL_MIX.birds),
    };
  }

  /**
   * Ramps master and layer gains to the current targets (levels, muted, duck, creek factor).
   * `layerTau` lets the micro-break reaction (task 3.3) use MB_DUCK_TAU for the layers; the
   * master always uses RAMP_TAU.
   */
  function applyMix(layerTau: number = RAMP_TAU): void {
    if (!ctx || !graph || disposed) return;
    const t = layerTargets();
    rampParam(ctx, graph.master.gain, t.master, RAMP_TAU);
    rampParam(ctx, graph.wind.gain.gain, t.wind, layerTau);
    rampParam(ctx, graph.creek.gain.gain, t.creek, layerTau);
    rampParam(ctx, graph.birds.gain.gain, t.birds, layerTau);
  }

  /**
   * Sets the duck multipliers and glides the layers with `tau`. While locked only the state is
   * recorded (Requirement 11.5); the graph is later built from it at unlock.
   */
  function setDuck(next: DuckState, tau: number): void {
    if (disposed) return;
    if (duck.wind === next.wind && duck.creek === next.creek && duck.birds === next.birds) return;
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
    const gainTau = now < duckTransitionUntil ? MB_DUCK_TAU : RAMP_TAU;
    rampParam(ctx, graph.creek.panner.pan, c.pan);
    rampParam(ctx, graph.creek.gain.gain, layerTargets().creek, gainTau);
  }

  /**
   * Schedules one soft, slow completion phrase (D8) after any already scheduled phrase has
   * ended. Skipped while locked, hidden, or not running, so a suspended clock never holds a
   * cue back to play it late.
   */
  function scheduleCompletionCue(): void {
    if (!ctx || !graph || disposed || hidden) return;
    if ((ctx.state as string) !== 'running') return;
    const phrase = completionCuePhrase(seed, cueCount);
    cueCount++;
    if (!phrase) return;
    const now = ctx.currentTime;
    const at = Math.max(now + CUE_DELAY_S, birdBusyUntil + CUE_GAP_S);
    const end = scheduleBirdPhrase(graph, phrase, at);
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

  function planChunk(epoch: number): void {
    const chunkSeed = (seed + 0x0b1d + Math.imul(birdChunk, 0x9e37_79b1)) >>> 0;
    birdChunk++;
    birdPlan = planBirdPhrases(chunkSeed, BIRD_PLAN_CHUNK_S);
    birdCursor = 0;
    birdEpoch = epoch;
  }

  /**
   * Schedules every planned phrase whose onset falls within [now, now + SCHED_LOOKAHEAD_S] and
   * advances the cursor (Requirement 5.6). Runs only while the context clock advances, so a
   * suspended or hidden page never accumulates phrases; a phrase already in the past (a stalled
   * timer) is dropped rather than played late, so phrases never burst. While muted the master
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
        // Chain from the last onset so the gap stays in [5, 14] s; restart at now after a long stall.
        planChunk(Math.max(last ? birdEpoch + last.onsetSec : now, now));
        if (birdPlan.length === 0) return;
      }
      const phrase = birdPlan[birdCursor]!;
      const at = birdEpoch + phrase.onsetSec;
      if (at > horizon) return;
      birdCursor++;
      if (at < now - LATE_PHRASE_TOLERANCE_S) continue;
      // A planned phrase that would overlap a scheduled completion cue is dropped (planned
      // phrases alone never overlap: IOI >= 5 s exceeds the longest phrase).
      if (at < birdBusyUntil) continue;
      const end = scheduleBirdPhrase(graph, phrase, at);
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
      const buffers = createLoopBuffers(c, seed); // wind mono, creek stereo at ctx.sampleRate
      const t = layerTargets();
      // Master starts at 0 and glides to its target, so the first sound fades in.
      graph = buildAudioGraph(c, buffers, { mix: { ...t, master: 0 } });
      graph.creek.panner.pan.value = initialCreek.pan;
      lastCreekAt = c.currentTime;
      graph.start();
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

  return { getState, subscribe, unlock, setMuted, setLayerLevel, getLayerLevels, update, dispose };
}
