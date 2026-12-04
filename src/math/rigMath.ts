/**
 * Rig state advance for the passive ambient camera of Little Nature.
 * One call to `advanceRig` moves the glide along the camera spline, smooths the look target,
 * runs the rate- and acceleration-limited view follower, the critically damped pointer parallax,
 * the reduced-motion Fade_Cut and the Micro_Break timeline, and returns the camera pose
 * (position, yaw, pitch; never roll) and the renderer exposure.
 *
 * Conventions: yaw is the rotation about world +Y with yaw 0 looking toward -Z (three.js camera
 * default), so the forward vector is (-sin(yaw) cos(pitch), sin(pitch), -cos(yaw) cos(pitch)).
 * Pitch is positive when looking up. Angles are radians.
 *
 * Pure: no `three`, DOM, clock or random source. Every output depends only on the state,
 * the input and the frame delta.
 */
import {
  CAM_MIN_ABOVE_TERRAIN,
  GAZE_DROP,
  KNOTS_PER_SEGMENT,
  LOOK_AHEAD,
  WINDOW_VIEW,
  WINDOW_VIEW_ARC,
  cruiseSpeed,
  knotArc,
  sampleSplineByArc,
  smootherstep01,
  wrapArc,
  type SplineData,
  type Vec3,
} from './cameraMath';
import {
  MB_EXPOSURE_BASELINE,
  advanceMicroBreak,
  cancelMicroBreak,
  createMicroBreakState,
  startMicroBreak,
  type MicroBreakPhase,
  type MicroBreakState,
} from './microBreak';
import { CORRIDOR_BOOT, CORRIDOR_BOOT_INDEX, CORRIDOR_MIN_WATER_HEADROOM } from './cameraCorridor';
import { WATER_Y, terrainH } from './terrainHeight';

export { LOOK_AHEAD, GAZE_DROP };

const DEG = Math.PI / 180;

export const MAX_DT = 0.05;
export const BOOT_RAMP_S = 3.0;
export const PAUSE_RAMP_S = 1.2;
export const RESUME_RAMP_S = 3.0;
/** Gain ramp to 0 during the Micro_Break settle phase. */
export const MB_SETTLE_RAMP_S = 12.0;
/** Gain ramp to 1 during the Micro_Break resume phase. */
export const MB_RESUME_RAMP_S = 6.0;
/** Gain ramp to 1 after a Micro_Break cancel. */
export const MB_CANCEL_RAMP_S = 3.0;
export const SPEED_ACCEL_MAX = 1.1; // units/s^2
export const LOOK_SMOOTH_TAU = 1.0; // seconds
export const YAW_RATE_MAX = 12 * DEG; // rad/s (path)
export const PITCH_RATE_MAX = 12 * DEG;
export const VIEW_RATE_MAX = 20 * DEG; // rad/s (path + parallax)
export const ANGULAR_ACCEL_MAX = 30 * DEG; // rad/s^2
export const PATH_PITCH_MIN = -10 * DEG;
export const PATH_PITCH_MAX = 6 * DEG;
export const VIEW_PITCH_MIN = -14 * DEG;
export const VIEW_PITCH_MAX = 10 * DEG;
export const PARALLAX_YAW_MAX = 8 * DEG;
export const PARALLAX_PITCH_MAX = 4 * DEG;
export const PARALLAX_OMEGA = 2.5; // rad/s, critically damped
export const PARALLAX_RATE_MAX = 8 * DEG;
export const POINTER_IDLE_S = 3.0;
export const REDUCED_MOTION_SCALE = 0.35;
export const FADE_DOWN_S = 1.5;
export const FADE_UP_S = 1.5;
export const FADE_DARK_EXPOSURE = 0.1;

/**
 * View follower tuning. The follower approaches the desired angle with a rate that is the
 * minimum of the rate cap, a braking profile sqrt(2 * a * |e|) using half the acceleration cap
 * (so it decelerates before arriving instead of overshooting), and a linear term near the target
 * (so it settles without chatter).
 */
const FOLLOW_BRAKE_ACCEL = 0.5 * ANGULAR_ACCEL_MAX;
const FOLLOW_GAIN = 3.0; // 1/s

export interface GainRamp {
  readonly from: number;
  readonly to: number;
  readonly duration: number;
  readonly elapsed: number;
}

export interface ParallaxState {
  readonly yaw: number;
  readonly pitch: number;
  readonly yawVel: number;
  readonly pitchVel: number;
}

export interface FadeCut {
  /** 'down' eases exposure to FADE_DARK_EXPOSURE; the cut happens at its end; 'up' eases back. */
  readonly phase: 'down' | 'up';
  readonly elapsed: number;
  /** Exposure when the fade started (start of the 'down' ease). */
  readonly fromExposure: number;
}

export interface RigState {
  /** Arc_Length in [0, SPLINE_LENGTH). */
  readonly arc: number;
  /** Glide speed in units/s, in [0, CRUISE_PROSPECT]. */
  readonly speed: number;
  /** Glide_Gain in [0, 1]. */
  readonly gain: number;
  readonly gainRamp: GainRamp | null;
  /** Smoothed Look_Target. */
  readonly lookTarget: Vec3;
  /** Path_Yaw (wrapped to (-pi, pi]) and Path_Pitch. */
  readonly yaw: number;
  readonly pitch: number;
  readonly yawRate: number;
  readonly pitchRate: number;
  readonly parallax: ParallaxState;
  readonly parallaxTarget: { readonly yaw: number; readonly pitch: number };
  readonly pointerIdleSec: number;
  readonly reduced: boolean;
  readonly fadeCut: FadeCut | null;
  readonly exposure: number;
  readonly microBreak: MicroBreakState;
  readonly paused: boolean;
  /** Last written camera pose (View_Yaw, View_Pitch, position). */
  readonly position: Vec3;
  readonly viewYaw: number;
  readonly viewPitch: number;
}

export interface RigInput {
  readonly pointer: { readonly x: number; readonly y: number } | null;
  readonly pointerMoved: boolean;
  readonly reduced: boolean;
}

export type RigEventType = 'reduced-motion' | 'microbreak-phase' | 'microbreak-complete';

export interface RigEvent {
  readonly type: RigEventType;
  readonly phase?: MicroBreakPhase;
}

export interface RigOutput {
  readonly state: RigState;
  readonly position: Vec3;
  /** View_Yaw. */
  readonly yaw: number;
  /** View_Pitch. */
  readonly pitch: number;
  readonly exposure: number;
  readonly events: readonly RigEvent[];
  /** True on the single frame on which a Fade_Cut moves the camera to the Window_View. */
  readonly cut: boolean;
  /** Motion scale to forward to wind and fauna (eased) on a reduced-motion edge, else null. */
  readonly motionScale: number | null;
}

// ---------- small helpers ----------

const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);

/** Wraps an angle to (-pi, pi]. */
export function wrapAngle(a: number): number {
  const TAU = 2 * Math.PI;
  let w = a - Math.floor(a / TAU) * TAU; // [0, TAU)
  if (w > Math.PI) w -= TAU;
  return w;
}

const moveToward = (v: number, target: number, maxStep: number): number =>
  v + clamp(target - v, -maxStep, maxStep);

/** Yaw and pitch that look from `from` toward `to`; null when the direction is degenerate. */
export function anglesToward(from: Vec3, to: Vec3): { yaw: number; pitch: number } | null {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const dz = to.z - from.z;
  const h = Math.hypot(dx, dz);
  if (!(h > 1e-6) || !Number.isFinite(dy)) return null;
  return { yaw: Math.atan2(-dx, -dz), pitch: Math.atan2(dy, h) };
}

/** Point LOOK_AHEAD units along the view direction (yaw, pitch) from `p`. */
function lookPoint(p: Vec3, yaw: number, pitch: number): Vec3 {
  const c = Math.cos(pitch);
  return {
    x: p.x - Math.sin(yaw) * c * LOOK_AHEAD,
    y: p.y + Math.sin(pitch) * LOOK_AHEAD,
    z: p.z - Math.cos(yaw) * c * LOOK_AHEAD,
  };
}

/** Spline position with the height guard (terrain and water headroom). */
export function guardedPosition(spline: SplineData, arc: number): Vec3 {
  const p = sampleSplineByArc(spline, arc);
  const y = Math.max(p.y, terrainH(p.x, p.z) + CAM_MIN_ABOVE_TERRAIN, WATER_Y + CORRIDOR_MIN_WATER_HEADROOM);
  return y === p.y ? p : { x: p.x, y, z: p.z };
}

/**
 * One axis of the view follower. `error` is desired - angle (already wrapped for yaw).
 * |rate'| <= rateMax and |rate' - rate| <= ANGULAR_ACCEL_MAX * dt.
 */
function followRate(rate: number, error: number, rateMax: number, dt: number): number {
  const mag = Math.abs(error);
  const want = Math.sign(error) * Math.min(rateMax, Math.sqrt(2 * FOLLOW_BRAKE_ACCEL * mag), FOLLOW_GAIN * mag);
  const next = moveToward(rate, want, ANGULAR_ACCEL_MAX * dt);
  return clamp(next, -rateMax, rateMax);
}

/**
 * Critically damped spring step for one parallax axis with rate and box clamps.
 * Uses the exact solution over dt, e(t) = (e0 + (v0 + w e0) t) exp(-w t), so it neither overshoots
 * nor decays slower than the continuous spring at any frame delta.
 */
function springAxis(off: number, vel: number, target: number, box: number, dt: number): [number, number] {
  const w = PARALLAX_OMEGA;
  const e0 = off - target;
  const c = vel + w * e0;
  const decay = Math.exp(-w * dt);
  let v = (vel - w * c * dt) * decay;
  v = clamp(v, -PARALLAX_RATE_MAX, PARALLAX_RATE_MAX);
  const eExact = target + (e0 + c * dt) * decay;
  // The per-frame offset change also respects the rate cap.
  const maxStep = PARALLAX_RATE_MAX * dt;
  let o = off + clamp(eExact - off, -maxStep, maxStep);
  if (o > box || o < -box) {
    o = clamp(o, -box, box);
    v = 0;
  }
  return [o, v];
}

const ZERO_PARALLAX: ParallaxState = Object.freeze({ yaw: 0, pitch: 0, yawVel: 0, pitchVel: 0 });
const ZERO_TARGET = Object.freeze({ yaw: 0, pitch: 0 });

/** Parallax target for a pointer in normalized device coordinates, clamped to the box. */
export function parallaxTargetFromPointer(x: number, y: number): { yaw: number; pitch: number } {
  return {
    yaw: clamp(-x * PARALLAX_YAW_MAX, -PARALLAX_YAW_MAX, PARALLAX_YAW_MAX),
    pitch: clamp(y * PARALLAX_PITCH_MAX, -PARALLAX_PITCH_MAX, PARALLAX_PITCH_MAX),
  };
}

/**
 * Retargets the Gain_Ramp. A running ramp toward the same target is kept unless the new duration is
 * shorter than its remaining time (then it restarts from the current gain, Requirement 6.6).
 * A different target always restarts from the current gain, so the gain stays continuous.
 */
function retargetGain(gain: number, ramp: GainRamp | null, to: number, duration: number): GainRamp | null {
  if (ramp && ramp.to === to) {
    const remaining = ramp.duration - ramp.elapsed;
    return duration < remaining ? { from: gain, to, duration, elapsed: 0 } : ramp;
  }
  if (!ramp && gain === to) return null;
  return { from: gain, to, duration, elapsed: 0 };
}

/** Gain goal and ramp duration from the pause, reduced-motion and Micro_Break state. */
function gainGoal(s: RigState): { to: number; duration: number } {
  if (s.reduced || s.fadeCut) return { to: 0, duration: PAUSE_RAMP_S };
  if (s.paused) return { to: 0, duration: PAUSE_RAMP_S };
  const mb = s.microBreak;
  if (mb.active) {
    if (mb.phase === 'settle') return { to: 0, duration: MB_SETTLE_RAMP_S };
    if (mb.phase === 'still' || mb.phase === 'swell') return { to: 0, duration: PAUSE_RAMP_S };
    return { to: 1, duration: MB_RESUME_RAMP_S };
  }
  if (mb.cancelRamp) return { to: 1, duration: MB_CANCEL_RAMP_S };
  return { to: 1, duration: RESUME_RAMP_S };
}

/** Window_View hold: pose at the window, follower and parallax at rest. */
function windowHold(s: RigState): RigState {
  const p = WINDOW_VIEW.position;
  return {
    ...s,
    arc: WINDOW_VIEW_ARC,
    speed: 0,
    gain: 0,
    gainRamp: null,
    lookTarget: lookPoint(p, WINDOW_VIEW.yaw, WINDOW_VIEW.pitch),
    yaw: wrapAngle(WINDOW_VIEW.yaw),
    pitch: WINDOW_VIEW.pitch,
    yawRate: 0,
    pitchRate: 0,
    parallax: ZERO_PARALLAX,
    parallaxTarget: ZERO_TARGET,
    position: p,
    viewYaw: wrapAngle(WINDOW_VIEW.yaw),
    viewPitch: WINDOW_VIEW.pitch,
  };
}

// ---------- public API ----------

/**
 * Initial rig state. Normally the CORRIDOR_BOOT pose facing the CORRIDOR_BOOT target with a pending
 * Gain_Ramp 0 -> 1 over BOOT_RAMP_S; when `reduced` is true, the Window_View pose with gain 0.
 */
export function createRigState(spline: SplineData, reduced = false): RigState {
  const [bx, by, bz] = CORRIDOR_BOOT.position;
  const [tx, ty, tz] = CORRIDOR_BOOT.target;
  const position: Vec3 = { x: bx, y: by, z: bz };
  const target: Vec3 = { x: tx, y: ty, z: tz };
  const a = anglesToward(position, target) ?? { yaw: 0, pitch: 0 };
  const yaw = wrapAngle(a.yaw);
  const pitch = clamp(a.pitch, PATH_PITCH_MIN, PATH_PITCH_MAX);
  // CORRIDOR_BOOT is corridor control point 2, i.e. spline knot 2 * KNOTS_PER_SEGMENT = 4.
  const bootArc = knotArc(spline, CORRIDOR_BOOT_INDEX * KNOTS_PER_SEGMENT);
  const base: RigState = {
    arc: bootArc,
    speed: 0,
    gain: 0,
    gainRamp: { from: 0, to: 1, duration: BOOT_RAMP_S, elapsed: 0 },
    lookTarget: target,
    yaw,
    pitch,
    yawRate: 0,
    pitchRate: 0,
    parallax: ZERO_PARALLAX,
    parallaxTarget: ZERO_TARGET,
    pointerIdleSec: 0,
    reduced: false,
    fadeCut: null,
    exposure: MB_EXPOSURE_BASELINE,
    microBreak: createMicroBreakState(),
    paused: false,
    position,
    viewYaw: yaw,
    viewPitch: pitch,
  };
  return reduced ? { ...windowHold(base), reduced: true } : base;
}

/** Sets the paused flag; the gain ramp follows on the next advance. Same value -> same state. */
export function setPaused(state: RigState, paused: boolean): RigState {
  return state.paused === paused ? state : { ...state, paused };
}

/** Starts a Micro_Break (no-op while one is active). */
export function startRigMicroBreak(state: RigState): RigState {
  const mb = startMicroBreak(state.microBreak);
  return mb === state.microBreak ? state : { ...state, microBreak: mb };
}

/** Cancels the active Micro_Break, easing the exposure back from the current value (no-op while idle). */
export function cancelRigMicroBreak(state: RigState): RigState {
  const mb = cancelMicroBreak(state.microBreak, state.exposure);
  return mb === state.microBreak ? state : { ...state, microBreak: mb };
}

/**
 * Advances the rig by `dt` seconds (clamped to [0, MAX_DT]; non-finite -> 0). With dt 0 the state
 * and pose are returned unchanged.
 */
export function advanceRig(spline: SplineData, state: RigState, input: RigInput, dt: number): RigOutput {
  const step = Number.isFinite(dt) ? clamp(dt, 0, MAX_DT) : 0;
  if (step === 0) {
    return {
      state,
      position: state.position,
      yaw: state.viewYaw,
      pitch: state.viewPitch,
      exposure: state.exposure,
      events: [],
      cut: false,
      motionScale: null,
    };
  }

  const events: RigEvent[] = [];
  let motionScale: number | null = null;
  let s: RigState = state;

  // 1. Reduced-motion edge (deferred while a Fade_Cut runs, Requirement 7.7) and Fade_Cut advance.
  const wantReduced = input.reduced === true;
  if (!s.fadeCut && wantReduced !== s.reduced) {
    if (wantReduced) {
      s = { ...s, reduced: true, fadeCut: { phase: 'down', elapsed: 0, fromExposure: s.exposure } };
      motionScale = REDUCED_MOTION_SCALE;
    } else {
      // Resume gliding from the Window_View arc; the gain goal below starts the ramp.
      s = { ...s, reduced: false, arc: WINDOW_VIEW_ARC, speed: 0, gain: 0, gainRamp: null };
      motionScale = 1.0;
    }
    events.push({ type: 'reduced-motion' });
  }
  let cut = false;
  let fade: FadeCut | null = s.fadeCut;
  if (fade) {
    const elapsed = fade.elapsed + step;
    if (fade.phase === 'down') {
      if (elapsed >= FADE_DOWN_S) {
        cut = true;
        fade = { phase: 'up', elapsed: 0, fromExposure: fade.fromExposure };
      } else {
        fade = { ...fade, elapsed };
      }
    } else {
      fade = elapsed >= FADE_UP_S ? null : { ...fade, elapsed };
    }
  }

  // 2. Micro-break timeline.
  const mbOut = advanceMicroBreak(s.microBreak, step);
  if (mbOut.phaseChanged && mbOut.state.active) events.push({ type: 'microbreak-phase', phase: mbOut.state.phase });
  if (mbOut.completed) events.push({ type: 'microbreak-complete' });
  s = { ...s, microBreak: mbOut.state };

  // Exposure: the Fade_Cut curve while fading, otherwise the micro-break exposure (baseline when idle).
  let exposure = mbOut.exposure;
  if (fade) {
    if (fade.phase === 'down') {
      const k = smootherstep01(fade.elapsed / FADE_DOWN_S);
      exposure = fade.fromExposure + (FADE_DARK_EXPOSURE - fade.fromExposure) * k;
    } else {
      const k = smootherstep01(fade.elapsed / FADE_UP_S);
      exposure = FADE_DARK_EXPOSURE + (mbOut.exposure - FADE_DARK_EXPOSURE) * k;
    }
  }

  // Hold the Window_View while reduced and not fading down (including the cut frame and the fade up).
  const hold = s.reduced && (cut || !fade || fade.phase === 'up');
  if (hold) {
    const held = windowHold({ ...s, fadeCut: fade, exposure });
    const pointerIdleSec = input.pointerMoved ? 0 : held.pointerIdleSec + step;
    const next: RigState = { ...held, pointerIdleSec };
    return {
      state: next,
      position: next.position,
      yaw: next.viewYaw,
      pitch: next.viewPitch,
      exposure,
      events,
      cut,
      motionScale,
    };
  }

  // 3. Glide gain.
  const goal = gainGoal({ ...s, fadeCut: fade });
  let ramp = retargetGain(s.gain, s.gainRamp, goal.to, goal.duration);
  let gain = s.gain;
  if (ramp) {
    const elapsed = ramp.elapsed + step;
    if (elapsed >= ramp.duration) {
      gain = ramp.to;
      ramp = null;
    } else {
      gain = ramp.from + (ramp.to - ramp.from) * smootherstep01(elapsed / ramp.duration);
      ramp = { ...ramp, elapsed };
    }
  }
  gain = clamp(gain, 0, 1);

  // 4. Speed with acceleration clamp and forward arc advance.
  const mb = s.microBreak;
  const holdStill = mb.active && (mb.phase === 'still' || mb.phase === 'swell');
  const targetSpeed = holdStill ? 0 : cruiseSpeed(spline, s.arc) * gain;
  const speed = Math.max(0, moveToward(s.speed, targetSpeed, SPEED_ACCEL_MAX * step));
  const arc = wrapArc(spline, s.arc + speed * step);
  const position = guardedPosition(spline, arc);

  // 5. Look target smoothing.
  const ahead = sampleSplineByArc(spline, arc + LOOK_AHEAD);
  const k = 1 - Math.exp(-step / LOOK_SMOOTH_TAU);
  const lt = s.lookTarget;
  const lookTarget: Vec3 = {
    x: lt.x + (ahead.x - lt.x) * k,
    y: lt.y + (ahead.y - GAZE_DROP - lt.y) * k,
    z: lt.z + (ahead.z - lt.z) * k,
  };

  // 6. Path yaw and pitch: rate- and acceleration-limited follower with the pitch clamp.
  const desired = anglesToward(position, lookTarget) ?? { yaw: s.yaw, pitch: s.pitch };
  const desiredPitch = clamp(desired.pitch, PATH_PITCH_MIN, PATH_PITCH_MAX);
  const yawRate = followRate(s.yawRate, wrapAngle(desired.yaw - s.yaw), YAW_RATE_MAX, step);
  const yaw = wrapAngle(s.yaw + yawRate * step);
  let pitchRate = followRate(s.pitchRate, desiredPitch - s.pitch, PITCH_RATE_MAX, step);
  let pitch = s.pitch + pitchRate * step;
  if (pitch < PATH_PITCH_MIN || pitch > PATH_PITCH_MAX) {
    pitchRate = moveToward(s.pitchRate, 0, ANGULAR_ACCEL_MAX * step);
    pitch = clamp(s.pitch + pitchRate * step, PATH_PITCH_MIN, PATH_PITCH_MAX);
  }

  // 7. Parallax: target from the pointer (zero while a Fade_Cut runs), idle timer, damped spring.
  let parallaxTarget = s.parallaxTarget;
  let pointerIdleSec = s.pointerIdleSec;
  const p = input.pointer;
  if (fade) {
    parallaxTarget = ZERO_TARGET;
  } else if (p === null) {
    parallaxTarget = ZERO_TARGET;
  } else if (input.pointerMoved && Number.isFinite(p.x) && Number.isFinite(p.y)) {
    parallaxTarget = parallaxTargetFromPointer(p.x, p.y);
  }
  if (input.pointerMoved) pointerIdleSec = 0;
  else pointerIdleSec += step;
  if (pointerIdleSec >= POINTER_IDLE_S) parallaxTarget = ZERO_TARGET;
  const [pYaw, pYawVel] = springAxis(s.parallax.yaw, s.parallax.yawVel, parallaxTarget.yaw, PARALLAX_YAW_MAX, step);
  const [pPitch, pPitchVel] = springAxis(
    s.parallax.pitch, s.parallax.pitchVel, parallaxTarget.pitch, PARALLAX_PITCH_MAX, step,
  );
  const parallax: ParallaxState = { yaw: pYaw, pitch: pPitch, yawVel: pYawVel, pitchVel: pPitchVel };

  // 8. View = path + parallax, view pitch clamp, combined view rate clamp.
  const wantViewYaw = wrapAngle(yaw + pYaw);
  const wantViewPitch = clamp(pitch + pPitch, VIEW_PITCH_MIN, VIEW_PITCH_MAX);
  const dYaw = wrapAngle(wantViewYaw - s.viewYaw);
  const dPitch = wantViewPitch - s.viewPitch;
  const dMag = Math.hypot(dYaw, dPitch);
  const dMax = VIEW_RATE_MAX * step;
  const f = dMag > dMax ? dMax / dMag : 1;
  const viewYaw = wrapAngle(s.viewYaw + dYaw * f);
  const viewPitch = clamp(s.viewPitch + dPitch * f, VIEW_PITCH_MIN, VIEW_PITCH_MAX);

  const next: RigState = {
    ...s,
    arc,
    speed,
    gain,
    gainRamp: ramp,
    lookTarget,
    yaw,
    pitch,
    yawRate,
    pitchRate,
    parallax,
    parallaxTarget,
    pointerIdleSec,
    fadeCut: fade,
    exposure,
    position,
    viewYaw,
    viewPitch,
  };
  return { state: next, position, yaw: viewYaw, pitch: viewPitch, exposure, events, cut, motionScale };
}
