import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import {
  CORRIDOR_BOOT,
  CORRIDOR_BOOT_INDEX,
} from '../../src/math/cameraCorridor';
import {
  CRUISE_PROSPECT,
  CRUISE_REFUGE,
  KNOTS_PER_SEGMENT,
  LOOK_AHEAD,
  GAZE_DROP,
  WINDOW_VIEW,
  WINDOW_VIEW_ARC,
  buildCameraSpline,
  knotArc,
  sampleSplineByArc,
  wrapArc,
  type Vec3,
} from '../../src/math/cameraMath';
import { MB_EXPOSURE_BASELINE } from '../../src/math/microBreak';
import {
  ANGULAR_ACCEL_MAX,
  BOOT_RAMP_S,
  FADE_DARK_EXPOSURE,
  FADE_DOWN_S,
  FADE_UP_S,
  LOOK_SMOOTH_TAU,
  MB_RESUME_RAMP_S,
  PARALLAX_PITCH_MAX,
  PARALLAX_RATE_MAX,
  PARALLAX_YAW_MAX,
  PATH_PITCH_MAX,
  PATH_PITCH_MIN,
  PAUSE_RAMP_S,
  PITCH_RATE_MAX,
  POINTER_IDLE_S,
  REDUCED_MOTION_SCALE,
  RESUME_RAMP_S,
  SPEED_ACCEL_MAX,
  VIEW_PITCH_MAX,
  VIEW_PITCH_MIN,
  VIEW_RATE_MAX,
  YAW_RATE_MAX,
  advanceRig,
  cancelRigMicroBreak,
  createRigState,
  parallaxTargetFromPointer,
  setPaused,
  startRigMicroBreak,
  wrapAngle,
  type RigInput,
  type RigOutput,
  type RigState,
} from '../../src/math/rigMath';

const SPLINE = buildCameraSpline();
const EPS = 1e-9;
const RUNS = 100;
const TIMEOUT_MS = 120_000;
const DEG = Math.PI / 180;
/** Peak slope of smootherstep (15/8) over the shortest gain ramp (PAUSE_RAMP_S) with amplitude <= 1. */
const GAIN_SLOPE_MAX = 1.875 / PAUSE_RAMP_S;

// ---------- generators ----------

const dtArb = fc.double({ min: 1e-4, max: 0.05, noNaN: true });
/**
 * Frame-delta pattern cycled for timed claims (pause 1.2 s, idle 6 s, micro-break 90 s).
 * Biased toward larger deltas (4:1 from [0.02, 0.05]) while mixing in the full
 * generator range; every pattern contains one 0.05 frame so it always makes progress.
 */
const dtPatternArb = fc
  .array(
    fc.oneof(
      { arbitrary: fc.double({ min: 0.02, max: 0.05, noNaN: true }), weight: 4 },
      { arbitrary: dtArb, weight: 1 },
    ),
    { minLength: 0, maxLength: 32 },
  )
  .map((a) => [...a, 0.05]);

const nonFiniteArb = fc.constantFrom(NaN, Infinity, -Infinity);
const coordArb = fc.oneof(
  { arbitrary: fc.double({ min: -1.5, max: 1.5, noNaN: true }), weight: 8 },
  { arbitrary: nonFiniteArb, weight: 1 },
);
type Pointer = RigInput['pointer'];
const pointerArb: fc.Arbitrary<Pointer> = fc.oneof(
  { arbitrary: fc.constant(null), weight: 1 },
  { arbitrary: fc.record({ x: coordArb, y: coordArb }), weight: 4 },
);

type Action = 'none' | 'pause' | 'unpause' | 'startMB' | 'cancelMB' | 'toggleReduced';
interface Step {
  readonly dt: number;
  readonly pointer: Pointer;
  readonly pointerMoved: boolean;
  readonly action: Action;
}
interface WalkOpts {
  readonly reduced: boolean;
  readonly microBreak: boolean;
}

function stepArb(opts: WalkOpts): fc.Arbitrary<Step> {
  const actions: { arbitrary: fc.Arbitrary<Action>; weight: number }[] = [
    { arbitrary: fc.constant<Action>('none'), weight: 40 },
    { arbitrary: fc.constant<Action>('pause'), weight: 1 },
    { arbitrary: fc.constant<Action>('unpause'), weight: 1 },
  ];
  if (opts.microBreak) {
    actions.push({ arbitrary: fc.constant<Action>('startMB'), weight: 1 });
    actions.push({ arbitrary: fc.constant<Action>('cancelMB'), weight: 1 });
  }
  if (opts.reduced) actions.push({ arbitrary: fc.constant<Action>('toggleReduced'), weight: 1 });
  return fc.record({ dt: dtArb, pointer: pointerArb, pointerMoved: fc.boolean(), action: fc.oneof(...actions) });
}

interface Walk {
  readonly bootReduced: boolean;
  readonly steps: readonly Step[];
}

function walkArb(opts: WalkOpts, maxLength = 300): fc.Arbitrary<Walk> {
  return fc.record({
    bootReduced: opts.reduced ? fc.boolean() : fc.constant(false),
    // size 'max' so lengths span the whole range (the default size keeps arrays near 10 steps).
    steps: fc.array(stepArb(opts), { minLength: Math.min(50, maxLength), maxLength, size: 'max' }),
  });
}

const ALL: WalkOpts = { reduced: true, microBreak: true };
const NO_REDUCED: WalkOpts = { reduced: false, microBreak: true };
const PLAIN: WalkOpts = { reduced: false, microBreak: false };

// ---------- walk runner ----------

interface Sim {
  state: RigState;
  reduced: boolean;
}

type Visitor = (prev: RigState, input: RigInput, dt: number, out: RigOutput) => void;

function applyAction(sim: Sim, action: Action): void {
  switch (action) {
    case 'pause':
      sim.state = setPaused(sim.state, true);
      break;
    case 'unpause':
      sim.state = setPaused(sim.state, false);
      break;
    case 'startMB':
      sim.state = startRigMicroBreak(sim.state);
      break;
    case 'cancelMB':
      sim.state = cancelRigMicroBreak(sim.state);
      break;
    case 'toggleReduced':
      sim.reduced = !sim.reduced;
      break;
    case 'none':
      break;
  }
}

function step(sim: Sim, input: RigInput, dt: number, visit?: Visitor): RigOutput {
  const prev = sim.state;
  const out = advanceRig(SPLINE, prev, input, dt);
  visit?.(prev, input, dt, out);
  sim.state = out.state;
  return out;
}

function runWalk(walk: Walk, visit?: Visitor): Sim {
  const sim: Sim = { state: createRigState(SPLINE, walk.bootReduced), reduced: walk.bootReduced };
  for (const st of walk.steps) {
    applyAction(sim, st.action);
    step(sim, { pointer: st.pointer, pointerMoved: st.pointerMoved, reduced: sim.reduced }, st.dt, visit);
  }
  return sim;
}

/** Cheap check for hot loops (expect() per step is too slow). */
function check(cond: boolean, msg: () => string): void {
  if (!cond) throw new Error(msg());
}

/** True when the frame returned the held Window_View (reduced and not fading down). */
function isHoldFrame(out: RigOutput): boolean {
  const f = out.state.fadeCut;
  return out.state.reduced && (f === null || f.phase === 'up');
}

const isFinitePointer = (p: Pointer): boolean => p !== null && Number.isFinite(p.x) && Number.isFinite(p.y);

function anglesToward(from: Vec3, to: Vec3): { yaw: number; pitch: number } | null {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const dz = to.z - from.z;
  const h = Math.hypot(dx, dz);
  if (!(h > 1e-6)) return null;
  return { yaw: Math.atan2(-dx, -dz), pitch: Math.atan2(dy, h) };
}

// ---------- per-frame invariants ----------

/** Property 6 frame check. */
const checkSpeedAndArc: Visitor = (prev, input, dt, out) => {
  const s = out.state;
  check(s.speed >= 0 && s.speed <= CRUISE_PROSPECT + EPS, () => `speed ${s.speed} out of [0, 0.65]`);
  if (s.gain === 1) {
    check(
      s.speed >= CRUISE_REFUGE - EPS && s.speed <= CRUISE_PROSPECT + EPS,
      () => `speed ${s.speed} outside [0.5, 0.65] at gain 1 (prev speed ${prev.speed}, mb ${s.microBreak.phase})`,
    );
  }
  check(
    Math.abs(s.speed - prev.speed) <= SPEED_ACCEL_MAX * dt + EPS,
    () => `speed step ${Math.abs(s.speed - prev.speed)} > ${SPEED_ACCEL_MAX}*${dt} (hold=${isHoldFrame(out)}, cut=${out.cut})`,
  );
  if (isHoldFrame(out)) {
    check(s.arc === WINDOW_VIEW_ARC && s.speed === 0, () => `hold frame arc ${s.arc} speed ${s.speed}`);
    return;
  }
  const exitEdge = prev.reduced && !prev.fadeCut && !input.reduced;
  const base = exitEdge ? WINDOW_VIEW_ARC : prev.arc;
  const want = wrapArc(SPLINE, base + s.speed * dt);
  check(Math.abs(s.arc - want) <= EPS, () => `arc ${s.arc} != ${want}`);
};

/** Property 7 frame check (skips the single Fade_Cut frame). */
const checkView: Visitor = (prev, _input, dt, out) => {
  const s = out.state;
  check(!('roll' in out) && !('roll' in s), () => 'roll present in rig output');
  check(
    s.pitch >= PATH_PITCH_MIN - EPS && s.pitch <= PATH_PITCH_MAX + EPS,
    () => `path pitch ${s.pitch / DEG} deg out of range`,
  );
  check(
    out.pitch >= VIEW_PITCH_MIN - EPS && out.pitch <= VIEW_PITCH_MAX + EPS,
    () => `view pitch ${out.pitch / DEG} deg out of range`,
  );
  check(out.yaw === s.viewYaw && out.pitch === s.viewPitch, () => 'output view differs from state view');
  if (out.cut) return;
  const dYaw = Math.abs(wrapAngle(s.yaw - prev.yaw));
  const dPitch = Math.abs(s.pitch - prev.pitch);
  check(dYaw <= YAW_RATE_MAX * dt + EPS, () => `path yaw step ${dYaw / DEG} deg at dt ${dt}`);
  check(dPitch <= PITCH_RATE_MAX * dt + EPS, () => `path pitch step ${dPitch / DEG} deg at dt ${dt}`);
  const dYawRate = Math.abs(s.yawRate - prev.yawRate);
  const dPitchRate = Math.abs(s.pitchRate - prev.pitchRate);
  check(dYawRate <= ANGULAR_ACCEL_MAX * dt + EPS, () => `yaw rate step ${dYawRate} at dt ${dt}`);
  check(dPitchRate <= ANGULAR_ACCEL_MAX * dt + EPS, () => `pitch rate step ${dPitchRate} at dt ${dt}`);
  const dView = Math.hypot(wrapAngle(out.yaw - prev.viewYaw), out.pitch - prev.viewPitch);
  check(dView <= VIEW_RATE_MAX * dt + EPS, () => `view step ${dView / DEG} deg at dt ${dt}`);
};

/** Property 8 frame check. */
const checkParallax: Visitor = (prev, input, _dt, out) => {
  const p = out.state.parallax;
  check(Math.abs(p.yaw) <= PARALLAX_YAW_MAX + EPS, () => `parallax yaw ${p.yaw / DEG} deg`);
  check(Math.abs(p.pitch) <= PARALLAX_PITCH_MAX + EPS, () => `parallax pitch ${p.pitch / DEG} deg`);
  check(Math.abs(p.yawVel) <= PARALLAX_RATE_MAX + EPS, () => `parallax yaw vel ${p.yawVel}`);
  check(Math.abs(p.pitchVel) <= PARALLAX_RATE_MAX + EPS, () => `parallax pitch vel ${p.pitchVel}`);
  if (
    input.pointer !== null &&
    input.pointerMoved &&
    !isFinitePointer(input.pointer) &&
    out.state.fadeCut === null &&
    !isHoldFrame(out)
  ) {
    const t = out.state.parallaxTarget;
    check(
      t.yaw === prev.parallaxTarget.yaw && t.pitch === prev.parallaxTarget.pitch,
      () => `non-finite pointer changed target ${JSON.stringify(prev.parallaxTarget)} -> ${JSON.stringify(t)}`,
    );
  }
};

/** Property 10 frame check: gain in [0, 1] and continuous. */
const checkGain: Visitor = (prev, _input, dt, out) => {
  const g = out.state.gain;
  check(g >= 0 && g <= 1, () => `gain ${g} out of [0, 1]`);
  check(
    Math.abs(g - prev.gain) <= GAIN_SLOPE_MAX * dt + EPS,
    () => `gain jump ${prev.gain} -> ${g} at dt ${dt} (hold=${isHoldFrame(out)})`,
  );
};

function randomInputs(pattern: readonly number[], pointers: readonly Pointer[], reduced: boolean) {
  let i = 0;
  return (): { input: RigInput; dt: number } => {
    const dt = pattern[i % pattern.length]!;
    const pointer = pointers.length ? pointers[i % pointers.length]! : null;
    i++;
    return { input: { pointer, pointerMoved: i % 3 === 0, reduced }, dt };
  };
}

// ---------- properties ----------

describe('rigMath properties', () => {
  // Feature: 03-ambient-camera-biophilia, Property 6: Glide speed and arc advance within bounds
  /** **Validates: Requirements 3.3, 3.4, 3.5** */
  it(
    'Property 6: Glide speed and arc advance within bounds',
    () => {
      fc.assert(
        fc.property(walkArb(ALL), (walk) => {
          runWalk(walk, checkSpeedAndArc);
        }),
        { numRuns: RUNS },
      );
    },
    TIMEOUT_MS,
  );

  // Feature: 03-ambient-camera-biophilia, Property 7: View changes are slow, pitch-bounded and roll-free
  /** **Validates: Requirements 4.2, 4.3, 4.4, 4.5, 4.6** */
  it(
    'Property 7: View changes are slow, pitch-bounded and roll-free',
    () => {
      fc.assert(
        fc.property(walkArb(ALL), (walk) => {
          runWalk(walk, checkView);
        }),
        { numRuns: RUNS },
      );
    },
    TIMEOUT_MS,
  );

  // Feature: 03-ambient-camera-biophilia, Property 8: Pointer parallax stays in its box and damps without overshoot
  /** **Validates: Requirements 5.1, 5.2, 5.3, 5.7** */
  it(
    'Property 8: Pointer parallax stays in its box and damps without overshoot',
    () => {
      // Box, rate and non-finite guard along reachable walks.
      fc.assert(
        fc.property(walkArb(ALL), (walk) => {
          runWalk(walk, checkParallax);
        }),
        { numRuns: RUNS },
      );

      // parallaxTargetFromPointer formula and box clamp.
      fc.assert(
        fc.property(
          fc.double({ min: -4, max: 4, noNaN: true }),
          fc.double({ min: -4, max: 4, noNaN: true }),
          (x, y) => {
            const t = parallaxTargetFromPointer(x, y);
            const clamp = (v: number, m: number) => Math.min(m, Math.max(-m, v));
            expect(t.yaw).toBe(clamp(-x * PARALLAX_YAW_MAX, PARALLAX_YAW_MAX));
            expect(t.pitch).toBe(clamp(y * PARALLAX_PITCH_MAX, PARALLAX_PITCH_MAX));
          },
        ),
        { numRuns: RUNS },
      );

      // From rest, a fixed pointer target is approached without crossing it.
      fc.assert(
        fc.property(
          fc.double({ min: -1, max: 1, noNaN: true }),
          fc.double({ min: -1, max: 1, noNaN: true }),
          fc.array(dtArb, { minLength: 1, maxLength: 200, size: 'max' }),
          (x, y, dts) => {
            const target = parallaxTargetFromPointer(x, y);
            const sim: Sim = { state: createRigState(SPLINE), reduced: false };
            const e0Yaw = 0 - target.yaw;
            const e0Pitch = 0 - target.pitch;
            for (const dt of dts) {
              const out = step(sim, { pointer: { x, y }, pointerMoved: true, reduced: false }, dt, checkParallax);
              const p = out.state.parallax;
              check((p.yaw - target.yaw) * e0Yaw >= -1e-15, () => `yaw overshoot ${p.yaw} past ${target.yaw}`);
              check(
                (p.pitch - target.pitch) * e0Pitch >= -1e-15,
                () => `pitch overshoot ${p.pitch} past ${target.pitch}`,
              );
            }
          },
        ),
        { numRuns: RUNS },
      );
    },
    TIMEOUT_MS,
  );

  // Feature: 03-ambient-camera-biophilia, Property 9: Parallax returns to zero after the pointer is idle
  /** **Validates: Requirements 5.4** */
  it(
    'Property 9: Parallax returns to zero after the pointer is idle',
    () => {
      fc.assert(
        fc.property(walkArb(ALL), dtPatternArb, pointerArb, (walk, pattern, pointer) => {
          const sim = runWalk(walk);
          let acc = 0;
          let i = 0;
          while (acc < 2 * POINTER_IDLE_S) {
            const dt = pattern[i++ % pattern.length]!;
            step(sim, { pointer, pointerMoved: false, reduced: sim.reduced }, dt, checkParallax);
            acc += dt;
          }
          const p = sim.state.parallax;
          expect(Math.abs(p.yaw) / DEG).toBeLessThanOrEqual(0.05);
          expect(Math.abs(p.pitch) / DEG).toBeLessThanOrEqual(0.05);
        }),
        { numRuns: RUNS },
      );
    },
    TIMEOUT_MS,
  );

  // Feature: 03-ambient-camera-biophilia, Property 10: Gain ramps are continuous and reach their target
  /** **Validates: Requirements 3.1, 6.1, 6.2, 6.6, 8.2, 8.6** */
  it(
    'Property 10: Gain ramps are continuous and reach their target',
    () => {
      // Boot: CORRIDOR_BOOT pose, pending 0 -> 1 ramp over BOOT_RAMP_S, forward glide (3.1).
      fc.assert(
        fc.property(dtPatternArb, fc.array(pointerArb, { maxLength: 8 }), (pattern, pointers) => {
          const sim: Sim = { state: createRigState(SPLINE), reduced: false };
          const s0 = sim.state;
          const [bx, by, bz] = CORRIDOR_BOOT.position;
          expect(s0.position).toEqual({ x: bx, y: by, z: bz });
          expect(s0.arc).toBe(knotArc(SPLINE, CORRIDOR_BOOT_INDEX * KNOTS_PER_SEGMENT));
          expect(s0.gain).toBe(0);
          expect(s0.gainRamp).toEqual({ from: 0, to: 1, duration: BOOT_RAMP_S, elapsed: 0 });
          const next = randomInputs(pattern, pointers, false);
          let acc = 0;
          while (acc < BOOT_RAMP_S) {
            const { input, dt } = next();
            step(sim, input, dt, (p, i, d, o) => {
              checkGain(p, i, d, o);
              checkSpeedAndArc(p, i, d, o);
            });
            acc += dt;
          }
          expect(sim.state.gain).toBe(1);
          expect(sim.state.arc).toBeGreaterThan(s0.arc);
        }),
        { numRuns: RUNS },
      );

      // Pause from any reachable state: gain and speed are 0 after PAUSE_RAMP_S (6.1, 6.6).
      fc.assert(
        fc.property(
          walkArb(ALL),
          dtPatternArb,
          fc.array(pointerArb, { maxLength: 8 }),
          (walk, pattern, pointers) => {
            const sim = runWalk(walk, checkGain);
            sim.state = setPaused(sim.state, true);
            const next = randomInputs(pattern, pointers, sim.reduced);
            let acc = 0;
            while (acc < PAUSE_RAMP_S) {
              const { input, dt } = next();
              step(sim, input, dt, checkGain);
              acc += dt;
            }
            expect(sim.state.gain).toBe(0);
            expect(sim.state.speed).toBe(0);
          },
        ),
        { numRuns: RUNS },
      );

      // Resume (no reduced motion, no micro-break holding): gain 1 after RESUME_RAMP_S (6.2, 6.6).
      fc.assert(
        fc.property(
          walkArb(NO_REDUCED),
          dtPatternArb,
          fc.array(pointerArb, { maxLength: 8 }),
          (walk, pattern, pointers) => {
            const sim = runWalk(walk, checkGain);
            sim.state = setPaused(cancelRigMicroBreak(sim.state), false);
            const next = randomInputs(pattern, pointers, false);
            let acc = 0;
            while (acc < RESUME_RAMP_S) {
              const { input, dt } = next();
              step(sim, input, dt, checkGain);
              acc += dt;
            }
            expect(sim.state.gain).toBe(1);
          },
        ),
        { numRuns: RUNS },
      );

      // Micro-break: settle ramps gain to 0 by the still phase (8.2), resume ramps it to 1 within
      // MB_RESUME_RAMP_S (8.6); the rig part of Property 13: glide speed 0 in still and swell (8.3).
      fc.assert(
        fc.property(
          walkArb(NO_REDUCED, 100),
          dtPatternArb,
          fc.array(pointerArb, { maxLength: 8 }),
          (walk, pattern, pointers) => {
            const sim = runWalk(walk, checkGain);
            sim.state = startRigMicroBreak(setPaused(cancelRigMicroBreak(sim.state), false));
            check(sim.state.microBreak.phase === 'settle', () => 'micro-break did not start');
            const next = randomInputs(pattern, pointers, false);
            let sawStill = false;
            let resumeAcc = -1;
            while (resumeAcc < MB_RESUME_RAMP_S) {
              const { input, dt } = next();
              const out = step(sim, input, dt, (p, i, d, o) => {
                checkGain(p, i, d, o);
                checkSpeedAndArc(p, i, d, o);
              });
              const mb = out.state.microBreak;
              if (mb.active && mb.phase === 'still' && !sawStill) {
                sawStill = true;
                check(out.state.gain === 0, () => `gain ${out.state.gain} at start of still`);
              }
              if (mb.active && (mb.phase === 'still' || mb.phase === 'swell')) {
                check(out.state.speed === 0, () => `speed ${out.state.speed} in ${mb.phase} at ${mb.elapsed}`);
              }
              if (resumeAcc < 0 && ((mb.active && mb.phase === 'resume') || (!mb.active && sawStill))) {
                resumeAcc = 0;
              }
              if (resumeAcc >= 0) resumeAcc += dt;
            }
            check(sawStill, () => 'never reached still');
            expect(sim.state.gain).toBe(1);
          },
        ),
        { numRuns: RUNS },
      );
    },
    TIMEOUT_MS,
  );

  // Feature: 03-ambient-camera-biophilia, Property 11: While paused the view keeps living
  /** **Validates: Requirements 6.5** */
  it(
    'Property 11: While paused the view keeps living',
    () => {
      fc.assert(
        fc.property(
          walkArb(NO_REDUCED),
          dtPatternArb,
          pointerArb,
          fc.boolean(),
          dtArb,
          (walk, pattern, pointer, moved, dt) => {
            const sim = runWalk(walk);
            sim.state = setPaused(sim.state, true);
            let acc = 0;
            let i = 0;
            while (acc < PAUSE_RAMP_S) {
              const d = pattern[i++ % pattern.length]!;
              step(sim, { pointer: null, pointerMoved: false, reduced: false }, d);
              acc += d;
            }
            const prev = sim.state;
            expect(prev.gain).toBe(0);
            const out = step(sim, { pointer, pointerMoved: moved, reduced: false }, dt);
            const s = out.state;
            expect(s.speed).toBe(0);
            expect(s.arc).toBe(prev.arc);

            // Look_Target smoothing still advances toward the ahead point.
            const ahead = sampleSplineByArc(SPLINE, s.arc + LOOK_AHEAD);
            const k = 1 - Math.exp(-dt / LOOK_SMOOTH_TAU);
            const lt = prev.lookTarget;
            expect(s.lookTarget.x).toBeCloseTo(lt.x + (ahead.x - lt.x) * k, 12);
            expect(s.lookTarget.y).toBeCloseTo(lt.y + (ahead.y - GAZE_DROP - lt.y) * k, 12);
            expect(s.lookTarget.z).toBeCloseTo(lt.z + (ahead.z - lt.z) * k, 12);

            // The view follower still moves while it has an error or a rate.
            const desired = anglesToward(s.position, s.lookTarget);
            if (desired) {
              const eYaw = wrapAngle(desired.yaw - prev.yaw);
              if (Math.abs(eYaw) > 1e-9 || Math.abs(prev.yawRate) > 1e-9) {
                expect(s.yaw !== prev.yaw || s.yawRate !== prev.yawRate).toBe(true);
              }
              const dp = Math.min(PATH_PITCH_MAX, Math.max(PATH_PITCH_MIN, desired.pitch));
              if (Math.abs(dp - prev.pitch) > 1e-9 || Math.abs(prev.pitchRate) > 1e-9) {
                expect(s.pitch !== prev.pitch || s.pitchRate !== prev.pitchRate).toBe(true);
              }
            }

            // Parallax still moves while it is away from its target or has a velocity.
            const t = s.parallaxTarget;
            const pp = prev.parallax;
            if (Math.abs(pp.yaw - t.yaw) > 1e-9 || Math.abs(pp.yawVel) > 1e-9) {
              expect(s.parallax.yaw !== pp.yaw || s.parallax.yawVel !== pp.yawVel).toBe(true);
            }
            if (Math.abs(pp.pitch - t.pitch) > 1e-9 || Math.abs(pp.pitchVel) > 1e-9) {
              expect(s.parallax.pitch !== pp.pitch || s.parallax.pitchVel !== pp.pitchVel).toBe(true);
            }
          },
        ),
        { numRuns: RUNS },
      );
    },
    TIMEOUT_MS,
  );

  // Feature: 03-ambient-camera-biophilia, Property 12: Reduced motion holds the window view
  /** **Validates: Requirements 7.2, 7.3, 7.5, 7.7** */
  it(
    'Property 12: Reduced motion holds the window view',
    () => {
      const expectWindow = (out: RigOutput) => {
        const p = out.position;
        const w = WINDOW_VIEW.position;
        check(
          Math.abs(p.x - w.x) <= EPS && Math.abs(p.y - w.y) <= EPS && Math.abs(p.z - w.z) <= EPS,
          () => `position ${JSON.stringify(p)} != window ${JSON.stringify(w)}`,
        );
        check(Math.abs(wrapAngle(out.yaw - WINDOW_VIEW.yaw)) <= EPS, () => `yaw ${out.yaw / DEG} deg`);
        check(Math.abs(out.pitch - WINDOW_VIEW.pitch) <= EPS, () => `pitch ${out.pitch / DEG} deg`);
        const px = out.state.parallax;
        check(px.yaw === 0 && px.pitch === 0, () => `parallax ${JSON.stringify(px)} not zero`);
      };

      // Hold: reduced and no Fade_Cut in progress -> window pose, zero parallax (7.3).
      fc.assert(
        fc.property(walkArb(ALL), dtPatternArb, fc.array(stepArb(ALL), { minLength: 1, maxLength: 100, size: 'max' }), (walk, pattern, steps) => {
          const sim = runWalk(walk);
          let i = 0;
          let t = 0;
          while (!(sim.state.reduced && sim.state.fadeCut === null)) {
            const dt = pattern[i++ % pattern.length]!;
            step(sim, { pointer: null, pointerMoved: false, reduced: true }, dt);
            t += dt;
            check(t < 2 * (FADE_DOWN_S + FADE_UP_S) + 0.1, () => 'never reached the held window view');
          }
          for (const st of steps) {
            applyAction(sim, st.action === 'toggleReduced' ? 'none' : st.action);
            const out = step(sim, { pointer: st.pointer, pointerMoved: st.pointerMoved, reduced: true }, st.dt);
            expectWindow(out);
          }
        }),
        { numRuns: RUNS },
      );

      // Rising edge: Fade_Cut (gain 0 by 1.2 s, dark at the cut, back up over 1.5 s), changes during
      // the fade are deferred (7.7), and the falling edge resumes from the window arc (7.5).
      fc.assert(
        fc.property(
          walkArb(PLAIN),
          dtPatternArb,
          fc.array(fc.boolean(), { minLength: 1, maxLength: 16 }),
          fc.boolean(),
          (walk, pattern, duringPrefs, finalPref) => {
            const sim = runWalk(walk);
            let i = 0;
            const nextDt = () => pattern[i++ % pattern.length]!;

            let dt = nextDt();
            let out = step(sim, { pointer: null, pointerMoved: false, reduced: true }, dt, checkView);
            expect(out.events).toContainEqual({ type: 'reduced-motion' });
            expect(out.motionScale).toBe(REDUCED_MOTION_SCALE);
            expect(out.state.fadeCut?.phase).toBe('down');
            let acc = dt;
            let j = 0;
            let cutAt = -1;
            for (;;) {
              dt = nextDt();
              const reduced = duringPrefs[j++ % duringPrefs.length]!;
              out = step(sim, { pointer: { x: 0.7, y: -0.4 }, pointerMoved: true, reduced }, dt, (p, inp, d, o) => {
                checkView(p, inp, d, o);
                checkGain(p, inp, d, o);
              });
              // Keep the pre-frame time explicitly: `acc - dt` after `acc += dt` is not an exact
              // inverse in floating point (1.5499999999999998 - 0.04999999999999993 === 1.5), which
              // made the crossing-frame check reject a correct cut (seed 1703708705).
              const prevAcc = acc;
              acc += dt;
              check(out.events.length === 0, () => `event during fade: ${JSON.stringify(out.events)}`);
              if (acc >= PAUSE_RAMP_S) check(out.state.gain === 0, () => `gain ${out.state.gain} at ${acc}s`);
              if (out.cut) {
                check(cutAt < 0, () => 'second cut');
                check(acc >= FADE_DOWN_S && prevAcc < FADE_DOWN_S, () => `cut at ${acc}s (prev ${prevAcc}s)`);
                check(Math.abs(out.exposure - FADE_DARK_EXPOSURE) <= 1e-12, () => `cut exposure ${out.exposure}`);
                cutAt = acc;
              }
              if (cutAt >= 0) expectWindow(out);
              else check(out.exposure >= FADE_DARK_EXPOSURE - EPS, () => `exposure ${out.exposure} below dark`);
              if (out.state.fadeCut === null) break;
              check(acc < FADE_DOWN_S + FADE_UP_S + 0.1, () => `fade still running at ${acc}s`);
            }
            check(cutAt >= 0, () => 'fade ended without a cut');
            check(acc - cutAt >= FADE_UP_S - EPS, () => `fade up took ${acc - cutAt}s`);
            check(out.exposure === MB_EXPOSURE_BASELINE, () => `exposure after fade ${out.exposure}`);
            check(out.state.reduced, () => 'reduced cleared during the fade');

            // Latest preference applied on the next frame.
            dt = nextDt();
            out = step(sim, { pointer: null, pointerMoved: false, reduced: finalPref }, dt, checkView);
            if (finalPref) {
              expectWindow(out);
              expect(out.events).toEqual([]);
            } else {
              expect(out.cut).toBe(false);
              expect(out.state.reduced).toBe(false);
              expect(out.events).toEqual([{ type: 'reduced-motion' }]);
              expect(out.motionScale).toBe(1.0);
              // The resume ramp applies unless the glide is paused (Requirement 6.2 conditions).
              if (out.state.paused) {
                expect(out.state.gain).toBe(0);
              } else {
                expect(out.state.gainRamp).toEqual({ from: 0, to: 1, duration: RESUME_RAMP_S, elapsed: dt });
              }
              expect(out.state.arc).toBeCloseTo(wrapArc(SPLINE, WINDOW_VIEW_ARC + out.state.speed * dt), 12);
            }
          },
        ),
        { numRuns: RUNS },
      );
    },
    TIMEOUT_MS,
  );

  // Feature: 03-ambient-camera-biophilia, Property 15: The rig is deterministic and has no time jump
  /** **Validates: Requirements 10.3, 10.4, 10.5** */
  it(
    'Property 15: The rig is deterministic and has no time jump',
    () => {
      fc.assert(
        fc.property(
          walkArb(ALL),
          fc.oneof(fc.constantFrom(0, -0, NaN, Infinity, -Infinity), fc.double({ max: 0, noNaN: true })),
          pointerArb,
          fc.boolean(),
          fc.boolean(),
          (walk, badDt, pointer, moved, reduced) => {
            const record = (): unknown[] => {
              const outs: unknown[] = [];
              runWalk(walk, (_p, _i, _d, o) => {
                outs.push({
                  position: o.position,
                  yaw: o.yaw,
                  pitch: o.pitch,
                  exposure: o.exposure,
                  events: o.events,
                  cut: o.cut,
                  motionScale: o.motionScale,
                });
              });
              return outs;
            };
            expect(record()).toEqual(record());

            let lastOut: RigOutput | null = null;
            const sim = runWalk(walk, (_p, _i, _d, o) => {
              lastOut = o;
            });
            const s = sim.state;
            const out = advanceRig(SPLINE, s, { pointer, pointerMoved: moved, reduced }, badDt);
            expect(out.state).toBe(s);
            expect(out.events).toEqual([]);
            expect(out.cut).toBe(false);
            expect(out.position).toEqual(s.position);
            expect(out.yaw).toBe(s.viewYaw);
            expect(out.pitch).toBe(s.viewPitch);
            expect(out.exposure).toBe(s.exposure);
            if (lastOut !== null) {
              const lo = lastOut as RigOutput;
              expect(out.position).toEqual(lo.position);
              expect(out.yaw).toBe(lo.yaw);
              expect(out.pitch).toBe(lo.pitch);
              expect(out.exposure).toBe(lo.exposure);
            }
          },
        ),
        { numRuns: RUNS },
      );
    },
    TIMEOUT_MS,
  );
});
