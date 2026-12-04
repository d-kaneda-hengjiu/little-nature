/**
 * Manual look/walk camera kinematics and the idle rejoin to the auto glide (spec 05).
 *
 * Conventions match `rigMath.ts`: yaw is the rotation about world +Y with yaw 0 looking toward -Z,
 * pitch is positive looking up, angles are radians, and roll is never stored or produced.
 *
 * One manual frame (`advanceManual`):
 *   1. look: drag deltas clamped to MANUAL_LOOK_RATE_MAX * dt per axis, pitch clamped;
 *   2. walk: yaw-relative velocity moved toward the target by at most MANUAL_WALK_ACCEL * dt
 *      (as a vector, so the speed never exceeds MANUAL_WALK_SPEED);
 *   3. soft band: inside the last MANUAL_BAND_SOFT units of the walkable band the outward part of
 *      the displacement is damped to zero at MANUAL_BAND_LIMIT;
 *   4. collision: trunk push-out, then a gentle inward band push (hard backstop at
 *      MANUAL_BAND_LIMIT + MANUAL_BAND_TOL), then trunk push-out again; if the result still violates
 *      either constraint the frame keeps the previous (valid) xz position;
 *   5. eye height: terrainH + MANUAL_EYE, never below WATER_Y + CORRIDOR_MIN_WATER_HEADROOM.
 *
 * Pure: no `three`, DOM, clock or random source.
 */
import {
  CAM_MIN_ABOVE_TERRAIN,
  GAZE_DROP,
  LOOK_AHEAD,
  WINDOW_VIEW,
  WINDOW_VIEW_ARC,
  cruiseSpeed,
  sampleSplineByArc,
  smootherstep01,
  wrapArc,
  type SplineData,
  type Vec3,
} from './cameraMath';
import { CORRIDOR_MIN_WATER_HEADROOM, corridorNearest, sampleCorridor } from './cameraCorridor';
import { WATER_Y, smoothstep, terrainH } from './terrainHeight';
import type { TreeSpec } from './floraPlacement';
import {
  MAX_DT,
  PATH_PITCH_MAX,
  PATH_PITCH_MIN,
  VIEW_RATE_MAX,
  anglesToward,
  guardedPosition,
  wrapAngle,
  type RigState,
} from './rigMath';

const DEG = Math.PI / 180;

export const MANUAL_WALK_SPEED = 1.2; // units/s
export const MANUAL_WALK_ACCEL = 2.4; // units/s^2 (reaches walk speed in 0.5 s)
export const MANUAL_LOOK_RATE_MAX = 180 * DEG; // rad/s cap on the applied look change, per axis
export const MANUAL_PITCH_MIN = -40 * DEG;
export const MANUAL_PITCH_MAX = 30 * DEG;
export const MANUAL_EYE = 1.7; // target eye height above terrainH
export const MANUAL_EYE_MIN = 1.4; // = CAM_MIN_ABOVE_TERRAIN
export const MANUAL_EYE_MAX = 2.2;
export const MANUAL_BAND_LIMIT = 16; // max corridorDistance of the walkable band
export const MANUAL_BAND_SOFT = 4; // outward damping starts at BAND_LIMIT - SOFT
export const MANUAL_BAND_TOL = 0.5; // hard backstop: corridorDistance <= LIMIT + TOL
export const MANUAL_TRUNK_CLEARANCE = 0.8; // obstacle radius = flareRadius + this
export const MANUAL_IDLE_S = 20; // idle seconds before the auto rejoin
export const RETURN_RAMP_S = 3.0; // minimum spline rejoin duration (matches the spec 03 ramps)

/** Inward push speed for a viewer beyond MANUAL_BAND_LIMIT (soft, never a snap). */
export const MANUAL_BAND_PUSH_SPEED = 1.0; // units/s
/** Trunk push-out iterations per resolve. */
export const TRUNK_ITERS = 6;
/**
 * Share of VIEW_RATE_MAX the planned rejoin rotation may use at the smootherstep peak (1.875x the
 * average rate) for a fixed target ('hold', 'window'); the rest is rounding headroom. The rate clamp
 * is still hard.
 */
export const RETURN_VIEW_RATE_SHARE = 0.75;
/**
 * Upper bound on the combined yaw/pitch rate of the moving 'glide' target (the along-path look at
 * cruise speed). The measured maximum over the spline is about 6.5 deg/s (pinned by a unit test).
 * A glide rejoin plans its own rotation within VIEW_RATE_MAX minus this, so the view never falls
 * behind and the planned duration is a true upper bound on the rejoin time.
 */
export const RETURN_TARGET_RATE_MAX = 8 * DEG; // rad/s
/** Peak relative speed of the planned rejoin translation (on top of the target's own glide). */
export const RETURN_SPEED_MAX = 1.5; // units/s
/** Peak derivative of smootherstep01: 15/8. */
const SMOOTHERSTEP_PEAK = 1.875;
/** Minimum eye height over open water (shared with the corridor and the auto rig). */
export const MANUAL_WATER_MIN_Y = WATER_Y + CORRIDOR_MIN_WATER_HEADROOM;

/** Band backstop is applied slightly inside LIMIT + TOL so float rounding never crosses it. */
const BAND_HARD = MANUAL_BAND_TOL * 0.9;
const TRUNK_EPS = 1e-9;

export interface TrunkObstacle {
  readonly x: number;
  readonly z: number;
  readonly radius: number;
}

export interface ManualState {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly yaw: number; // wrapped to (-pi, pi]
  readonly pitch: number; // in [MANUAL_PITCH_MIN, MANUAL_PITCH_MAX]; roll is never stored
  readonly speedF: number; // forward speed, units/s
  readonly speedS: number; // strafe speed, units/s, positive = left
  readonly idleSec: number; // seconds since the last manual input
}

/**
 * Manual input for one frame. `forward` and `strafe` are the local move vector (W = +1 forward,
 * A = +1 strafe left); values are clamped to [-1, 1] and the pair to unit length. `lookYaw` and
 * `lookPitch` are the drag-driven angle deltas requested this frame (radians; positive yaw turns
 * left, positive pitch looks up). Non-finite values are treated as 0.
 */
export interface ManualInput {
  readonly forward: number;
  readonly strafe: number;
  readonly lookYaw: number;
  readonly lookPitch: number;
  readonly active: boolean;
}

export interface ManualContext {
  readonly spline: SplineData;
  readonly obstacles: readonly TrunkObstacle[];
  readonly bandLimit: number; // MANUAL_BAND_LIMIT
}

/**
 * Where the rejoin lands: 'glide' follows the spline target while it advances at cruise speed
 * (glide running), 'hold' targets a fixed nearest-arc pose (glide paused), 'window' targets the
 * reduced-motion Window_View.
 */
export type ReturnTarget = 'glide' | 'hold' | 'window';

export interface ReturnState {
  readonly fromX: number;
  readonly fromY: number;
  readonly fromZ: number;
  readonly fromYaw: number;
  readonly fromPitch: number;
  readonly targetArc: number; // current target arc (advances for 'glide')
  readonly elapsed: number; // in [0, duration]
  readonly duration: number; // >= RETURN_RAMP_S, extended for large turns or distances
  readonly target: ReturnTarget;
  readonly turnYaw: number; // planned view offset: wrapped (initial target yaw - fromYaw), fixed
  readonly turnPitch: number; // planned view offset: initial target pitch - fromPitch, fixed
  readonly viewYaw: number; // last written view yaw
  readonly viewPitch: number; // last written view pitch
}

export interface ManualOutput {
  readonly state: ManualState;
  readonly position: Vec3;
  readonly yaw: number;
  readonly pitch: number;
}

export interface ReturnOutput {
  readonly state: ReturnState;
  readonly position: Vec3;
  readonly yaw: number;
  readonly pitch: number;
  readonly done: boolean;
}

// ---------- helpers ----------

const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);
const finiteOr0 = (v: number): number => (Number.isFinite(v) ? v : 0);
const stepOf = (dt: number): number => (Number.isFinite(dt) ? clamp(dt, 0, MAX_DT) : 0);

/** Eye height at (x, z): terrainH + MANUAL_EYE, raised to the water headroom over the creek. */
export function manualEyeY(x: number, z: number): number {
  return Math.max(terrainH(x, z) + MANUAL_EYE, MANUAL_WATER_MIN_Y);
}

/** Moves (x, z) along the ray from its nearest corridor point so its corridor distance is `target` (<=). */
function projectFromCorridor(x: number, z: number, u: number, d: number, target: number): { x: number; z: number } {
  const q = sampleCorridor(u);
  const f = target / d;
  return { x: q.x + (x - q.x) * f, z: q.z + (z - q.z) * f };
}

/** True iff (x, z) lies within the band backstop and outside every trunk disc. */
export function manualPositionOk(x: number, z: number, ctx: ManualContext): boolean {
  if (!Number.isFinite(x) || !Number.isFinite(z)) return false;
  if (corridorNearest(x, z).distance > ctx.bandLimit + MANUAL_BAND_TOL) return false;
  for (const o of ctx.obstacles) if (Math.hypot(x - o.x, z - o.z) < o.radius - 1e-7) return false;
  return true;
}

/** Path (view) angles of the auto rig at rest at `arc`: looking at the gaze-dropped ahead point. */
function pathAngles(spline: SplineData, arc: number, position: Vec3): { yaw: number; pitch: number; look: Vec3 } {
  const ahead = sampleSplineByArc(spline, arc + LOOK_AHEAD);
  const look: Vec3 = { x: ahead.x, y: ahead.y - GAZE_DROP, z: ahead.z };
  const a = anglesToward(position, look) ?? { yaw: 0, pitch: 0 };
  return { yaw: wrapAngle(a.yaw), pitch: clamp(a.pitch, PATH_PITCH_MIN, PATH_PITCH_MAX), look };
}

/** Target pose of a rejoin at `arc`. */
function targetPose(spline: SplineData, target: ReturnTarget, arc: number): { position: Vec3; yaw: number; pitch: number } {
  if (target === 'window') {
    return { position: WINDOW_VIEW.position, yaw: wrapAngle(WINDOW_VIEW.yaw), pitch: WINDOW_VIEW.pitch };
  }
  const position = guardedPosition(spline, arc);
  const a = pathAngles(spline, arc, position);
  return { position, yaw: a.yaw, pitch: a.pitch };
}

// ---------- obstacles and constraints ----------

/** One push-out disc per tree: radius = flareRadius + MANUAL_TRUNK_CLEARANCE. */
export function buildTrunkObstacles(trees: readonly TreeSpec[]): TrunkObstacle[] {
  return trees.map((t) => Object.freeze({ x: t.x, z: t.z, radius: t.flareRadius + MANUAL_TRUNK_CLEARANCE }));
}

/**
 * Hard band backstop: a point beyond `bandLimit` from the corridor polyline moves straight toward
 * its nearest polyline point onto the `bandLimit` contour (corridorDistance(result) <= bandLimit).
 */
export function resolveBand(x: number, z: number, bandLimit: number): { x: number; z: number } {
  const n = corridorNearest(x, z);
  if (!(n.distance > bandLimit)) return { x, z };
  return projectFromCorridor(x, z, n.u, n.distance, bandLimit);
}

/**
 * Pushes (x, z) radially out of the most deeply penetrated trunk disc, up to TRUNK_ITERS times,
 * stopping as soon as no disc is penetrated. Disjoint discs always resolve in one step; for
 * touching or overlapping discs the caller checks the result (see `advanceManual`).
 */
export function resolveTrunks(x: number, z: number, obstacles: readonly TrunkObstacle[]): { x: number; z: number } {
  let px = x;
  let pz = z;
  for (let iter = 0; iter < TRUNK_ITERS; iter++) {
    let worst: TrunkObstacle | null = null;
    let depth = 0;
    for (const o of obstacles) {
      const pen = o.radius - Math.hypot(px - o.x, pz - o.z);
      if (pen > depth) {
        depth = pen;
        worst = o;
      }
    }
    if (!worst) break;
    const dx = px - worst.x;
    const dz = pz - worst.z;
    const len = Math.hypot(dx, dz);
    const r = worst.radius * (1 + TRUNK_EPS);
    if (len > 1e-12) {
      px = worst.x + (dx / len) * r;
      pz = worst.z + (dz / len) * r;
    } else {
      px = worst.x + r;
      pz = worst.z;
    }
  }
  return { x: px, z: pz };
}

// ---------- manual state ----------

/**
 * Seeds a manual state from a camera pose: yaw wrapped, pitch clamped, speeds and idle 0. With a
 * context the xz position is resolved out of the trunk discs and into the band, so every state
 * reachable from it satisfies the manual invariants. The eye height is set to `manualEyeY`.
 */
export function createManualState(
  from: { position: Vec3; yaw: number; pitch: number },
  ctx?: ManualContext,
): ManualState {
  let x = finiteOr0(from.position.x);
  let z = finiteOr0(from.position.z);
  if (ctx) {
    ({ x, z } = resolveTrunks(x, z, ctx.obstacles));
    ({ x, z } = resolveBand(x, z, ctx.bandLimit));
    ({ x, z } = resolveTrunks(x, z, ctx.obstacles));
  }
  return {
    x,
    y: manualEyeY(x, z),
    z,
    yaw: wrapAngle(finiteOr0(from.yaw)),
    pitch: clamp(finiteOr0(from.pitch), MANUAL_PITCH_MIN, MANUAL_PITCH_MAX),
    speedF: 0,
    speedS: 0,
    idleSec: 0,
  };
}

/**
 * Advances the manual camera by `dt` (clamped to [0, MAX_DT]; non-finite or <= 0 -> no change).
 * See the module header for the step order and invariants.
 */
export function advanceManual(state: ManualState, input: ManualInput, dt: number, ctx: ManualContext): ManualOutput {
  const step = stepOf(dt);
  if (step === 0) {
    return { state, position: { x: state.x, y: state.y, z: state.z }, yaw: state.yaw, pitch: state.pitch };
  }

  // 1. Look.
  const rate = MANUAL_LOOK_RATE_MAX * step;
  const yaw = wrapAngle(state.yaw + clamp(finiteOr0(input.lookYaw), -rate, rate));
  const pitch = clamp(state.pitch + clamp(finiteOr0(input.lookPitch), -rate, rate), MANUAL_PITCH_MIN, MANUAL_PITCH_MAX);

  // 2. Walk: vector move-toward, so |v'| <= max(|v|, |target|) <= MANUAL_WALK_SPEED and each component
  //    changes by at most MANUAL_WALK_ACCEL * dt.
  let mf = clamp(finiteOr0(input.forward), -1, 1);
  let ms = clamp(finiteOr0(input.strafe), -1, 1);
  const mLen = Math.hypot(mf, ms);
  if (mLen > 1) {
    mf /= mLen;
    ms /= mLen;
  }
  const tf = mf * MANUAL_WALK_SPEED;
  const ts = ms * MANUAL_WALK_SPEED;
  const ef = tf - state.speedF;
  const es = ts - state.speedS;
  const eLen = Math.hypot(ef, es);
  const maxDv = MANUAL_WALK_ACCEL * step;
  const g = eLen > maxDv ? maxDv / eLen : 1;
  const speedF = state.speedF + ef * g;
  const speedS = state.speedS + es * g;

  // Ground unit vectors for the new yaw: forward (-sin, -cos), left (-cos, +sin).
  const sy = Math.sin(yaw);
  const cy = Math.cos(yaw);
  let dx = (-sy * speedF - cy * speedS) * step;
  let dz = (-cy * speedF + sy * speedS) * step;

  // 3. Soft band: damp the outward displacement over the last MANUAL_BAND_SOFT units.
  const limit = ctx.bandLimit;
  const n0 = corridorNearest(state.x, state.z);
  if (n0.distance > limit - MANUAL_BAND_SOFT && n0.distance > 1e-9) {
    const q = sampleCorridor(n0.u);
    const nx = (state.x - q.x) / n0.distance;
    const nz = (state.z - q.z) / n0.distance;
    const out = dx * nx + dz * nz;
    if (out > 0) {
      const f = smoothstep(limit - MANUAL_BAND_SOFT, limit, n0.distance);
      dx -= nx * out * f;
      dz -= nz * out * f;
    }
  }

  // 4. Collision: trunks, soft inward band push with the hard backstop, trunks again.
  let { x, z } = resolveTrunks(state.x + dx, state.z + dz, ctx.obstacles);
  const n1 = corridorNearest(x, z);
  if (n1.distance > limit) {
    const target = clamp(n1.distance - MANUAL_BAND_PUSH_SPEED * step, limit, limit + BAND_HARD);
    ({ x, z } = projectFromCorridor(x, z, n1.u, n1.distance, target));
    ({ x, z } = resolveTrunks(x, z, ctx.obstacles));
  }
  if (!manualPositionOk(x, z, ctx)) {
    // Rare corner (overlapping discs at the band edge): keep the previous valid position.
    x = state.x;
    z = state.z;
  }

  // 5. Eye height and idle timer.
  const y = manualEyeY(x, z);
  const idleSec = input.active ? 0 : state.idleSec + step;

  const next: ManualState = { x, y, z, yaw, pitch, speedF, speedS, idleSec };
  return { state: next, position: { x, y, z }, yaw, pitch };
}

// ---------- rejoin ----------

/** Arc of the spline sample nearest to (x, z) in xz, refined on the adjacent sample intervals. */
export function nearestArc(spline: SplineData, x: number, z: number): number {
  const S = spline.samples;
  const A = spline.arcTable;
  const last = S.length - 1; // closing sample equals sample 0
  let best = Infinity;
  let bi = 0;
  for (let i = 0; i < last; i++) {
    const p = S[i]!;
    const d = (p.x - x) ** 2 + (p.z - z) ** 2;
    if (d < best) {
      best = d;
      bi = i;
    }
  }
  let bestArc = A[bi]!;
  // Refine on the intervals [bi - 1, bi] and [bi, bi + 1] (wrapping through the closing sample).
  for (const i0 of [bi === 0 ? last - 1 : bi - 1, bi]) {
    const p = S[i0]!;
    const q = S[i0 + 1]!;
    const ex = q.x - p.x;
    const ez = q.z - p.z;
    const len2 = ex * ex + ez * ez;
    if (!(len2 > 0)) continue;
    const t = clamp(((x - p.x) * ex + (z - p.z) * ez) / len2, 0, 1);
    const d = (p.x + ex * t - x) ** 2 + (p.z + ez * t - z) ** 2;
    if (d < best) {
      best = d;
      bestArc = A[i0]! + (A[i0 + 1]! - A[i0]!) * t;
    }
  }
  return wrapArc(spline, bestArc);
}

/**
 * Plans the rejoin from a manual pose. The target arc is the nearest spline arc ('glide', 'hold')
 * or the Window_View arc ('window'). The planned turn (turnYaw, turnPitch) is the wrapped offset
 * from the manual view to the initial target view; `angle` is its magnitude. The duration is
 * RETURN_RAMP_S, extended so the smootherstep peak rotation stays within the view budget and the
 * peak relative translation within RETURN_SPEED_MAX:
 * duration = max(3, 1.875 * angle / budget, 1.875 * distance / 1.5), where the budget is
 * RETURN_VIEW_RATE_SHARE * VIEW_RATE_MAX (15 deg/s) for a fixed target and
 * min(15, VIEW_RATE_MAX - RETURN_TARGET_RATE_MAX) = 12 deg/s for 'glide'. A 180 deg turn therefore
 * takes 22.5 s to a fixed target and about 28.1 s to the glide; a 16-unit walk-back 20 s.
 */
export function createReturnState(from: ManualState, spline: SplineData, target: ReturnTarget = 'glide'): ReturnState {
  const targetArc = target === 'window' ? WINDOW_VIEW_ARC : nearestArc(spline, from.x, from.z);
  const t = targetPose(spline, target, targetArc);
  const turnYaw = wrapAngle(t.yaw - from.yaw);
  const turnPitch = t.pitch - from.pitch;
  const angle = Math.hypot(turnYaw, turnPitch);
  const dist = Math.hypot(t.position.x - from.x, t.position.y - from.y, t.position.z - from.z);
  const fixedBudget = RETURN_VIEW_RATE_SHARE * VIEW_RATE_MAX;
  const budget = target === 'glide' ? Math.min(fixedBudget, VIEW_RATE_MAX - RETURN_TARGET_RATE_MAX) : fixedBudget;
  const duration = Math.max(
    RETURN_RAMP_S,
    (SMOOTHERSTEP_PEAK * angle) / budget,
    (SMOOTHERSTEP_PEAK * dist) / RETURN_SPEED_MAX,
  );
  return {
    fromX: from.x,
    fromY: from.y,
    fromZ: from.z,
    fromYaw: from.yaw,
    fromPitch: from.pitch,
    targetArc,
    elapsed: 0,
    duration,
    target,
    turnYaw,
    turnPitch,
    viewYaw: from.yaw,
    viewPitch: from.pitch,
  };
}

/**
 * Advances the rejoin by `dt` (clamped to [0, MAX_DT]; non-finite or <= 0 -> no change, the pose of
 * the current state). The position blends from the manual pose to the (advancing) target with
 * smootherstep and the auto rig's height guard. The desired view is the current target view minus
 * the remaining share (1 - k) of the fixed planned turn, so it is continuous even when the moving
 * target passes the antipode of the manual view (re-wrapping a moving offset would flip the turn
 * direction there). The view chases it with the combined rotation clamped to VIEW_RATE_MAX * dt;
 * the planned budget keeps the desired rate below the clamp, so the view reaches the target on the
 * frame the ramp elapses. `done` is true once the ramp has elapsed and the view has reached the
 * target; the pose then equals the auto rig pose at `targetArc` exactly.
 */
export function advanceReturn(state: ReturnState, spline: SplineData, dt: number): ReturnOutput {
  const step = stepOf(dt);
  if (step === 0) {
    const k0 = smootherstep01(state.elapsed / state.duration);
    const pose = returnPose(state, spline, k0);
    return { state, position: pose, yaw: state.viewYaw, pitch: state.viewPitch, done: false };
  }
  const speed = state.target === 'glide' ? cruiseSpeed(spline, state.targetArc) : 0;
  const targetArc = state.target === 'window' ? state.targetArc : wrapArc(spline, state.targetArc + speed * step);
  const elapsed = Math.min(state.duration, state.elapsed + step);
  const k = smootherstep01(elapsed / state.duration);
  const t = targetPose(spline, state.target, targetArc);

  // View: target view minus the remaining planned turn, chased under the combined view-rate cap.
  const wantYaw = wrapAngle(t.yaw - (1 - k) * state.turnYaw);
  const wantPitch = t.pitch - (1 - k) * state.turnPitch;
  const dYaw = wrapAngle(wantYaw - state.viewYaw);
  const dPitch = wantPitch - state.viewPitch;
  const dMag = Math.hypot(dYaw, dPitch);
  const dMax = VIEW_RATE_MAX * step;
  let viewYaw: number;
  let viewPitch: number;
  let reached = false;
  if (dMag <= dMax) {
    viewYaw = wantYaw;
    viewPitch = wantPitch;
    reached = k === 1;
  } else {
    const f = dMax / dMag;
    viewYaw = wrapAngle(state.viewYaw + dYaw * f);
    viewPitch = state.viewPitch + dPitch * f;
  }
  const done = elapsed >= state.duration && reached;
  if (done) {
    // Exact hand-over angles (differs from the blended value by float rounding only).
    viewYaw = t.yaw;
    viewPitch = t.pitch;
  }
  const next: ReturnState = { ...state, targetArc, elapsed, viewYaw, viewPitch };
  const position = done ? t.position : returnPose(next, spline, k);
  return { state: next, position, yaw: viewYaw, pitch: viewPitch, done };
}

/** Blended rejoin position at weight k, with the auto rig's terrain and water height guard. */
function returnPose(state: ReturnState, spline: SplineData, k: number): Vec3 {
  if (k <= 0) return { x: state.fromX, y: state.fromY, z: state.fromZ };
  const t = targetPose(spline, state.target, state.targetArc).position;
  if (k >= 1) return t;
  const x = state.fromX + (t.x - state.fromX) * k;
  const z = state.fromZ + (t.z - state.fromZ) * k;
  const yLerp = state.fromY + (t.y - state.fromY) * k;
  const y = Math.max(yLerp, terrainH(x, z) + CAM_MIN_ABOVE_TERRAIN, MANUAL_WATER_MIN_Y);
  return { x, y, z };
}

/**
 * Auto rig state to resume from after a completed rejoin. Keeps the flags of `base` (paused,
 * reduced, micro-break, exposure, fade) and sets the glide to the rejoined arc with the view and
 * path angles at rest on the target pose, so the next `advanceRig` frame continues without a jump.
 * For 'glide' the speed is the cruise speed there with full gain; otherwise the glide is at rest
 * and the rig's own gain ramp restarts it.
 */
export function rigStateFromReturn(base: RigState, ret: ReturnState, spline: SplineData): RigState {
  const t = targetPose(spline, ret.target, ret.targetArc);
  const look =
    ret.target === 'window'
      ? {
          x: t.position.x - Math.sin(t.yaw) * Math.cos(t.pitch) * LOOK_AHEAD,
          y: t.position.y + Math.sin(t.pitch) * LOOK_AHEAD,
          z: t.position.z - Math.cos(t.yaw) * Math.cos(t.pitch) * LOOK_AHEAD,
        }
      : pathAngles(spline, ret.targetArc, t.position).look;
  const glide = ret.target === 'glide';
  return {
    ...base,
    arc: ret.targetArc,
    speed: glide ? cruiseSpeed(spline, ret.targetArc) : 0,
    gain: glide ? 1 : base.gain,
    gainRamp: glide ? null : base.gainRamp,
    lookTarget: look,
    yaw: t.yaw,
    pitch: t.pitch,
    yawRate: 0,
    pitchRate: 0,
    parallax: { yaw: 0, pitch: 0, yawVel: 0, pitchVel: 0 },
    parallaxTarget: { yaw: 0, pitch: 0 },
    position: t.position,
    viewYaw: t.yaw,
    viewPitch: t.pitch,
  };
}
