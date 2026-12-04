/**
 * Micro-Break timeline: a 90-second guided pause (settle, still, swell, resume)
 * with a soft exposure swell.
 * Pure: no `three`, DOM, clock or random source. Every output depends only on
 * the state and the frame delta `dt`.
 */

/** Total Micro_Break duration in seconds. */
export const MB_TOTAL_S = 90;
/** End of the settle phase [0, 12). */
export const MB_SETTLE_END = 12;
/** End of the still phase [12, 72). */
export const MB_STILL_END = 72;
/** End of the swell phase [72, 84); resume runs [84, 90]. */
export const MB_SWELL_END = 84;
/** Exposure_Baseline (spec 01 renderer tone mapping exposure). */
export const MB_EXPOSURE_BASELINE = 0.72;
/** Peak exposure of the swell. */
export const MB_SWELL_PEAK = 0.82;
/** Upper bound of the Micro_Break exposure. */
export const MB_EXPOSURE_MAX = 0.85;
/** Maximum exposure change per second during the timeline. */
export const MB_EXPOSURE_RATE_MAX = 0.05;
/** Duration in seconds of the cancel ease back to the baseline. */
export const MB_CANCEL_S = 3.0;
/** Maximum exposure change per second during the cancel ease. */
export const MB_CANCEL_RATE_MAX = 0.1;
/** Swell sub-phase duration (rise, hold, fall), in seconds. */
export const MB_SWELL_STEP_S = 4;

/*
 * Rate bounds (smootherstep peak slope is 15/8):
 * - swell: 1.875 * (0.82 - 0.72) / 4 s = 0.046875/s <= MB_EXPOSURE_RATE_MAX (0.05).
 * - cancel: the start exposure is clamped to [0.72, 0.85], so the worst case is
 *   1.875 * (0.85 - 0.72) / 3 s = 0.08125/s <= MB_CANCEL_RATE_MAX (0.1).
 *   From the swell peak 0.82 it is 0.0625/s.
 */

export type MicroBreakPhase = 'idle' | 'settle' | 'still' | 'swell' | 'resume';

export interface MicroBreakCancelRamp {
  /** Exposure at the moment of cancel, clamped to [baseline, MB_EXPOSURE_MAX]. */
  readonly fromExposure: number;
  /** Seconds of the cancel ease elapsed, in [0, MB_CANCEL_S). */
  readonly elapsed: number;
}

export interface MicroBreakState {
  readonly active: boolean;
  readonly phase: MicroBreakPhase;
  /** Seconds since start, in [0, MB_TOTAL_S]; 0 while idle. */
  readonly elapsed: number;
  /** Running cancel ease, or null. */
  readonly cancelRamp: MicroBreakCancelRamp | null;
}

export interface MicroBreakOutput {
  readonly state: MicroBreakState;
  readonly exposure: number;
  readonly phaseChanged: boolean;
  readonly completed: boolean;
}

const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));

/** Smootherstep 6t^5 - 15t^4 + 10t^3 on t clamped to [0, 1]. */
function smootherstep(t: number): number {
  const x = clamp(t, 0, 1);
  return x * x * x * (x * (x * 6 - 15) + 10);
}

const IDLE: MicroBreakState = Object.freeze({
  active: false,
  phase: 'idle',
  elapsed: 0,
  cancelRamp: null,
});

export function createMicroBreakState(): MicroBreakState {
  return IDLE;
}

/**
 * Phase for an elapsed time: settle [0, 12), still [12, 72), swell [72, 84),
 * resume [84, 90]. Values outside [0, 90] are clamped; non-finite maps to settle.
 */
export function phaseOf(elapsed: number): Exclude<MicroBreakPhase, 'idle'> {
  const t = Number.isFinite(elapsed) ? clamp(elapsed, 0, MB_TOTAL_S) : 0;
  if (t < MB_SETTLE_END) return 'settle';
  if (t < MB_STILL_END) return 'still';
  if (t < MB_SWELL_END) return 'swell';
  return 'resume';
}

/**
 * Timeline exposure at an elapsed time: baseline outside the swell; inside it a
 * smootherstep rise 0.72 -> 0.82 over [72, 76], hold over [76, 80] and a
 * smootherstep fall back over [80, 84].
 */
export function swellExposure(elapsed: number): number {
  if (!Number.isFinite(elapsed) || elapsed <= MB_STILL_END || elapsed >= MB_SWELL_END) {
    return MB_EXPOSURE_BASELINE;
  }
  const span = MB_SWELL_PEAK - MB_EXPOSURE_BASELINE;
  const riseEnd = MB_STILL_END + MB_SWELL_STEP_S;
  const fallStart = MB_SWELL_END - MB_SWELL_STEP_S;
  if (elapsed < riseEnd) {
    return MB_EXPOSURE_BASELINE + span * smootherstep((elapsed - MB_STILL_END) / MB_SWELL_STEP_S);
  }
  if (elapsed <= fallStart) return MB_SWELL_PEAK;
  return MB_SWELL_PEAK - span * smootherstep((elapsed - fallStart) / MB_SWELL_STEP_S);
}

/** Exposure of a cancel ease after `elapsed` seconds. */
function cancelExposure(ramp: MicroBreakCancelRamp, elapsed: number): number {
  const k = smootherstep(elapsed / MB_CANCEL_S);
  return ramp.fromExposure + (MB_EXPOSURE_BASELINE - ramp.fromExposure) * k;
}

/**
 * Start a 90-second Micro_Break in the settle phase. No-op while active.
 * A cancel ease still running from an earlier break is kept, so the exposure
 * stays continuous (it finishes within the 12-second settle phase).
 */
export function startMicroBreak(s: MicroBreakState): MicroBreakState {
  if (s.active) return s;
  return { active: true, phase: 'settle', elapsed: 0, cancelRamp: s.cancelRamp };
}

/**
 * Cancel an active Micro_Break and ease the exposure from `exposure` back to the
 * baseline over MB_CANCEL_S. No-op while idle. The start exposure is clamped to
 * [baseline, MB_EXPOSURE_MAX]; a non-finite value is treated as the baseline.
 */
export function cancelMicroBreak(s: MicroBreakState, exposure: number): MicroBreakState {
  if (!s.active) return s;
  const from = Number.isFinite(exposure)
    ? clamp(exposure, MB_EXPOSURE_BASELINE, MB_EXPOSURE_MAX)
    : MB_EXPOSURE_BASELINE;
  return { active: false, phase: 'idle', elapsed: 0, cancelRamp: { fromExposure: from, elapsed: 0 } };
}

/**
 * Advance the timeline by `dt` seconds (non-finite or negative -> 0).
 * Elapsed advances only by `dt` and is capped at MB_TOTAL_S; reaching it ends
 * the break with the baseline exposure and `completed` true.
 */
export function advanceMicroBreak(s: MicroBreakState, dt: number): MicroBreakOutput {
  const step = Number.isFinite(dt) ? Math.max(0, dt) : 0;

  // Cancel ease (runs while idle after a cancel, or during the next settle phase).
  let cancelRamp: MicroBreakCancelRamp | null = null;
  let easeExposure: number | null = null;
  if (s.cancelRamp) {
    const elapsed = s.cancelRamp.elapsed + step;
    if (elapsed < MB_CANCEL_S) {
      cancelRamp = { fromExposure: s.cancelRamp.fromExposure, elapsed };
      easeExposure = cancelExposure(s.cancelRamp, elapsed);
    }
  }

  if (!s.active) {
    const state: MicroBreakState = cancelRamp ? { ...IDLE, cancelRamp } : IDLE;
    return { state, exposure: easeExposure ?? MB_EXPOSURE_BASELINE, phaseChanged: false, completed: false };
  }

  const elapsed = Math.min(MB_TOTAL_S, s.elapsed + step);
  const phase = phaseOf(elapsed);
  const completed = elapsed >= MB_TOTAL_S;
  const exposure = completed ? MB_EXPOSURE_BASELINE : (easeExposure ?? swellExposure(elapsed));
  const state: MicroBreakState = completed ? IDLE : { active: true, phase, elapsed, cancelRamp };
  return { state, exposure, phaseChanged: phase !== s.phase, completed };
}
