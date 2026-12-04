// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Euler, PerspectiveCamera, type WebGLRenderer } from 'three';
import { createAmbientRig } from '../../src/camera/ambientRig';
import { WINDOW_VIEW } from '../../src/math/cameraMath';
import type { AmbientRig, ExperienceEvent } from '../../src/scene/types';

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
      ['arcFraction', 'exposure', 'microBreak', 'paused', 'reduced', 'speed'].sort(),
    );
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
      expect(h.renderer.toneMappingExposure).toBeCloseTo(EXPOSURE_BASELINE, 9);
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
    h.renderer.toneMappingExposure = 0.5;
    pointerMove(100, 100, 'mouse');
    step(h, 40);
    expect(h.camera.position.toArray()).toEqual([1, 2, 3]);
    expect(h.camera.quaternion.toArray()).toEqual([0, 0.6, 0, 0.8]);
    expect(h.renderer.toneMappingExposure).toBe(0.5);
    expect(h.rig.getState()).toEqual(stateBefore);
  });
});

describe('dispose (Requirement 10.7)', () => {
  it('removes every listener once, even when called twice', () => {
    const winRemove = vi.spyOn(window, 'removeEventListener');
    const docRemove = vi.spyOn(document.documentElement, 'removeEventListener');
    const h = makeRig();
    const got: string[] = [];
    h.rig.subscribe((e) => got.push(e.type));
    h.rig.dispose();
    h.rig.dispose();

    const winTypes = winRemove.mock.calls.map((c) => c[0]).sort();
    expect(winTypes).toEqual(['blur', 'pointermove']);
    expect(docRemove.mock.calls.map((c) => c[0])).toEqual(['pointerleave']);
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
