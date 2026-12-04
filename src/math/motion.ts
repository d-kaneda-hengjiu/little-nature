/**
 * Motion clock and wind field.
 * Pure: no `three` or DOM imports. `src/scene/wind.ts` builds its GLSL `windAt`
 * from the named constants below so CPU and GPU wind stay identical.
 */

/** Maximum frame delta in seconds (matches the orchestrator clamp). */
export const MAX_DT = 0.05;
/** Maximum change of the motion scale per second of clamped frame delta. */
export const MOTION_SCALE_RATE = 0.5;

export interface MotionClock {
  /** Accumulated motion time in motion seconds; never decreases. */
  readonly time: number;
  /** Last finite frame time in seconds, or null before the first frame. */
  readonly lastSec: number | null;
  /** Current motion scale in [0, 1]. */
  readonly scale: number;
  /** Target motion scale in [0, 1]; `scale` eases toward it. */
  readonly target: number;
}

const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));

export function createMotionClock(): MotionClock {
  return { time: 0, lastSec: null, scale: 1, target: 1 };
}

/**
 * Advance the clock to frame time `tSec`. The delta is clamped to [0, MAX_DT];
 * the scale eases toward the target by at most MOTION_SCALE_RATE * dt.
 * A non-finite `tSec` leaves time, scale and target unchanged.
 */
export function advanceMotionClock(c: MotionClock, tSec: number): MotionClock {
  const finite = Number.isFinite(tSec);
  const dt = c.lastSec === null || !finite ? 0 : clamp(tSec - c.lastSec, 0, MAX_DT);
  const step = MOTION_SCALE_RATE * dt;
  const scale = clamp(c.scale + clamp(c.target - c.scale, -step, step), 0, 1);
  return {
    time: c.time + dt * scale,
    lastSec: finite ? tSec : c.lastSec,
    scale,
    target: c.target,
  };
}

/**
 * Set the motion scale target, clamped to [0, 1]. With `immediate` the scale
 * jumps to the target. A non-finite `s` leaves the clock unchanged (Requirement 9.4).
 */
export function setMotionTarget(c: MotionClock, s: number, immediate: boolean): MotionClock {
  if (!Number.isFinite(s)) return c;
  const target = clamp(s, 0, 1);
  return { ...c, target, scale: immediate ? target : c.scale };
}

// ---------- Wind field (mirrored in GLSL by src/scene/wind.ts) ----------

/** Wind direction before normalization. */
export const WIND_DIR_X = 0.8;
export const WIND_DIR_Z = 0.6;
/** Normalized horizontal wind direction (0.8, 0.6 has unit length). */
export const WIND_DIR: readonly [number, number] = Object.freeze([WIND_DIR_X, WIND_DIR_Z] as const);

/** Large gust wave: sin((0.8 x + 0.6 z) * 0.11 - 0.9 t). */
export const WIND_A_KX = 0.8;
export const WIND_A_KZ = 0.6;
export const WIND_A_FREQ = 0.11;
export const WIND_A_SPEED = 0.9;
/** Small cross wave: sin((-0.35 x + 0.94 z) * 0.37 - 1.7 t + 1.7). */
export const WIND_B_KX = -0.35;
export const WIND_B_KZ = 0.94;
export const WIND_B_FREQ = 0.37;
export const WIND_B_SPEED = 1.7;
export const WIND_B_PHASE = 1.7;
/** Strength s = 0.16 * (0.5 + 0.5 a) + 0.07 b, so s is in [-0.07, 0.23]. */
export const WIND_A_AMP = 0.16;
export const WIND_B_AMP = 0.07;
/** Upper bound of |windAt|: WIND_A_AMP + WIND_B_AMP. */
export const WIND_BASE_MAX = 0.23;

/** Horizontal wind displacement at (x, z) and motion time t; |result| <= WIND_BASE_MAX. */
export function windAt(x: number, z: number, t: number): readonly [number, number] {
  const a = Math.sin((WIND_A_KX * x + WIND_A_KZ * z) * WIND_A_FREQ - WIND_A_SPEED * t);
  const b = Math.sin((WIND_B_KX * x + WIND_B_KZ * z) * WIND_B_FREQ - WIND_B_SPEED * t + WIND_B_PHASE);
  const s = WIND_A_AMP * (0.5 + 0.5 * a) + WIND_B_AMP * b;
  return [WIND_DIR[0] * s, WIND_DIR[1] * s];
}

// ---------- Wind strength (spec 06) ----------

/** Amplitude gain range: windAmpGain(0) and windAmpGain(1). */
export const WIND_AMP_GAIN_MIN = 0.25;
export const WIND_AMP_GAIN_MAX = 1.75;
/** Upper bound of |windAtStrength| at strength 1: 0.23 * 1.75 = 0.4025. */
export const WIND_MAX = WIND_BASE_MAX * WIND_AMP_GAIN_MAX;
/** Max |d windAt / dt| = WIND_A_AMP * 0.5 * WIND_A_SPEED + WIND_B_AMP * WIND_B_SPEED = 0.191. */
export const WIND_TIP_SPEED_BASE = WIND_A_AMP * 0.5 * WIND_A_SPEED + WIND_B_AMP * WIND_B_SPEED;
/** Comfort cap on the peak horizontal tip speed, units per motion second. */
export const WIND_TIP_SPEED_MAX = 0.45;
/** Strength that reproduces today's wind exactly (gain 1, rate 1). */
export const DEFAULT_WIND_STRENGTH = 0.5;

/** Clamp a strength to [0, 1]; non-finite gives the default strength. */
const strengthOf = (s: number): number => (Number.isFinite(s) ? clamp(s, 0, 1) : DEFAULT_WIND_STRENGTH);

/** Amplitude gain 0.25 + 1.5 s, in [0.25, 1.75]; 1 at the default strength. */
export function windAmpGain(s: number): number {
  return WIND_AMP_GAIN_MIN + (WIND_AMP_GAIN_MAX - WIND_AMP_GAIN_MIN) * strengthOf(s);
}

/** Wind phase rate 0.8 + 0.4 s, in [0.8, 1.2]; 1 at the default strength. */
export function windRate(s: number): number {
  return 0.8 + 0.4 * strengthOf(s);
}

/** Reduced-motion amplitude factor 0.5 + 0.5 m for motion scale m in [0, 1]. */
export function reducedWindFactor(motionScale: number): number {
  const m = Number.isFinite(motionScale) ? clamp(motionScale, 0, 1) : 1;
  return 0.5 + 0.5 * m;
}

/**
 * Wind displacement at strength s, with t the (rate-integrated) wind phase.
 * |result| <= WIND_BASE_MAX * windAmpGain(s) <= WIND_MAX; equals windAt at s = 0.5.
 */
export function windAtStrength(x: number, z: number, t: number, s: number): readonly [number, number] {
  const g = windAmpGain(s);
  const [wx, wz] = windAt(x, z, t);
  return [wx * g, wz * g];
}

/**
 * Peak horizontal tip speed per motion second at strength s and motion scale m:
 * WIND_TIP_SPEED_BASE * windAmpGain(s) * windRate(s) * reducedWindFactor(m) <= 0.4011 < WIND_TIP_SPEED_MAX.
 */
export function windTipSpeedBound(s: number, motionScale: number): number {
  return WIND_TIP_SPEED_BASE * windAmpGain(s) * windRate(s) * reducedWindFactor(motionScale);
}

/**
 * Integrate the wind phase: phase + motionDt * windRate(s). motionDt is clamped
 * to [0, MAX_DT] (non-finite gives 0), so the phase never jumps or runs backward.
 */
export function advanceWindPhase(phase: number, motionDt: number, s: number): number {
  const dt = Number.isFinite(motionDt) ? clamp(motionDt, 0, MAX_DT) : 0;
  return phase + dt * windRate(s);
}
