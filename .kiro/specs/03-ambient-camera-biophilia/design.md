# Design Document: 03-ambient-camera-biophilia

## Overview

This spec adds the passive exploration camera and the experience controller of Little Nature. On load the viewer already glides along a smoothed closed spline that follows the creek and meadow, with slow roll-free view changes, subtle pointer parallax, a pause API, a stationary Prospect-Refuge window view for `prefers-reduced-motion: reduce`, and a 90-second Micro-Break with a soft exposure swell.

All path, speed, view and timeline math is pure TypeScript in `src/math/` and is covered by fast-check properties. The rig in `src/camera/ambientRig.ts` is the only new module that touches `three` and the DOM: it owns the rig state, reads pointer input and the reduced-motion media query, and writes the `PerspectiveCamera` pose and the renderer tone-mapping exposure. `src/main.ts` creates the rig, advances it inside `stepFrame`, and keeps the Experience_API in a module-scope variable for specs 04 and 05. The `window.__app` contract keeps its shape.

Notation: TypeScript 5 (strict), three 0.187.0, WebGL 2. Angles are radians inside the math; requirements state the human-facing degree limits.

### Facts from specs 01 and 02 (verified against the committed code)

| Fact | Source |
|---|---|
| `CORRIDOR_POINTS` is a frozen 20-point closed loop; `CORRIDOR_BOOT` is control point 2 `(6.0535, 2.1496, 14)` with target `(cxOf(-20), 0.5, -20)` | `src/math/cameraCorridor.ts` |
| `corridorNearest(x, z)` returns `{ distance, y, u }`; `corridorDistance`, `sampleCorridor(u)` wrap modulo 1; `CORRIDOR_LENGTH` about 321.73 | `src/math/cameraCorridor.ts` |
| `CORRIDOR_MAX_DEVIATION = 1.0`, `CORRIDOR_MIN_HEADROOM = 2.5`, `CORRIDOR_MIN_WATER_HEADROOM = 2.0` | `src/math/cameraCorridor.ts` |
| Sheltered control points are indices 3, 4, 5, 6 (one consecutive run); all others are open | `src/math/cameraCorridor.ts` |
| `terrainH(x, z)`, `WATER_Y = -0.35`, `cxOf(z)` are pure and import-free | `src/math/terrainHeight.ts` |
| Spec 02 proved trunk, canopy, shrub and treeline clearances against the corridor polyline, assuming the camera stays within `CORRIDOR_MAX_DEVIATION` of it | `src/math/floraPlacement.ts` (`CORRIDOR_CLEARANCE`, `shrubCorridorClear`) |
| `main.ts` sets the boot pose, owns `stepFrame(timeMs)` with `dt` clamped to `MAX_DT = 0.05`, the one-way auto downgrade (`auto` mode, `fpsEma < 40` for 3 s after a 0.5 s settle), context-loss handling, visibility pausing, and an internal `motion.setMotionScale(s, immediate)` forwarding to wind and fauna | `src/main.ts` |
| Renderer exposure `TONE_MAPPING_EXPOSURE = 0.72` | `src/scene/renderer.ts` |
| `verify-webgl.mjs` calls `app.stopLoop()`, then for each viewpoint sets `cam.position`/`lookAt` (or copies the boot pose) and calls `app.stepFrame(t)`; budgets `DRAW_CALL_BUDGET`, `TRIANGLE_BUDGET`; checks `gl.getError()`, luma stddev | `scripts/verify-webgl.mjs` |
| `last` resets to null on loop (re)start, so the first `dt` after a resume is 0 (no time jump) | `src/main.ts` `runLoop` |

### Numeric measurements (scratch script `tmp/design03-spline.mts`, committed heightfield)

The scratch script builds the Camera_Spline exactly as designed and samples it at 2000 points per span. With the 40 Spline_Knots (corridor points plus segment midpoints) and centripetal alpha 0.5:

| Quantity | Value | Requirement |
|---|---|---|
| Max xz deviation from the Corridor_Polyline | 0.519 (< 1.0) | 2.1 |
| Height above `terrainH` | 2.90 to 4.19 (in [1.4, 4.5]) | 2.2 |
| Min height above `WATER_Y` | 2.30 (>= 2.0) | 2.3 |
| Max `corridorNearest.y - spline.y` | 0.059 (< 0.1) | 2.4 |
| Spline_Length | 323.6 | 1.4 |
| Max Path_Yaw rate at cruise 0.65, look-ahead 10, gaze drop 0.6 | 7.12 deg/s (< 12) | 4.2 |
| Path_Pitch range at look-ahead 10, gaze drop 0.6 | -13.5 to +7.9 deg, clamped to [-10, +6] | 4.4 |
| Window_View at control point 5 `(6.7576, 1.9496, -28)` | head 3.00 above terrain, 2.30 above water | 7.6 |

Without the midpoint knots the plain 20-knot centripetal spline reaches deviation 1.354, which violates Requirement 2.1. Adding the segment midpoints as extra knots pulls the curve onto the polyline (0.519) because every corridor segment then has a knot at its center. This is the key design decision for Requirement 2.

### Accepted decisions

| # | Decision | Consequence |
|---|---|---|
| D1 | Spline knots are the 20 corridor points plus the 20 corridor segment midpoints (40 knots), centripetal alpha 0.5. | Max deviation 0.519 < 1.0, so spec 02 clearances hold. The window view and boot pose stay exact corridor points (both are knots). |
| D2 | Cruise 0.65 Prospect / 0.50 Refuge, look-ahead 10 units, gaze drop 0.6. | Measured max yaw rate 7.12 deg/s and pitch within the clamp, both inside the comfort caps with margin. |
| D3 | The rig never reads a wall clock or RNG; every transition is a duration-based ramp advanced by the Frame_Delta. | Determinism (Requirement 10.4, 10.5) and headless reproducibility. |
| D4 | The rig writes the camera and exposure only in Driven_Mode (loop not stopped via `stopLoop()`), tracked by a flag the Orchestrator sets. | `verify-webgl.mjs` keeps setting manual poses after `stopLoop()`; the AppContract shape is unchanged. |
| D5 | Pitch is clamped to [-10, +6] deg (path) and the view (path + parallax) to [-14, +10] deg; roll is literally never written (the rig composes yaw then pitch quaternions only). | Comfort and zero roll by construction. |
| D6 | Reduced-motion entry at runtime is a Fade_Cut (exposure down, hard camera cut at the dark point, exposure up), so the viewer never sees the camera teleport. | One allowed frame where the view-rate cap (Requirement 4.6) does not apply. |

## Architecture

```mermaid
graph TD
    main[src/main.ts] --> rig[camera/ambientRig.ts]
    rig --> cm[math/cameraMath.ts]
    rig --> rm[math/rigMath.ts]
    rig --> mb[math/microBreak.ts]
    cm --> corr[math/cameraCorridor.ts]
    cm --> th[math/terrainHeight.ts]
    rm --> cm
    rm --> mb
    corr --> th
    main --> motionScale[motion.setMotionScale -> wind, fauna]
```

Pure modules (`src/math/*`) import nothing from `three` or the DOM. `cameraMath.ts` and `rigMath.ts` and `microBreak.ts` import only other `src/math/` modules. `ambientRig.ts` is the only new module that imports `three` (for `PerspectiveCamera`, `Vector3`, `Quaternion`, `Euler`, `MathUtils`) and touches `window`, `document.matchMedia` and the renderer.

```mermaid
sequenceDiagram
    participant M as main.ts
    participant R as ambientRig.ts
    participant CM as cameraMath.ts
    participant RM as rigMath.ts
    participant MB as microBreak.ts
    M->>R: createAmbientRig(camera, renderer, { setMotionScale })
    R->>CM: buildCameraSpline() (once, at construction)
    M->>R: setDriven(true) before warm-up frame
    loop stepFrame(timeMs)
        M->>R: update(dt, tSec)
        R->>RM: advanceRig(state, input, dt)
        RM->>CM: sampleSplineByArc(s), cruiseSpeed(u)
        RM->>MB: advanceMicroBreak(mb, dt)
        R->>R: compose camera quaternion (yaw, pitch; roll 0)
        R->>R: renderer.toneMappingExposure = state.exposure
        R->>R: emit queued Experience_Events
    end
    M->>R: on pagehide(!persisted): dispose()
```

## Components and Interfaces

| Component | File | Interface | Pure |
|---|---|---|---|
| Camera spline and guards | `src/math/cameraMath.ts` | `buildCameraSpline`, `sampleSplineByArc`, `splineTangent`, `cruiseSpeed`, `SPLINE_LENGTH`, `WINDOW_VIEW_ARC`, guard constants | yes |
| Rig state advance | `src/math/rigMath.ts` | `createRigState`, `advanceRig`, `parallaxTargetFromPointer`, rig constants | yes |
| Micro-break timeline | `src/math/microBreak.ts` | `createMicroBreakState`, `startMicroBreak`, `cancelMicroBreak`, `advanceMicroBreak`, phase and exposure constants | yes |
| Ambient rig | `src/camera/ambientRig.ts` | `createAmbientRig(camera, renderer, deps): AmbientRig` | three + DOM |
| Orchestrator | `src/main.ts` | unchanged `window.__app: AppContract`; new module-scope `experience` handle | DOM |

## Data Models

- `Vec3`: `{ x, y, z }` plain object, used by the pure math so it never depends on `three`.
- `SplineData`: the built spline. `knots` (40 `Vec3`), `arcTable` (cumulative arc length per sample, strictly increasing, closed), `length`. Validation: `length > 0`; `arcTable` strictly increasing; `arcTable[last]` equals `length` within 1e-9.
- `RigState`: `arc` (Arc_Length in [0, SPLINE_LENGTH)), `speed` (current glide speed, units/s), `gain`, `gainRamp` ({ from, to, duration, elapsed } or null), `lookTarget` (smoothed `Vec3`), `yaw`, `pitch`, `yawRate`, `pitchRate` (path view state), `parallax` ({ yaw, pitch, yawVel, pitchVel }), `parallaxTarget` ({ yaw, pitch }), `pointerIdleSec`, `reduced` (bool), `fadeCut` ({ phase, elapsed } or null), `exposure`, `microBreak` (MicroBreakState), `paused` (bool). Validation: every number finite; `gain` in [0, 1]; `speed` in [0, 0.65]; `|parallax.yaw| <= 8 deg`, `|parallax.pitch| <= 4 deg`; `pitch` in the path clamp; `exposure` in [0.10, 0.85] (0.10 only during a Fade_Cut dark point).
- `RigInput`: `pointer` ({ x, y } in NDC [-1, 1] or null), `pointerMoved` (bool this frame), `reduced` (bool, the media query this frame). Validation: finite pointer or null.
- `MicroBreakState`: `active`, `phase` ('idle' | 'settle' | 'still' | 'swell' | 'resume'), `elapsed` (seconds in [0, 90]), `cancelRamp` ({ fromExposure, elapsed } or null). Validation: `elapsed` in [0, 90]; phase matches the elapsed interval unless cancelling.
- `ExperienceEvent`: `{ type, phase? }`. `type` one of the six event names; `phase` present only on `microbreak-phase`.
- `ExperienceState`: `{ paused, reduced, speed, arcFraction, exposure, microBreak: { active, phase, elapsed, remaining } }`.

## Core Interfaces/Types

```ts
// ---------- src/math/cameraMath.ts (pure) ----------
export interface Vec3 { readonly x: number; readonly y: number; readonly z: number }
export interface SplineData {
  readonly knots: readonly Vec3[];        // 40: corridor point i, then midpoint of segment i
  readonly length: number;                // total closed arc length (about 323.6)
  readonly arcTable: readonly number[];    // cumulative arc length per sample, strictly increasing
  readonly samples: readonly Vec3[];       // sample positions matching arcTable
}
export const KNOTS_PER_SEGMENT = 2;        // control point + midpoint
export const SAMPLES_PER_SPAN = 32;        // arc-length table resolution
export const CATMULL_ROM_ALPHA = 0.5;      // centripetal
export const CAM_MIN_ABOVE_TERRAIN = 1.4;
export const CAM_MAX_ABOVE_TERRAIN = 4.5;
export const LOOK_AHEAD = 10;              // units of arc length
export const GAZE_DROP = 0.6;              // Look_Target is this far below the ahead point
export const CRUISE_PROSPECT = 0.65;       // units/s
export const CRUISE_REFUGE = 0.50;         // units/s
export const CRUISE_BLEND = 12;            // arc-length units of smootherstep at each refuge boundary
export const WINDOW_VIEW_ARC: number;      // arc length of corridor control point 5
export const WINDOW_VIEW: { readonly position: Vec3; readonly yaw: number; readonly pitch: number };

export function buildCameraSpline(): SplineData;              // deterministic, no inputs
export function sampleSplineByArc(s: SplineData, arc: number): Vec3; // arc wraps modulo length; non-finite -> arc 0
export function splineTangent(s: SplineData, arc: number): Vec3;     // unit tangent, direction of increasing arc
export function cruiseSpeed(s: SplineData, arc: number): number;     // CRUISE_REFUGE..CRUISE_PROSPECT

// ---------- src/math/rigMath.ts (pure) ----------
export const MAX_DT = 0.05;
export const BOOT_RAMP_S = 3.0;
export const PAUSE_RAMP_S = 1.2;
export const RESUME_RAMP_S = 3.0;
export const SPEED_ACCEL_MAX = 1.1;        // units/s^2
export const LOOK_SMOOTH_TAU = 1.0;        // seconds
export const YAW_RATE_MAX = (12 * Math.PI) / 180;   // rad/s (path)
export const PITCH_RATE_MAX = (12 * Math.PI) / 180;
export const VIEW_RATE_MAX = (20 * Math.PI) / 180;  // rad/s (path + parallax)
export const ANGULAR_ACCEL_MAX = (30 * Math.PI) / 180; // rad/s^2
export const PATH_PITCH_MIN = (-10 * Math.PI) / 180;
export const PATH_PITCH_MAX = (6 * Math.PI) / 180;
export const VIEW_PITCH_MIN = (-14 * Math.PI) / 180;
export const VIEW_PITCH_MAX = (10 * Math.PI) / 180;
export const PARALLAX_YAW_MAX = (8 * Math.PI) / 180;
export const PARALLAX_PITCH_MAX = (4 * Math.PI) / 180;
export const PARALLAX_OMEGA = 2.5;         // rad/s critically damped
export const PARALLAX_RATE_MAX = (8 * Math.PI) / 180;
export const POINTER_IDLE_S = 3.0;
export const REDUCED_MOTION_SCALE = 0.35;
export const FADE_DOWN_S = 1.5;
export const FADE_UP_S = 1.5;
export const FADE_DARK_EXPOSURE = 0.10;

export interface RigState { /* see Data Models; all fields readonly in practice */ }
export interface RigInput {
  readonly pointer: { readonly x: number; readonly y: number } | null;
  readonly pointerMoved: boolean;
  readonly reduced: boolean;
}
export interface RigOutput {
  readonly state: RigState;
  readonly position: Vec3;
  readonly yaw: number;                    // View_Yaw
  readonly pitch: number;                  // View_Pitch
  readonly exposure: number;
  readonly events: readonly ExperienceEvent[];
}
export function createRigState(spline: SplineData): RigState; // boot pose, gain ramp 0->1 pending
export function advanceRig(spline: SplineData, state: RigState, input: RigInput, dt: number): RigOutput;
export function setPaused(state: RigState, paused: boolean): RigState;
export function parallaxTargetFromPointer(x: number, y: number): { yaw: number; pitch: number };

// ---------- src/math/microBreak.ts (pure) ----------
export const MB_TOTAL_S = 90;
export const MB_SETTLE_END = 12;
export const MB_STILL_END = 72;
export const MB_SWELL_END = 84;           // resume runs 84..90
export const MB_SWELL_PEAK = 0.82;
export const MB_EXPOSURE_MAX = 0.85;
export const MB_EXPOSURE_RATE_MAX = 0.05; // per second
export const MB_CANCEL_S = 3.0; // matches the other comfort ramps (user decision)
export type MicroBreakPhase = 'idle' | 'settle' | 'still' | 'swell' | 'resume';
export interface MicroBreakState {
  readonly active: boolean; readonly phase: MicroBreakPhase;
  readonly elapsed: number; readonly cancelRamp: { readonly fromExposure: number; readonly elapsed: number } | null;
}
export interface MicroBreakOutput { readonly state: MicroBreakState; readonly exposure: number; readonly phaseChanged: boolean; readonly completed: boolean }
export function createMicroBreakState(): MicroBreakState;
export function startMicroBreak(s: MicroBreakState): MicroBreakState;      // no-op if active
export function cancelMicroBreak(s: MicroBreakState, exposure: number): MicroBreakState; // no-op if idle
export function advanceMicroBreak(s: MicroBreakState, dt: number): MicroBreakOutput;

// ---------- src/camera/ambientRig.ts (three + DOM) ----------
export type ExperienceEventType =
  | 'glide-paused' | 'reduced-motion'
  | 'microbreak-start' | 'microbreak-phase' | 'microbreak-complete' | 'microbreak-cancel';
export interface ExperienceEvent { readonly type: ExperienceEventType; readonly phase?: MicroBreakPhase }
export interface ExperienceState {
  readonly paused: boolean; readonly reduced: boolean; readonly speed: number;
  readonly arcFraction: number; readonly exposure: number;
  readonly microBreak: { readonly active: boolean; readonly phase: MicroBreakPhase; readonly elapsed: number; readonly remaining: number };
}
export interface ExperienceApi {
  setGlidePaused(paused: boolean): void;
  isGlidePaused(): boolean;
  startMicroBreak(): void;
  cancelMicroBreak(): void;
  getState(): ExperienceState;
  subscribe(listener: (e: ExperienceEvent) => void): () => void;
}
export interface AmbientRigDeps { setMotionScale(s: number, immediate?: boolean): void }
export interface AmbientRig extends ExperienceApi, Disposable {
  setDriven(driven: boolean): void;        // Orchestrator: true while the user loop runs
  update(dt: number, tSec: number): void;  // called from stepFrame
  readonly api: ExperienceApi;
}
export function createAmbientRig(camera: PerspectiveCamera, renderer: WebGLRenderer, deps: AmbientRigDeps): AmbientRig;
```

## Key Functions with Formal Specifications

### Spline (`src/math/cameraMath.ts`)

```ts
// Knots: for each corridor segment i, push CORRIDOR_POINTS[i], then the segment midpoint
// (xz from the polyline, y linearly interpolated). 40 knots, closed.
// Centripetal Catmull-Rom: knot spacing t_{j+1} = t_j + |P_{j+1} - P_j|^alpha, alpha = 0.5,
// evaluated in 3D. A closed curve wraps the knot index modulo 40.
```

**`buildCameraSpline()`**
- Postconditions: 40 knots; `samples` has `40 * SAMPLES_PER_SPAN + 1` entries with `samples[0] == samples[last] == knot 0`; `arcTable` strictly increasing with `arcTable[last] == length`; pure (same output every call). The first knot of every corridor segment is that corridor control point, so the spline passes through all 20 control points.

**`sampleSplineByArc(spline, arc)`**
- Preconditions: `spline` built by `buildCameraSpline`.
- Postconditions: `arc` is wrapped to `[0, length)` (`floor` modulo); a non-finite `arc` is treated as 0; returns the position at that arc length found by binary search in `arcTable` and linear interpolation between adjacent samples; the reference arc length of the result differs from the requested arc by at most the per-sample spacing (<= 0.02 for `SAMPLES_PER_SPAN = 32`); pure.

**`cruiseSpeed(spline, arc)`**
- Postconditions: returns `CRUISE_PROSPECT` on Prospect_Segments and `CRUISE_REFUGE` on the Refuge_Segment, blended by `smootherstep` over `CRUISE_BLEND` units of arc length at each boundary; result in `[CRUISE_REFUGE, CRUISE_PROSPECT]`; pure. The Refuge_Segment is the arc interval between the arc lengths of the first and last of the consecutive sheltered control points (indices 3 and 6).

### Rig advance (`src/math/rigMath.ts`)

`advanceRig` runs these steps in order, each clamped so the stated caps hold for any `dt` in (0, 0.05]:

```ts
function advanceRig(spline, state, input, dt) {
  dt = Number.isFinite(dt) ? clamp(dt, 0, MAX_DT) : 0;   // 0 -> no change (Requirement 10.3)
  const events = [];
  // 1. Reduced-motion edge: compare input.reduced to state.reduced.
  //    On rising edge: start a Fade_Cut; emit 'reduced-motion'; request motion scale 0.35.
  //    On falling edge: clear reduced; start resume ramp from WINDOW_VIEW_ARC; request 1.0.
  // 2. Micro-break: advance the timeline; apply its gain ramps and exposure; queue phase/complete events.
  // 3. Glide gain: advance the active Gain_Ramp (smootherstep of elapsed/duration); gain in [0, 1].
  // 4. Speed: target = cruiseSpeed(arc) * gain; move speed toward target, |dspeed| <= SPEED_ACCEL_MAX * dt;
  //    arc = (arc + speed * dt) mod length.
  // 5. Look target: aheadArc = arc + LOOK_AHEAD; raw = sample(aheadArc) - (0, GAZE_DROP, 0);
  //    exponential smoothing lookTarget += (raw - lookTarget) * (1 - exp(-dt / LOOK_SMOOTH_TAU)).
  // 6. Path yaw/pitch: desired from (lookTarget - position); clamp pitch to [PATH_PITCH_MIN, MAX];
  //    rate-limit yaw/pitch toward desired with |rate| <= YAW/PITCH_RATE_MAX and
  //    |d rate| <= ANGULAR_ACCEL_MAX * dt (trapezoidal approach so it eases, not bang-bang).
  // 7. Parallax: target from input (unless reduced or a Fade_Cut holds it at 0); critically damped
  //    spring (omega = PARALLAX_OMEGA) with per-axis rate <= PARALLAX_RATE_MAX; clamp offset to the box.
  //    pointerIdleSec += dt (reset to 0 on pointerMoved); after POINTER_IDLE_S target = 0.
  // 8. View = path + parallax; clamp View_Pitch to [VIEW_PITCH_MIN, MAX]; rate-limit the combined
  //    view angle to VIEW_RATE_MAX * dt, except on the Fade_Cut cut frame.
  // 9. Fade_Cut: advance down/cut/up; at the cut instant set arc = WINDOW_VIEW_ARC, position/view to the
  //    window view, parallax to 0; exposure follows the fade curve (micro-break exposure wins only when active).
  // position = reduced && !fadeCut ? WINDOW_VIEW.position : sampleSplineByArc(spline, arc), with y guard.
  return { state', position, yaw, pitch, exposure, events };
}
```
- Postconditions (for any `dt` in (0, 0.05], any reachable state): `gain'` in [0, 1]; `speed'` in [0, CRUISE_PROSPECT] and in [CRUISE_REFUGE, CRUISE_PROSPECT] when `gain' == 1`; `|speed' - speed| <= SPEED_ACCEL_MAX * dt`; `|yaw' - yaw| <= YAW_RATE_MAX * dt + eps` and likewise for path pitch; `|yawRate' - yawRate| <= ANGULAR_ACCEL_MAX * dt + eps`; roll is never produced (the rig returns yaw and pitch only); `|parallax| <= (PARALLAX_YAW_MAX, PARALLAX_PITCH_MAX)`; View_Pitch in [VIEW_PITCH_MIN, VIEW_PITCH_MAX]; combined view rotation <= VIEW_RATE_MAX * dt except on a cut frame; with `dt == 0` the output equals the previous frame; pure.
- Determinism: no `Date`, `performance` or `Math.random`; every time base is `state.*.elapsed + dt`.

**Gain ramp.** A ramp is `{ from, to, duration, elapsed }`. Each frame `elapsed += dt`; `gain = from + (to - from) * smootherstep(min(1, elapsed / duration))`; when `elapsed >= duration` the ramp clears and `gain = to`. Restarting a ramp always sets `from = current gain`, so gain is continuous (no jump) and Requirement 6.6 holds.

**Critically damped parallax.** Standard semi-implicit critically damped spring per axis: `vel += (-2 * omega * vel - omega^2 * (offset - target)) * dt; offset += vel * dt`, then clamp `|vel| <= PARALLAX_RATE_MAX` and clamp `offset` to its box. A critically damped spring never overshoots, so the box bound holds for any target inside the box; the explicit clamp guards the first frames and non-finite guards.

### Micro-break (`src/math/microBreak.ts`)

```ts
function advanceMicroBreak(s, dt) {
  if (s.cancelRamp) { /* ease exposure from fromExposure to 0.72 over MB_CANCEL_S, |rate| <= 0.1/s; when done -> idle */ }
  if (!s.active) return { state: s, exposure: 0.72, phaseChanged: false, completed: false };
  const elapsed = min(MB_TOTAL_S, s.elapsed + dt);
  const phase = phaseOf(elapsed);                 // settle/still/swell/resume by the interval
  const exposure = swellExposure(elapsed);        // 0.72 outside swell; 0.72->0.82 hold ->0.72 inside [72,84]
  const completed = elapsed >= MB_TOTAL_S;
  return { state: completed ? idle : { active: true, phase, elapsed, cancelRamp: null },
           exposure, phaseChanged: phase !== s.phase, completed };
}
```
- Postconditions: `exposure` in [0.72, MB_EXPOSURE_MAX]; `|exposure(t+dt) - exposure(t)| <= MB_EXPOSURE_RATE_MAX * dt + eps`; `elapsed` advances only by `dt` and never exceeds 90; at `elapsed == 90` the state is idle and `exposure == 0.72`; the swell curve is smootherstep up (72..76), hold (76..80), smootherstep down (80..84); pure.

### Ambient rig (`src/camera/ambientRig.ts`)

- Construction: builds the spline once, creates the rig state, reads `matchMedia('(prefers-reduced-motion: reduce)')`, and adds `pointermove`, `pointerleave` and `blur` listeners plus a `change` listener on the media query. Pointer events with `pointerType === 'touch'` are ignored (Requirement 5.5). The latest pointer NDC and a `pointerMoved` flag are stored for the next `update`.
- `setDriven(driven)`: records Driven_Mode. `update(dt, tSec)` returns immediately when not driven (Requirement 10.2), so the rig writes nothing after `stopLoop()`.
- `update(dt, tSec)`: builds the `RigInput` (pointer, pointerMoved since last frame, current reduced-motion value), calls `advanceRig`, then writes `camera.position`, composes `camera.quaternion` from an `Euler(pitch, yaw, 0, 'YXZ')` (roll literally 0), sets `renderer.toneMappingExposure = output.exposure`, and dispatches queued events. `pointerMoved` is cleared after the frame.
- Experience_API: `setGlidePaused`, `startMicroBreak`, `cancelMicroBreak` mutate the stored state through the pure helpers and queue events; `getState` maps the rig state to `ExperienceState`; `subscribe` adds a listener and returns an unsubscribe closure. Events are delivered synchronously in emission order during `update`; a throwing listener is caught, logged once with `console.warn`, and the remaining listeners still receive the event (Requirement 9.3).
- `dispose()` (idempotent via `once`): removes the four listeners and clears the subscriber list.

### Orchestrator changes (`src/main.ts`)

```ts
const rig = createAmbientRig(camera, renderer, { setMotionScale });
experience = rig.api;                 // module-scope handle for specs 04 and 05 (not on __app)

function stepFrame(timeMs) {
  const dt = last === null ? 0 : clamp((timeMs - last) / 1000, 0, MAX_DT);
  last = timeMs;
  /* existing fps and auto-downgrade */
  const tSec = timeMs / 1000;
  rig.update(dt, tSec);               // writes camera + exposure only while driven
  water.update(tSec); /* wind, trees, grass, fauna */
  renderer.render(scene, camera); frame++;
}

app.stopLoop = () => { userWantsLoop = false; haltLoop(); rig.setDriven(false); };
app.startLoop = () => { userWantsLoop = true; rig.setDriven(true); resumeIfWanted(); };
// before the warm-up frame:
rig.setDriven(true);
stepFrame(0);                         // warm-up uses the boot pose (dt 0, no movement)
```
The rig reads the frame delta the Orchestrator already computes; a resumed loop starts with `last = null` so the first `dt` is 0 and the rig does not jump (Requirement 10.3). `pagehide` with `!persisted` adds `rig.dispose()` to the existing disposer. The `AppContract` shape, `getMetrics` and the auto-downgrade are untouched (Requirements 9.5, 10.6).

### `scripts/verify-webgl.mjs` changes

After the existing captures (which still run with the loop stopped and manual poses, Decision D4), add a glide check inside the page:
- `app.startLoop()`, then call `app.stepFrame(t)` 120 times with `t` increasing by 50 ms, recording `camera.position` and `camera.quaternion` each frame; `app.stopLoop()`.
- Fail if total displacement `< 1.0`, any frame roll `> 1e-6` rad (roll extracted from the quaternion), any between-frame rotation `> 1.0` deg, or `gl.getError() !== 0`.
- Emulate reduced motion with `page.emulateMedia({ reducedMotion: 'reduce' })`, run 120 frames, assert the camera equals `WINDOW_VIEW` within 1e-3 units and 0.01 deg and exposure 0.72 within 1e-6, and capture a `window` shot that passes the draw-call, triangle and non-blank checks. Reset the emulation, run 120 frames, assert the camera moved `>= 1.0` from the window view.
- Log displacement, max per-frame rotation and roll for every glide check.

## Prework

Property reflection consolidated the testable criteria: the three height criteria (2.2, 2.3, 2.4) merge into one height-band property; the speed criteria (3.3, 3.5) merge into one speed/arc property with 3.4 as a separate acceleration property; the path-rate criteria (4.2, 4.3, 4.6) merge into one view-rate property with 4.4/4.5 as a pitch/roll invariant; parallax bound and non-finite guard (5.2, 5.7) merge; the micro-break exposure criteria (8.4, 8.5, 8.7, 8.9) merge into one exposure property, and the phase criteria (8.1, 8.3, 8.11) into one timeline property. Example-only criteria (API shape, event delivery, DOM pointer handling, boot order, `setMotionScale` calls) are covered by unit tests; verifier criteria by the headless script.

## Correctness Properties

*A property is a characteristic or behavior that should hold true across all valid executions of a system-essentially, a formal statement about what the system should do. Properties serve as the bridge between human-readable specifications and machine-verifiable correctness guarantees.*

Seeds and inputs are drawn from fast-check generators; every property runs at least 100 times. `dt` sequences draw from `fc.double({ min: 1e-4, max: 0.05, noNaN: true })` unless the property states otherwise; arc and pointer generators include non-finite values where the criterion is an edge case.

### Property 1: Spline passes through its knots and is closed and smooth

For any knot index k in [0, 39], `sampleSplineByArc` at the reference arc length of knot k returns that knot within 1e-9; `sampleSplineByArc(0)` equals `sampleSplineByArc(SPLINE_LENGTH)` within 1e-9; and the unit tangents on the two sides of every knot, including the seam, differ by at most 1e-4 radians. The spline passes through all 20 corridor control points because each is a knot.

**Validates: Requirements 1.1, 1.2, 1.3**

### Property 2: Arc-length table is well formed and the sampler is accurate

The arc-length table has `40 * SAMPLES_PER_SPAN + 1` entries that strictly increase and end at `SPLINE_LENGTH`. For any finite arc value, the reference arc length of `sampleSplineByArc` differs from the requested arc modulo `SPLINE_LENGTH` by at most 0.02 units, and for any non-finite arc the result equals `sampleSplineByArc(0)`.

**Validates: Requirements 1.4, 1.5, 1.6**

### Property 3: Spline stays inside the proven corridor

For any Arc_Fraction u in [0, 1), the xz distance from `sampleSplineByArc(u * SPLINE_LENGTH)` to the Corridor_Polyline is at most `CORRIDOR_MAX_DEVIATION` (1.0).

**Validates: Requirements 2.1**

### Property 4: Spline height stays in the comfort band

For any Arc_Fraction u in [0, 1), the spline point (x, y, z) satisfies `terrainH(x, z) + 1.4 <= y <= terrainH(x, z) + 4.5`, `y - WATER_Y >= 2.0`, and `y >= corridorNearest(x, z).y - 0.1`.

**Validates: Requirements 2.2, 2.3, 2.4, 7.6**

### Property 5: Cruise speed is bounded and segment-aware

For any arc length, `cruiseSpeed` lies in `[CRUISE_REFUGE, CRUISE_PROSPECT]`; it equals `CRUISE_PROSPECT` at arc lengths more than `CRUISE_BLEND` inside a Prospect_Segment and `CRUISE_REFUGE` more than `CRUISE_BLEND` inside the Refuge_Segment.

**Validates: Requirements 3.2**

### Property 6: Glide speed and arc advance within bounds

For any reachable rig state, any `RigInput` and any `dt` in (0, 0.05], after `advanceRig` the glide speed lies in `[0, CRUISE_PROSPECT]`, lies in `[CRUISE_REFUGE, CRUISE_PROSPECT]` whenever the Glide_Gain equals 1, the change in speed satisfies `|speed' - speed| <= SPEED_ACCEL_MAX * dt + 1e-9`, and the arc length equals `(arc + speed' * dt)` modulo `SPLINE_LENGTH` advancing forward.

**Validates: Requirements 3.3, 3.4, 3.5**

### Property 7: View changes are slow, pitch-bounded and roll-free

For any reachable rig state, any `RigInput` and any `dt` in (0, 0.05] that is not a Fade_Cut cut frame, after `advanceRig` the Path_Yaw and Path_Pitch each change by at most `YAW_RATE_MAX * dt + 1e-9`, the path angular rates change by at most `ANGULAR_ACCEL_MAX * dt + 1e-9`, the combined View_Yaw and View_Pitch rotate by at most `VIEW_RATE_MAX * dt + 1e-9`, the Path_Pitch lies in `[PATH_PITCH_MIN, PATH_PITCH_MAX]`, the View_Pitch lies in `[VIEW_PITCH_MIN, VIEW_PITCH_MAX]`, and the output contains no roll component.

**Validates: Requirements 4.2, 4.3, 4.4, 4.5, 4.6**

### Property 8: Pointer parallax stays in its box and damps without overshoot

For any sequence of `RigInput` pointer values (including null and non-finite components) and any `dt` sequence in (0, 0.05], the Parallax_Offset always satisfies `|yaw| <= PARALLAX_YAW_MAX` and `|pitch| <= PARALLAX_PITCH_MAX`, each axis velocity satisfies `|vel| <= PARALLAX_RATE_MAX`, and a non-finite pointer leaves the parallax target unchanged. `parallaxTargetFromPointer(x, y)` returns `(-x * PARALLAX_YAW_MAX, y * PARALLAX_PITCH_MAX)` clamped to the box.

**Validates: Requirements 5.1, 5.2, 5.3, 5.7**

### Property 9: Parallax returns to zero after the pointer is idle

For any reachable rig state, holding the pointer still (no `pointerMoved`) for `POINTER_IDLE_S` plus a further `POINTER_IDLE_S` seconds of accumulated `dt` brings the Parallax_Offset within 0.05 degrees of zero on both axes.

**Validates: Requirements 5.4**

### Property 10: Gain ramps are continuous and reach their target

For any reachable rig state, after a pause the Glide_Gain reaches 0 within `PAUSE_RAMP_S` seconds of accumulated `dt` and the glide speed is 0; after a resume (while not paused and not reduced) the Glide_Gain reaches 1 within `RESUME_RAMP_S` seconds; across any retarget the Glide_Gain is continuous with `|gain' - gain|` bounded by the ramp rate times `dt`, so a shorter ramp never causes a jump.

**Validates: Requirements 3.1, 6.1, 6.2, 6.6, 8.2, 8.6**

### Property 11: While paused the view keeps living

For any reachable rig state with Glide_Gain 0, any `RigInput` and any `dt` in (0, 0.05], `advanceRig` still advances the Look_Target smoothing, the Path_Yaw and Path_Pitch, and the Parallax_Offset, while the glide speed stays 0.

**Validates: Requirements 6.5**

### Property 12: Reduced motion holds the window view

For any `RigInput` with `reduced` true while no Fade_Cut is in progress and any `dt` in (0, 0.05], after `advanceRig` the camera position equals `WINDOW_VIEW.position` within 1e-9, the View_Yaw and View_Pitch equal the Window_View angles, and the Parallax_Offset is zero. On the rising edge of `reduced` a Fade_Cut lowers the exposure to `FADE_DARK_EXPOSURE` and returns it, and on the falling edge the state begins a resume ramp from `WINDOW_VIEW_ARC`.

**Validates: Requirements 7.2, 7.3, 7.5, 7.7**

### Property 13: Micro-break phases follow the fixed timeline

For any elapsed time in [0, 90], `phaseOf(elapsed)` is settle on [0, 12), still on [12, 72), swell on [72, 84) and resume on [84, 90]; in the still and swell phases the glide speed is 0; `advanceMicroBreak` advances elapsed by exactly `min(90, elapsed + dt)`; and at elapsed 90 the state is idle.

**Validates: Requirements 8.1, 8.3, 8.11**

### Property 14: Micro-break exposure stays in band and eases

For any sequence of `dt` values in (0, 0.05] advancing a started Micro_Break (including a mid-timeline `cancelMicroBreak`), the exposure always lies in `[Exposure_Baseline, MB_EXPOSURE_MAX]` (0.72 to 0.85), changes by at most `MB_EXPOSURE_RATE_MAX * dt + 1e-9` per frame (at most 0.1 per second during a cancel ease), equals the Exposure_Baseline when the Micro_Break reaches 90 seconds, and reaches the Exposure_Baseline within `MB_CANCEL_S` seconds after a cancel.

**Validates: Requirements 8.4, 8.5, 8.7, 8.9**

### Property 15: The rig is deterministic and has no time jump

For any reachable rig state, `advanceRig(spline, state, input, 0)` returns the previous frame's position, yaw, pitch and exposure unchanged; and two runs started from the same state and advanced with the same sequence of `RigInput` values and `dt` values produce identical positions, yaws, pitches, exposures and Experience_Event sequences.

**Validates: Requirements 10.3, 10.4, 10.5**

## Error Handling

- **Non-finite `dt`:** `advanceRig` and `advanceMicroBreak` treat a non-finite `dt` as 0, so no state changes (no-time-jump, Requirement 10.3).
- **Non-finite pointer:** `advanceRig` keeps the previous parallax target (Requirement 5.7); `parallaxTargetFromPointer` is only called with finite values the rig has validated.
- **Touch pointer:** the rig ignores `pointerType === 'touch'` events, so touch never moves the parallax target (Requirement 5.5).
- **Not driven:** `update` returns before any write while not in Driven_Mode, so manual verifier poses survive `stopLoop()` (Requirement 10.2, Decision D4).
- **Reduced-motion change mid-fade:** the Fade_Cut runs to completion, then the latest preference is applied on the next frame (Requirement 7.7).
- **Micro-break misuse:** `startMicroBreak` while active and `cancelMicroBreak` while idle are no-ops (Requirement 8.10).
- **Throwing event listener:** caught, logged once with `console.warn`, remaining listeners still receive the event (Requirement 9.3).
- **Double dispose:** `dispose` is wrapped in `once`; the second call removes nothing.
- **Resume after visibility or context loss:** the Orchestrator resets `last` to null, so the first `dt` is 0 and the rig does not jump.

## Testing Strategy

Property-based testing applies here because the path, speed, view, parallax and timeline logic are pure functions with universal invariants over a large input space (arc values, rig states, `dt` sequences, pointer sequences). The DOM and `three` bindings in `ambientRig.ts`, the Experience_API event delivery, and the orchestrator wiring are verified with example-based unit tests and the headless verifier, since their behavior does not vary meaningfully with randomized input.

- **PBT (`tests/pbt/`, Vitest + fast-check, at least 100 runs each):** `cameraMath` (Properties 1-5), `rigMath` (Properties 6-12, 15), `microBreak` (Properties 13-14). Each test is tagged `Feature: 03-ambient-camera-biophilia, Property N: <title>` and uses a single property-based test per property. `dt` sequences use `fc.array(fc.double({ min: 1e-4, max: 0.05, noNaN: true }))`; arc and pointer generators add `fc.constantFrom(NaN, Infinity, -Infinity)` for the edge-case criteria. A chosen property-based testing library (fast-check, already a dependency) drives all of these; none is implemented from scratch.
- **Unit (`tests/unit/`, Node and jsdom):** `createRigState` boot pose and reduced-motion boot pose (Requirements 3.1, 7.1); `cruiseSpeed` prospect/refuge sample values; the Experience_API shape, subscribe/unsubscribe order, throwing-listener isolation and `getState` fields (Requirements 9.1-9.4); the rig ignoring touch pointers and zeroing the target on leave/blur (Requirements 5.5, 5.6); `setMotionScale` called with 0.35 and 1.0 on reduced-motion edges (Requirement 7.4); the micro-break no-op and event emissions (Requirements 8.8, 8.10); `dispose` idempotence and listener removal (Requirement 10.7). The rig unit tests use a fake camera/renderer and a jsdom window with a stubbed `matchMedia` and manual event dispatch.
- **Headless (`scripts/verify-webgl.mjs`):** the glide check (camera moves, roll 0, per-frame rotation under 1 degree, no GL error), the reduced-motion window-view check and capture, the resume check, and the per-check logs (Requirements 11.1-11.5). These run after the existing viewpoint captures, which still use `stopLoop()` and manual poses.

## Performance Considerations

- The spline and arc-length table are built once at construction (1281 samples, under 1 ms).
- Per frame the rig does one binary search in the arc table, a handful of vector and trig operations, and one quaternion compose: negligible against the scene render.
- No allocation in the hot path beyond small fixed-size scratch vectors reused across frames.

## Security Considerations

- No network requests, no `eval`, no external assets.
- No new entries on `window.__app`; the Experience_API is passed to specs 04 and 05 through a module-scope variable in `main.ts`.
- Pointer input is read as normalized device coordinates only and clamped before use.

## Dependencies

- Existing: `three@0.187.0` (`PerspectiveCamera`, `Vector3`, `Quaternion`, `Euler`, `MathUtils`), spec 01 and spec 02 math modules, Vite single-file build, Vitest, fast-check, Playwright.
- New files: `src/math/cameraMath.ts`, `src/math/rigMath.ts`, `src/math/microBreak.ts`, `src/camera/ambientRig.ts`, additions to `src/scene/types.ts` (re-exported experience types), changes to `src/main.ts` and `scripts/verify-webgl.mjs`, tests under `tests/pbt/` and `tests/unit/`.
