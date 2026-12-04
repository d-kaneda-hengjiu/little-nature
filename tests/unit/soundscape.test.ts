/**
 * Unit tests for `src/audio/soundscape.ts` (spec 04, task 3.4) over a minimal fake
 * BaseAudioContext. The fake records every created node, every connection, and every
 * AudioParam call (with the param value right before the call and a global sequence number),
 * so the tests can tell persistent control params from short-lived bird voices and calls made
 * before the sources start from calls made during operation.
 *
 * Requirements: 3.5, 6.1, 7.1, 7.3, 7.4, 9.1, 9.2, 9.3, 9.4, 10.1, 10.5, 10.7, 10.8, 11.2,
 * 11.3, 11.5, 13.1.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  COMPRESSOR_SETTINGS,
  MB_BIRD_DUCK,
  MB_CREEK_DUCK,
  MB_WIND_BREATHE,
  buildAudioGraph,
  completionCuePhrase,
  createLoopBuffers,
  createSoundscape,
  rampParam,
  type AudioContextCtor,
  type SoundscapeState,
  type VisibilitySource,
} from '../../src/audio/soundscape';
import {
  DEFAULT_LEVELS,
  DELAY_FEEDBACK_MAX,
  MB_DUCK_TAU,
  RAMP_TAU,
  computeSafeMix,
  creekControl,
  safeRampTau,
  type CameraPose,
} from '../../src/math/audioMath';
import { cxOf } from '../../src/math/terrainHeight';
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
  | 'cancelAndHoldAtTime';

interface ParamCall {
  readonly op: ParamOp;
  readonly args: readonly number[];
  /** Param value right before the call. */
  readonly before: number;
  readonly seq: number;
}

class FakeParam {
  readonly log: ParamCall[] = [];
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
  get value(): number {
    return this.v;
  }
  set value(x: number) {
    this.rec('value', [x]);
    this.v = x;
  }
  setValueAtTime(x: number, t: number): this {
    this.rec('setValueAtTime', [x, t]);
    this.v = x;
    return this;
  }
  setTargetAtTime(x: number, t: number, tau: number): this {
    this.rec('setTargetAtTime', [x, t, tau]);
    return this;
  }
  linearRampToValueAtTime(x: number, t: number): this {
    this.rec('linearRampToValueAtTime', [x, t]);
    return this;
  }
  exponentialRampToValueAtTime(x: number, t: number): this {
    this.rec('exponentialRampToValueAtTime', [x, t]);
    return this;
  }
  cancelScheduledValues(t: number): this {
    this.rec('cancelScheduledValues', [t]);
    return this;
  }
  cancelAndHoldAtTime(t: number): this {
    this.rec('cancelAndHoldAtTime', [t]);
    return this;
  }
}

type NodeKind =
  | 'destination'
  | 'gain'
  | 'biquad'
  | 'bufferSource'
  | 'panner'
  | 'delay'
  | 'oscillator'
  | 'compressor';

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
  stopCalls = 0;
  onended: (() => void) | null = null;
  start(...args: number[]): void {
    if (this.startCalls.length > 0) throw new Error('InvalidStateError: start() called twice');
    this.startCalls.push(args);
    this.ctx.noteStart();
  }
  stop(): void {
    this.stopCalls++;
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

class FakeDelay extends FakeNode {
  readonly delayTime = new FakeParam(this.ctx, 0);
  constructor(
    ctx: FakeAudioContext,
    readonly maxDelayTime: number,
  ) {
    super(ctx, 'delay');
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

  readonly sampleRate = SAMPLE_RATE;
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
  createDelay(max = 1): FakeDelay {
    return new FakeDelay(this, max);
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
  const birdGain = gains.find((g) => g.outputs.some((o) => o instanceof FakeDelay));
  const feedback = gains.find(
    (g) => g.inputs.some((i) => i instanceof FakeDelay) && g.outputs.some((o) => o instanceof FakeDelay),
  );
  const compressor = persistent.find((n): n is FakeCompressor => n instanceof FakeCompressor);
  if (!master || !windGain || !creekGain || !creekPanner || !birdGain || !feedback || !compressor) {
    throw new Error('graph topology not found');
  }
  return { persistent, master, windGain, creekGain, creekPanner, birdGain, feedback, compressor };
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
    expect(ctx.forbidden).toEqual([]);
    const kinds = new Set(ctx.nodes.map((n) => n.kind));
    for (const k of kinds) {
      expect(['destination', 'gain', 'biquad', 'bufferSource', 'panner', 'delay', 'oscillator', 'compressor']).toContain(k);
    }
  });

  it('builds the wind loop mono and the creek loop stereo at ctx.sampleRate', () => {
    const ctx = new FakeAudioContext();
    const buffers = createLoopBuffers(asCtx(ctx), 3);
    expect(buffers.wind.numberOfChannels).toBe(1);
    expect(buffers.creek.numberOfChannels).toBe(2);
    expect(buffers.wind.sampleRate).toBe(SAMPLE_RATE);
    expect(buffers.creek.sampleRate).toBe(SAMPLE_RATE);
  });

  it('keeps the feedback gain <= 0.45 even for an out-of-range request (6.1)', () => {
    for (const fb of [undefined, 0.2, 0.45, 0.9, 5, Number.NaN]) {
      const ctx = new FakeAudioContext();
      const graph = buildAudioGraph(asCtx(ctx), createLoopBuffers(asCtx(ctx), 3), { delayFeedback: fb });
      graph.start();
      const { feedback } = graphHandles(ctx);
      expect(feedback.gain.value).toBeLessThanOrEqual(DELAY_FEEDBACK_MAX);
      expect(feedback.gain.value).toBeLessThan(1);
      expect(graph.feedbackGain).toBe(feedback.gain.value);
    }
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
    ss.dispose();
  });

  it('exposes the Soundscape_API (9.1)', () => {
    const ss = createSoundscape({ audioContextCtor: Ctor, visibility: null });
    for (const k of ['getState', 'subscribe', 'unlock', 'setMuted', 'setLayerLevel', 'getLayerLevels', 'update', 'dispose']) {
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

    // Bird voices were scheduled (their envelopes legitimately start with setValueAtTime(0)).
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
    const { windGain, creekGain, birdGain } = graphHandles(ctx);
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
    const cue = completionCuePhrase(7, 0);
    expect(cue).not.toBeNull();
    const cueOscs = ctx.nodes.filter((n): n is FakeOscillator => n instanceof FakeOscillator).slice(oscBefore);
    expect(cueOscs).toHaveLength(cue!.notes.length);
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
      ss.update(0.016, ON_CREEK);
    }).not.toThrow();
    expect(FakeAudioContext.instances).toHaveLength(1);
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
