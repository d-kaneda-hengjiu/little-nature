import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import { corridorDistance, sampleCorridor } from '../../src/math/cameraCorridor';
import {
  CRUISE_PROSPECT,
  WINDOW_VIEW,
  WINDOW_VIEW_ARC,
  buildCameraSpline,
  sampleSplineByArc,
  smootherstep01,
  type Vec3,
} from '../../src/math/cameraMath';
import { placeTrees } from '../../src/math/floraPlacement';
import {
  MANUAL_BAND_LIMIT,
  MANUAL_BAND_TOL,
  MANUAL_EYE_MAX,
  MANUAL_EYE_MIN,
  MANUAL_LOOK_RATE_MAX,
  MANUAL_PITCH_MAX,
  MANUAL_PITCH_MIN,
  MANUAL_TRUNK_CLEARANCE,
  MANUAL_WALK_ACCEL,
  MANUAL_WALK_SPEED,
  RETURN_RAMP_S,
  advanceManual,
  advanceReturn,
  buildTrunkObstacles,
  createManualState,
  createReturnState,
  rigStateFromReturn,
  type ManualContext,
  type ManualInput,
  type ManualOutput,
  type ManualState,
  type ReturnOutput,
  type ReturnState,
  type ReturnTarget,
} from '../../src/math/manualCamera';
import {
  MAX_DT,
  SPEED_ACCEL_MAX,
  VIEW_RATE_MAX,
  advanceRig,
  createRigState,
  guardedPosition,
  setPaused,
  wrapAngle,
} from '../../src/math/rigMath';
import { WATER_Y, terrainH } from '../../src/math/terrainHeight';

const SPLINE = buildCameraSpline();
const TREES = placeTrees();
const OBSTACLES = buildTrunkObstacles(TREES);
const CTX: ManualContext = { spline: SPLINE, obstacles: OBSTACLES, bandLimit: MANUAL_BAND_LIMIT };
const EPS = 1e-9;
const RUNS = 100;
const TIMEOUT_MS = 180_000;
const DEG = Math.PI / 180;
const WATER_MIN_Y = WATER_Y + 2.0;

/** Cheap check for hot loops (expect() per frame is too slow). */
function check(cond: boolean, msg: () => string): void {
  if (!cond) throw new Error(msg());
}

const stepOf = (dt: number): number => (Number.isFinite(dt) ? Math.min(MAX_DT, Math.max(0, dt)) : 0);

// ---------- generators ----------

const dtArb = fc.double({ min: 1e-4, max: 0.05, noNaN: true });
const nonFiniteArb = fc.constantFrom(NaN, Infinity, -Infinity);
/** Deltas that must leave the state unchanged: non-finite, zero and negative. */
const badDtArb = fc.oneof(nonFiniteArb, fc.constantFrom(0, -0), fc.double({ max: -1e-12, noNaN: true }));

/**
 * Frame-delta pattern cycled for long sequences: biased toward larger deltas (4:1 from
 * [0.02, 0.05]) and always containing one 0.05 frame, so long walks and rejoins stay bounded.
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

const moveArb = fc.oneof(
  { arbitrary: fc.constantFrom(-1, 0, 1), weight: 8 },
  { arbitrary: fc.double({ min: -2, max: 2, noNaN: true }), weight: 2 },
  { arbitrary: nonFiniteArb, weight: 1 },
);
const lookArb = fc.oneof(
  { arbitrary: fc.constant(0), weight: 4 },
  { arbitrary: fc.double({ min: -0.3, max: 0.3, noNaN: true }), weight: 6 },
  { arbitrary: fc.double({ min: -10, max: 10, noNaN: true }), weight: 1 },
  { arbitrary: nonFiniteArb, weight: 1 },
);
const inputArb: fc.Arbitrary<ManualInput> = fc.record({
  forward: moveArb,
  strafe: moveArb,
  lookYaw: lookArb,
  lookPitch: lookArb,
  active: fc.boolean(),
});

/** One held input for `frames` frames, optionally preceded by one bad-dt frame. */
interface Segment {
  readonly input: ManualInput;
  readonly frames: number;
  readonly badDt: number | null;
}
const segmentArb: fc.Arbitrary<Segment> = fc.record({
  input: inputArb,
  frames: fc.oneof(
    { arbitrary: fc.integer({ min: 1, max: 40 }), weight: 4 },
    // Long holds walk all the way to the band edge or into trunks.
    { arbitrary: fc.integer({ min: 100, max: 400 }), weight: 1 },
  ),
  badDt: fc.option(badDtArb, { freq: 6 }),
});

interface Start {
  readonly position: Vec3;
  readonly yaw: number;
  readonly pitch: number;
}
const angleArb = fc.oneof(
  { arbitrary: fc.double({ min: -Math.PI, max: Math.PI, noNaN: true }), weight: 6 },
  { arbitrary: fc.double({ min: -20, max: 20, noNaN: true }), weight: 1 },
);
/** Pose near the corridor (radius up to 19, so some starts lie outside the band). */
const corridorStartArb: fc.Arbitrary<Start> = fc
  .record({
    u: fc.double({ min: 0, max: 1, maxExcluded: true, noNaN: true }),
    theta: fc.double({ min: 0, max: 2 * Math.PI, noNaN: true }),
    r: fc.double({ min: 0, max: 19, noNaN: true }),
    y: fc.double({ min: -5, max: 20, noNaN: true }),
    yaw: angleArb,
    pitch: fc.double({ min: -1.5, max: 1.5, noNaN: true }),
  })
  .map(({ u, theta, r, y, yaw, pitch }) => {
    const q = sampleCorridor(u);
    return { position: { x: q.x + r * Math.cos(theta), y, z: q.z + r * Math.sin(theta) }, yaw, pitch };
  });
/** Pose at or inside a trunk disc (including its exact center). */
const trunkStartArb: fc.Arbitrary<Start> = fc
  .record({
    i: fc.integer({ min: 0, max: OBSTACLES.length - 1 }),
    theta: fc.double({ min: 0, max: 2 * Math.PI, noNaN: true }),
    f: fc.oneof(fc.constant(0), fc.double({ min: 0, max: 1.5, noNaN: true })),
    yaw: angleArb,
    pitch: fc.double({ min: -1.5, max: 1.5, noNaN: true }),
  })
  .map(({ i, theta, f, yaw, pitch }) => {
    const o = OBSTACLES[i]!;
    const r = o.radius * f;
    return { position: { x: o.x + r * Math.cos(theta), y: 2, z: o.z + r * Math.sin(theta) }, yaw, pitch };
  });
const startArb = fc.oneof({ arbitrary: corridorStartArb, weight: 3 }, { arbitrary: trunkStartArb, weight: 1 });

interface Walk {
  readonly start: Start;
  readonly pattern: readonly number[];
  readonly segments: readonly Segment[];
}
function walkArb(maxSegments = 40): fc.Arbitrary<Walk> {
  return fc.record({
    start: startArb,
    pattern: dtPatternArb,
    // size 'max' so lengths span the whole range (the default size keeps arrays short).
    segments: fc.array(segmentArb, { minLength: Math.min(5, maxSegments), maxLength: maxSegments, size: 'max' }),
  });
}

// ---------- walk runner ----------

type Visitor = (prev: ManualState, input: ManualInput, dt: number, out: ManualOutput) => void;

function runWalk(walk: Walk, visit?: Visitor): ManualState {
  let state = createManualState(walk.start, CTX);
  let i = 0;
  const frame = (input: ManualInput, dt: number) => {
    const out = advanceManual(state, input, dt, CTX);
    visit?.(state, input, dt, out);
    state = out.state;
  };
  for (const seg of walk.segments) {
    if (seg.badDt !== null) frame(seg.input, seg.badDt);
    for (let f = 0; f < seg.frames; f++) frame(seg.input, walk.pattern[i++ % walk.pattern.length]!);
  }
  return state;
}

// ---------- per-frame invariants ----------

function checkEye(s: { x: number; y: number; z: number }): void {
  const h = terrainH(s.x, s.z);
  check(s.y >= h + MANUAL_EYE_MIN - EPS, () => `eye ${s.y} below terrain ${h} + ${MANUAL_EYE_MIN} at (${s.x}, ${s.z})`);
  check(s.y >= WATER_MIN_Y - EPS, () => `eye ${s.y} below water headroom ${WATER_MIN_Y}`);
  const top = Math.max(h + MANUAL_EYE_MAX, WATER_MIN_Y);
  check(s.y <= top + EPS, () => `eye ${s.y} above ${top} (terrain ${h})`);
}

function checkPlacement(s: { x: number; z: number }): void {
  check(Number.isFinite(s.x) && Number.isFinite(s.z), () => `non-finite position (${s.x}, ${s.z})`);
  const d = corridorDistance(s.x, s.z);
  check(
    d <= MANUAL_BAND_LIMIT + MANUAL_BAND_TOL,
    () => `corridor distance ${d} > ${MANUAL_BAND_LIMIT + MANUAL_BAND_TOL} at (${s.x}, ${s.z})`,
  );
  for (const o of OBSTACLES) {
    const r = Math.hypot(s.x - o.x, s.z - o.z);
    check(r >= o.radius - 1e-6, () => `inside trunk disc at (${o.x}, ${o.z}) r ${o.radius}: distance ${r}`);
  }
}

/** Property 7 frame check. */
const checkKinematics: Visitor = (prev, input, dt, out) => {
  const s = out.state;
  check(!('roll' in out) && !('roll' in s), () => 'roll present in manual output');
  check(
    out.position.x === s.x && out.position.y === s.y && out.position.z === s.z && out.yaw === s.yaw && out.pitch === s.pitch,
    () => 'output pose differs from state',
  );
  const step = stepOf(dt);
  if (step === 0) {
    check(s === prev, () => `dt ${dt} changed the state`);
    return;
  }
  const speed = Math.hypot(s.speedF, s.speedS);
  check(speed <= MANUAL_WALK_SPEED + EPS, () => `ground speed ${speed} > ${MANUAL_WALK_SPEED}`);
  const dv = Math.hypot(s.speedF - prev.speedF, s.speedS - prev.speedS);
  check(dv <= MANUAL_WALK_ACCEL * step + EPS, () => `velocity change ${dv} > ${MANUAL_WALK_ACCEL}*${step}`);
  const rate = MANUAL_LOOK_RATE_MAX * step;
  const dYaw = Math.abs(wrapAngle(s.yaw - prev.yaw));
  const dPitch = Math.abs(s.pitch - prev.pitch);
  check(dYaw <= rate + EPS, () => `yaw step ${dYaw / DEG} deg at dt ${step}`);
  check(dPitch <= rate + EPS, () => `pitch step ${dPitch / DEG} deg at dt ${step}`);
  if (!Number.isFinite(input.lookYaw)) check(dYaw <= EPS, () => `non-finite lookYaw turned ${dYaw}`);
  if (!Number.isFinite(input.lookPitch)) check(dPitch === 0, () => `non-finite lookPitch moved ${dPitch}`);
  check(
    s.pitch >= MANUAL_PITCH_MIN - EPS && s.pitch <= MANUAL_PITCH_MAX + EPS,
    () => `pitch ${s.pitch / DEG} deg out of range`,
  );
  check(s.yaw > -Math.PI - EPS && s.yaw <= Math.PI + EPS, () => `yaw ${s.yaw} not wrapped`);
  checkEye(s);
  check(s.idleSec === (input.active ? 0 : prev.idleSec + step), () => `idle ${s.idleSec} (prev ${prev.idleSec})`);
};

/** Property 8 frame check. */
const checkBand: Visitor = (_prev, _input, _dt, out) => {
  checkPlacement(out.state);
};

// ---------- rejoin runner ----------

const targetArb = fc.constantFrom<ReturnTarget>('glide', 'hold', 'window');

function expectedTarget(ret: ReturnState): Vec3 {
  return ret.target === 'window' ? WINDOW_VIEW.position : guardedPosition(SPLINE, ret.targetArc);
}

const dist3 = (a: Vec3, b: Vec3): number => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);

interface RejoinTrace {
  readonly outs: ReturnOutput[];
  readonly last: ReturnOutput;
  readonly elapsedWall: number;
}

/** Runs the rejoin to completion, checking every frame; returns the trace. */
function runRejoin(from: ManualState, target: ReturnTarget, pattern: readonly number[], badDts: readonly number[]): RejoinTrace {
  const ret0 = createReturnState(from, SPLINE, target);
  const fromPos: Vec3 = { x: from.x, y: from.y, z: from.z };
  let state = ret0;
  let prevPos = fromPos;
  let prevYaw = from.yaw;
  let prevPitch = from.pitch;
  let acc = 0;
  let i = 0;
  const outs: ReturnOutput[] = [];
  const limit = ret0.duration + 5;
  for (;;) {
    if (badDts.length && i % 7 === 3) {
      const bad = badDts[i % badDts.length]!;
      const o = advanceReturn(state, SPLINE, bad);
      check(o.state === state && !o.done, () => `bad dt ${bad} changed the rejoin`);
      check(dist3(o.position, prevPos) === 0, () => `bad dt ${bad} moved the camera`);
      check(o.yaw === prevYaw && o.pitch === prevPitch, () => `bad dt ${bad} turned the view`);
    }
    const dt = pattern[i++ % pattern.length]!;
    const out = advanceReturn(state, SPLINE, dt);
    acc += dt;
    outs.push(out);
    check(!('roll' in out) && !('roll' in out.state), () => 'roll present in rejoin output');
    const dView = Math.hypot(wrapAngle(out.yaw - prevYaw), out.pitch - prevPitch);
    check(dView <= VIEW_RATE_MAX * dt + EPS, () => `rejoin view step ${dView / DEG} deg at dt ${dt} (t ${acc})`);
    const jump = dist3(out.position, prevPos);
    if (outs.length === 1) {
      // First frame: exactly the smootherstep weight of the way from the manual pose.
      const k1 = smootherstep01(out.state.elapsed / ret0.duration);
      const bound = k1 * dist3(expectedTarget(out.state), fromPos) + 1e-9;
      check(jump <= bound, () => `first rejoin frame moved ${jump} > ${bound}`);
    }
    // No teleports anywhere (including the hand-off frame).
    check(jump <= 0.5, () => `rejoin position jump ${jump} at t ${acc}`);
    check(out.state.elapsed <= out.state.duration, () => 'elapsed beyond duration');
    prevPos = out.position;
    prevYaw = out.yaw;
    prevPitch = out.pitch;
    state = out.state;
    if (out.done) return { outs, last: out, elapsedWall: acc };
    check(acc <= limit, () => `rejoin not done after ${acc}s (planned ${ret0.duration}s)`);
  }
}

// ---------- properties ----------

describe('manualCamera properties', () => {
  // Feature: 05-loop-coverage-and-manual-camera, Property 7: Manual kinematics respect every motion bound
  /** **Validates: Requirements 7.1, 7.2, 7.3, 7.4, 7.5** */
  it(
    'Property 7: Manual kinematics respect every motion bound',
    () => {
      fc.assert(
        fc.property(walkArb(), (walk) => {
          runWalk(walk, checkKinematics);
        }),
        { numRuns: RUNS },
      );

      // A zero, negative or non-finite dt leaves any reachable state and pose unchanged.
      fc.assert(
        fc.property(walkArb(10), inputArb, badDtArb, (walk, input, bad) => {
          const s = runWalk(walk);
          const out = advanceManual(s, input, bad, CTX);
          expect(out.state).toBe(s);
          expect(out.position).toEqual({ x: s.x, y: s.y, z: s.z });
          expect(out.yaw).toBe(s.yaw);
          expect(out.pitch).toBe(s.pitch);
        }),
        { numRuns: RUNS },
      );
    },
    TIMEOUT_MS,
  );

  // Feature: 05-loop-coverage-and-manual-camera, Property 8: The soft boundary and trunk push-out keep the viewer in the walkable band
  /** **Validates: Requirements 7.6, 7.7** */
  it(
    'Property 8: The soft boundary and trunk push-out keep the viewer in the walkable band',
    () => {
      // Shipped obstacles: one per tree, radius flareRadius + clearance.
      expect(OBSTACLES.length).toBe(TREES.length);
      OBSTACLES.forEach((o, i) => {
        expect(o.radius).toBeCloseTo(TREES[i]!.flareRadius + MANUAL_TRUNK_CLEARANCE, 12);
      });

      // createManualState with a context resolves any start into a valid position.
      fc.assert(
        fc.property(startArb, (start) => {
          const s = createManualState(start, CTX);
          checkPlacement(s);
          checkEye(s);
        }),
        { numRuns: RUNS },
      );

      // Random walks (including long straight holds toward the band edge and into trunks).
      fc.assert(
        fc.property(walkArb(), (walk) => {
          checkPlacement(createManualState(walk.start, CTX));
          runWalk(walk, checkBand);
        }),
        { numRuns: RUNS },
      );

      // Straight walk out of the band from a corridor start: held at the boundary.
      fc.assert(
        fc.property(corridorStartArb, dtPatternArb, fc.double({ min: -1, max: 1, noNaN: true }), (start, pattern, strafe) => {
          let s = createManualState(start, CTX);
          let acc = 0;
          let i = 0;
          const input: ManualInput = { forward: 1, strafe, lookYaw: 0, lookPitch: 0, active: true };
          while (acc < 40) {
            const dt = pattern[i++ % pattern.length]!;
            s = advanceManual(s, input, dt, CTX).state;
            checkPlacement(s);
            acc += dt;
          }
        }),
        { numRuns: RUNS },
      );
    },
    TIMEOUT_MS,
  );

  // Feature: 05-loop-coverage-and-manual-camera, Property 9: The idle rejoin is smooth, deterministic and jump-free
  /** **Validates: Requirements 8.5, 8.6, 8.7, 10.3** */
  it(
    'Property 9: The idle rejoin is smooth, deterministic and jump-free',
    () => {
      fc.assert(
        fc.property(
          walkArb(12),
          targetArb,
          dtPatternArb,
          fc.array(badDtArb, { maxLength: 4 }),
          (walk, target, pattern, badDts) => {
            const from = runWalk(walk);
            const ret0 = createReturnState(from, SPLINE, target);

            // Plan: target arc in range and nearest (or the Window_View arc); duration >= ramp.
            expect(ret0.targetArc).toBeGreaterThanOrEqual(0);
            expect(ret0.targetArc).toBeLessThan(SPLINE.length);
            expect(ret0.duration).toBeGreaterThanOrEqual(RETURN_RAMP_S);
            expect(ret0.elapsed).toBe(0);
            if (target === 'window') {
              expect(ret0.targetArc).toBe(WINDOW_VIEW_ARC);
            } else {
              const p = sampleSplineByArc(SPLINE, ret0.targetArc);
              const dBest = Math.hypot(p.x - from.x, p.z - from.z);
              let dMin = Infinity;
              for (const q of SPLINE.samples) dMin = Math.min(dMin, Math.hypot(q.x - from.x, q.z - from.z));
              check(dBest <= dMin + 1e-9, () => `target arc distance ${dBest} > nearest sample ${dMin}`);
            }

            // Exactly at the manual pose before any time passes.
            const zero = advanceReturn(ret0, SPLINE, 0);
            expect(zero.state).toBe(ret0);
            expect(zero.position).toEqual({ x: from.x, y: from.y, z: from.z });
            expect(zero.yaw).toBe(from.yaw);
            expect(zero.pitch).toBe(from.pitch);
            expect(zero.done).toBe(false);

            const trace = runRejoin(from, target, pattern, badDts);
            const last = trace.last;

            // Completes within the planned duration plus one frame.
            check(
              trace.elapsedWall <= ret0.duration + MAX_DT + 1e-9,
              () => `rejoin took ${trace.elapsedWall}s, planned ${ret0.duration}s`,
            );
            // Ends exactly at the auto pose.
            expect(last.position).toEqual(expectedTarget(last.state));

            // Hand-off: the auto rig resumes from the rejoined state without a jump or rate spike.
            let base = createRigState(SPLINE, target === 'window');
            if (target === 'hold') base = setPaused(base, true);
            const rs = rigStateFromReturn(base, last.state, SPLINE);
            expect(rs.position).toEqual(last.position);
            expect(rs.viewYaw).toBe(last.yaw);
            expect(rs.viewPitch).toBe(last.pitch);
            const dt = pattern[0]!;
            const rig = advanceRig(SPLINE, rs, { pointer: null, pointerMoved: false, reduced: target === 'window' }, dt);
            expect(rig.cut).toBe(false);
            const dView = Math.hypot(wrapAngle(rig.yaw - last.yaw), rig.pitch - last.pitch);
            check(dView <= VIEW_RATE_MAX * dt + EPS, () => `hand-off view step ${dView / DEG} deg at dt ${dt}`);
            const jump = dist3(rig.position, last.position);
            check(jump <= 3 * CRUISE_PROSPECT * dt + 1e-6, () => `hand-off position jump ${jump} at dt ${dt}`);
            check(
              Math.abs(rig.state.speed - rs.speed) <= SPEED_ACCEL_MAX * dt + EPS,
              () => `hand-off speed step ${rs.speed} -> ${rig.state.speed}`,
            );

            // Deterministic: the same walk and rejoin produce identical outputs.
            const again = runRejoin(runWalk(walk), target, pattern, badDts);
            expect(again.outs).toEqual(trace.outs);
          },
        ),
        { numRuns: RUNS },
      );
    },
    TIMEOUT_MS,
  );
});
