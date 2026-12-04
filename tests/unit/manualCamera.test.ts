// @vitest-environment jsdom
/**
 * Manual camera DOM input (spec 05 Requirements 9.3, 9.4) and the shipped trunk obstacles.
 * The mode machine itself is covered in tests/unit/ambientRig.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Euler, PerspectiveCamera, type WebGLRenderer } from 'three';
import { DRAG_LOOK_RAD_PER_PX, TOUCH_WALK_DEADZONE_PX, createAmbientRig } from '../../src/camera/ambientRig';
import { corridorDistance } from '../../src/math/cameraCorridor';
import { placeTrees } from '../../src/math/floraPlacement';
import {
  GAZE_DROP,
  LOOK_AHEAD,
  buildCameraSpline,
  cruiseSpeed,
  sampleSplineByArc,
  wrapArc,
} from '../../src/math/cameraMath';
import {
  MANUAL_BAND_LIMIT,
  RETURN_TARGET_RATE_MAX,
  advanceReturn,
  buildTrunkObstacles,
  createManualState,
  createReturnState,
} from '../../src/math/manualCamera';
import {
  MAX_DT,
  PATH_PITCH_MAX,
  PATH_PITCH_MIN,
  VIEW_RATE_MAX,
  anglesToward,
  guardedPosition,
  wrapAngle,
} from '../../src/math/rigMath';
import type { AmbientRig } from '../../src/scene/types';

const DT = 0.05;

// ---------- fakes ----------

function stubMatchMedia(reduced: boolean): void {
  const mq = {
    matches: reduced,
    media: '(prefers-reduced-motion: reduce)',
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  };
  Object.defineProperty(window, 'matchMedia', { configurable: true, writable: true, value: vi.fn(() => mq) });
}

interface Harness {
  rig: AmbientRig;
  camera: PerspectiveCamera;
  canvas: HTMLCanvasElement;
  renderer: WebGLRenderer;
}

const live: AmbientRig[] = [];

function makeRig(): Harness {
  const camera = new PerspectiveCamera(55, 800 / 600, 0.1, 400);
  const canvas = document.createElement('canvas');
  canvas.getBoundingClientRect = () =>
    ({ left: 0, top: 0, width: 800, height: 600, right: 800, bottom: 600, x: 0, y: 0, toJSON() {} }) as DOMRect;
  const renderer = { domElement: canvas, toneMappingExposure: 0.72 } as unknown as WebGLRenderer;
  const rig = createAmbientRig(camera, renderer, { setMotionScale: vi.fn() });
  live.push(rig);
  rig.setDriven(true);
  rig.update(DT, 0); // one auto frame, so the next input enters manual from a glide pose
  return { rig, camera, canvas, renderer };
}

function step(h: Harness, frames: number): void {
  for (let i = 0; i < frames; i++) h.rig.update(DT, i * DT);
}

function view(camera: PerspectiveCamera): { yaw: number; pitch: number; roll: number } {
  const e = new Euler().setFromQuaternion(camera.quaternion, 'YXZ');
  return { yaw: e.y, pitch: e.x, roll: e.z };
}

const wrap = (a: number): number => Math.atan2(Math.sin(a), Math.cos(a));

function keyOn(target: EventTarget, type: 'keydown' | 'keyup', code: string, init: KeyboardEventInit = {}): void {
  target.dispatchEvent(new KeyboardEvent(type, { code, bubbles: true, ...init }));
}

/** jsdom has no PointerEvent: a MouseEvent with `pointerType` and `pointerId` stands in. */
function pointer(
  target: EventTarget,
  type: string,
  clientX: number,
  clientY: number,
  opts: { pointerType?: string; pointerId?: number; button?: number } = {},
): void {
  const ev = new MouseEvent(type, { clientX, clientY, button: opts.button ?? 0, bubbles: true });
  Object.defineProperty(ev, 'pointerType', { value: opts.pointerType ?? 'mouse' });
  Object.defineProperty(ev, 'pointerId', { value: opts.pointerId ?? 1 });
  target.dispatchEvent(ev);
}

/** A drag of (dx, dy) px by one pointer: down on the canvas, move on the window, up on the canvas. */
function drag(h: Harness, dx: number, dy: number, opts: { pointerType?: string; pointerId?: number; button?: number } = {}): void {
  pointer(h.canvas, 'pointerdown', 400, 300, opts);
  pointer(window, 'pointermove', 400 + dx, 300 + dy, opts);
  pointer(h.canvas, 'pointerup', 400 + dx, 300 + dy, opts);
}

/** Ground displacement over `frames` frames, split into the entry pose's forward and left axes. */
function measureWalk(h: Harness, frames: number, during: () => void, after: () => void): { forward: number; left: number } {
  const p0 = h.camera.position.clone();
  const { yaw } = view(h.camera);
  during();
  step(h, frames);
  after();
  const dx = h.camera.position.x - p0.x;
  const dz = h.camera.position.z - p0.z;
  return {
    forward: dx * -Math.sin(yaw) + dz * -Math.cos(yaw),
    left: dx * -Math.cos(yaw) + dz * Math.sin(yaw),
  };
}

beforeEach(() => stubMatchMedia(false));

afterEach(() => {
  while (live.length > 0) live.pop()!.dispose();
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

// ---------- Rig_Exposure (spec 06 Requirement 5.5) ----------

describe('rigExposure in manual mode', () => {
  it('stays at the 0.72 baseline through walking, looking and the rejoin, and never writes the renderer', () => {
    const h = makeRig();
    const SENTINEL = 0.33; // never computed by the rig, so any renderer write would show
    h.renderer.toneMappingExposure = SENTINEL;
    keyOn(document, 'keydown', 'KeyW');
    step(h, 20);
    keyOn(document, 'keyup', 'KeyW');
    drag(h, 40, 0);
    h.rig.update(DT, 0);
    expect(h.rig.getState().mode).toBe('manual');
    let frames = 0;
    while (h.rig.getState().mode !== 'auto' && frames < 3000) {
      h.rig.update(DT, frames * DT);
      frames++;
      expect(h.rig.rigExposure).toBeCloseTo(0.72, 12);
      expect(h.renderer.toneMappingExposure).toBe(SENTINEL);
    }
    expect(h.rig.getState().mode).toBe('auto');
  });
});

// ---------- keyboard (Requirement 9.3) ----------

describe('movement keys', () => {
  const cases: ReadonlyArray<[string, 'forward' | 'left', 1 | -1]> = [
    ['KeyW', 'forward', 1],
    ['ArrowUp', 'forward', 1],
    ['KeyS', 'forward', -1],
    ['ArrowDown', 'forward', -1],
    ['KeyA', 'left', 1],
    ['ArrowLeft', 'left', 1],
    ['KeyD', 'left', -1],
    ['ArrowRight', 'left', -1],
  ];
  for (const [code, axis, sign] of cases) {
    it(`${code} walks ${sign > 0 ? '+' : '-'}${axis}`, () => {
      const h = makeRig();
      const d = measureWalk(
        h,
        20,
        () => keyOn(document, 'keydown', code),
        () => keyOn(document, 'keyup', code),
      );
      expect(h.rig.getState().mode).toBe('manual');
      const other = axis === 'forward' ? d.left : d.forward;
      // 1 s from rest: 0.5 s accelerating to 1.2 u/s, then 0.5 s at speed = 0.9 units.
      expect(d[axis] * sign).toBeGreaterThan(0.8);
      expect(d[axis] * sign).toBeLessThan(0.95);
      expect(Math.abs(other)).toBeLessThan(1e-6);
      expect(Math.abs(view(h.camera).roll)).toBeLessThan(1e-12);
    });
  }

  it('stops walking after keyup', () => {
    const h = makeRig();
    keyOn(document, 'keydown', 'KeyW');
    step(h, 20);
    keyOn(document, 'keyup', 'KeyW');
    step(h, 20); // decelerates within 0.5 s
    const p = h.camera.position.clone();
    step(h, 10);
    expect(h.camera.position.distanceTo(p)).toBeLessThan(1e-9);
    expect(h.rig.getState().mode).toBe('manual');
  });

  for (const [name, fire] of [
    ['window blur', () => window.dispatchEvent(new Event('blur'))],
    ['visibilitychange', () => document.dispatchEvent(new Event('visibilitychange'))],
  ] as const) {
    it(`${name} releases held keys`, () => {
      const h = makeRig();
      keyOn(document, 'keydown', 'KeyW');
      step(h, 10);
      fire();
      step(h, 20);
      const p = h.camera.position.clone();
      step(h, 10);
      expect(h.camera.position.distanceTo(p)).toBeLessThan(1e-9);
      keyOn(document, 'keyup', 'KeyW');
    });
  }
});

// ---------- exclusions (Requirement 9.4) ----------

describe('ignored keys', () => {
  function expectIgnored(fire: () => void): void {
    const h = makeRig();
    const modes: string[] = [];
    h.rig.subscribe((e) => {
      if (e.type === 'mode-changed') modes.push(h.rig.getState().mode);
    });
    fire();
    step(h, 10);
    expect(h.rig.getState().mode).toBe('auto');
    expect(modes).toEqual([]);
  }

  for (const code of ['Space', 'KeyM', 'Digit1', 'Digit2', 'Digit3', 'KeyB', 'KeyQ']) {
    it(`does not bind the HUD key ${code}`, () => expectIgnored(() => keyOn(document, 'keydown', code)));
  }

  for (const mod of ['ctrlKey', 'metaKey', 'altKey'] as const) {
    it(`ignores movement keys with ${mod}`, () => expectIgnored(() => keyOn(document, 'keydown', 'KeyW', { [mod]: true })));
  }

  it('ignores auto-repeat keydowns for entry', () => {
    expectIgnored(() => keyOn(document, 'keydown', 'KeyW', { repeat: true }));
  });

  for (const tag of ['input', 'textarea', 'select'] as const) {
    it(`ignores movement keys aimed at a ${tag}`, () =>
      expectIgnored(() => {
        const el = document.body.appendChild(document.createElement(tag));
        keyOn(el, 'keydown', 'KeyW');
      }));

    it(`ignores movement keys while a ${tag} has focus`, () =>
      expectIgnored(() => {
        const el = document.body.appendChild(document.createElement(tag));
        el.focus();
        expect(document.activeElement).toBe(el);
        keyOn(document, 'keydown', 'KeyW');
      }));
  }

  it('ignores movement keys aimed at contenteditable content', () =>
    expectIgnored(() => {
      const el = document.body.appendChild(document.createElement('div'));
      el.setAttribute('contenteditable', 'true');
      // jsdom does not implement isContentEditable; define it as a browser would report it.
      Object.defineProperty(el, 'isContentEditable', { value: true });
      keyOn(el, 'keydown', 'KeyW');
    }));
});

// ---------- mouse drag (Requirement 9.3) ----------

describe('mouse drag look', () => {
  it('drag right turns left and drag down looks up, at DRAG_LOOK_RAD_PER_PX', () => {
    const h = makeRig();
    const v0 = view(h.camera);
    drag(h, 25, 0);
    h.rig.update(DT, 0);
    expect(h.rig.getState().mode).toBe('manual');
    const v1 = view(h.camera);
    expect(wrap(v1.yaw - v0.yaw)).toBeCloseTo(25 * DRAG_LOOK_RAD_PER_PX, 9); // +yaw = turn left
    expect(v1.pitch).toBeCloseTo(v0.pitch, 9);

    drag(h, 0, 25);
    h.rig.update(DT, 0);
    const v2 = view(h.camera);
    expect(v2.pitch - v1.pitch).toBeCloseTo(25 * DRAG_LOOK_RAD_PER_PX, 9); // + pitch = look up
    expect(wrap(v2.yaw - v1.yaw)).toBeCloseTo(0, 9);
    expect(Math.abs(v2.roll)).toBeLessThan(1e-12);
  });

  it('captures the pointer on the canvas', () => {
    const h = makeRig();
    const capture = vi.fn();
    Object.assign(h.canvas, { setPointerCapture: capture });
    pointer(h.canvas, 'pointerdown', 10, 10, { pointerId: 7 });
    expect(capture).toHaveBeenCalledWith(7);
    pointer(h.canvas, 'pointerup', 10, 10, { pointerId: 7 });
  });

  it('ignores a right-button drag and plain mouse moves', () => {
    const h = makeRig();
    drag(h, 50, 50, { button: 2 });
    pointer(window, 'pointermove', 700, 100);
    step(h, 5);
    expect(h.rig.getState().mode).toBe('auto');
  });
});

// ---------- touch (Requirement 9.3) ----------

describe('touch gestures', () => {
  const touch = (pointerId: number) => ({ pointerType: 'touch', pointerId });

  it('sets touch-action none on the canvas', () => {
    const h = makeRig();
    expect(h.canvas.style.touchAction).toBe('none');
  });

  it('one finger drags the look like the mouse', () => {
    const h = makeRig();
    const v0 = view(h.camera);
    drag(h, 25, 0, touch(3));
    h.rig.update(DT, 0);
    expect(h.rig.getState().mode).toBe('manual');
    expect(wrap(view(h.camera).yaw - v0.yaw)).toBeCloseTo(25 * DRAG_LOOK_RAD_PER_PX, 9);
  });

  /** Two fingers down at y 300, both moved by `dy`, held for `frames` frames, then lifted. */
  function twoFinger(h: Harness, dy: number, frames: number): { forward: number; left: number } {
    return measureWalk(
      h,
      frames,
      () => {
        pointer(h.canvas, 'pointerdown', 350, 300, touch(1));
        pointer(h.canvas, 'pointerdown', 450, 300, touch(2));
        pointer(window, 'pointermove', 350, 300 + dy, touch(1));
        pointer(window, 'pointermove', 450, 300 + dy, touch(2));
      },
      () => {
        pointer(h.canvas, 'pointerup', 350, 300 + dy, touch(1));
        pointer(h.canvas, 'pointerup', 450, 300 + dy, touch(2));
      },
    );
  }

  it('two fingers moved up past the deadzone walk forward without turning', () => {
    const h = makeRig();
    const yaw0 = view(h.camera).yaw;
    const d = twoFinger(h, -(TOUCH_WALK_DEADZONE_PX + 16), 20);
    expect(h.rig.getState().mode).toBe('manual');
    expect(d.forward).toBeGreaterThan(0.8);
    expect(Math.abs(d.left)).toBeLessThan(1e-6);
    expect(wrap(view(h.camera).yaw - yaw0)).toBeCloseTo(0, 9);
  });

  it('two fingers moved down past the deadzone walk back', () => {
    const h = makeRig();
    const d = twoFinger(h, TOUCH_WALK_DEADZONE_PX + 16, 20);
    expect(d.forward).toBeLessThan(-0.8);
  });

  it('two fingers inside the deadzone do nothing', () => {
    const h = makeRig();
    twoFinger(h, -(TOUCH_WALK_DEADZONE_PX - 4), 20);
    expect(h.rig.getState().mode).toBe('auto');
  });
});

// ---------- trunk obstacles of the shipped trees (Requirement 8.6 support, design: disjoint discs) ----------

describe('trunk obstacles', () => {
  const obstacles = buildTrunkObstacles(placeTrees());

  it('has one disc per shipped tree', () => {
    expect(obstacles.length).toBe(placeTrees().length);
    expect(obstacles.length).toBe(18);
  });

  it('keeps every pair of discs disjoint', () => {
    for (let i = 0; i < obstacles.length; i++) {
      for (let j = i + 1; j < obstacles.length; j++) {
        const a = obstacles[i]!;
        const b = obstacles[j]!;
        expect(Math.hypot(a.x - b.x, a.z - b.z)).toBeGreaterThan(a.radius + b.radius);
      }
    }
  });

  it('keeps every disc fully inside the walkable band', () => {
    for (const o of obstacles) {
      expect(corridorDistance(o.x, o.z) + o.radius).toBeLessThan(MANUAL_BAND_LIMIT);
    }
  });
});
// ---------- rejoin timing (Requirements 8.6, 8.7) ----------
describe('rejoin timing', () => {
  const spline = buildCameraSpline();
  const ctx = { spline, obstacles: buildTrunkObstacles(placeTrees()), bandLimit: MANUAL_BAND_LIMIT };
  /** Along-path look of the glide target at `arc` (mirrors manualCamera's pathAngles). */
  const glideAngles = (arc: number) => {
    const pos = guardedPosition(spline, arc);
    const a = sampleSplineByArc(spline, arc + LOOK_AHEAD);
    const r = anglesToward(pos, { x: a.x, y: a.y - GAZE_DROP, z: a.z })!;
    return { yaw: wrapAngle(r.yaw), pitch: Math.min(PATH_PITCH_MAX, Math.max(PATH_PITCH_MIN, r.pitch)) };
  };

  it('bounds the glide target angular rate by RETURN_TARGET_RATE_MAX', () => {
    const h = 0.01;
    const n = 40_000;
    let max = 0;
    for (let i = 0; i < n; i++) {
      const s = (i / n) * spline.length;
      const p = glideAngles(s);
      const q = glideAngles(wrapArc(spline, s + h));
      const v = Math.max(cruiseSpeed(spline, s), cruiseSpeed(spline, wrapArc(spline, s + h)));
      max = Math.max(max, (Math.hypot(wrapAngle(q.yaw - p.yaw), q.pitch - p.pitch) / h) * v);
    }
    expect(max).toBeGreaterThan(0);
    expect(max).toBeLessThan(RETURN_TARGET_RATE_MAX);
  });

  it('finishes a near-180-degree glide rejoin within the planned duration plus one frame', () => {
    // Regression: the moving target crosses the antipode of the manual view mid-rejoin. The old
    // re-wrapped blend flipped the turn direction there and finished 2.8 s late.
    const from = createManualState(
      { position: { x: -31.321060947137703, y: 5.050895933903753, z: -79.22577171479726 }, yaw: 0, pitch: -0.6981317007977318 },
      ctx,
    );
    const pattern = [0.0025, 0.0004, 0.0054, 0.0009, 0.0046, 0.0129, 0.0052, 0.05];
    const r0 = createReturnState(from, spline, 'glide');
    let s = r0;
    let prevYaw = from.yaw;
    let prevPitch = from.pitch;
    let acc = 0;
    let done = false;
    for (let i = 0; !done && acc <= r0.duration + 5; i++) {
      const dt = pattern[i % pattern.length]!;
      const o = advanceReturn(s, spline, dt);
      acc += dt;
      expect(Math.hypot(wrapAngle(o.yaw - prevYaw), o.pitch - prevPitch)).toBeLessThanOrEqual(VIEW_RATE_MAX * dt + 1e-9);
      prevYaw = o.yaw;
      prevPitch = o.pitch;
      s = o.state;
      done = o.done;
    }
    expect(done).toBe(true);
    expect(acc).toBeLessThanOrEqual(r0.duration + MAX_DT + 1e-9);
  });
});
