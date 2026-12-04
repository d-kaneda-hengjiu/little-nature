/**
 * Ambient rig: owns the rig state, reads pointer, keyboard and touch input and the reduced-motion
 * preference, writes the camera pose, computes the Rig_Exposure (`rigExposure`: baseline 0.72,
 * micro-break swell, cancel ease, Fade_Cut) and implements the Experience_API. It never writes
 * `renderer.toneMappingExposure`; the Orchestrator does (spec 06 Requirement 5.5).
 * All path, speed, view, timeline and manual kinematics math lives in the pure `src/math/` modules.
 *
 * Camera modes (spec 05):
 * - `auto`: the passive glide (`advanceRig`), with pointer parallax. Under reduced motion it holds
 *   the Window_View.
 * - `manual`: entered on the first movement key or drag look. `advanceManual` walks and looks.
 *   Entering cancels an active micro-break. A paused glide does not block manual motion.
 *   Entry settle (Requirement 8.9): the eye height eases from the glide height toward the manual
 *   eye height at ENTRY_SETTLE_RATE (1.0 unit/s) on top of `advanceManual`'s output; horizontal
 *   walking and looking proceed during the settle.
 * - `returning`: after MANUAL_IDLE_S without input, `advanceReturn` eases back to the glide
 *   ('glide'), to a fixed nearest-arc pose when paused ('hold'), or to the Window_View under reduced
 *   motion ('window'). Any manual input switches back to `manual`. A 'window' rejoin planned longer
 *   than REDUCED_FADE_REJOIN_S (10 s) uses the spec 03 Fade_Cut instead (Requirement 8.10):
 *   exposure down over FADE_DOWN_S at the manual pose, cut to the Window_View, then `advanceRig`
 *   eases the exposure back up over FADE_UP_S. Input is ignored during that 1.5 s fade down.
 *
 * Input ownership (Requirement 9.3, 9.4): W/A/S/D and the arrow keys walk; a left-button mouse
 * drag or a one-finger touch drag on the canvas looks (grab style: drag right turns left, drag
 * down looks up, DRAG_LOOK_RAD_PER_PX = 0.004 rad/px, capped by MANUAL_LOOK_RATE_MAX in the math);
 * a two-finger vertical touch drag walks (fingers moved up past TOUCH_WALK_DEADZONE_PX = forward,
 * down = back, held while the fingers stay displaced). The HUD keys (Space, M, 1, 2, 3, B, Q),
 * keys with Ctrl/Meta/Alt, auto-repeat keydowns and keys aimed at form controls are ignored.
 * While the rig is not driven, input is ignored and nothing is written.
 */
import { Euler, type PerspectiveCamera, type WebGLRenderer } from 'three';
import { buildCameraSpline, smootherstep01 } from '../math/cameraMath';
import { placeTrees } from '../math/floraPlacement';
import { MB_TOTAL_S, advanceMicroBreak } from '../math/microBreak';
import {
  MANUAL_BAND_LIMIT,
  MANUAL_EYE_MIN,
  MANUAL_IDLE_S,
  MANUAL_WATER_MIN_Y,
  advanceManual,
  advanceReturn,
  buildTrunkObstacles,
  createManualState,
  createReturnState,
  nearestArc,
  rigStateFromReturn,
  type ManualContext,
  type ManualInput,
  type ManualState,
  type ReturnState,
  type ReturnTarget,
  type TrunkObstacle,
} from '../math/manualCamera';
import {
  FADE_DARK_EXPOSURE,
  FADE_DOWN_S,
  MAX_DT,
  REDUCED_MOTION_SCALE,
  advanceRig,
  cancelRigMicroBreak,
  createRigState,
  setPaused,
  startRigMicroBreak,
  type RigInput,
  type RigState,
} from '../math/rigMath';
import { terrainH } from '../math/terrainHeight';
import {
  once,
  type AmbientRig,
  type AmbientRigDeps,
  type CameraMode,
  type ExperienceApi,
  type ExperienceEvent,
  type ExperienceState,
} from '../scene/types';

const REDUCED_MOTION_QUERY = '(prefers-reduced-motion: reduce)';

/** Drag look sensitivity in radians per CSS pixel (mouse and one-finger touch). */
export const DRAG_LOOK_RAD_PER_PX = 0.004;
/** Two-finger vertical displacement (CSS px) before the touch walk gesture engages. */
export const TOUCH_WALK_DEADZONE_PX = 24;
/** Maximum eye-height change rate while settling from the glide height into the manual band. */
export const ENTRY_SETTLE_RATE = 1.0; // units/s
/** Reduced-motion 'window' rejoins planned longer than this use the Fade_Cut instead. */
export const REDUCED_FADE_REJOIN_S = 10;

/** Movement keys by `KeyboardEvent.code`: [axis, sign]. Strafe +1 = left. */
const MOVE_KEYS: Readonly<Record<string, readonly ['forward' | 'strafe', 1 | -1]>> = {
  KeyW: ['forward', 1],
  ArrowUp: ['forward', 1],
  KeyS: ['forward', -1],
  ArrowDown: ['forward', -1],
  KeyA: ['strafe', 1],
  ArrowLeft: ['strafe', 1],
  KeyD: ['strafe', -1],
  ArrowRight: ['strafe', -1],
};
/** Keys owned by the spec 06 HUD; never bound here. */
const HUD_KEYS: ReadonlySet<string> = new Set(['Space', 'KeyM', 'Digit1', 'Digit2', 'Digit3', 'KeyB', 'KeyQ']);

type Listener = (e: ExperienceEvent) => void;

/** Trunk obstacles from the deterministic default tree placement, computed once per page. */
let obstacleCache: readonly TrunkObstacle[] | null = null;
function trunkObstacles(): readonly TrunkObstacle[] {
  obstacleCache ??= Object.freeze(buildTrunkObstacles(placeTrees()));
  return obstacleCache;
}

/** Media query handle, or null when `matchMedia` is unavailable (treated as not reduced). */
function openReducedMotionQuery(): MediaQueryList | null {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return null;
  try {
    return window.matchMedia(REDUCED_MOTION_QUERY);
  } catch {
    return null;
  }
}

/** True when a key event is aimed at a form control or editable content. */
function isFormTarget(t: EventTarget | null): boolean {
  const el = t as (HTMLElement & { isContentEditable?: boolean }) | null;
  if (!el || typeof el.tagName !== 'string') return false;
  const tag = el.tagName.toUpperCase();
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable === true;
}

const clampDt = (dt: number): number => (Number.isFinite(dt) ? Math.min(MAX_DT, Math.max(0, dt)) : 0);
const moveToward = (v: number, target: number, maxStep: number): number =>
  v + Math.min(maxStep, Math.max(-maxStep, target - v));

interface FadeRejoin {
  readonly elapsed: number;
  readonly fromExposure: number;
}

export function createAmbientRig(
  camera: PerspectiveCamera,
  renderer: WebGLRenderer,
  deps: AmbientRigDeps,
): AmbientRig {
  const spline = buildCameraSpline();
  const ctx: ManualContext = { spline, obstacles: trunkObstacles(), bandLimit: MANUAL_BAND_LIMIT };
  const mq = openReducedMotionQuery();
  let reducedPref = mq?.matches === true;

  let state: RigState = createRigState(spline, reducedPref);
  let driven = false;

  // Camera mode machine.
  let mode: CameraMode = 'auto';
  let manual: ManualState | null = null;
  let ret: ReturnState | null = null;
  let fadeRejoin: FadeRejoin | null = null;
  /** Written eye height during the entry settle; null once settled. */
  let settleY: number | null = null;

  // Last written pose (used for mode entry, replanning and the manual arc fraction).
  let pose = { x: 0, y: 0, z: 0, yaw: 0, pitch: 0, exposure: 0 };

  // Pointer parallax input since the last frame. `pointer` null means "no pointer" (target 0).
  let pointer: { x: number; y: number } | null = null;
  let pointerMoved = false;

  // Manual input: held movement keys, drag pointers, look deltas accumulated since the last frame.
  const heldKeys = new Set<string>();
  const drags = new Map<number, { x: number; y: number; touch: boolean }>();
  let touchWalkStartY: number | null = null;
  let touchWalk: -1 | 0 | 1 = 0;
  let lookYaw = 0;
  let lookPitch = 0;

  const listeners: Listener[] = [];
  const queue: ExperienceEvent[] = [];
  const warned = new WeakSet<Listener>();
  const euler = new Euler(0, 0, 0, 'YXZ');

  function writePose(px: number, py: number, pz: number, yaw: number, pitch: number, exposure: number): void {
    camera.position.set(px, py, pz);
    euler.set(pitch, yaw, 0, 'YXZ'); // roll is literally 0
    camera.quaternion.setFromEuler(euler);
    // Spec 06 Requirement 5.5: the exposure is only recorded (`rigExposure`); the Orchestrator
    // composes it with the environment exposure and writes `renderer.toneMappingExposure`.
    pose = { x: px, y: py, z: pz, yaw, pitch, exposure };
  }

  // Requirement 7.1 (spec 03): the warm-up frame already sees the boot pose.
  writePose(state.position.x, state.position.y, state.position.z, state.viewYaw, state.viewPitch, state.exposure);
  if (reducedPref) deps.setMotionScale(REDUCED_MOTION_SCALE, true);

  // ---------- input helpers ----------

  function clearManualInput(): void {
    heldKeys.clear();
    drags.clear();
    touchWalkStartY = null;
    touchWalk = 0;
    lookYaw = 0;
    lookPitch = 0;
  }

  function touchMidY(): number | null {
    let n = 0;
    let sum = 0;
    for (const d of drags.values()) {
      if (!d.touch) continue;
      n++;
      sum += d.y;
    }
    return n >= 2 ? sum / n : null;
  }

  function touchCount(): number {
    let n = 0;
    for (const d of drags.values()) if (d.touch) n++;
    return n;
  }

  /** Manual input for this frame; resets the accumulated look deltas. */
  function takeManualInput(): ManualInput {
    const axis = (a: 'forward' | 'strafe'): number => {
      let v = 0;
      for (const code of heldKeys) {
        const k = MOVE_KEYS[code];
        if (k && k[0] === a) v += k[1];
      }
      return Math.max(-1, Math.min(1, v));
    };
    const forward = Math.max(-1, Math.min(1, axis('forward') + touchWalk));
    const strafe = axis('strafe');
    const input: ManualInput = {
      forward,
      strafe,
      lookYaw,
      lookPitch,
      active: heldKeys.size > 0 || touchWalk !== 0 || lookYaw !== 0 || lookPitch !== 0,
    };
    lookYaw = 0;
    lookPitch = 0;
    return input;
  }

  // ---------- DOM listeners ----------

  const canvas = renderer.domElement;

  function onPointerMove(e: PointerEvent): void {
    const id = e.pointerId ?? 1;
    const drag = drags.get(id);
    if (drag) {
      const dx = e.clientX - drag.x;
      const dy = e.clientY - drag.y;
      if (Number.isFinite(dx) && Number.isFinite(dy)) {
        drags.set(id, { x: e.clientX, y: e.clientY, touch: drag.touch });
        const touches = touchCount();
        if (drag.touch && touches >= 2) {
          const mid = touchMidY();
          if (mid !== null && touchWalkStartY !== null) {
            const d = mid - touchWalkStartY;
            touchWalk = d < -TOUCH_WALK_DEADZONE_PX ? 1 : d > TOUCH_WALK_DEADZONE_PX ? -1 : 0;
          }
        } else if (driven) {
          lookYaw += dx * DRAG_LOOK_RAD_PER_PX; // drag right turns left (grab style)
          lookPitch += dy * DRAG_LOOK_RAD_PER_PX; // drag down looks up
        }
      }
      return; // a drag never feeds parallax
    }
    if (e.pointerType === 'touch') return; // spec 03 Requirement 5.5
    const rect = canvas.getBoundingClientRect();
    if (!(rect.width > 0) || !(rect.height > 0)) return;
    const x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
    const y = -(((e.clientY - rect.top) / rect.height) * 2 - 1);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return; // keep the previous target (5.7)
    pointer = { x: Math.max(-1, Math.min(1, x)), y: Math.max(-1, Math.min(1, y)) };
    pointerMoved = true;
  }
  function onPointerDown(e: PointerEvent): void {
    if (!driven) return;
    const touch = e.pointerType === 'touch';
    if (!touch && e.button !== 0) return;
    if (!Number.isFinite(e.clientX) || !Number.isFinite(e.clientY)) return;
    const id = e.pointerId ?? 1;
    drags.set(id, { x: e.clientX, y: e.clientY, touch });
    try {
      canvas.setPointerCapture?.(id);
    } catch {
      // Capture is best effort (unsupported or the pointer is already gone).
    }
    if (touch && touchCount() >= 2) {
      touchWalkStartY = touchMidY();
      touchWalk = 0;
    }
  }
  function onPointerEnd(e: PointerEvent): void {
    const id = e.pointerId ?? 1;
    if (!drags.delete(id)) return;
    try {
      if (canvas.hasPointerCapture?.(id)) canvas.releasePointerCapture(id);
    } catch {
      // Already released.
    }
    if (touchCount() < 2) {
      touchWalkStartY = null;
      touchWalk = 0;
    } else {
      touchWalkStartY = touchMidY();
      touchWalk = 0;
    }
  }
  function onPointerGone(): void {
    pointer = null; // spec 03 Requirement 5.6: parallax target 0
  }
  function onWindowBlur(): void {
    onPointerGone();
    clearManualInput();
  }
  function onVisibility(): void {
    clearManualInput();
  }
  function onKeyDown(e: KeyboardEvent): void {
    if (!driven || e.repeat) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (HUD_KEYS.has(e.code) || !MOVE_KEYS[e.code]) return;
    if (isFormTarget(e.target) || isFormTarget(doc?.activeElement ?? null)) return;
    heldKeys.add(e.code);
  }
  function onKeyUp(e: KeyboardEvent): void {
    heldKeys.delete(e.code);
  }
  function onReducedChange(e: MediaQueryListEvent): void {
    reducedPref = e.matches;
  }

  const win = typeof window !== 'undefined' ? window : null;
  const doc = win?.document ?? null;
  const prevTouchAction = canvas.style?.touchAction ?? '';
  if (canvas.style) canvas.style.touchAction = 'none'; // touch drags reach the rig instead of scrolling
  win?.addEventListener('pointermove', onPointerMove);
  doc?.documentElement?.addEventListener('pointerleave', onPointerGone);
  win?.addEventListener('blur', onWindowBlur);
  doc?.addEventListener('keydown', onKeyDown);
  doc?.addEventListener('keyup', onKeyUp);
  doc?.addEventListener('visibilitychange', onVisibility);
  canvas.addEventListener('pointerdown', onPointerDown);
  canvas.addEventListener('pointerup', onPointerEnd);
  canvas.addEventListener('pointercancel', onPointerEnd);
  canvas.addEventListener('lostpointercapture', onPointerEnd);
  if (mq) {
    if (typeof mq.addEventListener === 'function') mq.addEventListener('change', onReducedChange);
    else mq.addListener?.(onReducedChange);
  }

  // ---------- events ----------

  function dispatch(): void {
    while (queue.length > 0) {
      const ev = queue.shift()!;
      for (const l of listeners.slice()) {
        try {
          l(ev);
        } catch (err) {
          if (!warned.has(l)) {
            warned.add(l);
            console.warn('[ambientRig] Experience_Event listener threw', err);
          }
        }
      }
    }
  }

  function setMode(next: CameraMode): void {
    if (next === mode) return;
    mode = next;
    queue.push({ type: 'mode-changed' });
  }

  // ---------- mode machine ----------

  function returnTarget(): ReturnTarget {
    return state.reduced ? 'window' : state.paused ? 'hold' : 'glide';
  }

  /** Reduced-motion edge outside `auto` (advanceRig handles it in `auto`). */
  function syncReduced(): void {
    if (reducedPref === state.reduced) return;
    state = { ...state, reduced: reducedPref };
    deps.setMotionScale(reducedPref ? REDUCED_MOTION_SCALE : 1.0, false);
    queue.push({ type: 'reduced-motion' });
  }

  /** Micro-break timeline and exposure outside `auto` (only a cancel ease can still be running). */
  function advanceExposure(step: number): void {
    const mb = advanceMicroBreak(state.microBreak, step);
    if (mb.phaseChanged && mb.state.active) queue.push({ type: 'microbreak-phase', phase: mb.state.phase });
    if (mb.completed) queue.push({ type: 'microbreak-complete' });
    state = { ...state, microBreak: mb.state, exposure: mb.exposure };
  }

  function enterManual(): void {
    if (mode === 'auto') {
      if (state.microBreak.active) api.cancelMicroBreak(); // Requirement 8.3
      // The glide restarts from rest on return ('glide' sets full gain; 'hold'/'window' ramp).
      state = { ...state, speed: 0, gain: 0, gainRamp: null };
      settleY = pose.y; // Requirement 8.9
    }
    manual = createManualState({ position: { x: pose.x, y: pose.y, z: pose.z }, yaw: pose.yaw, pitch: pose.pitch }, ctx);
    if (mode === 'returning' && settleY === null && Math.abs(manual.y - pose.y) > 1e-9) settleY = pose.y;
    ret = null;
    fadeRejoin = null;
    setMode('manual');
  }

  function planReturn(from: ManualState): void {
    ret = createReturnState(from, spline, returnTarget());
    fadeRejoin =
      ret.target === 'window' && ret.duration > REDUCED_FADE_REJOIN_S
        ? { elapsed: 0, fromExposure: state.exposure }
        : null;
  }

  function stepManual(input: ManualInput, step: number): void {
    const out = advanceManual(manual!, input, step, ctx);
    manual = out.state;
    let y = out.position.y;
    if (settleY !== null && step > 0) {
      const floor = Math.max(terrainH(out.position.x, out.position.z) + MANUAL_EYE_MIN, MANUAL_WATER_MIN_Y);
      const next = Math.min(Math.max(moveToward(settleY, y, ENTRY_SETTLE_RATE * step), floor), Math.max(settleY, y));
      if (Math.abs(next - y) <= 1e-9) settleY = null;
      else {
        settleY = next;
        y = next;
      }
    } else if (settleY !== null) {
      y = settleY;
    }
    writePose(out.position.x, y, out.position.z, out.yaw, out.pitch, state.exposure);
    if (manual.idleSec >= MANUAL_IDLE_S) {
      settleY = null;
      planReturn({ ...manual, y });
      setMode('returning'); // Requirement 8.5
    }
  }

  function stepReturn(step: number): void {
    // Replan from the current pose when pause or reduced motion changed the target.
    if (!fadeRejoin && ret && ret.target !== returnTarget()) {
      planReturn({ x: pose.x, y: pose.y, z: pose.z, yaw: pose.yaw, pitch: pose.pitch, speedF: 0, speedS: 0, idleSec: 0 });
    }
    const r = ret!;
    if (fadeRejoin) {
      // Requirement 8.10: Fade_Cut instead of a long reduced-motion ease.
      const elapsed = fadeRejoin.elapsed + step;
      if (elapsed >= FADE_DOWN_S) {
        state = {
          ...rigStateFromReturn(state, r, spline),
          fadeCut: { phase: 'up', elapsed: 0, fromExposure: fadeRejoin.fromExposure },
          exposure: FADE_DARK_EXPOSURE,
        };
        writePose(state.position.x, state.position.y, state.position.z, state.viewYaw, state.viewPitch, FADE_DARK_EXPOSURE);
        finishReturn();
        return;
      }
      fadeRejoin = { ...fadeRejoin, elapsed };
      const k = smootherstep01(elapsed / FADE_DOWN_S);
      const exposure = fadeRejoin.fromExposure + (FADE_DARK_EXPOSURE - fadeRejoin.fromExposure) * k;
      writePose(pose.x, pose.y, pose.z, pose.yaw, pose.pitch, exposure);
      return;
    }
    const out = advanceReturn(r, spline, step);
    ret = out.state;
    writePose(out.position.x, out.position.y, out.position.z, out.yaw, out.pitch, state.exposure);
    if (out.done) {
      state = rigStateFromReturn(state, out.state, spline); // Requirement 8.7: no jump, keeps flags
      finishReturn();
    }
  }

  function finishReturn(): void {
    manual = null;
    ret = null;
    fadeRejoin = null;
    settleY = null;
    setMode('auto');
  }

  function stepAuto(dt: number): void {
    const input: RigInput = { pointer, pointerMoved, reduced: reducedPref };
    const out = advanceRig(spline, state, input, dt);
    state = out.state;
    writePose(out.position.x, out.position.y, out.position.z, out.yaw, out.pitch, out.exposure);
    if (out.motionScale !== null) deps.setMotionScale(out.motionScale, false);
    for (const e of out.events) queue.push(e.phase ? { type: e.type, phase: e.phase } : { type: e.type });
  }

  // ---------- frame update ----------

  function update(dt: number, _tSec: number): void {
    if (!driven) return; // spec 03 Requirement 10.2: manual poses survive stopLoop()
    if (mq) reducedPref = mq.matches; // read the preference once per frame
    const step = clampDt(dt);
    const input = takeManualInput();

    // Transitions into `manual` (Requirement 8.2). Not during a Fade_Cut (auto) or a fade rejoin.
    if (input.active) {
      if ((mode === 'auto' && !state.fadeCut) || (mode === 'returning' && !fadeRejoin)) enterManual();
    }

    if (mode === 'auto') {
      stepAuto(dt);
    } else {
      syncReduced();
      advanceExposure(step);
      if (mode === 'manual') stepManual(input, step);
      else stepReturn(step);
    }
    pointerMoved = false; // parallax only in `auto` (Requirement 9.5)
    dispatch();
  }

  // ---------- Experience_API ----------

  const api: ExperienceApi = {
    setGlidePaused(paused: boolean): void {
      const next = setPaused(state, paused);
      if (next === state) return; // spec 03 Requirement 6.3
      state = next;
      queue.push({ type: 'glide-paused' });
    },
    isGlidePaused(): boolean {
      return state.paused;
    },
    /** No-op outside `auto`: a micro-break is a guided pause of the glide. */
    startMicroBreak(): void {
      if (mode !== 'auto') return;
      const next = startRigMicroBreak(state);
      if (next === state) return; // spec 03 Requirement 8.10
      state = next;
      queue.push({ type: 'microbreak-start' });
      queue.push({ type: 'microbreak-phase', phase: next.microBreak.phase });
    },
    cancelMicroBreak(): void {
      const next = cancelRigMicroBreak(state);
      if (next === state) return; // spec 03 Requirement 8.10
      state = next;
      queue.push({ type: 'microbreak-cancel' });
    },
    getState(): ExperienceState {
      const mb = state.microBreak;
      const arc = mode === 'auto' ? state.arc : nearestArc(spline, pose.x, pose.z);
      return {
        paused: state.paused,
        reduced: state.reduced,
        mode,
        speed: state.speed,
        arcFraction: spline.length > 0 ? arc / spline.length : 0,
        exposure: mode === 'auto' ? state.exposure : pose.exposure,
        microBreak: {
          active: mb.active,
          phase: mb.phase,
          elapsed: mb.elapsed,
          remaining: mb.active ? Math.max(0, MB_TOTAL_S - mb.elapsed) : 0,
        },
      };
    },
    subscribe(listener: Listener): () => void {
      listeners.push(listener);
      return () => {
        const i = listeners.indexOf(listener);
        if (i >= 0) listeners.splice(i, 1);
      };
    },
  };

  const dispose = once(() => {
    win?.removeEventListener('pointermove', onPointerMove);
    doc?.documentElement?.removeEventListener('pointerleave', onPointerGone);
    win?.removeEventListener('blur', onWindowBlur);
    doc?.removeEventListener('keydown', onKeyDown);
    doc?.removeEventListener('keyup', onKeyUp);
    doc?.removeEventListener('visibilitychange', onVisibility);
    canvas.removeEventListener('pointerdown', onPointerDown);
    canvas.removeEventListener('pointerup', onPointerEnd);
    canvas.removeEventListener('pointercancel', onPointerEnd);
    canvas.removeEventListener('lostpointercapture', onPointerEnd);
    if (canvas.style) canvas.style.touchAction = prevTouchAction;
    if (mq) {
      if (typeof mq.removeEventListener === 'function') mq.removeEventListener('change', onReducedChange);
      else mq.removeListener?.(onReducedChange);
    }
    clearManualInput();
    listeners.length = 0;
    queue.length = 0;
    driven = false;
  });

  return {
    ...api,
    api,
    /** The exposure of the last written pose (the boot pose before the first driven frame). */
    get rigExposure(): number {
      return pose.exposure;
    },
    setDriven(d: boolean): void {
      driven = d;
      if (!d) clearManualInput(); // input is ignored entirely while not driven
    },
    update,
    dispose,
  };
}
