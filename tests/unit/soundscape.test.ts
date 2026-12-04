/**
 * Unit tests for `src/audio/soundscape.ts` (spec 04, task 3.4) over a minimal fake
 * BaseAudioContext. The fake records every created node, every connection, and every
 * AudioParam call (with the param value right before the call and a global sequence number),
 * so the tests can tell persistent control params from short-lived bird voices and calls made
 * before the sources start from calls made during operation.
 *
 * Requirements: 3.5, 6.1, 7.1, 7.3, 7.4, 9.1, 9.2, 9.3, 9.4, 10.1, 10.5, 10.7, 10.8, 11.2,
 * 11.3, 11.5, 13.1.
 *
 * Spec 04b (task 3.4): the fake also models ConvolverNode, IIRFilterNode, and
 * `setValueCurveAtTime` (throwing on overlap like a real engine); Requirements 3.3, 3.4, 3.6,
 * 5.2, 5.3, 7.3.
 *
 * Spec 06 (task 15.2): rain and cricket layers, `setEnvironmentAudio` glides and wind filter
 * bases, locked recording, and the environment duck; Requirements 11.5, 11.6, 11.7, 11.8, 12.7.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  COMPRESSOR_SETTINGS,
  MB_BIRD_DUCK,
  MB_CREEK_DUCK,
  MB_WIND_BREATHE,
  BIRD_STOP_PAD_S,
  CUE_DELAY_S,
  CUE_GAP_S,
  ENV_AUDIO_TAU,
  MB_DUCK,
  buildAudioGraph,
  createEnvironmentBuffers,
  windStrengthOfFactor,
  createLoopBuffers,
  createSoundscape,
  rampParam,
  scheduleBirdEvent,
  scheduleBirdSong,
  type AudioContextCtor,
  type AudioGraph,
  type LoopBuffers,
  type SoundscapeState,
  type VisibilitySource,
} from '../../src/audio/soundscape';
import {
  DEFAULT_ENV_AUDIO,
  DEFAULT_LEVELS,
  MASTER_CEILING,
  MB_DUCK_TAU,
  RAMP_TAU,
  clampFrequency,
  computeSafeMix,
  windCutoffBase,
  worstCaseAmplitude,
  type EnvAudio,
  type SafeMix,
  creekControl,
  maxFrequency,
  safeRampTau,
  type CameraPose,
} from '../../src/math/audioMath';
import {
  ACTIVITY_PROFILES,
  BIRD_EVENT_GAP_S,
  REVERB_LEN_S,
  birdDistanceControl,
  completionCueSong,
  harmonicAllowed,
  onePoleCoefficient,
  planBirdEvents,
  songCarsonBounds,
  type BirdActivity,
  type BirdSong,
} from '../../src/math/birdSong';
import { cxOf } from '../../src/math/terrainHeight';
import { CRICKET_LOOP_S } from '../../src/math/weatherAudio';
import type { ExperienceApi, ExperienceEvent, ExperienceState } from '../../src/scene/types';

// ---------------------------------------------------------------------------
// Fake Web Audio
// ---------------------------------------------------------------------------

const SAMPLE_RATE = 22_050;

type ParamOp =
  | 'value'
  | 'setValueAtTime'
  | 'setTargetAtTime'
  | 'linearRampToValueAtTime'
  | 'exponentialRampToValueAtTime'
  | 'cancelScheduledValues'
  | 'cancelAndHoldAtTime'
  | 'setValueCurveAtTime';

/** One recorded `setValueCurveAtTime` segment. */
interface CurveSegment {
  readonly values: Float32Array;
  readonly start: number;
  readonly duration: number;
}

interface ParamCall {
  readonly op: ParamOp;
  readonly args: readonly number[];
  /** Param value right before the call. */
  readonly before: number;
  readonly seq: number;
}

/**
 * Fake AudioParam. Like a real engine (Web Audio spec, `setValueCurveAtTime`), it throws a
 * NotSupportedError when a new automation event falls inside an existing curve's closed
 * interval [start, start + duration], or when a new curve's interval contains an existing
 * event or overlaps another curve. Cancellation removes events at or after the cancel time.
 */
class FakeParam {
  readonly log: ParamCall[] = [];
  /** Every curve still scheduled (cancellation removes or truncates them). */
  readonly curves: CurveSegment[] = [];
  /** Times of the other timed automation events still scheduled. */
  private readonly eventTimes: number[] = [];
  private v: number;
  constructor(
    private readonly ctx: FakeAudioContext,
    initial: number,
  ) {
    this.v = initial;
  }
  private rec(op: ParamOp, args: number[]): void {
    this.log.push({ op, args, before: this.v, seq: this.ctx.nextSeq() });
  }
  private addEvent(op: string, t: number): void {
    if (this.curves.some((c) => t >= c.start && t <= c.start + c.duration)) {
      throw new Error(`NotSupportedError: ${op} at ${t} overlaps a value curve`);
    }
    this.eventTimes.push(t);
  }
  get value(): number {
    return this.v;
  }
  set value(x: number) {
    this.rec('value', [x]);
    this.v = x;
  }
  setValueAtTime(x: number, t: number): this {
    this.addEvent('setValueAtTime', t);
    this.rec('setValueAtTime', [x, t]);
    this.v = x;
    return this;
  }
  setTargetAtTime(x: number, t: number, tau: number): this {
    this.addEvent('setTargetAtTime', t);
    this.rec('setTargetAtTime', [x, t, tau]);
    return this;
  }
  linearRampToValueAtTime(x: number, t: number): this {
    this.addEvent('linearRampToValueAtTime', t);
    this.rec('linearRampToValueAtTime', [x, t]);
    return this;
  }
  exponentialRampToValueAtTime(x: number, t: number): this {
    this.addEvent('exponentialRampToValueAtTime', t);
    this.rec('exponentialRampToValueAtTime', [x, t]);
    return this;
  }
  setValueCurveAtTime(values: Float32Array | number[], start: number, duration: number): this {
    if (values.length < 2) throw new Error('InvalidStateError: curve needs at least 2 values');
    if (!(duration > 0) || !Number.isFinite(start) || start < 0) throw new RangeError('RangeError: bad curve time');
    const end = start + duration;
    if (this.curves.some((c) => start <= c.start + c.duration && c.start <= end)) {
      throw new Error(`NotSupportedError: curve [${start}, ${end}] overlaps a value curve`);
    }
    if (this.eventTimes.some((t) => t >= start && t <= end)) {
      throw new Error(`NotSupportedError: curve [${start}, ${end}] contains an automation event`);
    }
    this.curves.push({ values: Float32Array.from(values), start, duration });
    this.rec('setValueCurveAtTime', [start, duration, values.length]);
    return this;
  }
  private cancelFrom(t: number, hold: boolean): void {
    for (let i = this.curves.length - 1; i >= 0; i--) {
      const c = this.curves[i]!;
      if (c.start >= t) this.curves.splice(i, 1);
      else if (hold && t < c.start + c.duration) this.curves[i] = { ...c, duration: t - c.start };
    }
    for (let i = this.eventTimes.length - 1; i >= 0; i--) {
      if (this.eventTimes[i]! >= t) this.eventTimes.splice(i, 1);
    }
  }
  cancelScheduledValues(t: number): this {
    this.rec('cancelScheduledValues', [t]);
    this.cancelFrom(t, false);
    return this;
  }
  cancelAndHoldAtTime(t: number): this {
    this.rec('cancelAndHoldAtTime', [t]);
    this.cancelFrom(t, true);
    return this;
  }
}

type NodeKind =
  | 'destination'
  | 'gain'
  | 'biquad'
  | 'bufferSource'
  | 'panner'
  | 'convolver'
  | 'iir'
  | 'oscillator'
  | 'compressor';

/** Node kinds the soundscape may create (spec 04 Requirement 13.1; spec 04b Requirement 7.7). */
const ALLOWED_KINDS: readonly NodeKind[] = [
  'destination', 'gain', 'biquad', 'bufferSource', 'panner', 'convolver', 'iir', 'oscillator', 'compressor',
];

class FakeNode {
  readonly outputs: (FakeNode | FakeParam)[] = [];
  readonly inputs: FakeNode[] = [];
  readonly createdSeq: number;
  disconnectCount = 0;
  constructor(
    readonly ctx: FakeAudioContext,
    readonly kind: NodeKind,
  ) {
    this.createdSeq = ctx.nextSeq();
    ctx.nodes.push(this);
  }
  connect<T extends FakeNode | FakeParam>(dest: T): T {
    this.outputs.push(dest);
    if (dest instanceof FakeNode) dest.inputs.push(this);
    return dest;
  }
  disconnect(): void {
    this.disconnectCount++;
  }
  /** Every AudioParam owned by this node. */
  params(): FakeParam[] {
    return Object.values(this).filter((v): v is FakeParam => v instanceof FakeParam);
  }
}

class FakeScheduled extends FakeNode {
  readonly startCalls: number[][] = [];
  readonly stopArgs: number[][] = [];
  stopCalls = 0;
  onended: (() => void) | null = null;
  start(...args: number[]): void {
    if (this.startCalls.length > 0) throw new Error('InvalidStateError: start() called twice');
    this.startCalls.push(args);
    this.ctx.noteStart();
  }
  stop(...args: number[]): void {
    this.stopCalls++;
    this.stopArgs.push(args);
  }
}

class FakeBufferSource extends FakeScheduled {
  buffer: FakeBuffer | null = null;
  loop = false;
  readonly playbackRate = new FakeParam(this.ctx, 1);
  constructor(ctx: FakeAudioContext) {
    super(ctx, 'bufferSource');
  }
}

class FakeOscillator extends FakeScheduled {
  type = 'sine';
  readonly frequency = new FakeParam(this.ctx, 440);
  readonly detune = new FakeParam(this.ctx, 0);
  constructor(ctx: FakeAudioContext) {
    super(ctx, 'oscillator');
  }
}

class FakeGain extends FakeNode {
  readonly gain = new FakeParam(this.ctx, 1);
  constructor(ctx: FakeAudioContext) {
    super(ctx, 'gain');
  }
}

class FakeBiquad extends FakeNode {
  type = 'lowpass';
  readonly frequency = new FakeParam(this.ctx, 350);
  readonly Q = new FakeParam(this.ctx, 1);
  readonly gain = new FakeParam(this.ctx, 0);
  readonly detune = new FakeParam(this.ctx, 0);
  constructor(ctx: FakeAudioContext) {
    super(ctx, 'biquad');
  }
}

class FakePanner extends FakeNode {
  readonly pan = new FakeParam(this.ctx, 0);
  constructor(ctx: FakeAudioContext) {
    super(ctx, 'panner');
  }
}

class FakeConvolver extends FakeNode {
  /** Web Audio default is true; the builder must set false before assigning the buffer. */
  normalize = true;
  /** `normalize` at the moment each buffer was assigned. */
  readonly normalizeAtBufferSet: boolean[] = [];
  private buf: FakeBuffer | null = null;
  constructor(ctx: FakeAudioContext) {
    super(ctx, 'convolver');
  }
  get buffer(): FakeBuffer | null {
    return this.buf;
  }
  set buffer(b: FakeBuffer | null) {
    this.normalizeAtBufferSet.push(this.normalize);
    this.buf = b;
  }
}

class FakeIIRFilter extends FakeNode {
  constructor(
    ctx: FakeAudioContext,
    readonly feedforward: readonly number[],
    readonly feedback: readonly number[],
  ) {
    super(ctx, 'iir');
  }
}

class FakeCompressor extends FakeNode {
  // Web Audio defaults, so the test proves the builder overwrote each one.
  readonly threshold = new FakeParam(this.ctx, -24);
  readonly knee = new FakeParam(this.ctx, 30);
  readonly ratio = new FakeParam(this.ctx, 12);
  readonly attack = new FakeParam(this.ctx, 0.003);
  readonly release = new FakeParam(this.ctx, 0.25);
  /** Non-standard in most engines; present here with a non-zero value to prove it is zeroed. */
  readonly makeupGain = new FakeParam(this.ctx, 3);
  constructor(ctx: FakeAudioContext) {
    super(ctx, 'compressor');
  }
}

class FakeBuffer {
  private readonly channels: Float32Array[];
  constructor(
    readonly numberOfChannels: number,
    readonly length: number,
    readonly sampleRate: number,
  ) {
    this.channels = Array.from({ length: numberOfChannels }, () => new Float32Array(length));
  }
  getChannelData(ch: number): Float32Array {
    const data = this.channels[ch];
    if (!data) throw new Error(`IndexSizeError: channel ${ch}`);
    return data;
  }
}

class FakeAudioContext {
  static instances: FakeAudioContext[] = [];
  static constructorArgs: unknown[][] = [];

  /** Sample rate for contexts constructed by tests; the soundscape constructs with options only. */
  static nextSampleRate = SAMPLE_RATE;
  readonly sampleRate = FakeAudioContext.nextSampleRate;
  currentTime = 0;
  state: 'suspended' | 'running' | 'closed' = 'suspended';
  readonly nodes: FakeNode[] = [];
  readonly buffers: FakeBuffer[] = [];
  /** Forbidden API touches (ScriptProcessorNode, AudioWorklet). */
  readonly forbidden: string[] = [];
  resumeCalls = 0;
  suspendCalls = 0;
  closeCalls = 0;
  /** Sequence number of the first source start, or Infinity before any start. */
  firstStartSeq = Number.POSITIVE_INFINITY;
  private seq = 0;
  private readonly stateListeners = new Set<() => void>();
  readonly destination: FakeNode;

  constructor(...args: unknown[]) {
    FakeAudioContext.instances.push(this);
    FakeAudioContext.constructorArgs.push(args);
    this.destination = new FakeNode(this, 'destination');
  }

  nextSeq(): number {
    return ++this.seq;
  }
  noteStart(): void {
    if (!Number.isFinite(this.firstStartSeq)) this.firstStartSeq = this.nextSeq();
  }

  createGain(): FakeGain {
    return new FakeGain(this);
  }
  createBiquadFilter(): FakeBiquad {
    return new FakeBiquad(this);
  }
  createBufferSource(): FakeBufferSource {
    return new FakeBufferSource(this);
  }
  createBuffer(channels: number, length: number, sampleRate: number): FakeBuffer {
    const b = new FakeBuffer(channels, length, sampleRate);
    this.buffers.push(b);
    return b;
  }
  createStereoPanner(): FakePanner {
    return new FakePanner(this);
  }
  createConvolver(): FakeConvolver {
    return new FakeConvolver(this);
  }
  createIIRFilter(feedforward: number[], feedback: number[]): FakeIIRFilter {
    return new FakeIIRFilter(this, [...feedforward], [...feedback]);
  }
  /** The spec 04 echo is gone (spec 04b N4); any DelayNode is a regression. */
  createDelay(): never {
    this.forbidden.push('createDelay');
    throw new Error('DelayNode is no longer part of the graph');
  }
  createOscillator(): FakeOscillator {
    return new FakeOscillator(this);
  }
  createDynamicsCompressor(): FakeCompressor {
    return new FakeCompressor(this);
  }
  createScriptProcessor(): never {
    this.forbidden.push('createScriptProcessor');
    throw new Error('ScriptProcessorNode is forbidden');
  }
  get audioWorklet(): never {
    this.forbidden.push('audioWorklet');
    throw new Error('AudioWorklet is forbidden');
  }

  addEventListener(type: string, fn: () => void): void {
    if (type === 'statechange') this.stateListeners.add(fn);
  }
  removeEventListener(type: string, fn: () => void): void {
    if (type === 'statechange') this.stateListeners.delete(fn);
  }
  private setState(next: 'suspended' | 'running' | 'closed'): void {
    if (this.state === next) return;
    this.state = next;
    for (const fn of [...this.stateListeners]) fn();
  }
  resume(): Promise<void> {
    this.resumeCalls++;
    return Promise.resolve().then(() => this.setState('running'));
  }
  suspend(): Promise<void> {
    this.suspendCalls++;
    return Promise.resolve().then(() => this.setState('suspended'));
  }
  close(): Promise<void> {
    this.closeCalls++;
    return Promise.resolve().then(() => this.setState('closed'));
  }
}

const Ctor = FakeAudioContext as unknown as AudioContextCtor;
const asCtx = (c: FakeAudioContext): AudioContext => c as unknown as AudioContext;
const asParam = (p: FakeParam): AudioParam => p as unknown as AudioParam;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Lets resume/suspend/close promise chains settle. */
async function flush(): Promise<void> {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

interface FakeVisibility extends VisibilitySource {
  set(hidden: boolean): void;
  listenerCount(): number;
}

function makeVisibility(initial = false): FakeVisibility {
  let hidden = initial;
  const listeners = new Set<() => void>();
  return {
    get hidden() {
      return hidden;
    },
    addEventListener: (_t, fn) => listeners.add(fn),
    removeEventListener: (_t, fn) => listeners.delete(fn),
    set(next: boolean) {
      hidden = next;
      for (const fn of [...listeners]) fn();
    },
    listenerCount: () => listeners.size,
  };
}

interface FakeExperience extends ExperienceApi {
  emit(e: ExperienceEvent): void;
  listenerCount(): number;
}

function makeExperience(): FakeExperience {
  const listeners = new Set<(e: ExperienceEvent) => void>();
  const state: ExperienceState = {
    paused: false,
    reduced: false,
    mode: 'auto',
    speed: 0.5,
    arcFraction: 0,
    exposure: 1,
    microBreak: { active: false, phase: 'idle', elapsed: 0, remaining: 0 },
  };
  return {
    setGlidePaused: () => undefined,
    isGlidePaused: () => false,
    startMicroBreak: () => undefined,
    cancelMicroBreak: () => undefined,
    getState: () => state,
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    emit(e) {
      for (const fn of [...listeners]) fn(e);
    },
    listenerCount: () => listeners.size,
  };
}

/** A pose on the creek centerline at z = 0, so the creek gain factor is 1. */
const ON_CREEK: CameraPose = { x: cxOf(0), z: 0, yaw: 0 };

/** Persistent graph handles found from the recorded connection topology (not creation order). */
function graphHandles(ctx: FakeAudioContext) {
  const persistent = ctx.nodes.filter((n) => n.createdSeq < ctx.firstStartSeq && n.kind !== 'destination');
  const gains = persistent.filter((n): n is FakeGain => n instanceof FakeGain);
  const master = gains.find((g) => g.outputs.some((o) => o instanceof FakeCompressor));
  const windGain = gains.find((g) => master && g.outputs.includes(master) && g.inputs.some((i) => i instanceof FakeBiquad));
  const creekGain = gains.find((g) => master && g.outputs.includes(master) && g.inputs.some((i) => i instanceof FakePanner));
  const creekPanner = creekGain?.inputs.find((i): i is FakePanner => i instanceof FakePanner);
  // Bird layer: reverb (ConvolverNode) -> bird gain -> master.
  const reverb = persistent.find((n): n is FakeConvolver => n instanceof FakeConvolver);
  const birdGain = gains.find((g) => master && g.outputs.includes(master) && reverb !== undefined && g.inputs.includes(reverb));
  const compressor = persistent.find((n): n is FakeCompressor => n instanceof FakeCompressor);
  if (!master || !windGain || !creekGain || !creekPanner || !birdGain || !reverb || !compressor) {
    throw new Error('graph topology not found');
  }
  return { persistent, master, windGain, creekGain, creekPanner, birdGain, reverb, compressor };
}

/** Small placeholder loop buffers plus a real-size 2-channel reverb buffer, cheap at any rate. */
function cheapBuffers(ctx: FakeAudioContext): LoopBuffers {
  const sr = ctx.sampleRate;
  const asBuf = (b: FakeBuffer): AudioBuffer => b as unknown as AudioBuffer;
  return {
    wind: asBuf(ctx.createBuffer(1, 1024, sr)),
    creek: asBuf(ctx.createBuffer(2, 1024, sr)),
    reverb: asBuf(ctx.createBuffer(2, Math.round(REVERB_LEN_S * sr), sr)),
  };
}

/** A started graph on a fresh fake context at `sampleRate`. */
function birdGraph(sampleRate = SAMPLE_RATE): { ctx: FakeAudioContext; graph: AudioGraph } {
  FakeAudioContext.nextSampleRate = sampleRate;
  const ctx = new FakeAudioContext();
  FakeAudioContext.nextSampleRate = SAMPLE_RATE;
  const graph = buildAudioGraph(asCtx(ctx), cheapBuffers(ctx));
  graph.start();
  return { ctx, graph };
}

/** Every song of a planned hour for each activity (deterministic). */
function plannedSongs(seed: number, activities: readonly BirdActivity[] = ['dawn', 'day', 'dusk', 'night']): BirdSong[] {
  return activities.flatMap((a) => planBirdEvents(seed, 3600, a).flatMap((e) => e.songs));
}

/** Nodes created by one `scheduleBirdSong` call, found by creation sequence. */
function nodesSince(ctx: FakeAudioContext, seq: number): FakeNode[] {
  return ctx.nodes.filter((n) => n.createdSeq > seq);
}

function lastCall(p: FakeParam, op: ParamOp): ParamCall | undefined {
  return [...p.log].reverse().find((c) => c.op === op);
}

/** Asserts the last change of `p` was cancelAndHoldAtTime(now) then setTargetAtTime(target, now, tau). */
function expectGlide(p: FakeParam, target: number, tau: number): void {
  const n = p.log.length;
  const hold = p.log[n - 2];
  const glide = p.log[n - 1];
  expect(hold?.op).toBe('cancelAndHoldAtTime');
  expect(glide?.op).toBe('setTargetAtTime');
  expect(glide?.args[0]).toBeCloseTo(target, 12);
  expect(glide?.args[1]).toBe(hold?.args[0]);
  expect(glide?.args[2]).toBeCloseTo(tau, 12);
}

/** Calls on persistent params after the sources started that would be an audible step. */
function stepJumps(ctx: FakeAudioContext): ParamCall[] {
  const { persistent } = graphHandles(ctx);
  return persistent
    .flatMap((n) => n.params())
    .flatMap((p) => p.log)
    .filter((c) => c.seq > ctx.firstStartSeq)
    .filter((c) => c.op === 'value' || (c.op === 'setValueAtTime' && c.args[0] !== c.before));
}

async function unlocked(extra: Parameters<typeof createSoundscape>[0] = {}) {
  const visibility = makeVisibility(false);
  const experience = makeExperience();
  const ss = createSoundscape({ audioContextCtor: Ctor, visibility, experience, getPose: () => ON_CREEK, seed: 7, ...extra });
  ss.unlock();
  await flush();
  const ctx = FakeAudioContext.instances.at(-1);
  if (!ctx) throw new Error('no context');
  return { ss, ctx, visibility, experience };
}

beforeEach(() => {
  FakeAudioContext.instances = [];
  FakeAudioContext.constructorArgs = [];
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const BASE = computeSafeMix(DEFAULT_LEVELS, false);
const FULL = computeSafeMix({ wind: 1, creek: 1, birds: 1 }, false);

// ---------------------------------------------------------------------------
// Graph builder
// ---------------------------------------------------------------------------

describe('buildAudioGraph on a fake BaseAudioContext', () => {
  it('uses only the allowed node types and never touches ScriptProcessorNode or AudioWorklet (13.1)', () => {
    const ctx = new FakeAudioContext();
    const graph = buildAudioGraph(asCtx(ctx), createLoopBuffers(asCtx(ctx), 3));
    graph.start();
    // Schedule a few songs too, so per-song nodes (IIR air filter, oscillators) are covered.
    for (const [i, song] of plannedSongs(3, ['day']).slice(0, 5).entries()) {
      expect(scheduleBirdSong(graph, song, 1 + i * 3)).not.toBeNull();
    }
    expect(ctx.forbidden).toEqual([]);
    const kinds = new Set(ctx.nodes.map((n) => n.kind));
    for (const k of kinds) expect(ALLOWED_KINDS).toContain(k);
    expect(kinds.has('convolver')).toBe(true);
    expect(kinds.has('iir')).toBe(true);
  });

  it('builds the wind loop mono, the creek loop stereo, and a 2-channel 1.2 s reverb impulse at ctx.sampleRate (3.4)', () => {
    const ctx = new FakeAudioContext();
    const buffers = createLoopBuffers(asCtx(ctx), 3);
    expect(buffers.wind.numberOfChannels).toBe(1);
    expect(buffers.creek.numberOfChannels).toBe(2);
    expect(buffers.reverb.numberOfChannels).toBe(2);
    expect(buffers.reverb.length).toBe(Math.round(REVERB_LEN_S * SAMPLE_RATE));
    for (const b of [buffers.wind, buffers.creek, buffers.reverb]) expect(b.sampleRate).toBe(SAMPLE_RATE);
    // A real impulse, not a silent placeholder: both channels carry energy and differ.
    const l = buffers.reverb.getChannelData(0);
    const r = buffers.reverb.getChannelData(1);
    expect(l.some((v) => v !== 0)).toBe(true);
    expect(r.some((v) => v !== 0)).toBe(true);
    expect(l.some((v, i) => v !== r[i])).toBe(true);
  });

  it('wires one ConvolverNode reverb (normalize false before buffer) into the bird gain, with no DelayNode (3.4, 3.6)', () => {
    const ctx = new FakeAudioContext();
    const buffers = createLoopBuffers(asCtx(ctx), 3);
    const graph = buildAudioGraph(asCtx(ctx), buffers);
    graph.start();
    const { reverb, birdGain, master } = graphHandles(ctx);
    expect(ctx.nodes.filter((n) => n instanceof FakeConvolver)).toHaveLength(1);
    expect(graph.birds.reverb).toBe(reverb as unknown as ConvolverNode);
    expect(graph.birds.gain).toBe(birdGain as unknown as GainNode);
    expect(reverb.normalize).toBe(false);
    expect(reverb.normalizeAtBufferSet).toEqual([false]);
    expect(reverb.buffer).toBe(buffers.reverb as unknown as FakeBuffer);
    expect(reverb.buffer?.numberOfChannels).toBe(2);
    expect(reverb.buffer?.length).toBe(Math.round(REVERB_LEN_S * SAMPLE_RATE));
    expect(reverb.outputs).toEqual([birdGain]);
    expect(birdGain.outputs).toEqual([master]);
    expect(ctx.forbidden).not.toContain('createDelay');
  });

  it('configures the compressor as the design D3 safety stage with makeupGain 0 (3.5)', () => {
    const ctx = new FakeAudioContext();
    buildAudioGraph(asCtx(ctx), createLoopBuffers(asCtx(ctx), 3)).start();
    const { compressor, master } = graphHandles(ctx);
    expect(COMPRESSOR_SETTINGS).toEqual({ threshold: -18, knee: 12, ratio: 4, attack: 0.08, release: 0.4, makeupGain: 0 });
    expect(compressor.threshold.value).toBe(-18);
    expect(compressor.knee.value).toBe(12);
    expect(compressor.ratio.value).toBe(4);
    expect(compressor.attack.value).toBe(0.08);
    expect(compressor.release.value).toBe(0.4);
    expect(compressor.makeupGain.value).toBe(0);
    expect(master.outputs).toContain(compressor);
    expect(compressor.outputs).toContain(ctx.destination);
  });
});

describe('rampParam', () => {
  it('holds then glides with setTargetAtTime (7.1)', () => {
    const ctx = new FakeAudioContext();
    ctx.currentTime = 2;
    const p = new FakeParam(ctx, 0.3);
    rampParam(asCtx(ctx), asParam(p), 0.1);
    expect(p.log.map((c) => c.op)).toEqual(['cancelAndHoldAtTime', 'setTargetAtTime']);
    expectGlide(p, 0.1, safeRampTau(RAMP_TAU));
  });

  it('falls back without cancelAndHoldAtTime by re-pinning the current value, so no step (7.3)', () => {
    const ctx = new FakeAudioContext();
    ctx.currentTime = 1;
    const p = new FakeParam(ctx, 0.3);
    (p as unknown as { cancelAndHoldAtTime?: unknown }).cancelAndHoldAtTime = undefined;
    rampParam(asCtx(ctx), asParam(p), 0.8);
    expect(p.log.map((c) => c.op)).toEqual(['cancelScheduledValues', 'setValueAtTime', 'setTargetAtTime']);
    const pin = p.log[1]!;
    expect(pin.args[0]).toBe(pin.before);
    expect(p.log[2]!.args[0]).toBe(0.8);
  });
});

// ---------------------------------------------------------------------------
// Bird songs (spec 04b)
// ---------------------------------------------------------------------------

describe('fake AudioParam curve rules', () => {
  it('throws like a real engine when automation falls inside a value curve', () => {
    const ctx = new FakeAudioContext();
    const p = new FakeParam(ctx, 0);
    p.setValueCurveAtTime(new Float32Array([0, 1, 0]), 1, 0.1);
    expect(() => p.setValueAtTime(0.5, 1.05)).toThrow(/NotSupportedError/);
    expect(() => p.setValueCurveAtTime(new Float32Array([0, 1]), 1.1, 0.1)).toThrow(/NotSupportedError/);
    expect(() => p.setValueCurveAtTime(new Float32Array([0, 1]), 0.9, 0.2)).toThrow(/NotSupportedError/);
    expect(() => p.setValueCurveAtTime(new Float32Array([0, 1]), 1.115, 0.1)).not.toThrow();
  });
});

describe('scheduleBirdSong', () => {
  it('creates 1 or 2 oscillators, one one-pole IIR air filter, and distance-mapped dry/send gains (3.3, 5.3)', () => {
    const { ctx, graph } = birdGraph();
    const { birdGain, reverb } = graphHandles(ctx);
    const songs = plannedSongs(11).slice(0, 40);
    expect(songs.length).toBe(40);
    for (const [i, song] of songs.entries()) {
      const mark = ctx.nextSeq();
      const t0 = 2 + i * 3;
      const end = scheduleBirdSong(graph, song, t0);
      expect(end).toBeCloseTo(t0 + song.durationSec, 9);
      const created = nodesSince(ctx, mark);

      const oscs = created.filter((n): n is FakeOscillator => n instanceof FakeOscillator);
      expect(oscs).toHaveLength(harmonicAllowed(song, SAMPLE_RATE) ? 2 : 1);
      for (const o of oscs) {
        expect(o.type).toBe('sine');
        expect(o.startCalls).toEqual([[t0]]);
        expect(o.stopArgs[0]![0]).toBeCloseTo(end! + BIRD_STOP_PAD_S, 9);
      }

      const iirs = created.filter((n): n is FakeIIRFilter => n instanceof FakeIIRFilter);
      expect(iirs).toHaveLength(1);
      const dist = birdDistanceControl(song.distanceM);
      const p = onePoleCoefficient(dist.cutoffHz, SAMPLE_RATE);
      expect(p).toBeGreaterThanOrEqual(0);
      expect(p).toBeLessThan(1);
      expect(iirs[0]!.feedforward).toEqual([1 - p]);
      expect(iirs[0]!.feedback).toEqual([1, -p]);

      // air -> panner -> dry -> birds.gain, and air -> send -> reverb.
      const air = iirs[0]!;
      const panner = air.outputs.find((o): o is FakePanner => o instanceof FakePanner);
      const send = air.outputs.find((o): o is FakeGain => o instanceof FakeGain);
      expect(panner?.pan.value).toBeCloseTo(song.pan, 12);
      const dry = panner?.outputs[0] as FakeGain | undefined;
      expect(dry?.outputs).toEqual([birdGain]);
      expect(dry?.gain.value).toBeCloseTo(dist.dryGain, 6);
      expect(send?.outputs).toEqual([reverb]);
      expect(send?.gain.value).toBeCloseTo(dist.sendGain, 6);
      // The envelope gain feeds the air filter and starts at 0.
      const env = air.inputs[0] as FakeGain;
      expect(env.gain.log[0]).toMatchObject({ op: 'value', args: [0] });
      expect(oscs[0]!.outputs).toEqual([env]);
    }
    expect(ctx.forbidden).toEqual([]);
  });

  it('writes non-overlapping, in-band value curves for every syllable at 22,050 and 48,000 Hz (5.2)', () => {
    for (const sr of [22_050, 48_000]) {
      const { ctx, graph } = birdGraph(sr);
      const hiBand = maxFrequency(sr);
      const songs = (['dawn', 'day', 'dusk', 'night'] as const).flatMap((a) => plannedSongs(5, [a]).slice(0, 60));
      let t = 1;
      for (const song of songs) {
        const mark = ctx.nextSeq();
        const end = scheduleBirdSong(graph, song, t);
        expect(end).not.toBeNull();
        t = end! + 0.5;
        const created = nodesSince(ctx, mark);
        const oscs = created.filter((n): n is FakeOscillator => n instanceof FakeOscillator);
        const env = created.find((n): n is FakeGain => n instanceof FakeGain && n.outputs.some((o) => o instanceof FakeIIRFilter))!;
        const n = song.syllables.length;
        for (const param of [...oscs.map((o) => o.frequency), env.gain]) {
          expect(param.curves).toHaveLength(n);
          const segs = [...param.curves].sort((a, b) => a.start - b.start);
          for (let i = 1; i < segs.length; i++) {
            expect(segs[i]!.start).toBeGreaterThan(segs[i - 1]!.start + segs[i - 1]!.duration);
          }
        }
        const range = (segs: readonly CurveSegment[]) => {
          let min = Infinity;
          let max = -Infinity;
          let finite = true;
          for (const seg of segs) {
            for (const v of seg.values) {
              if (!Number.isFinite(v)) finite = false;
              if (v < min) min = v;
              if (v > max) max = v;
            }
          }
          return { min, max, finite };
        };
        for (const o of oscs) {
          const r = range(o.frequency.curves);
          expect(r.finite).toBe(true);
          expect(r.min).toBeGreaterThanOrEqual(40);
          expect(r.max).toBeLessThanOrEqual(hiBand);
        }
        // Fundamental curves stay inside the song's Carson bound (Float32 tolerance).
        const { lo, hi } = songCarsonBounds(song);
        const f = range(oscs[0]!.frequency.curves);
        expect(f.min).toBeGreaterThanOrEqual(lo * (1 - 1e-6));
        expect(f.max).toBeLessThanOrEqual(hi * (1 + 1e-6));
        const g = range(env.gain.curves);
        expect(g.finite).toBe(true);
        expect(g.min).toBeGreaterThanOrEqual(0);
        expect(g.max).toBeLessThanOrEqual(1);
        for (const seg of env.gain.curves) {
          expect(seg.values[0]).toBe(0);
          expect(seg.values[seg.values.length - 1]).toBe(0);
        }
      }
      expect(songs.length).toBeGreaterThan(100);
    }
  });

  it('drops the harmonic of a high song at 22,050 Hz but keeps it at 48,000 Hz (5.3)', () => {
    const limit = maxFrequency(22_050) / 2; // 4961.25 Hz
    const high = plannedSongs(9, ['day', 'dawn']).find((s) => s.harmonicGain > 0 && songCarsonBounds(s).hi > limit);
    expect(high).toBeDefined();
    const song = high!;
    expect(harmonicAllowed(song, 22_050)).toBe(false);
    expect(harmonicAllowed(song, 48_000)).toBe(true);

    const low = birdGraph(22_050);
    const lowMark = low.ctx.nextSeq();
    expect(scheduleBirdSong(low.graph, song, 1)).not.toBeNull();
    expect(nodesSince(low.ctx, lowMark).filter((n) => n instanceof FakeOscillator)).toHaveLength(1);

    const hi = birdGraph(48_000);
    const hiMark = hi.ctx.nextSeq();
    expect(scheduleBirdSong(hi.graph, song, 1)).not.toBeNull();
    const created = nodesSince(hi.ctx, hiMark);
    const oscs = created.filter((n): n is FakeOscillator => n instanceof FakeOscillator);
    expect(oscs).toHaveLength(2);
    const [fund, harm] = oscs as [FakeOscillator, FakeOscillator];
    // The harmonic plays twice the fundamental through a gain of harmonicGain into the envelope.
    const hGain = harm.outputs[0] as FakeGain;
    expect(hGain.gain.value).toBeCloseTo(song.harmonicGain, 6);
    expect(hGain.outputs).toEqual(fund.outputs);
    fund.frequency.curves.forEach((seg, i) => {
      const h = harm.frequency.curves[i]!;
      expect(h.start).toBe(seg.start);
      seg.values.forEach((v, j) => expect(h.values[j]).toBeCloseTo(2 * v, 0));
    });
  });

  it('disconnects every node of the song on ended and leaves the shared graph connected (7.3)', () => {
    const { ctx, graph } = birdGraph(48_000);
    const persistent = ctx.nodes.slice();
    const song = plannedSongs(4, ['day']).find((s) => harmonicAllowed(s, 48_000))!;
    const mark = ctx.nextSeq();
    expect(scheduleBirdSong(graph, song, 1)).not.toBeNull();
    const created = nodesSince(ctx, mark);
    expect(created.length).toBeGreaterThanOrEqual(8); // 2 osc, harmonic gain, env, air, panner, dry, send
    expect(created.every((n) => n.disconnectCount === 0)).toBe(true);
    const fund = created.find((n): n is FakeOscillator => n instanceof FakeOscillator)!;
    expect(fund.onended).toBeTypeOf('function');
    fund.onended!();
    expect(created.every((n) => n.disconnectCount >= 1)).toBe(true);
    expect(persistent.every((n) => n.disconnectCount === 0)).toBe(true);
    expect(fund.onended).toBeNull();
  });

  it('skips a song whose curves the engine rejects, disconnecting its nodes, and returns null', () => {
    const { ctx, graph } = birdGraph();
    const base = plannedSongs(2, ['day'])[0]!;
    const s0 = base.syllables[0]!;
    // Second syllable starts inside the first: the fake engine throws on the overlap.
    const bad: BirdSong = { ...base, syllables: [s0, { ...s0, startSec: s0.startSec + s0.durationSec / 2 }] };
    const mark = ctx.nextSeq();
    expect(scheduleBirdSong(graph, bad, 1)).toBeNull();
    const created = nodesSince(ctx, mark);
    expect(created.length).toBeGreaterThan(0);
    expect(created.every((n) => n.disconnectCount >= 1)).toBe(true);
    // The graph still schedules a valid song afterwards.
    expect(scheduleBirdSong(graph, base, 5)).not.toBeNull();
  });

  it('scheduleBirdEvent plays call and response in order and returns the last end; a disposed graph schedules nothing', () => {
    const { ctx, graph } = birdGraph();
    const event = planBirdEvents(21, 3600, 'dawn').find((e) => e.songs.length === 2)!;
    expect(event).toBeDefined();
    const end = scheduleBirdEvent(graph, event, 3);
    expect(end).toBeCloseTo(3 + event.endSec - event.onsetSec, 9);
    const starts = ctx.nodes
      .filter((n): n is FakeOscillator => n instanceof FakeOscillator)
      .map((o) => o.startCalls[0]![0]!);
    expect(Math.min(...starts)).toBeCloseTo(3, 9);
    expect(Math.max(...starts)).toBeCloseTo(3 + event.songs[1]!.onsetSec, 9);

    graph.dispose();
    const count = ctx.nodes.length;
    expect(scheduleBirdSong(graph, event.songs[0]!, 10)).toBeNull();
    expect(scheduleBirdEvent(graph, event, 10)).toBeNull();
    expect(ctx.nodes).toHaveLength(count);
  });
});

// ---------------------------------------------------------------------------
// Lifecycle and API
// ---------------------------------------------------------------------------

describe('createSoundscape lifecycle', () => {
  it('stays locked with no AudioContext before unlock, and update and events are no-ops (10.1, 11.5, 9.4)', () => {
    const experience = makeExperience();
    const ss = createSoundscape({ audioContextCtor: Ctor, visibility: makeVisibility(), experience, getPose: () => ON_CREEK });
    expect(() => {
      ss.update(0.016, ON_CREEK);
      ss.update(0.05);
      experience.emit({ type: 'microbreak-phase', phase: 'still' });
      experience.emit({ type: 'microbreak-complete' });
      experience.emit({ type: 'reduced-motion' });
    }).not.toThrow();
    expect(FakeAudioContext.instances).toHaveLength(0);
    const s = ss.getState();
    expect(s.status).toBe('locked');
    expect(s.sampleRate).toBe(0);
    expect(s.muted).toBe(false);
    expect(s.levels).toEqual(DEFAULT_LEVELS);
    expect(s.master).toBe(1);
    expect(ss.getMasterLevel()).toBe(1);
    ss.dispose();
  });

  it('exposes the Soundscape_API (9.1)', () => {
    const ss = createSoundscape({ audioContextCtor: Ctor, visibility: null });
    for (const k of [
      'getState', 'subscribe', 'unlock', 'setMuted', 'setLayerLevel', 'getLayerLevels', 'setMasterLevel', 'getMasterLevel',
      'setBirdActivity', 'getBirdActivity', 'setEnvironmentAudio', 'getEnvironmentAudio', 'update', 'dispose',
    ]) {
      expect(typeof (ss as unknown as Record<string, unknown>)[k]).toBe('function');
    }
    ss.dispose();
  });

  it('moves locked -> starting -> running -> suspended -> running, and muted (9.2, 10.5)', async () => {
    const visibility = makeVisibility(false);
    const ss = createSoundscape({ audioContextCtor: Ctor, visibility, getPose: () => ON_CREEK, seed: 7 });
    const seen: SoundscapeState[] = [];
    const unsubscribe = ss.subscribe((s) => seen.push(s));
    expect(ss.getState().status).toBe('locked');

    ss.unlock();
    expect(FakeAudioContext.instances).toHaveLength(1);
    expect(ss.getState().status).toBe('starting');
    await flush();
    const ctx = FakeAudioContext.instances[0]!;
    expect(ss.getState().status).toBe('running');
    expect(ss.getState().sampleRate).toBe(SAMPLE_RATE);

    visibility.set(true);
    expect(ss.getState().status).toBe('suspended');
    await flush();
    expect(ctx.suspendCalls).toBe(1);
    expect(ctx.state).toBe('suspended');

    visibility.set(false);
    await flush();
    expect(ss.getState().status).toBe('running');
    expect(ctx.resumeCalls).toBe(2);

    const { master, persistent } = graphHandles(ctx);
    ctx.currentTime = 3;
    ss.setMuted(true);
    expect(ss.getState()).toMatchObject({ status: 'muted', muted: true });
    expectGlide(master.gain, 0, safeRampTau(RAMP_TAU));
    // Sources keep running while muted.
    const sources = persistent.filter((n): n is FakeBufferSource => n instanceof FakeBufferSource);
    expect(sources.every((s) => s.stopCalls === 0)).toBe(true);

    ctx.currentTime = 4;
    ss.setMuted(false);
    expect(ss.getState()).toMatchObject({ status: 'running', muted: false });
    expectGlide(master.gain, BASE.master, safeRampTau(RAMP_TAU));

    expect(seen.map((s) => s.status)).toEqual(['starting', 'running', 'suspended', 'running', 'muted', 'running']);
    unsubscribe();
    ss.setMuted(true);
    expect(seen).toHaveLength(6);
    ss.dispose();
  });

  it('changes control params only by glides, never by setValueAtTime steps, after start (7.1, 7.3)', async () => {
    const { ss, ctx, experience } = await unlocked();
    // The master fades in from 0 at unlock.
    const { master, windGain, creekGain, creekPanner, birdGain } = graphHandles(ctx);
    expect(master.gain.log.find((c) => c.op === 'value')?.args[0]).toBe(0);
    expectGlide(master.gain, BASE.master, safeRampTau(RAMP_TAU));

    // Drive levels, mute, a micro-break, creek updates, and the bird scheduler.
    ctx.currentTime = 1;
    ss.setLayerLevel('wind', 0.9);
    ss.setLayerLevel('creek', 0.1);
    ss.setLayerLevel('birds', 1);
    ss.setMuted(true);
    ss.setMuted(false);
    experience.emit({ type: 'microbreak-phase', phase: 'still' });
    for (let i = 1; i <= 120; i++) {
      ctx.currentTime = 1 + i * 0.25;
      ss.update(0.05, { x: cxOf(ctx.currentTime) + i * 0.3, z: ctx.currentTime, yaw: i * 0.05 });
      vi.advanceTimersByTime(250);
    }
    experience.emit({ type: 'microbreak-complete' });

    // Bird songs were scheduled (their short-lived params use value curves, not persistent steps).
    expect(ctx.nodes.some((n) => n instanceof FakeOscillator && n.startCalls.length === 1)).toBe(true);

    for (const p of [master.gain, windGain.gain, creekGain.gain, creekPanner.pan, birdGain.gain]) {
      const after = p.log.filter((c) => c.seq > ctx.firstStartSeq);
      expect(after.some((c) => c.op === 'setTargetAtTime')).toBe(true);
      // Every glide is preceded by cancelAndHoldAtTime at the same time.
      after.forEach((c, i) => {
        if (c.op !== 'setTargetAtTime') return;
        expect(after[i - 1]?.op).toBe('cancelAndHoldAtTime');
        expect(after[i - 1]?.args[0]).toBe(c.args[1]);
      });
    }
    expect(stepJumps(ctx)).toEqual([]);
    expect(ctx.forbidden).toEqual([]);
    ss.dispose();
  });

  it('throttles creek updates to PARAM_UPDATE_HZ and ignores bad dt (7.4, 12.3)', async () => {
    const { ss, ctx } = await unlocked();
    const { creekGain, creekPanner } = graphHandles(ctx);
    const count = () => creekPanner.pan.log.length + creekGain.gain.log.length;

    ctx.currentTime = 0.5;
    const before = count();
    ss.update(Number.NaN, ON_CREEK);
    ss.update(0, ON_CREEK);
    ss.update(-1, ON_CREEK);
    ss.update(Number.POSITIVE_INFINITY, ON_CREEK);
    expect(count()).toBe(before);

    const pose: CameraPose = { x: cxOf(0) + 10, z: 0, yaw: 0.4 };
    ss.update(0.016, pose);
    const c = creekControl(pose);
    expectGlide(creekPanner.pan, c.pan, safeRampTau(RAMP_TAU));
    expectGlide(creekGain.gain, BASE.creek * c.gainFactor, safeRampTau(RAMP_TAU));
    const afterFirst = count();

    ctx.currentTime = 0.55; // < 0.1 s later: throttled
    ss.update(0.016, ON_CREEK);
    expect(count()).toBe(afterFirst);

    ctx.currentTime = 0.65;
    ss.update(0.016, ON_CREEK);
    expect(count()).toBeGreaterThan(afterFirst);
    ss.dispose();
  });

  it('clamps setLayerLevel and reflects it in getLayerLevels and the layer gains (9.3)', async () => {
    const locked = createSoundscape({ audioContextCtor: Ctor, visibility: null });
    locked.setLayerLevel('wind', 5);
    locked.setLayerLevel('creek', -3);
    locked.setLayerLevel('birds', Number.NaN);
    expect(locked.getLayerLevels()).toEqual({ wind: 1, creek: 0, birds: 0 });
    locked.setLayerLevel('birds', Number.POSITIVE_INFINITY);
    expect(locked.getLayerLevels().birds).toBe(1);
    locked.setLayerLevel('creek', 0.4);
    expect(locked.getState().levels.creek).toBe(0.4);
    locked.dispose();

    const { ss, ctx } = await unlocked();
    const { windGain, birdGain } = graphHandles(ctx);
    ss.setLayerLevel('wind', 42);
    expect(ss.getLayerLevels().wind).toBe(1);
    expectGlide(windGain.gain, FULL.wind, safeRampTau(RAMP_TAU));
    ss.setLayerLevel('birds', -1);
    expect(ss.getLayerLevels().birds).toBe(0);
    expectGlide(birdGain.gain, 0, safeRampTau(RAMP_TAU));
    ss.dispose();
  });

  it('ducks on still/swell and restores with a soft cue on complete/cancel (11.2, 11.3)', async () => {
    const { ss, ctx, experience } = await unlocked();
    const { windGain, creekGain, birdGain, reverb } = graphHandles(ctx);
    // The reverb returns only into birds.gain, so the bird duck also ducks the reverb (spec 04b 7.4).
    expect(reverb.outputs).toEqual([birdGain]);
    const factor = creekControl(ON_CREEK).gainFactor;
    const tau = safeRampTau(MB_DUCK_TAU);

    ctx.currentTime = 2;
    const reducedBefore = windGain.gain.log.length + creekGain.gain.log.length + birdGain.gain.log.length;
    experience.emit({ type: 'reduced-motion' });
    experience.emit({ type: 'microbreak-start' });
    expect(windGain.gain.log.length + creekGain.gain.log.length + birdGain.gain.log.length).toBe(reducedBefore);

    experience.emit({ type: 'microbreak-phase', phase: 'still' });
    expectGlide(creekGain.gain, BASE.creek * MB_CREEK_DUCK * factor, tau);
    expectGlide(birdGain.gain, BASE.birds * MB_BIRD_DUCK, tau);
    expectGlide(windGain.gain, Math.min(BASE.wind * MB_WIND_BREATHE, FULL.wind), tau);
    expect(lastCall(creekGain.gain, 'setTargetAtTime')!.args[0]).toBeLessThan(BASE.creek * factor);

    // `swell` keeps the same duck: no extra glide.
    const len = birdGain.gain.log.length;
    experience.emit({ type: 'microbreak-phase', phase: 'swell' });
    expect(birdGain.gain.log.length).toBe(len);

    const oscBefore = ctx.nodes.filter((n) => n instanceof FakeOscillator).length;
    ctx.currentTime = 30;
    experience.emit({ type: 'microbreak-complete' });
    expectGlide(creekGain.gain, BASE.creek * factor, tau);
    expectGlide(birdGain.gain, BASE.birds, tau);
    expectGlide(windGain.gain, BASE.wind, tau);
    // One cue song: a fundamental plus a harmonic oscillator when the sample rate allows it.
    const cue = completionCueSong(7, 0);
    const cueOscs = ctx.nodes.filter((n): n is FakeOscillator => n instanceof FakeOscillator).slice(oscBefore);
    expect(cueOscs).toHaveLength(harmonicAllowed(cue, SAMPLE_RATE) ? 2 : 1);
    expect(cueOscs.every((o) => (o.startCalls[0]?.[0] ?? 0) >= 30)).toBe(true);

    // Cancel after a second duck also restores.
    ctx.currentTime = 40;
    experience.emit({ type: 'microbreak-phase', phase: 'swell' });
    expectGlide(birdGain.gain, BASE.birds * MB_BIRD_DUCK, tau);
    experience.emit({ type: 'microbreak-cancel' });
    expectGlide(birdGain.gain, BASE.birds, tau);
    ss.dispose();
    expect(experience.listenerCount()).toBe(0);
  });

  it('dispose() twice stops the sources and closes the context once (10.8)', async () => {
    const { ss, ctx, visibility } = await unlocked();
    const sources = graphHandles(ctx).persistent.filter((n): n is FakeBufferSource => n instanceof FakeBufferSource);
    expect(sources).toHaveLength(4);
    expect(sources.every((s) => s.startCalls.length === 1)).toBe(true);
    const finalState = ss.getState();

    ss.dispose();
    ss.dispose();
    await flush();
    expect(sources.every((s) => s.stopCalls === 1)).toBe(true);
    expect(ctx.closeCalls).toBe(1);
    expect(ctx.state).toBe('closed');
    expect(vi.getTimerCount()).toBe(0);
    expect(visibility.listenerCount()).toBe(0);
    expect(ss.getState()).toEqual(finalState);

    // Every later call is a safe no-op.
    expect(() => {
      ss.unlock();
      ss.setMuted(true);
      ss.setLayerLevel('wind', 0.1);
      ss.setMasterLevel(0.2);
      ss.update(0.016, ON_CREEK);
    }).not.toThrow();
    expect(FakeAudioContext.instances).toHaveLength(1);
    expect(ss.getState()).toEqual(finalState);
  });
});

// ---------------------------------------------------------------------------
// Master level (spec 07 task 2.4)
// ---------------------------------------------------------------------------

describe('master level (spec 07 7.5 to 7.7)', () => {
  it('clamps with clampLevel, ignores non-finite values, and reports master in the state (7.5)', () => {
    const ss = createSoundscape({ audioContextCtor: Ctor, visibility: null });
    const seen: SoundscapeState[] = [];
    ss.subscribe((s) => seen.push(s));

    ss.setMasterLevel(5); // clamps to 1 = unchanged: no emit
    expect(ss.getMasterLevel()).toBe(1);
    ss.setMasterLevel(-2);
    expect(ss.getMasterLevel()).toBe(0);
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      ss.setMasterLevel(bad);
      expect(ss.getMasterLevel()).toBe(0);
    }
    ss.setMasterLevel(0.4);
    ss.setMasterLevel(0.4); // unchanged: no emit
    expect(ss.getMasterLevel()).toBe(0.4);
    expect(ss.getState().master).toBe(0.4);

    expect(seen.map((s) => s.master)).toEqual([0, 0.4]);
    expect(seen.every((s) => s.status === 'locked')).toBe(true);
    expect(FakeAudioContext.instances).toHaveLength(0);
    ss.dispose();
  });

  it('records the level while locked and applies it at unlock (7.6)', async () => {
    const locked = createSoundscape({ audioContextCtor: Ctor, visibility: makeVisibility(false), getPose: () => ON_CREEK, seed: 7 });
    locked.setMasterLevel(0.5);
    expect(locked.getState()).toMatchObject({ status: 'locked', master: 0.5 });
    locked.unlock();
    await flush();
    const c = FakeAudioContext.instances.at(-1)!;
    const { master, windGain } = graphHandles(c);
    // The graph is built with the master at 0, then glides to the recorded level.
    expect(master.gain.log.find((call) => call.op === 'value')?.args[0]).toBe(0);
    expectGlide(master.gain, 0.5, safeRampTau(RAMP_TAU));
    // The layer gains do not depend on the Master_Level.
    expect(lastCall(windGain.gain, 'setTargetAtTime')?.args[0]).toBeCloseTo(BASE.wind, 12);
    expect(locked.getState()).toMatchObject({ status: 'running', master: 0.5 });
    locked.dispose();
  });

  it('ramps the master gain with RAMP_TAU = 0.25 s while unlocked and emits the new state (7.7)', async () => {
    const { ss, ctx } = await unlocked();
    const { master, windGain, creekGain, birdGain } = graphHandles(ctx);
    const seen: SoundscapeState[] = [];
    ss.subscribe((s) => seen.push(s));
    const layerLogs = () => [windGain, creekGain, birdGain].map((g) => lastCall(g.gain, 'setTargetAtTime')?.args[0]);
    const layersBefore = layerLogs();

    ctx.currentTime = 2;
    ss.setMasterLevel(0.3);
    expect(RAMP_TAU).toBe(0.25);
    expectGlide(master.gain, 0.3, 0.25);
    // 95 % of an exponential glide takes about 3 tau = 0.75 s >= 0.5 s.
    expect(3 * lastCall(master.gain, 'setTargetAtTime')!.args[2]!).toBeGreaterThanOrEqual(0.5);
    expect(lastCall(master.gain, 'setTargetAtTime')!.args[1]).toBe(2);
    expect(layerLogs()).toEqual(layersBefore);

    ctx.currentTime = 3;
    ss.setMasterLevel(7);
    expectGlide(master.gain, 1, 0.25);

    expect(seen.map((s) => [s.status, s.master])).toEqual([['running', 0.3], ['running', 1]]);
    expect(stepJumps(ctx)).toEqual([]);
    ss.dispose();
  });

  it('keeps the master at 0 while muted for any level and restores the level on unmute (7.5, 7.8)', async () => {
    const { ss, ctx } = await unlocked();
    const { master } = graphHandles(ctx);

    ctx.currentTime = 1;
    ss.setMasterLevel(0.6);
    expectGlide(master.gain, 0.6, 0.25);
    ss.setMuted(true);
    expectGlide(master.gain, 0, 0.25);

    ctx.currentTime = 2;
    const mark = master.gain.log.length;
    ss.setMasterLevel(0.2);
    expect(ss.getState()).toMatchObject({ status: 'muted', muted: true, master: 0.2 });
    const targets = master.gain.log.slice(mark).filter((c) => c.op === 'setTargetAtTime').map((c) => c.args[0]);
    expect(targets.every((v) => v === 0)).toBe(true);

    ctx.currentTime = 3;
    ss.setMuted(false);
    expectGlide(master.gain, 0.2, 0.25);
    expect(stepJumps(ctx)).toEqual([]);
    ss.dispose();

    // Muted while locked: the graph built at unlock keeps the master at 0.
    const locked = createSoundscape({ audioContextCtor: Ctor, visibility: makeVisibility(false), getPose: () => ON_CREEK, seed: 7 });
    locked.setMasterLevel(0.8);
    locked.setMuted(true);
    locked.unlock();
    await flush();
    const c = FakeAudioContext.instances.at(-1)!;
    const m = graphHandles(c).master;
    expect(m.gain.log.filter((call) => call.op === 'setTargetAtTime').every((call) => call.args[0] === 0)).toBe(true);
    expect(locked.getState()).toMatchObject({ status: 'muted', master: 0.8 });
    locked.dispose();
  });
});

// ---------------------------------------------------------------------------
// Bird activity, completion cue, and dispose (spec 04b task 3.5)
// ---------------------------------------------------------------------------

/** One scheduled song, identified by its fundamental oscillator (the one feeding the envelope). */
interface ScheduledSong {
  readonly osc: FakeOscillator;
  readonly start: number;
  /** End of the last syllable (the oscillator stops BIRD_STOP_PAD_S later). */
  readonly end: number;
}

/** Every bird oscillator created so far (fundamentals and harmonics). */
function birdOscillators(ctx: FakeAudioContext): FakeOscillator[] {
  return ctx.nodes.filter((n): n is FakeOscillator => n instanceof FakeOscillator);
}

/** Songs scheduled so far, sorted by start time. A fundamental feeds env -> IIR air filter directly. */
function scheduledSongs(ctx: FakeAudioContext): ScheduledSong[] {
  return birdOscillators(ctx)
    .filter((o) => o.outputs[0] instanceof FakeGain && o.outputs[0].outputs.some((x) => x instanceof FakeIIRFilter))
    .map((osc) => ({ osc, start: osc.startCalls[0]![0]!, end: osc.stopArgs[0]![0]! - BIRD_STOP_PAD_S }))
    .sort((a, b) => a.start - b.start);
}

/** Latest scheduled song end (the soundscape's birdBusyUntil), or -Infinity. */
function busyEnd(ctx: FakeAudioContext): number {
  return Math.max(Number.NEGATIVE_INFINITY, ...scheduledSongs(ctx).map((s) => s.end));
}

/** Expects every song to start at least `gap` seconds after the previous one ends. */
function expectSequential(songs: readonly ScheduledSong[], gap: number): void {
  for (let i = 1; i < songs.length; i++) {
    expect(songs[i]!.start).toBeGreaterThanOrEqual(songs[i - 1]!.end + gap - 1e-9);
  }
}

/**
 * Advances the context clock and the 250 ms bird timer together, in 0.25 s steps, until
 * `until` or until `stop()` returns true after a tick. Returns whether `stop` fired.
 */
function runUntil(ctx: FakeAudioContext, until: number, stop?: () => boolean): boolean {
  while (ctx.currentTime < until - 1e-9) {
    ctx.currentTime = Math.min(until, ctx.currentTime + 0.25);
    vi.advanceTimersByTime(250);
    if (stop?.()) return true;
  }
  return false;
}

/** Unlocks a soundscape (seed 7) after recording `activity` while locked. */
async function unlockedWith(activity?: BirdActivity) {
  const experience = makeExperience();
  const ss = createSoundscape({ audioContextCtor: Ctor, visibility: makeVisibility(false), experience, getPose: () => ON_CREEK, seed: 7 });
  if (activity !== undefined) ss.setBirdActivity(activity);
  ss.unlock();
  await flush();
  const ctx = FakeAudioContext.instances.at(-1)!;
  expect(ctx.state).toBe('running');
  return { ss, ctx, experience };
}

describe('bird activity (spec 04b 4.3 to 4.7)', () => {
  it('defaults to day, records valid values while locked, and ignores invalid values and calls after dispose (4.3, 4.6, 4.7)', () => {
    const ss = createSoundscape({ audioContextCtor: Ctor, visibility: null });
    expect(ss.getBirdActivity()).toBe('day');
    ss.setBirdActivity('night');
    expect(ss.getBirdActivity()).toBe('night');
    for (const bad of ['noon', '', 'DAWN', null, undefined, 3, {}]) {
      ss.setBirdActivity(bad as unknown as BirdActivity);
      expect(ss.getBirdActivity()).toBe('night');
    }
    ss.setBirdActivity('dusk');
    expect(ss.getBirdActivity()).toBe('dusk');
    expect(FakeAudioContext.instances).toHaveLength(0);
    ss.dispose();
    ss.setBirdActivity('dawn');
    expect(ss.getBirdActivity()).toBe('dusk');
  });

  it('plans with the default day profile at unlock: the first song starts inside the day interval (4.3)', async () => {
    const { ss, ctx } = await unlockedWith();
    runUntil(ctx, 20);
    const first = scheduledSongs(ctx)[0];
    expect(first).toBeDefined();
    expect(first!.start).toBeGreaterThanOrEqual(ACTIVITY_PROFILES.day.ioiMinS - 1e-9);
    expect(first!.start).toBeLessThanOrEqual(ACTIVITY_PROFILES.day.ioiMaxS + 1e-9);
    ss.dispose();
  });

  it('uses an activity recorded while locked when the scheduler starts: night is far sparser than dawn (4.5)', async () => {
    const WINDOW_S = 600;
    const night = await unlockedWith('night');
    expect(night.ss.getBirdActivity()).toBe('night');
    runUntil(night.ctx, WINDOW_S);
    const nightSongs = scheduledSongs(night.ctx);
    night.ss.dispose();

    const dawn = await unlockedWith('dawn');
    runUntil(dawn.ctx, WINDOW_S);
    const dawnSongs = scheduledSongs(dawn.ctx);
    dawn.ss.dispose();

    // Night: no song before its 45 s minimum interval; at most one song per 45 s (no responses).
    expect(nightSongs.length).toBeGreaterThan(0);
    expect(nightSongs[0]!.start).toBeGreaterThanOrEqual(ACTIVITY_PROFILES.night.ioiMinS - 1e-9);
    expect(nightSongs.length).toBeLessThanOrEqual(Math.ceil(WINDOW_S / ACTIVITY_PROFILES.night.ioiMinS));
    // Dawn: at least one event per 7 s on average (minus margin), each event 1 or 2 songs.
    expect(dawnSongs.length).toBeGreaterThanOrEqual(60);
    expect(nightSongs.length * 4).toBeLessThan(dawnSongs.length);
    expectSequential(nightSongs, BIRD_EVENT_GAP_S);
    expectSequential(dawnSongs, BIRD_EVENT_GAP_S);
  });

  it('re-plans a change while running after the scheduled song ends + 0.3 s and keeps scheduled songs (4.4, 4.7)', async () => {
    const { ss, ctx } = await unlockedWith('day');
    // Run until a song has been handed to the engine and is still ahead of the clock.
    const found = runUntil(ctx, 300, () => scheduledSongs(ctx).length >= 2 && busyEnd(ctx) > ctx.currentTime);
    expect(found).toBe(true);
    const before = scheduledSongs(ctx);
    const beforeOscs = birdOscillators(ctx);
    const curveCounts = beforeOscs.map((o) => o.frequency.curves.length);
    const busy = busyEnd(ctx);
    const mark = ctx.nextSeq();

    ss.setBirdActivity('dawn');
    expect(ss.getBirdActivity()).toBe('dawn');
    // Already scheduled songs are untouched: no extra stop, no disconnect, curves intact.
    beforeOscs.forEach((o, i) => {
      expect(o.stopCalls).toBe(1);
      expect(o.disconnectCount).toBe(0);
      expect(o.frequency.curves).toHaveLength(curveCounts[i]!);
    });

    const changedAt = ctx.currentTime;
    runUntil(ctx, changedAt + 120);
    const after = scheduledSongs(ctx).filter((s) => s.osc.createdSeq > mark);
    // Dawn plans from max(now, busy + 0.3), and its first onset is at least ioiMin later.
    expect(after.length).toBeGreaterThanOrEqual(10);
    expect(after[0]!.start).toBeGreaterThanOrEqual(
      Math.max(changedAt, busy + BIRD_EVENT_GAP_S) + ACTIVITY_PROFILES.dawn.ioiMinS - 1e-9,
    );
    // Old and new songs together never overlap.
    expectSequential([...before, ...after], BIRD_EVENT_GAP_S);
    ss.dispose();
  });

  it('ignores unchanged and invalid values while running: the schedule is identical (4.6)', async () => {
    const starts = async (poke: (ss: ReturnType<typeof createSoundscape>) => void): Promise<number[]> => {
      const { ss, ctx } = await unlockedWith();
      runUntil(ctx, 30);
      poke(ss);
      expect(ss.getBirdActivity()).toBe('day');
      runUntil(ctx, 200);
      const out = scheduledSongs(ctx).map((s) => s.start);
      ss.dispose();
      return out;
    };
    const plain = await starts(() => undefined);
    const poked = await starts((ss) => {
      ss.setBirdActivity('day');
      ss.setBirdActivity('noon' as unknown as BirdActivity);
      ss.setBirdActivity(undefined as unknown as BirdActivity);
    });
    expect(plain.length).toBeGreaterThan(5);
    expect(poked).toEqual(plain);
  });
});

describe('completion cue and dispose (spec 04b 6.4, 7.5, 7.7)', () => {
  it('schedules the cue after the scheduled song ends + CUE_GAP_S, and later songs never overlap it (6.4, 7.5)', async () => {
    const { ss, ctx, experience } = await unlockedWith('dawn');
    // Find a moment when the scheduled song ends late enough that the gap rule, not the delay, decides.
    const found = runUntil(ctx, 600, () => busyEnd(ctx) + CUE_GAP_S > ctx.currentTime + CUE_DELAY_S + 0.05);
    expect(found).toBe(true);
    const busy = busyEnd(ctx);
    const now = ctx.currentTime;
    const mark = ctx.nextSeq();

    experience.emit({ type: 'microbreak-complete' });
    const cue = scheduledSongs(ctx).filter((s) => s.osc.createdSeq > mark);
    expect(cue).toHaveLength(1);
    expect(cue[0]!.start).toBeCloseTo(Math.max(now + CUE_DELAY_S, busy + CUE_GAP_S), 9);
    expect(cue[0]!.start).toBeGreaterThanOrEqual(busy + CUE_GAP_S - 1e-9);
    expect(cue[0]!.end - cue[0]!.start).toBeCloseTo(completionCueSong(7, 0).durationSec, 9);

    // Planned events that would overlap the cue are dropped; nothing ever overlaps.
    runUntil(ctx, now + 120);
    const all = scheduledSongs(ctx);
    expect(all.filter((s) => s.osc.createdSeq > mark).length).toBeGreaterThan(1);
    expectSequential(all, 0);
    ss.dispose();
  });

  it('dispose() stops every live bird oscillator once and disconnects the convolver and bird gain (7.7)', async () => {
    const { ss, ctx } = await unlockedWith('dawn');
    runUntil(ctx, 60);
    const songs = scheduledSongs(ctx);
    expect(songs.length).toBeGreaterThan(3);
    const { reverb, birdGain } = graphHandles(ctx);

    // The first song has already ended: its oscillators leave the voice set and are not stopped again.
    const endedEnv = songs[0]!.osc.outputs[0] as FakeGain;
    const ended = new Set(birdOscillators(ctx).filter((o) => o.outputs[0] === endedEnv || (o.outputs[0] as FakeNode).outputs[0] === endedEnv));
    expect(ended.size).toBeGreaterThanOrEqual(1);
    songs[0]!.osc.onended!();

    const oscs = birdOscillators(ctx);
    // Every per-song node (oscillators, envelope gain, harmonic gain, IIR air filter, panner,
    // dry and send gains) is created after the shared graph started.
    const songNodes = ctx.nodes.filter((n) => n.createdSeq >= ctx.firstStartSeq && n.kind !== 'destination');
    const liveNodes = songNodes.filter((n) => n.disconnectCount === 0);
    const endedNodes = songNodes.filter((n) => n.disconnectCount > 0);
    expect(endedNodes.length).toBeGreaterThanOrEqual(5);
    expect(liveNodes.some((n) => n instanceof FakeIIRFilter)).toBe(true);
    expect(liveNodes.some((n) => n instanceof FakePanner)).toBe(true);
    expect(liveNodes.filter((n) => n instanceof FakeGain).length).toBeGreaterThanOrEqual(3);
    ss.dispose();
    ss.dispose();
    // Every node of a still-playing song is disconnected; non-oscillator nodes exactly once (the
    // second dispose is a no-op), and nodes of an ended song are not disconnected again.
    for (const n of liveNodes) {
      if (n instanceof FakeOscillator) expect(n.disconnectCount).toBeGreaterThanOrEqual(1);
      else expect(n.disconnectCount).toBe(1);
    }
    for (const n of endedNodes) expect(n.disconnectCount).toBe(1);
    const disposeStops = (o: FakeOscillator) => o.stopArgs.filter((a) => a.length === 0).length;
    for (const o of oscs) {
      if (ended.has(o)) {
        expect(disposeStops(o)).toBe(0);
      } else {
        expect(disposeStops(o)).toBe(1);
        expect(o.onended).toBeNull();
      }
      expect(o.disconnectCount).toBeGreaterThanOrEqual(1);
    }
    expect(reverb.disconnectCount).toBeGreaterThanOrEqual(1);
    expect(birdGain.disconnectCount).toBeGreaterThanOrEqual(1);

    // The scheduler is gone: no new songs, and the activity no longer changes.
    const count = ctx.nodes.length;
    runUntil(ctx, 120);
    expect(ctx.nodes).toHaveLength(count);
    ss.setBirdActivity('night');
    expect(ss.getBirdActivity()).toBe('dawn');
  });
});

describe('Web Audio unavailable (10.7)', () => {
  it('warns once and stays locked when the constructor is missing', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const ss = createSoundscape({ audioContextCtor: null, visibility: null });
    ss.unlock();
    ss.unlock();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(ss.getState().status).toBe('locked');
    expect(ss.getState().sampleRate).toBe(0);
    expect(() => {
      ss.update(0.016, ON_CREEK);
      ss.setMuted(true);
      ss.setMuted(false);
      ss.setLayerLevel('creek', 0.5);
    }).not.toThrow();
    expect(ss.getState().status).toBe('locked');
    ss.dispose();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('warns once and stays locked when the constructor throws', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    let calls = 0;
    const Throwing = function () {
      calls++;
      throw new Error('NotSupportedError');
    } as unknown as AudioContextCtor;
    const ss = createSoundscape({ audioContextCtor: Throwing, visibility: null });
    ss.unlock();
    ss.unlock();
    expect(calls).toBeGreaterThan(0);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(ss.getState().status).toBe('locked');
    expect(() => ss.update(0.016, ON_CREEK)).not.toThrow();
    ss.dispose();
  });
});

// ---------------------------------------------------------------------------
// Environment audio: rain, crickets, wind factor (spec 06 task 15.2)
// Requirements 11.5, 11.6, 11.7, 11.8, 12.7.
// ---------------------------------------------------------------------------

/** Rain and cricket gains: the master inputs that are neither wind, creek, nor bird gains (rain first). */
function envGains(ctx: FakeAudioContext): { rainGain: FakeGain; cricketGain: FakeGain } {
  const { master, windGain, creekGain, birdGain } = graphHandles(ctx);
  const others = master.inputs.filter(
    (n): n is FakeGain => n instanceof FakeGain && n !== windGain && n !== creekGain && n !== birdGain,
  );
  expect(others).toHaveLength(2);
  return { rainGain: others[0]!, cricketGain: others[1]! };
}

/** The rain and cricket loop sources (attached after start), told apart by loop length. */
function envSources(ctx: FakeAudioContext): { rain: FakeBufferSource; crickets: FakeBufferSource } {
  const late = ctx.nodes.filter(
    (n): n is FakeBufferSource => n instanceof FakeBufferSource && n.createdSeq > ctx.firstStartSeq,
  );
  expect(late).toHaveLength(2);
  const cricketLen = Math.round(CRICKET_LOOP_S * ctx.sampleRate);
  const crickets = late.find((s) => s.buffer?.length === cricketLen);
  const rain = late.find((s) => s !== crickets);
  expect(crickets).toBeDefined();
  expect(rain).toBeDefined();
  return { rain: rain!, crickets: crickets! };
}

/** The value a param is heading to: the argument of its last value-setting call. */
function currentTarget(p: FakeParam): number {
  const last = [...p.log].reverse().find((c) => c.op === 'setTargetAtTime' || c.op === 'value' || c.op === 'setValueAtTime');
  return last ? last.args[0]! : p.value;
}

/** Worst-case amplitude of the gains every layer is currently heading to (creek factor included). */
function appliedWorstCase(ctx: FakeAudioContext): number {
  const { master, windGain, creekGain, birdGain } = graphHandles(ctx);
  const { rainGain, cricketGain } = envGains(ctx);
  const mix: SafeMix = {
    master: currentTarget(master.gain),
    wind: currentTarget(windGain.gain),
    creek: currentTarget(creekGain.gain),
    birds: currentTarget(birdGain.gain),
    rain: currentTarget(rainGain.gain),
    crickets: currentTarget(cricketGain.gain),
  };
  return worstCaseAmplitude(mix);
}

const ENV_TAU = safeRampTau(ENV_AUDIO_TAU);
const STORM: EnvAudio = { windFactor: 1.6, rain: 1, night: 1 };

describe('environment layers in buildAudioGraph (12.7)', () => {
  it('plays rain and crickets through their own gains into master, starts them with the beds, and stops/disconnects them on dispose', () => {
    const ctx = new FakeAudioContext();
    const buffers = createLoopBuffers(asCtx(ctx), 3); // default: also generates rain and crickets
    expect(buffers.rain?.numberOfChannels).toBe(2);
    expect(buffers.crickets?.numberOfChannels).toBe(2);
    const graph = buildAudioGraph(asCtx(ctx), buffers);
    const { master } = graphHandles(ctx);
    for (const layer of [graph.rain, graph.crickets]) {
      const gain = layer.gain as unknown as FakeGain;
      const src = layer.source as unknown as FakeBufferSource;
      expect(src).not.toBeNull();
      expect(src.loop).toBe(true);
      expect(src.outputs).toEqual([gain]);
      expect(gain.outputs).toEqual([master]);
      // Default mix: environment layers silent.
      expect(gain.gain.value).toBe(0);
      expect(src.startCalls).toHaveLength(0);
    }
    expect((graph.rain.source as unknown as FakeBufferSource).buffer).toBe(buffers.rain as unknown as FakeBuffer);
    expect((graph.crickets.source as unknown as FakeBufferSource).buffer).toBe(buffers.crickets as unknown as FakeBuffer);

    ctx.currentTime = 0.5;
    graph.start();
    const sources = ctx.nodes.filter((n): n is FakeBufferSource => n instanceof FakeBufferSource);
    expect(sources).toHaveLength(6);
    expect(sources.every((s) => s.startCalls.length === 1)).toBe(true);
    expect((graph.rain.source as unknown as FakeBufferSource).startCalls[0]![0]).toBe(0.5);

    graph.dispose();
    for (const layer of [graph.rain, graph.crickets]) {
      const src = layer.source as unknown as FakeBufferSource;
      expect(src.stopCalls).toBe(1);
      expect(src.disconnectCount).toBeGreaterThanOrEqual(1);
      expect((layer.gain as unknown as FakeGain).disconnectCount).toBeGreaterThanOrEqual(1);
    }
  });

  it('attaches the loops once after start, starting them at currentTime; gains exist before (12.7)', () => {
    const ctx = new FakeAudioContext();
    const buffers = createLoopBuffers(asCtx(ctx), 3, { environment: false });
    expect(buffers.rain).toBeUndefined();
    expect(buffers.crickets).toBeUndefined();
    const graph = buildAudioGraph(asCtx(ctx), buffers);
    expect(graph.rain.gain).toBeDefined();
    expect(graph.crickets.gain).toBeDefined();
    expect(graph.rain.source).toBeNull();
    expect(graph.crickets.source).toBeNull();
    graph.start();

    ctx.currentTime = 2.25;
    const env = createEnvironmentBuffers(asCtx(ctx), 3);
    expect(graph.attachEnvironmentBuffers(env)).toBe(true);
    expect(graph.attachEnvironmentBuffers(env)).toBe(false);
    for (const layer of [graph.rain, graph.crickets]) {
      const src = layer.source as unknown as FakeBufferSource;
      expect(src.startCalls).toEqual([[2.25]]);
      expect(src.outputs).toEqual([layer.gain as unknown as FakeGain]);
    }
    graph.dispose();
    expect(graph.attachEnvironmentBuffers(env)).toBe(false);
  });
});

describe('soundscape environment audio (11.5 to 11.8, 12.7)', () => {
  it('maps the wind factor back to strength: factor 1 gives 0.5 (485 Hz), the ends give 0 and 1', () => {
    expect(windStrengthOfFactor(1)).toBe(0.5);
    expect(windCutoffBase(windStrengthOfFactor(1))).toBeCloseTo(485, 9);
    expect(windStrengthOfFactor(0.4)).toBe(0);
    expect(windStrengthOfFactor(1.6)).toBeCloseTo(1, 12);
    expect(windStrengthOfFactor(Number.NaN)).toBe(0.5);
  });

  it('attaches rain and crickets one task after unlock and stops/disconnects them on dispose (12.7)', async () => {
    const { ss, ctx } = await unlocked();
    const { rainGain, cricketGain } = envGains(ctx);
    // Not yet attached: only the four bed and LFO sources exist.
    expect(ctx.nodes.filter((n) => n instanceof FakeBufferSource)).toHaveLength(4);
    expect(rainGain.inputs).toHaveLength(0);

    ctx.currentTime = 0.3;
    vi.advanceTimersByTime(0);
    const { rain, crickets } = envSources(ctx);
    expect(rain.outputs).toEqual([rainGain]);
    expect(crickets.outputs).toEqual([cricketGain]);
    for (const s of [rain, crickets]) {
      expect(s.loop).toBe(true);
      expect(s.buffer?.numberOfChannels).toBe(2);
      expect(s.startCalls).toEqual([[0.3]]);
    }

    ss.dispose();
    await flush();
    for (const s of [rain, crickets]) {
      expect(s.stopCalls).toBe(1);
      expect(s.disconnectCount).toBeGreaterThanOrEqual(1);
    }
    expect(rainGain.disconnectCount).toBeGreaterThanOrEqual(1);
    expect(cricketGain.disconnectCount).toBeGreaterThanOrEqual(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps rain and crickets at 0 and the beds at the spec 04 values with the default env', async () => {
    const { ss, ctx } = await unlocked();
    vi.advanceTimersByTime(0);
    const { windGain, creekGain, birdGain } = graphHandles(ctx);
    const { rainGain, cricketGain } = envGains(ctx);
    const factor = creekControl(ON_CREEK).gainFactor;
    expect(ss.getEnvironmentAudio()).toEqual(DEFAULT_ENV_AUDIO);
    expect(currentTarget(windGain.gain)).toBe(BASE.wind);
    expect(currentTarget(creekGain.gain)).toBe(BASE.creek * factor);
    expect(currentTarget(birdGain.gain)).toBe(BASE.birds);
    for (const g of [rainGain, cricketGain]) {
      expect(g.gain.value).toBe(0);
      expect(g.gain.log.filter((c) => c.args.length > 0 && c.op !== 'cancelAndHoldAtTime').every((c) => c.args[0] === 0)).toBe(true);
    }
    ss.dispose();
  });

  it('glides every layer with tau >= 1.0 s to the env-aware safe mix and moves both wind filter bases (11.5, 11.6)', async () => {
    const { ss, ctx } = await unlocked();
    vi.advanceTimersByTime(0);
    const { master, windGain, creekGain, birdGain } = graphHandles(ctx);
    const { rainGain, cricketGain } = envGains(ctx);
    const lowpass = windGain.inputs[0] as FakeBiquad;
    const bandpass = lowpass.inputs[0] as FakeBiquad;
    expect(lowpass.type).toBe('lowpass');
    expect(bandpass.type).toBe('bandpass');
    expect(currentTarget(lowpass.frequency)).toBeCloseTo(485, 9);
    const factor = creekControl(ON_CREEK).gainFactor;

    ctx.currentTime = 5;
    ss.setEnvironmentAudio(STORM);
    expect(ss.getEnvironmentAudio()).toEqual(STORM);
    const mix = computeSafeMix(DEFAULT_LEVELS, false, STORM);
    expect(mix.rain).toBeGreaterThan(0);
    expect(mix.crickets).toBeGreaterThan(0);
    expect(ENV_TAU).toBeGreaterThanOrEqual(1.0);
    expectGlide(windGain.gain, mix.wind, ENV_TAU);
    expectGlide(creekGain.gain, mix.creek * factor, ENV_TAU);
    expectGlide(birdGain.gain, mix.birds, ENV_TAU);
    expectGlide(rainGain.gain, mix.rain, ENV_TAU);
    expectGlide(cricketGain.gain, mix.crickets, ENV_TAU);
    expect(currentTarget(master.gain)).toBe(mix.master);
    const base = clampFrequency(windCutoffBase(windStrengthOfFactor(1.6)), SAMPLE_RATE);
    expect(base).toBeCloseTo(582, 9);
    expectGlide(bandpass.frequency, base, ENV_TAU);
    expectGlide(lowpass.frequency, base, ENV_TAU);

    // An unchanged push is ignored.
    const logLen = () => [windGain, rainGain, cricketGain].reduce((n, g) => n + g.gain.log.length, 0) + lowpass.frequency.log.length;
    const before = logLen();
    ss.setEnvironmentAudio({ ...STORM });
    expect(logLen()).toBe(before);

    // Creek updates within 3 s of the env change keep ENV_AUDIO_TAU; later ones go back to RAMP_TAU.
    ctx.currentTime = 6;
    ss.update(0.016, ON_CREEK);
    expectGlide(creekGain.gain, mix.creek * factor, ENV_TAU);
    ctx.currentTime = 9;
    ss.update(0.016, ON_CREEK);
    expectGlide(creekGain.gain, mix.creek * factor, safeRampTau(RAMP_TAU));

    // A lower wind factor moves both bases down.
    ctx.currentTime = 12;
    const calm: EnvAudio = { windFactor: 0.4, rain: 0, night: 0 };
    ss.setEnvironmentAudio(calm);
    const low = clampFrequency(windCutoffBase(windStrengthOfFactor(0.4)), SAMPLE_RATE);
    expectGlide(bandpass.frequency, low, ENV_TAU);
    expectGlide(lowpass.frequency, low, ENV_TAU);
    expectGlide(rainGain.gain, 0, ENV_TAU);
    expectGlide(cricketGain.gain, 0, ENV_TAU);
    expect(stepJumps(ctx)).toEqual([]);
    ss.dispose();
  });

  it('records an env pushed while locked and applies it at unlock (11.7)', async () => {
    const experience = makeExperience();
    const ss = createSoundscape({ audioContextCtor: Ctor, visibility: makeVisibility(false), experience, getPose: () => ON_CREEK, seed: 7 });
    const env: EnvAudio = { windFactor: 0.4, rain: 0.7, night: 0.5 };
    ss.setEnvironmentAudio(env);
    ss.setBirdActivity('night');
    expect(FakeAudioContext.instances).toHaveLength(0);
    expect(ss.getEnvironmentAudio()).toEqual(env);
    ss.unlock();
    await flush();
    const ctx = FakeAudioContext.instances[0]!;
    vi.advanceTimersByTime(0);
    const { windGain, creekGain, birdGain } = graphHandles(ctx);
    const { rainGain, cricketGain } = envGains(ctx);
    const mix = computeSafeMix(DEFAULT_LEVELS, false, env);
    const factor = creekControl(ON_CREEK).gainFactor;
    // Gains are built at the recorded env (set before start, so not a step).
    expect(rainGain.gain.log[0]).toMatchObject({ op: 'value', args: [mix.rain] });
    expect(rainGain.gain.log[0]!.seq).toBeLessThan(ctx.firstStartSeq);
    expect(cricketGain.gain.log[0]).toMatchObject({ op: 'value', args: [mix.crickets] });
    expect(currentTarget(windGain.gain)).toBe(mix.wind);
    expect(currentTarget(creekGain.gain)).toBe(mix.creek * factor);
    expect(currentTarget(birdGain.gain)).toBe(mix.birds);
    expect(currentTarget(rainGain.gain)).toBe(mix.rain);
    expect(currentTarget(cricketGain.gain)).toBe(mix.crickets);
    // Both wind filter bases start at the recorded strength, set before the sources start.
    const lowpass = windGain.inputs[0] as FakeBiquad;
    const bandpass = lowpass.inputs[0] as FakeBiquad;
    const base = clampFrequency(windCutoffBase(0), SAMPLE_RATE);
    for (const f of [bandpass, lowpass]) {
      const last = lastCall(f.frequency, 'value')!;
      expect(last.args[0]).toBeCloseTo(base, 9);
      expect(last.seq).toBeLessThan(ctx.firstStartSeq);
      expect(f.frequency.log.some((c) => c.op === 'setTargetAtTime')).toBe(false);
    }
    expect(ss.getBirdActivity()).toBe('night');
    expect(stepJumps(ctx)).toEqual([]);
    ss.dispose();
  });

  it('ducks rain to 0.4x and crickets to 0.2x during still/swell and restores (11.8)', async () => {
    const { ss, ctx, experience } = await unlocked();
    vi.advanceTimersByTime(0);
    const { rainGain, cricketGain } = envGains(ctx);
    expect(MB_DUCK.rain).toBe(0.4);
    expect(MB_DUCK.crickets).toBe(0.2);
    ctx.currentTime = 1;
    ss.setEnvironmentAudio(STORM);
    const mix = computeSafeMix(DEFAULT_LEVELS, false, STORM);
    const tau = safeRampTau(Math.max(MB_DUCK_TAU, ENV_AUDIO_TAU));

    ctx.currentTime = 10;
    experience.emit({ type: 'microbreak-phase', phase: 'still' });
    expectGlide(rainGain.gain, mix.rain * 0.4, tau);
    expectGlide(cricketGain.gain, mix.crickets * 0.2, tau);
    // An env push during the duck glide keeps the long tau and the duck.
    ctx.currentTime = 11;
    const env2: EnvAudio = { ...STORM, rain: 0.5 };
    ss.setEnvironmentAudio(env2);
    const mix2 = computeSafeMix(DEFAULT_LEVELS, false, env2);
    expectGlide(rainGain.gain, mix2.rain * 0.4, tau);
    expectGlide(cricketGain.gain, mix2.crickets * 0.2, tau);

    ctx.currentTime = 30;
    experience.emit({ type: 'microbreak-complete' });
    expectGlide(rainGain.gain, mix2.rain, tau);
    expectGlide(cricketGain.gain, mix2.crickets, tau);
    ss.dispose();
  });

  it('keeps the worst case of the applied targets <= 0.85 through levels, envs and ducks', async () => {
    const { ss, ctx, experience } = await unlocked();
    vi.advanceTimersByTime(0);
    let worst = appliedWorstCase(ctx);
    const check = () => {
      const w = appliedWorstCase(ctx);
      expect(w).toBeLessThanOrEqual(MASTER_CEILING);
      worst = Math.max(worst, w);
    };
    check();
    ss.setLayerLevel('wind', 1);
    ss.setLayerLevel('creek', 1);
    ss.setLayerLevel('birds', 1);
    check();
    const envs: EnvAudio[] = [];
    for (const windFactor of [0.4, 1, 1.6]) {
      for (const rain of [0, 0.3, 1]) {
        for (const night of [0, 0.6, 1]) envs.push({ windFactor, rain, night });
      }
    }
    let t = 1;
    for (const env of envs) {
      ctx.currentTime = t++;
      ss.setEnvironmentAudio(env);
      check();
      experience.emit({ type: 'microbreak-phase', phase: 'still' });
      check();
      ctx.currentTime = t++;
      ss.update(0.016, ON_CREEK);
      check();
      experience.emit({ type: 'microbreak-complete' });
      check();
    }
    // Out-of-range input is sanitized, not trusted.
    ss.setEnvironmentAudio({ windFactor: 99, rain: 5, night: Number.NaN });
    expect(ss.getEnvironmentAudio()).toEqual({ windFactor: 1.6, rain: 1, night: 0 });
    check();
    expect(worst).toBeGreaterThan(0.8); // full levels reach close to the ceiling
    ss.dispose();
  });
});
