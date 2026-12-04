/**
 * Camera spline, arc-length parameterization and cruise speed profile for Little Nature.
 * The spline is a closed centripetal Catmull-Rom curve (alpha 0.5, evaluated in 3D) through
 * 40 knots: each corridor control point followed by the midpoint of its corridor segment.
 * The midpoint knots keep the curve within CORRIDOR_MAX_DEVIATION of the corridor polyline.
 * Pure math: no three.js or DOM imports.
 */
import { CORRIDOR_POINTS, shelteredRuns } from './cameraCorridor';

export interface Vec3 {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

export interface SplineData {
  readonly knots: readonly Vec3[]; // 40: corridor point i, then midpoint of segment i
  readonly length: number; // total closed arc length (about 323.6)
  readonly arcTable: readonly number[]; // cumulative arc length per sample, strictly increasing
  readonly samples: readonly Vec3[]; // sample positions matching arcTable
}

export const KNOTS_PER_SEGMENT = 2; // control point + midpoint
export const SAMPLES_PER_SPAN = 32; // arc-length table resolution
export const CATMULL_ROM_ALPHA = 0.5; // centripetal
export const CAM_MIN_ABOVE_TERRAIN = 1.4;
export const CAM_MAX_ABOVE_TERRAIN = 4.5;
export const LOOK_AHEAD = 10; // units of arc length
export const GAZE_DROP = 0.6; // Look_Target is this far below the ahead point
export const CRUISE_PROSPECT = 0.65; // units/s
export const CRUISE_REFUGE = 0.5; // units/s
export const CRUISE_BLEND = 12; // arc-length units of smootherstep at each refuge boundary

/** Corridor control point used for the reduced-motion Window_View. */
export const WINDOW_VIEW_INDEX = 5;
export const WINDOW_VIEW_YAW = (70 * Math.PI) / 180;
export const WINDOW_VIEW_PITCH = (1.5 * Math.PI) / 180;

export const SPLINE_KNOT_COUNT = CORRIDOR_POINTS.length * KNOTS_PER_SEGMENT;

/** smootherstep on [0, 1]: 6t^5 - 15t^4 + 10t^3, input clamped. */
export function smootherstep01(t: number): number {
  const u = t <= 0 ? 0 : t >= 1 ? 1 : t;
  return u * u * u * (u * (u * 6 - 15) + 10);
}

function buildKnots(): Vec3[] {
  const n = CORRIDOR_POINTS.length;
  const knots: Vec3[] = [];
  for (let i = 0; i < n; i++) {
    const a = CORRIDOR_POINTS[i]!;
    const b = CORRIDOR_POINTS[(i + 1) % n]!;
    knots.push(Object.freeze({ x: a.x, y: a.y, z: a.z }));
    knots.push(Object.freeze({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, z: (a.z + b.z) / 2 }));
  }
  return knots;
}

const KNOTS: readonly Vec3[] = Object.freeze(buildKnots());
const K = KNOTS.length;
const knot = (i: number): Vec3 => KNOTS[((i % K) + K) % K]!;

// Centripetal knot spacing per span: dt_j = |P_{j+1} - P_j|^alpha.
const spacing = (a: Vec3, b: Vec3): number =>
  Math.pow(Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z), CATMULL_ROM_ALPHA);

interface SpanEval {
  px: number; py: number; pz: number; // position
  dx: number; dy: number; dz: number; // derivative w.r.t. the knot parameter
}

/**
 * Barry-Goldman evaluation of span `span` (from knot span to knot span+1) at local fraction f in [0, 1],
 * with its analytic derivative. The parameter runs uniformly from t1 to t2 across the span.
 */
function evalSpan(span: number, f: number, out: SpanEval): SpanEval {
  const P0 = knot(span - 1);
  const P1 = knot(span);
  const P2 = knot(span + 1);
  const P3 = knot(span + 2);
  const t0 = 0;
  const t1 = t0 + spacing(P0, P1);
  const t2 = t1 + spacing(P1, P2);
  const t3 = t2 + spacing(P2, P3);
  const t = t1 + (t2 - t1) * f;

  const lerp = (
    pa: readonly [number, number, number], pb: readonly [number, number, number],
    da: readonly [number, number, number], db: readonly [number, number, number],
    ta: number, tb: number,
  ): [[number, number, number], [number, number, number]] => {
    const w = tb - ta;
    const ca = (tb - t) / w;
    const cb = (t - ta) / w;
    const p: [number, number, number] = [0, 0, 0];
    const d: [number, number, number] = [0, 0, 0];
    for (let c = 0; c < 3; c++) {
      p[c] = ca * pa[c]! + cb * pb[c]!;
      d[c] = (pb[c]! - pa[c]!) / w + ca * da[c]! + cb * db[c]!;
    }
    return [p, d];
  };

  const v = (p: Vec3): [number, number, number] => [p.x, p.y, p.z];
  const z3: [number, number, number] = [0, 0, 0];
  const [A1, dA1] = lerp(v(P0), v(P1), z3, z3, t0, t1);
  const [A2, dA2] = lerp(v(P1), v(P2), z3, z3, t1, t2);
  const [A3, dA3] = lerp(v(P2), v(P3), z3, z3, t2, t3);
  const [B1, dB1] = lerp(A1, A2, dA1, dA2, t0, t2);
  const [B2, dB2] = lerp(A2, A3, dA2, dA3, t1, t3);
  const [C, dC] = lerp(B1, B2, dB1, dB2, t1, t2);
  out.px = C[0]; out.py = C[1]; out.pz = C[2];
  out.dx = dC[0]; out.dy = dC[1]; out.dz = dC[2];
  return out;
}

function build(): SplineData {
  const samples: Vec3[] = [];
  const arcTable: number[] = [];
  const e: SpanEval = { px: 0, py: 0, pz: 0, dx: 0, dy: 0, dz: 0 };
  let total = 0;
  let prev: Vec3 | null = null;
  for (let span = 0; span < K; span++) {
    for (let j = 0; j < SAMPLES_PER_SPAN; j++) {
      // The first sample of each span is the knot itself, exactly.
      const p: Vec3 =
        j === 0 ? knot(span) : (evalSpan(span, j / SAMPLES_PER_SPAN, e), { x: e.px, y: e.py, z: e.pz });
      if (prev) total += Math.hypot(p.x - prev.x, p.y - prev.y, p.z - prev.z);
      samples.push(Object.freeze(p));
      arcTable.push(total);
      prev = p;
    }
  }
  const first = samples[0]!;
  total += Math.hypot(first.x - prev!.x, first.y - prev!.y, first.z - prev!.z);
  samples.push(first); // closed: last sample equals knot 0
  arcTable.push(total);
  return Object.freeze({
    knots: KNOTS,
    length: total,
    arcTable: Object.freeze(arcTable),
    samples: Object.freeze(samples),
  });
}

const SPLINE: SplineData = build();

/** Deterministic closed camera spline (built once; every call returns the same frozen data). */
export function buildCameraSpline(): SplineData {
  return SPLINE;
}

/** Total closed arc length of the camera spline (about 323.6). */
export const SPLINE_LENGTH: number = SPLINE.length;

/** Reference arc length of knot k (wrapped modulo the knot count). */
export function knotArc(s: SplineData, k: number): number {
  const n = s.knots.length;
  const kk = ((Math.trunc(k) % n) + n) % n;
  return s.arcTable[kk * SAMPLES_PER_SPAN]!;
}

/** Wraps arc to [0, length); non-finite input maps to 0. */
export function wrapArc(s: SplineData, arc: number): number {
  if (!Number.isFinite(arc)) return 0;
  const L = s.length;
  const w = arc - Math.floor(arc / L) * L;
  return w >= 0 && w < L ? w : 0;
}

/** Index i of the sample interval [arcTable[i], arcTable[i + 1]) containing the wrapped arc. */
function locate(s: SplineData, a: number): number {
  const tbl = s.arcTable;
  let lo = 0;
  let hi = tbl.length - 2;
  // Invariant: tbl[lo] <= a and (hi == last interval or a < tbl[hi + 1]).
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (tbl[mid]! <= a) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/** Position at arc length `arc` (wrapped modulo length; non-finite -> 0), linear between samples. */
export function sampleSplineByArc(s: SplineData, arc: number): Vec3 {
  const a = wrapArc(s, arc);
  const i = locate(s, a);
  const a0 = s.arcTable[i]!;
  const a1 = s.arcTable[i + 1]!;
  const p = s.samples[i]!;
  const q = s.samples[i + 1]!;
  const f = a1 > a0 ? Math.min(1, Math.max(0, (a - a0) / (a1 - a0))) : 0;
  if (f === 0) return p;
  return { x: p.x + (q.x - p.x) * f, y: p.y + (q.y - p.y) * f, z: p.z + (q.z - p.z) * f };
}

/** Unit tangent at arc length `arc`, in the direction of increasing arc (analytic spline derivative). */
export function splineTangent(s: SplineData, arc: number): Vec3 {
  const a = wrapArc(s, arc);
  const i = locate(s, a);
  const a0 = s.arcTable[i]!;
  const a1 = s.arcTable[i + 1]!;
  const f = a1 > a0 ? Math.min(1, Math.max(0, (a - a0) / (a1 - a0))) : 0;
  const span = Math.floor(i / SAMPLES_PER_SPAN);
  const local = (i - span * SAMPLES_PER_SPAN + f) / SAMPLES_PER_SPAN;
  const e = evalSpan(span, local, { px: 0, py: 0, pz: 0, dx: 0, dy: 0, dz: 0 });
  const len = Math.hypot(e.dx, e.dy, e.dz);
  if (!(len > 0)) return { x: 0, y: 0, z: -1 };
  return { x: e.dx / len, y: e.dy / len, z: e.dz / len };
}

/** Arc length of corridor control point 5 (the Window_View). */
export const WINDOW_VIEW_ARC: number = knotArc(SPLINE, WINDOW_VIEW_INDEX * KNOTS_PER_SEGMENT);

/** Arc-length interval of one Refuge_Run. Always start < end; a run that wraps has end > length. */
export interface RefugeArcRun {
  readonly start: number;
  readonly end: number;
}

function buildRefugeRuns(s: SplineData): readonly RefugeArcRun[] {
  const runs = shelteredRuns().map((r) => {
    const start = knotArc(s, r.startIndex * KNOTS_PER_SEGMENT);
    let end = knotArc(s, r.endIndex * KNOTS_PER_SEGMENT);
    if (end <= start) end += s.length; // wrapping run (startIndex > endIndex) or full loop
    return Object.freeze({ start, end });
  });
  return Object.freeze(runs);
}

/**
 * Arc intervals of every maximal sheltered corridor run (control-point arc of the first to the last
 * point in the run), in corridor index order. For the current corridor: points 3-6, 11-13, 15-17.
 */
export const REFUGE_RUNS: readonly RefugeArcRun[] = buildRefugeRuns(SPLINE);

export const WINDOW_VIEW: { readonly position: Vec3; readonly yaw: number; readonly pitch: number } =
  Object.freeze({
    position: sampleSplineByArc(SPLINE, WINDOW_VIEW_ARC),
    yaw: WINDOW_VIEW_YAW,
    pitch: WINDOW_VIEW_PITCH,
  });

/** Refuge weight of one run at arc `a`: 1 deep inside, 0 well outside, smootherstep across each boundary. */
function runWeight(run: RefugeArcRun, a: number, half: number): number {
  const enter = smootherstep01((a - (run.start - half)) / CRUISE_BLEND);
  const leave = 1 - smootherstep01((a - (run.end - half)) / CRUISE_BLEND);
  return Math.min(enter, leave);
}

/**
 * Cruise speed at arc length `arc`: CRUISE_PROSPECT outside every Refuge_Run, CRUISE_REFUGE inside
 * each, blended by a smootherstep over CRUISE_BLEND units centered on each run boundary. The weight
 * is the max over runs (adjacent runs never cancel). Each run is also tested one loop length either
 * side of `arc`, so the blend is measured by circular distance across the arc-0 seam.
 */
export function cruiseSpeed(s: SplineData, arc: number): number {
  const a = wrapArc(s, arc);
  const L = s.length;
  const half = CRUISE_BLEND / 2;
  const runs = s === SPLINE ? REFUGE_RUNS : buildRefugeRuns(s);
  let w = 0;
  for (const run of runs) {
    w = Math.max(w, runWeight(run, a, half), runWeight(run, a - L, half), runWeight(run, a + L, half));
  }
  return CRUISE_PROSPECT + (CRUISE_REFUGE - CRUISE_PROSPECT) * w;
}
