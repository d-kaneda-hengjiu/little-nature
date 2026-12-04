// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Euler, PerspectiveCamera, type WebGLRenderer } from 'three';
import { createAmbientRig } from '../../src/camera/ambientRig';
import { WINDOW_VIEW } from '../../src/math/cameraMath';
import { MANUAL_IDLE_S, manualEyeY } from '../../src/math/manualCamera';
import { MB_SWELL_PEAK, swellExposure } from '../../src/math/microBreak';
import { FADE_DARK_EXPOSURE, VIEW_RATE_MAX } from '../../src/math/rigMath';
import type { AmbientRig, CameraMode, ExperienceEvent } from '../../src/scene/types';

const DT = 0.05;
const EXPOSURE_BASELINE = 0.72;

// ---------- fakes ----------

interface FakeMediaQuery {
  matches: boolean;
  media: string;
  addEventListener: ReturnType<typeof vi.fn>;
  removeEventListener: ReturnType<typeof vi.fn>;
  addListener: ReturnType<typeof vi.fn>;
  removeListener: ReturnType<typeof vi.fn>;
}

let mq: FakeMediaQuery;

function stubMatchMedia(reduced: boolean): void {
  mq = {
    matches: reduced,
    media: '(prefers-reduced-motion: reduce)',
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
  };
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: vi.fn(() => mq),
  });
}

function fakeRenderer(): WebGLRenderer {
  const canvas = document.createElement('canvas');
  canvas.getBoundingClientRect = () =>
    ({ left: 0, top: 0, width: 800, height: 600, right: 800, bottom: 600, x: 0, y: 0, toJSON() {} }) as DOMRect;
  return { domElement: canvas, toneMappingExposure: EXPOSURE_BASELINE } as unknown as WebGLRenderer;
}

/** jsdom has no PointerEvent: a MouseEvent with a `pointerType` property stands in. */
function pointerMove(clientX: number, clientY: number, pointerType: string): void {
  const ev = new MouseEvent('pointermove', { clientX, clientY, bubbles: true });
  Object.defineProperty(ev, 'pointerType', { value: pointerType });
  window.dispatchEvent(ev);
}

function key(type: 'keydown' | 'keyup', code: string): void {
  document.dispatchEvent(new KeyboardEvent(type, { code, bubbles: true }));
}

function canvasPointer(canvas: HTMLCanvasElement, type: string, clientX: number, clientY: number): void {
  const ev = new MouseEvent(type, { clientX, clientY, button: 0, bubbles: true });
  Object.defineProperty(ev, 'pointerType', { value: 'mouse' });
  canvas.dispatchEvent(ev);
}

/** One left-button mouse drag of (dx, dy) px, delivered before the next update. */
function mouseDrag(h: Harness, dx: number, dy: number): void {
  const canvas = h.renderer.domElement;
  canvasPointer(canvas, 'pointerdown', 400, 300);
  pointerMove(400 + dx, 300 + dy, 'mouse');
  canvasPointer(canvas, 'pointerup', 400 + dx, 300 + dy);
}

interface Harness {
  rig: AmbientRig;
  camera: PerspectiveCamera;
  renderer: WebGLRenderer;
  setMotionScale: ReturnType<typeof vi.fn>;
}

const live: AmbientRig[] = [];

function makeRig(): Harness {
  const camera = new PerspectiveCamera(55, 800 / 600, 0.1, 400);
  const renderer = fakeRenderer();
  const setMotionScale = vi.fn();
  const rig = createAmbientRig(camera, renderer, { setMotionScale });
  live.push(rig);
  return { rig, camera, renderer, setMotionScale };
}

function step(h: Harness, frames: number, perFrame?: () => void): void {
  for (let i = 0; i < frames; i++) {
    perFrame?.();
    h.rig.update(DT, i * DT);
  }
}

function yawPitchRoll(camera: PerspectiveCamera): { yaw: number; pitch: number; roll: number } {
  const e = new Euler().setFromQuaternion(camera.quaternion, 'YXZ');
  return { yaw: e.y, pitch: e.x, roll: e.z };
}

function wrap(a: number): number {
  return Math.atan2(Math.sin(a), Math.cos(a));
}

beforeEach(() => {
  stubMatchMedia(false);
});

afterEach(() => {
  // Listeners live on the shared jsdom window, so every rig is disposed before the next test.
  while (live.length > 0) live.pop()!.dispose();
  vi.restoreAllMocks();
});

// ---------- Experience_API (Requirements 9.1 - 9.4) ----------

describe('Experience_API shape (Requirement 9.1)', () => {
  it('exposes the six methods on the rig and on rig.api', () => {
    const { rig } = makeRig();
    for (const name of [
      'setGlidePaused',
      'isGlidePaused',
      'startMicroBreak',
      'cancelMicroBreak',
      'getState',
      'subscribe',
    ] as const) {
      expect(typeof rig[name]).toBe('function');
      expect(typeof rig.api[name]).toBe('function');
    }
    expect(rig.isGlidePaused()).toBe(false);
    rig.setGlidePaused(true);
    expect(rig.api.isGlidePaused()).toBe(true);
  });
});

describe('subscribe (Requirement 9.2)', () => {
  it('delivers queued events during the next driven update in emission order', () => {
    const { rig } = makeRig();
    rig.setDriven(true);
    const got: ExperienceEvent[] = [];
    rig.subscribe((e) => got.push(e));
    rig.setGlidePaused(true);
    rig.startMicroBreak();
    expect(got).toEqual([]); // queued, not delivered yet
    rig.update(DT, 0);
    expect(got).toEqual([
      { type: 'glide-paused' },
      { type: 'microbreak-start' },
      { type: 'microbreak-phase', phase: 'settle' },
    ]);
  });

  it('returns an unsubscribe that stops delivery', () => {
    const { rig } = makeRig();
    rig.setDriven(true);
    const a: string[] = [];
    const b: string[] = [];
    rig.subscribe((e) => a.push(e.type));
    const unsubscribe = rig.subscribe((e) => b.push(e.type));
    rig.setGlidePaused(true);
    rig.update(DT, 0);
    unsubscribe();
    rig.setGlidePaused(false);
    rig.update(DT, DT);
    expect(a).toEqual(['glide-paused', 'glide-paused']);
    expect(b).toEqual(['glide-paused']);
  });
});

describe('listener isolation (Requirement 9.3)', () => {
  it('isolates a throwing listener and warns once for it', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { rig } = makeRig();
    rig.setDriven(true);
    const after: string[] = [];
    rig.subscribe(() => {
      throw new Error('boom');
    });
    rig.subscribe((e) => after.push(e.type));
    rig.setGlidePaused(true);
    rig.startMicroBreak();
    rig.update(DT, 0);
    rig.setGlidePaused(false);
    rig.update(DT, DT);
    expect(after).toEqual(['glide-paused', 'microbreak-start', 'microbreak-phase', 'glide-paused']);
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

describe('getState (Requirement 9.4)', () => {
  it('returns the documented fields', () => {
    const { rig } = makeRig();
    const s = rig.getState();
    expect(Object.keys(s).sort()).toEqual(
      ['arcFraction', 'exposure', 'microBreak', 'mode', 'paused', 'reduced', 'speed'].sort(),
    );
    expect(s.mode).toBe('auto');
    expect(Object.keys(s.microBreak).sort()).toEqual(['active', 'elapsed', 'phase', 'remaining']);
    expect(s.paused).toBe(false);
    expect(s.reduced).toBe(false);
    expect(s.speed).toBe(0);
    expect(s.arcFraction).toBeGreaterThanOrEqual(0);
    expect(s.arcFraction).toBeLessThan(1);
    expect(s.exposure).toBeCloseTo(EXPOSURE_BASELINE, 12);
    expect(s.microBreak).toEqual({ active: false, phase: 'idle', elapsed: 0, remaining: 0 });

    rig.setDriven(true);
    rig.startMicroBreak();
    step({ rig } as Harness, 20);
    const m = rig.getState().microBreak;
    expect(m.active).toBe(true);
    expect(m.phase).toBe('settle');
    expect(m.elapsed).toBeCloseTo(20 * DT, 9);
    expect(m.remaining).toBeCloseTo(90 - 20 * DT, 9);
    // The settle phase holds the boot gain (0) at 0, so the glide speed stays 0.
    expect(rig.getState().speed).toBe(0);
  });

  it('reports a positive glide speed once the boot ramp runs', () => {
    const h = makeRig();
    h.rig.setDriven(true);
    step(h, 20);
    expect(h.rig.getState().speed).toBeGreaterThan(0);
  });
});

// ---------- pointer parallax (Requirements 5.5, 5.6) ----------

/**
 * Runs a fresh rig for `frames` driven frames and returns the final view yaw. `before(i)` runs
 * ahead of frame i. Each run is disposed before the next because listeners sit on `window`.
 */
function runYaw(frames: number, before?: (i: number) => void): number {
  const h = makeRig();
  h.rig.setDriven(true);
  for (let i = 0; i < frames; i++) {
    before?.(i);
    h.rig.update(DT, i * DT);
  }
  const { yaw, roll } = yawPitchRoll(h.camera);
  expect(Math.abs(roll)).toBeLessThan(1e-12);
  live.pop()!.dispose();
  return yaw;
}

describe('pointer parallax input', () => {
  it('ignores touch pointer events (Requirement 5.5)', () => {
    const baseline = runYaw(40);
    const touch = runYaw(40, () => pointerMove(800, 300, 'touch'));
    const mouse = runYaw(40, () => pointerMove(800, 300, 'mouse'));
    expect(touch).toBe(baseline);
    // Sanity: a mouse at the right edge leans the view (negative yaw offset).
    expect(wrap(mouse - baseline)).toBeLessThan(-0.01);
  });

  for (const kind of ['pointerleave', 'blur'] as const) {
    it(`${kind} zeroes the parallax target (Requirement 5.6)`, () => {
      const fire = () =>
        kind === 'pointerleave'
          ? document.documentElement.dispatchEvent(new Event('pointerleave'))
          : window.dispatchEvent(new Event('blur'));
      const moveOnce = (i: number) => {
        if (i === 0) pointerMove(800, 300, 'mouse');
      };
      // Lean for 1 s, then (optionally) leave and run 2 s more: still inside the 3 s idle window.
      const baseline = runYaw(60);
      const held = runYaw(60, moveOnce);
      const left = runYaw(60, (i) => {
        moveOnce(i);
        if (i === 20) fire();
      });
      const heldOffset = Math.abs(wrap(held - baseline));
      const leftOffset = Math.abs(wrap(left - baseline));
      expect(heldOffset).toBeGreaterThan(0.02);
      expect(leftOffset).toBeLessThan(heldOffset * 0.5);
    });
  }
});

// ---------- reduced motion (Requirements 7.1, 7.4) ----------

describe('reduced motion', () => {
  it('boots into the Window_View under reduced motion (Requirement 7.1)', () => {
    stubMatchMedia(true);
    const h = makeRig();
    const check = () => {
      expect(h.camera.position.x).toBeCloseTo(WINDOW_VIEW.position.x, 6);
      expect(h.camera.position.y).toBeCloseTo(WINDOW_VIEW.position.y, 6);
      expect(h.camera.position.z).toBeCloseTo(WINDOW_VIEW.position.z, 6);
      const { yaw, pitch, roll } = yawPitchRoll(h.camera);
      expect(wrap(yaw - WINDOW_VIEW.yaw)).toBeCloseTo(0, 6);
      expect(pitch).toBeCloseTo(WINDOW_VIEW.pitch, 6);
      expect(Math.abs(roll)).toBeLessThan(1e-12);
      expect(h.rig.rigExposure).toBeCloseTo(EXPOSURE_BASELINE, 9);
    };
    check(); // warm-up pose, before any update
    expect(h.rig.getState().reduced).toBe(true);
    expect(h.setMotionScale).toHaveBeenCalledWith(0.35, true);
    h.rig.setDriven(true);
    step(h, 40);
    check(); // no Fade_Cut at boot
  });

  it('calls setMotionScale with 0.35 and 1.0 on reduced-motion edges (Requirement 7.4)', () => {
    const h = makeRig();
    const events: string[] = [];
    h.rig.subscribe((e) => events.push(e.type));
    h.rig.setDriven(true);
    step(h, 5);
    expect(h.setMotionScale).not.toHaveBeenCalled();

    mq.matches = true;
    step(h, 1);
    expect(h.setMotionScale).toHaveBeenCalledTimes(1);
    expect(h.setMotionScale).toHaveBeenLastCalledWith(0.35, false);
    step(h, 100); // let the Fade_Cut finish
    expect(h.rig.getState().reduced).toBe(true);

    mq.matches = false;
    step(h, 1);
    expect(h.setMotionScale).toHaveBeenCalledTimes(2);
    expect(h.setMotionScale).toHaveBeenLastCalledWith(1.0, false);
    expect(events.filter((t) => t === 'reduced-motion').length).toBe(2);
  });
});

// ---------- micro-break no-ops (Requirements 8.8, 8.10) ----------

describe('micro-break no-ops', () => {
  it('cancelMicroBreak while idle changes nothing and emits no event', () => {
    const { rig } = makeRig();
    rig.setDriven(true);
    const events: ExperienceEvent[] = [];
    rig.subscribe((e) => events.push(e));
    const before = rig.getState();
    rig.cancelMicroBreak();
    expect(rig.getState()).toEqual(before);
    rig.update(DT, 0);
    expect(events).toEqual([]);
  });

  it('startMicroBreak while active changes nothing and emits no event', () => {
    const h = makeRig();
    h.rig.setDriven(true);
    const events: ExperienceEvent[] = [];
    h.rig.subscribe((e) => events.push(e));
    h.rig.startMicroBreak();
    step(h, 10);
    expect(events.map((e) => e.type)).toEqual(['microbreak-start', 'microbreak-phase']);
    const before = h.rig.getState();
    h.rig.startMicroBreak();
    expect(h.rig.getState()).toEqual(before);
    step(h, 10);
    expect(events.map((e) => e.type)).toEqual(['microbreak-start', 'microbreak-phase']);
    expect(h.rig.getState().microBreak.elapsed).toBeCloseTo(20 * DT, 9);
  });
});

// ---------- loop integration (Requirements 10.2, 10.7) ----------

describe('Driven_Mode', () => {
  it('setDriven(false) leaves the camera and exposure unchanged (Requirement 10.2)', () => {
    const h = makeRig();
    h.rig.setDriven(true);
    step(h, 10);
    h.rig.setDriven(false);
    const stateBefore = h.rig.getState();
    h.camera.position.set(1, 2, 3);
    h.camera.quaternion.set(0, 0.6, 0, 0.8);
    const rigExposureBefore = h.rig.rigExposure;
    h.renderer.toneMappingExposure = 0.5;
    pointerMove(100, 100, 'mouse');
    step(h, 40);
    expect(h.camera.position.toArray()).toEqual([1, 2, 3]);
    expect(h.camera.quaternion.toArray()).toEqual([0, 0.6, 0, 0.8]);
    expect(h.rig.rigExposure).toBe(rigExposureBefore);
    expect(h.renderer.toneMappingExposure).toBe(0.5); // untouched
    expect(h.rig.getState()).toEqual(stateBefore);
  });
});

describe('dispose (Requirement 10.7)', () => {
  it('removes every listener once, even when called twice', () => {
    const winRemove = vi.spyOn(window, 'removeEventListener');
    const docRemove = vi.spyOn(document.documentElement, 'removeEventListener');
    const documentRemove = vi.spyOn(document, 'removeEventListener');
    const h = makeRig();
    const canvasRemove = vi.spyOn(h.renderer.domElement, 'removeEventListener');
    expect(h.renderer.domElement.style.touchAction).toBe('none');
    const got: string[] = [];
    h.rig.subscribe((e) => got.push(e.type));
    h.rig.dispose();
    h.rig.dispose();

    const winTypes = winRemove.mock.calls.map((c) => c[0]).sort();
    expect(winTypes).toEqual(['blur', 'pointermove']);
    expect(docRemove.mock.calls.map((c) => c[0])).toEqual(['pointerleave']);
    expect(documentRemove.mock.calls.map((c) => c[0]).sort()).toEqual(['keydown', 'keyup', 'visibilitychange']);
    expect(canvasRemove.mock.calls.map((c) => c[0]).sort()).toEqual([
      'lostpointercapture',
      'pointercancel',
      'pointerdown',
      'pointerup',
    ]);
    expect(h.renderer.domElement.style.touchAction).toBe(''); // restored
    expect(mq.removeEventListener).toHaveBeenCalledTimes(1);
    const [removedType, removedFn] = mq.removeEventListener.mock.calls[0] ?? [];
    expect(removedType).toBe('change');
    expect(removedFn).toBe(mq.addEventListener.mock.calls[0]?.[1]);

    // Subscribers are gone and the rig no longer writes the camera.
    const pos = h.camera.position.toArray();
    h.rig.setGlidePaused(true);
    h.rig.update(DT, 0);
    expect(got).toEqual([]);
    expect(h.camera.position.toArray()).toEqual(pos);
  });
});

// ---------- camera mode machine (spec 05 Requirements 8.1 - 8.10, 9.1, 10.4) ----------

const IDLE_FRAMES = Math.round(MANUAL_IDLE_S / DT);

interface ModeLog {
  /** `getState().mode` read inside each `mode-changed` listener call. */
  modes: CameraMode[];
  types: string[];
}

function logModes(rig: AmbientRig): ModeLog {
  const log: ModeLog = { modes: [], types: [] };
  rig.subscribe((e) => {
    log.types.push(e.type);
    if (e.type === 'mode-changed') log.modes.push(rig.getState().mode);
  });
  return log;
}

/** Steps until `pred` holds (checked after each frame); returns the frame count or -1. */
function stepUntil(h: Harness, pred: () => boolean, max: number, perFrame?: () => void): number {
  for (let i = 1; i <= max; i++) {
    h.rig.update(DT, i * DT);
    perFrame?.();
    if (pred()) return i;
  }
  return -1;
}

/** Holds a movement key for `frames` driven frames, then releases it. */
function walk(h: Harness, code: string, frames: number): void {
  key('keydown', code);
  step(h, frames);
  key('keyup', code);
}

function expectWindowView(h: Harness): void {
  expect(h.camera.position.x).toBeCloseTo(WINDOW_VIEW.position.x, 9);
  expect(h.camera.position.y).toBeCloseTo(WINDOW_VIEW.position.y, 9);
  expect(h.camera.position.z).toBeCloseTo(WINDOW_VIEW.position.z, 9);
  const { yaw, pitch, roll } = yawPitchRoll(h.camera);
  expect(wrap(yaw - WINDOW_VIEW.yaw)).toBeCloseTo(0, 9);
  expect(pitch).toBeCloseTo(WINDOW_VIEW.pitch, 9);
  expect(Math.abs(roll)).toBeLessThan(1e-12);
}

describe('mode machine', () => {
  it('keeps gliding in auto without manual input (Requirement 8.1)', () => {
    const h = makeRig();
    const log = logModes(h.rig);
    h.rig.setDriven(true);
    const p0 = h.camera.position.clone();
    step(h, 600); // 30 s, longer than the idle timeout
    expect(h.rig.getState().mode).toBe('auto');
    expect(log.modes).toEqual([]);
    expect(h.camera.position.distanceTo(p0)).toBeGreaterThan(5);
  });

  it('switches auto -> manual on the first input and emits mode-changed (Requirements 8.2, 9.1)', () => {
    const h = makeRig();
    const log = logModes(h.rig);
    h.rig.setDriven(true);
    step(h, 20);
    expect(h.rig.getState().mode).toBe('auto');
    key('keydown', 'KeyW');
    h.rig.update(DT, 0);
    expect(h.rig.getState().mode).toBe('manual');
    expect(log.modes).toEqual(['manual']);
    key('keyup', 'KeyW');
  });

  it('runs manual -> returning after the idle timeout, then auto with no jump (Requirements 8.5 - 8.7, 9.1)', () => {
    const h = makeRig();
    const log = logModes(h.rig);
    h.rig.setDriven(true);
    step(h, 60);
    walk(h, 'KeyD', 40); // 2 s sideways off the glide line
    expect(h.rig.getState().mode).toBe('manual');

    // Idle: still manual just before MANUAL_IDLE_S, returning right after.
    step(h, IDLE_FRAMES - 2);
    expect(h.rig.getState().mode).toBe('manual');
    const toReturning = stepUntil(h, () => h.rig.getState().mode === 'returning', 5);
    expect(toReturning).toBeGreaterThan(0);
    expect(log.modes).toEqual(['manual', 'returning']);

    let prev = h.camera.position.clone();
    let prevView = yawPitchRoll(h.camera);
    let maxStep = 0;
    let maxTurn = 0;
    const check = () => {
      const view = yawPitchRoll(h.camera);
      expect(Math.abs(view.roll)).toBeLessThan(1e-12); // Requirement 8.6: never roll
      maxStep = Math.max(maxStep, h.camera.position.distanceTo(prev));
      maxTurn = Math.max(maxTurn, Math.hypot(wrap(view.yaw - prevView.yaw), view.pitch - prevView.pitch));
      prev = h.camera.position.clone();
      prevView = view;
    };
    const toAuto = stepUntil(h, () => h.rig.getState().mode === 'auto', 2000, check);
    expect(toAuto).toBeGreaterThan(0);
    expect(log.modes).toEqual(['manual', 'returning', 'auto']);
    step(h, 40, check); // the glide resumes from the rejoined arc
    expect(maxStep).toBeLessThan(0.1); // walk 0.06, rejoin <= 0.075, glide ~0.03 per frame
    expect(maxTurn).toBeLessThanOrEqual(VIEW_RATE_MAX * DT + 1e-9);
    expect(h.rig.getState().speed).toBeGreaterThan(0);
  });

  it('cancels an active micro-break on manual entry (Requirement 8.3)', () => {
    const h = makeRig();
    const log = logModes(h.rig);
    h.rig.setDriven(true);
    h.rig.startMicroBreak();
    step(h, 10);
    expect(h.rig.getState().microBreak.active).toBe(true);
    key('keydown', 'KeyW');
    h.rig.update(DT, 0);
    key('keyup', 'KeyW');
    expect(h.rig.getState().microBreak.active).toBe(false);
    expect(log.types.slice(-2)).toEqual(['microbreak-cancel', 'mode-changed']);
  });

  it('treats startMicroBreak outside auto as a no-op', () => {
    const h = makeRig();
    h.rig.setDriven(true);
    mouseDrag(h, 10, 0);
    h.rig.update(DT, 0);
    expect(h.rig.getState().mode).toBe('manual');
    const log = logModes(h.rig);
    h.rig.startMicroBreak();
    step(h, 5);
    expect(h.rig.getState().microBreak.active).toBe(false);
    expect(log.types).toEqual([]);
  });

  it('allows manual walking while paused and restores the paused glide (Requirement 8.4)', () => {
    const h = makeRig();
    h.rig.setDriven(true);
    step(h, 60);
    h.rig.setGlidePaused(true);
    step(h, 60); // pause ramp 1.2 s
    expect(h.rig.getState().speed).toBe(0);
    const p0 = h.camera.position.clone();
    walk(h, 'KeyW', 40);
    expect(h.rig.getState().mode).toBe('manual');
    expect(h.camera.position.distanceTo(p0)).toBeGreaterThan(1);

    expect(stepUntil(h, () => h.rig.getState().mode === 'auto', 3000)).toBeGreaterThan(0);
    expect(h.rig.isGlidePaused()).toBe(true);
    expect(h.rig.getState().paused).toBe(true);
    const held = h.camera.position.clone();
    step(h, 40);
    expect(h.camera.position.distanceTo(held)).toBeLessThan(1e-9); // still paused
    expect(h.rig.getState().speed).toBe(0);

    h.rig.setGlidePaused(false);
    step(h, 80);
    expect(h.rig.getState().speed).toBeGreaterThan(0);
    expect(h.camera.position.distanceTo(held)).toBeGreaterThan(0.1);
  });

  it('eases the eye height into the manual band at <= 1.0 u/s on entry (Requirement 8.9)', () => {
    const h = makeRig();
    h.rig.setDriven(true);
    step(h, 100);
    const { x, y: y0, z } = h.camera.position;
    const gap = y0 - manualEyeY(x, z);
    expect(gap).toBeGreaterThan(0.3); // the glide rides well above the manual eye height

    mouseDrag(h, 10, 0); // enter by look only, so xz stays fixed and y changes only by the settle
    let prevY = y0;
    let maxDy = 0;
    const settled = stepUntil(
      h,
      () => Math.abs(h.camera.position.y - manualEyeY(h.camera.position.x, h.camera.position.z)) < 1e-9,
      400,
      () => {
        maxDy = Math.max(maxDy, Math.abs(h.camera.position.y - prevY));
        prevY = h.camera.position.y;
      },
    );
    expect(h.rig.getState().mode).toBe('manual');
    expect(settled).toBeGreaterThan(0);
    expect(maxDy).toBeLessThanOrEqual(1.0 * DT + 1e-9); // no one-frame drop
    expect(settled * DT).toBeGreaterThanOrEqual(gap / 1.0 - DT - 1e-9);
  });

  it('does not write the camera or take input while not driven in manual (Requirement 10.4)', () => {
    const h = makeRig();
    h.rig.setDriven(true);
    walk(h, 'KeyW', 10);
    expect(h.rig.getState().mode).toBe('manual');
    h.rig.setDriven(false);
    h.camera.position.set(4, 5, 6);
    h.camera.quaternion.set(0, 0.6, 0, 0.8);
    const before = h.rig.getState();
    key('keydown', 'KeyW');
    mouseDrag(h, 50, 0);
    step(h, 40);
    key('keyup', 'KeyW');
    expect(h.camera.position.toArray()).toEqual([4, 5, 6]);
    expect(h.camera.quaternion.toArray()).toEqual([0, 0.6, 0, 0.8]);
    expect(h.rig.getState()).toEqual(before);
  });

  it('drops keys held across setDriven(false) instead of entering manual', () => {
    const h = makeRig();
    h.rig.setDriven(true);
    step(h, 5);
    key('keydown', 'KeyW');
    h.rig.setDriven(false);
    h.rig.setDriven(true);
    step(h, 20);
    key('keyup', 'KeyW');
    expect(h.rig.getState().mode).toBe('auto');
  });
});

describe('reduced-motion mode machine (Requirements 8.8, 8.10)', () => {
  it('holds the Window_View in auto, allows manual walking and returns to it on idle', () => {
    stubMatchMedia(true);
    const h = makeRig();
    const log = logModes(h.rig);
    h.rig.setDriven(true);
    step(h, 200);
    expect(h.rig.getState().mode).toBe('auto');
    expectWindowView(h);

    walk(h, 'KeyW', 20); // ~0.9 units: a short rejoin (< 10 s) eases without a fade
    expect(h.rig.getState().mode).toBe('manual');
    const w = WINDOW_VIEW.position;
    expect(Math.hypot(h.camera.position.x - w.x, h.camera.position.z - w.z)).toBeGreaterThan(0.5);

    let minExposure = Infinity;
    const toAuto = stepUntil(h, () => h.rig.getState().mode === 'auto', 2000, () => {
      minExposure = Math.min(minExposure, h.rig.rigExposure);
    });
    expect(toAuto).toBeGreaterThan(0);
    expect(log.modes).toEqual(['manual', 'returning', 'auto']);
    expect(minExposure).toBeCloseTo(EXPOSURE_BASELINE, 9);
    expectWindowView(h);
    step(h, 100);
    expectWindowView(h); // stays held, no glide
  });

  it('uses the Fade_Cut for a rejoin planned longer than 10 s', () => {
    stubMatchMedia(true);
    const h = makeRig();
    h.rig.setDriven(true);
    step(h, 5);
    // Turn ~115 degrees by dragging (0.1 rad per frame): the eased rejoin would exceed 10 s.
    for (let i = 0; i < 20; i++) {
      mouseDrag(h, 25, 0);
      h.rig.update(DT, 0);
    }
    expect(h.rig.getState().mode).toBe('manual');
    step(h, IDLE_FRAMES + 2);
    expect(h.rig.getState().mode).toBe('returning');

    // Fade down at the manual pose; input is ignored during the fade.
    const manualPos = h.camera.position.clone();
    key('keydown', 'KeyW');
    const exposures: number[] = [];
    let cutFrame = -1;
    for (let i = 0; i < 60 && cutFrame < 0; i++) {
      h.rig.update(DT, 0);
      exposures.push(h.rig.rigExposure);
      if (h.rig.getState().mode === 'auto') cutFrame = i;
      else expect(h.camera.position.distanceTo(manualPos)).toBeLessThan(1e-12);
    }
    key('keyup', 'KeyW');
    expect(cutFrame).toBeGreaterThan(0);
    for (let i = 1; i < exposures.length; i++) expect(exposures[i]!).toBeLessThanOrEqual(exposures[i - 1]! + 1e-12);
    expect(exposures[cutFrame]).toBe(FADE_DARK_EXPOSURE); // the cut frame is dark
    expectWindowView(h);

    // Fade up at the Window_View back to the baseline exposure.
    step(h, 40);
    expect(h.rig.getState().mode).toBe('auto');
    expectWindowView(h);
    expect(h.rig.rigExposure).toBeCloseTo(EXPOSURE_BASELINE, 9);
  });
});

// ---------- Rig_Exposure ownership (spec 06 Requirement 5.5) ----------

describe('rigExposure (spec 06 Requirement 5.5)', () => {
  /** A value the rig never computes, so any renderer write would show. */
  const SENTINEL = 0.33;

  it('follows the micro-break swell without writing renderer.toneMappingExposure', () => {
    const h = makeRig();
    h.renderer.toneMappingExposure = SENTINEL;
    expect(h.rig.rigExposure).toBeCloseTo(EXPOSURE_BASELINE, 12); // boot pose
    h.rig.setDriven(true);
    step(h, 20);
    h.rig.startMicroBreak();
    let peak = 0;
    let frames = 0;
    while (h.rig.getState().microBreak.active || frames === 0) {
      h.rig.update(DT, frames * DT);
      frames++;
      const s = h.rig.getState();
      expect(h.renderer.toneMappingExposure).toBe(SENTINEL);
      expect(h.rig.rigExposure).toBe(s.exposure);
      if (s.microBreak.active) {
        expect(h.rig.rigExposure).toBeCloseTo(swellExposure(s.microBreak.elapsed), 6);
      }
      peak = Math.max(peak, h.rig.rigExposure);
      expect(frames).toBeLessThan(2000);
    }
    expect(peak).toBeCloseTo(MB_SWELL_PEAK, 9);
    expect(h.rig.rigExposure).toBeCloseTo(EXPOSURE_BASELINE, 9);
    expect(h.renderer.toneMappingExposure).toBe(SENTINEL);
  });

  it('follows the Fade_Cut without writing renderer.toneMappingExposure', () => {
    stubMatchMedia(true);
    const h = makeRig();
    h.renderer.toneMappingExposure = SENTINEL;
    h.rig.setDriven(true);
    step(h, 5);
    for (let i = 0; i < 20; i++) {
      mouseDrag(h, 25, 0);
      h.rig.update(DT, 0);
    }
    step(h, IDLE_FRAMES + 2);
    expect(h.rig.getState().mode).toBe('returning');

    const exposures: number[] = [];
    for (let i = 0; i < 120; i++) {
      h.rig.update(DT, i * DT);
      expect(h.renderer.toneMappingExposure).toBe(SENTINEL);
      exposures.push(h.rig.rigExposure);
    }
    const darkAt = exposures.indexOf(FADE_DARK_EXPOSURE);
    expect(darkAt).toBeGreaterThan(0); // fades down to dark, then cuts
    for (let i = 1; i <= darkAt; i++) expect(exposures[i]!).toBeLessThanOrEqual(exposures[i - 1]! + 1e-12);
    for (let i = darkAt + 1; i < exposures.length; i++) {
      expect(exposures[i]!).toBeGreaterThanOrEqual(exposures[i - 1]! - 1e-12); // fades back up
    }
    expect(exposures[exposures.length - 1]).toBeCloseTo(EXPOSURE_BASELINE, 9);
    expect(h.rig.getState().mode).toBe('auto');
  });
});
