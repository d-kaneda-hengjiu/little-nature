# Design Document: 05-loop-coverage-and-manual-camera

## Overview

Spec 05 makes the whole 323.6-unit closed camera loop feel alive and adds an optional manual
camera. Today vegetation sits in one 58-unit grass disk at (-10, -12) and along creek leg A
(z ≈ +14 to -56); the west meadow (leg B, corridor points 9–19) is bare, the grass disk has a
visible hard edge, and the treeline ring reads as flat blobs where the path turns near it. This
spec (1) replaces the grass and wildflower disk with a smooth density band that hugs the corridor
everywhere, (2) adds groves, shrubs, rocks and fauna along leg B and the turns so Refuge and
Prospect alternate around the full loop, (3) pushes and hazes the distant treeline so it never
reads as flat cut-outs, and (4) adds a passive-first manual camera (drag to look, WASD to walk)
that eases back to the automatic glide after idle.

Three invariants constrain every change. First, the bounded ±120 world and the closed loop
(approach A) stay. Second, the 20 corridor control-point coordinates are **unchanged**, so every
spec 03 spline and corridor proof (max deviation 0.519, height band, headroom) stays valid; only
the per-point `sheltered` boolean changes. Third, all placement, corridor, camera and manual
kinematics math stays pure in `src/math/` (no `three`, no DOM) and is covered by fast-check.

Notation: TypeScript 5 (strict), three 0.187.0, WebGL 2, GLSL via `onBeforeCompile`. Renumbering:
the HUD becomes spec 06 and moods/post spec 07; this spec leaves the interfaces they need (an
`ExperienceApi` with `mode` and a `mode-changed` event, unchanged `AppContract` and pose shapes)
but does not design them. The spec 04 `TODO(spec 05)` comment in `main.ts` becomes `TODO(spec 06)`.

### Facts measured against the committed code (scratch `tmp/design05-*.mts`)

| Fact | Value | Source |
|---|---|---|
| Current High triangles / draw calls | 766,412 / 27 (budget 800,000 / 32) | `tmp/verify.log`, Apple M5 |
| Current Low triangles / draw calls | 203,396 / 15 (budget 260,000 / 20) | same |
| High breakdown | main opaque ≈ 331k, transmission re-render ≈ 331k, shadow ≈ 100k | `tmp/design05-final.mts` |
| Grass today | 25,000 blades (×6 tri) in a disk of radius 58 at (-10, -12); land area 9,527; near-path (≤10) areal density 2.61 blades/unit² | `floraPlacement.ts`, scratch |
| Canopy today | 23,600 cards (×4 tri): 20,000 tree + 3,600 shrub, 9 trees, 57 clusters | `floraPlacement.ts` |
| Corridor | 20 frozen points, loop length 321.73; spline length 323.58; sheltered run today = points 3–6 | `cameraCorridor.ts`, `cameraMath.ts` |
| Transmission pass | `renderTransmissionPass(opaqueObjects, …, camera)` re-renders **every** opaque object with the **same** camera; the only per-object filter is `object.layers.test(camera.layers)` | `three/src/renderers/WebGLRenderer.js` r187, lines 1795, 2104, 2158 |
| `transmissionResolutionScale` | public field (default 1.0); scales the transmission render-target size, not the submitted geometry | same, line 298, 2057 |
| Low water material | `MeshStandardMaterial` (no `transmission`), so Low has **no** transmission pass | `creekWater.ts`, Low triangle count |
| Treeline today | 90 silhouettes on a Chebyshev ring 104–116; nearest approach of any corridor point to a silhouette center ≈ 22 units (point 10) | scratch |

### Accepted decisions (resolved with numbers)

| # | Decision | Consequence |
|---|---|---|
| D1 | **Keep the 800,000 / 260,000 triangle and 32 / 20 draw-call budgets** until the measurement task (Task A) runs. The design is sized to fit them with margin. | 18-tree loop estimate ≈ 763k (scratch) / ≈ 770k measured, ~30k High headroom. |
| D2 | **Keep the transmission pass in High.** r187 has no clean per-object opt-out (same camera in both passes, no render callback between them), so excluding the heavy meshes would also drop them from the main image. The creek refraction is the signature of the experience. Cost is controlled by holding total canopy cards flat and by `renderer.transmissionResolutionScale = 0.67` in High (fill-rate only, triangle-neutral). | Each extra canopy card costs 12 triangles (main + shadow + transmission), which pins the canopy budget. See "Transmission pass" below. |
| D3 | **Grass and wildflowers move from the disk to a corridor band** whose density is `1 - smoothstep(BAND_INNER, BAND_OUTER, corridorDistance)` times the land rule, with no hard edge. Counts stay 25,000 / 8,000 grass and 800 / 300 wildflowers. | Near-path areal density ≈ 3.0 blades/unit² (≥ today's 2.61) spread along the whole loop; triangle count unchanged. Low stays an exact prefix of High. |
| D4 | **18 trees** (the 9 today plus 9 leg-B/turn anchors). Total tree cards stay **20,000** (shrub cards 3,600; canopy 23,600 unchanged), redistributed by cluster r². | Average ≈ 1,110 cards/tree (today ≈ 2,220); in-crown areal density is uniform across clusters and falls to ≈ 0.51 of the 9-tree scene, hidden on leg B by viewing distance and fog. Triangles ≈ flat. |
| D5 | **New sheltered runs** at corridor points {3,4,5,6}, {11,12,13}, {15,16,17}. Point coordinates are unchanged; only `sheltered` flips. `cruiseSpeed` is generalized from the single 3–6 range to every maximal sheltered run. | Property 9 (canopy within 6 units overhead) holds for every sheltered point; the glide slows to 0.50 in each refuge and 0.65 on prospect legs. Spec 03 spline proofs unaffected. |
| D6 | **Treeline rule**: if a silhouette's Chebyshev-ring candidate falls within `TREELINE_MIN_GAP = 20` of the corridor (after subtracting its footprint), push it to the outer ring (ρ = 116); reject if still inside. Pre-mix color toward fog by `0.55 + 0.30 (1 - smoothstep(20, 70, gap))`. | Achieved min corridor gap 20.8 units; min haze blend 0.64; max angular gap 18.3°. No flat near blobs. |
| D7 | **Manual camera** is a pure kinematics module `src/math/manualCamera.ts` plus a mode machine (`auto` \| `manual` \| `returning`) in `ambientRig.ts`. Walk 1.2 u/s with bounded acceleration, drag look with a rate cap, roll 0, pitch clamp, eye-height band, a soft band boundary and trunk push-out, and a smooth spline rejoin after 20 s idle. | Passive-first: no input keeps the auto glide. `ExperienceApi` gains `mode` and a `mode-changed` event; `AppContract` and the soundscape pose interface are unchanged. |

## Main Algorithm/Workflow

```mermaid
sequenceDiagram
    participant M as main.ts
    participant R as ambientRig.ts (mode machine)
    participant AR as rigMath.advanceRig (auto)
    participant MC as manualCamera.advanceManual (manual)
    participant RET as manualCamera.advanceReturn (returning)
    participant P as floraPlacement / cameraMath
    M->>R: createAmbientRig(camera, renderer, deps)
    R->>P: buildTrunkObstacles(placeTrees())  (once)
    loop stepFrame(dt)
        M->>R: update(dt, tSec)
        alt mode == auto (or reduced window hold)
            R->>AR: advanceRig(spline, state, input, dt)
        else mode == manual
            R->>MC: advanceManual(manualState, input, dt, ctx)
        else mode == returning
            R->>RET: advanceReturn(returnState, spline, dt)
        end
        R->>R: write camera pose (yaw, pitch; roll 0) + exposure
        R->>R: emit Experience_Events (incl. mode-changed)
    end
```

Mode transitions (all inside `ambientRig`, driven by `RigInput` plus the new manual input):

```mermaid
stateDiagram-v2
    [*] --> auto
    auto --> manual: walk key / drag (cancels any micro-break)
    manual --> manual: input within MANUAL_IDLE_S
    manual --> returning: no input for MANUAL_IDLE_S
    returning --> manual: any manual input
    returning --> auto: reached the spline (rejoin complete)
    note right of auto: reduced motion -> auto holds the Window_View (no glide)
```

## Architecture

```mermaid
graph TD
    main[src/main.ts] --> rig[camera/ambientRig.ts]
    rig --> rm[math/rigMath.ts]
    rig --> man[math/manualCamera.ts]
    rig --> cm[math/cameraMath.ts]
    man --> cm
    man --> corr[math/cameraCorridor.ts]
    man --> th[math/terrainHeight.ts]
    man --> fp[math/floraPlacement.ts]
    cm --> corr
    trees[scene/treesFoliage.ts] --> fp
    grass[scene/instancedGrass.ts] --> fp
    fauna[scene/ambientFauna.ts] --> fp
    fauna --> fm[math/faunaMotion.ts]
    fp --> corr
    fp --> th
```

Pure modules (`src/math/*`) import nothing from `three` or the DOM. `manualCamera.ts` imports only
`cameraMath`, `cameraCorridor`, `terrainHeight` and `floraPlacement` types. `ambientRig.ts` is the
only new consumer that touches `three` and the DOM; it owns the mode machine, the manual input
listeners, and writing the camera and exposure.

## Components and Interfaces

| Component | File | Change | Pure |
|---|---|---|---|
| Camera corridor | `src/math/cameraCorridor.ts` | flip `sheltered` on points 11,12,13,15,16,17; add `shelteredRuns()` | yes |
| Camera spline / cruise | `src/math/cameraMath.ts` | replace the single `REFUGE_*` constants with `REFUGE_RUNS` from all sheltered runs; generalize `cruiseSpeed` | yes |
| Flora placement | `src/math/floraPlacement.ts` | band density `bandDensity`/`placeGrass`/`placeWildflowers`; 18-tree `TREE_ANCHORS`; `SHELTER` covers all sheltered points | yes |
| Fauna motion | `src/math/faunaMotion.ts` | distribute butterflies and motes along the band/loop; counts up slightly | yes |
| Manual camera | `src/math/manualCamera.ts` (new) | pure walk/look kinematics, soft boundary, trunk push-out, spline rejoin | yes |
| Ambient rig | `src/camera/ambientRig.ts` | mode machine, manual input (keys, drag, touch), `mode` + `mode-changed` | three + DOM |
| Grass / trees / fauna builders | `src/scene/*` | consume the new placements; capacities unchanged; `castShadow` unchanged | three |
| Creek water | `src/scene/creekWater.ts` | set `renderer.transmissionResolutionScale` via the renderer at build (fill-only) | three |
| Orchestrator | `src/main.ts` | pass manual deps to the rig; `TODO(spec 05)` → `TODO(spec 06)` | DOM |
| Verifier | `scripts/verify-webgl.mjs` | vegetation-coverage checks at corridor points; scripted manual-walk check | — |

## Data Models

- `TrunkObstacle`: `{ x, z, radius }`. `radius = flareRadius + MANUAL_TRUNK_CLEARANCE`. Validation:
  all finite, `radius > 0`.
- `ManualState`: `{ x, y, z, yaw, pitch, speedF, speedS, idleSec }` — world position, view yaw and
  pitch (roll is never stored or written), forward and strafe speeds (units/s), and seconds since
  the last manual input. Validation: all finite; `pitch` in `[MANUAL_PITCH_MIN, MANUAL_PITCH_MAX]`;
  `hypot(speedF, speedS) <= MANUAL_WALK_SPEED + 1e-9`; `corridorDistance(x,z) <= MANUAL_BAND_LIMIT +
  MANUAL_BAND_TOL`; `x,z` outside every trunk radius; `y` in the eye-height band.
- `ManualInput`: `{ forward: -1|0|1, strafe: -1|0|1, lookYaw: number, lookPitch: number, active:
  boolean }`. `lookYaw/lookPitch` are the drag-driven angle deltas requested this frame (radians);
  `active` is true on any frame with a key held or a drag delta. Validation: finite; non-finite look
  deltas are treated as 0.
- `ReturnState`: `{ fromX, fromY, fromZ, fromYaw, fromPitch, targetArc, elapsed, duration }` — the
  rejoin ramp from the manual pose to the spline. Validation: `duration > 0`, `elapsed` in
  `[0, duration]`.
- `CameraMode`: `'auto' | 'manual' | 'returning'`.
- `ShelteredRun`: `{ startIndex, endIndex }` — a maximal run of consecutive sheltered corridor
  points (indices, possibly wrapping). Validation: every index sheltered; neighbors not sheltered.

## Core Interfaces/Types

```ts
// ---------- src/math/cameraCorridor.ts (additions; coordinates unchanged) ----------
/** CORRIDOR_POINTS[i].sheltered is true for i in {3,4,5,6, 11,12,13, 15,16,17}. */
export interface ShelteredRun { readonly startIndex: number; readonly endIndex: number } // inclusive, may wrap
/** Maximal runs of consecutive sheltered points, in index order; none wraps for the current set. */
export function shelteredRuns(): readonly ShelteredRun[];

// ---------- src/math/cameraMath.ts (replaces REFUGE_FIRST/LAST_INDEX, REFUGE_ARC) ----------
export interface RefugeArcRun { readonly start: number; readonly end: number } // arc lengths, start < end
/** Arc intervals of every sheltered run (control-point arc of the first to the last in the run). */
export const REFUGE_RUNS: readonly RefugeArcRun[];
/**
 * CRUISE_PROSPECT (0.65) outside every refuge run, CRUISE_REFUGE (0.50) inside each, blended by a
 * smootherstep over CRUISE_BLEND (12) arc units centered on each run boundary. Result in
 * [CRUISE_REFUGE, CRUISE_PROSPECT]. The blend weight of a point is the max over runs, so adjacent
 * runs never cancel. (WINDOW_VIEW_INDEX stays 5; the Window_View point is still sheltered.)
 */
export function cruiseSpeed(s: SplineData, arc: number): number;

// ---------- src/math/floraPlacement.ts (band placement + 18 trees) ----------
/** Corridor-band density weight in [0, 1]: 1 at or inside BAND_INNER, 0 at or beyond BAND_OUTER. */
export const BAND_INNER = 10;   // full density within 10 units of the corridor polyline
export const BAND_OUTER = 22;   // density reaches 0 by 22 units; no hard edge
export function bandDensity(x: number, z: number): number; // 1 - smoothstep(BAND_INNER, BAND_OUTER, corridorDistance)
export const BAND_Z_MIN = -118; // candidate z range spans the whole loop (inside ±120 with margin)
export const BAND_Z_MAX = 118;
export const BAND_X_HALF = 70;   // candidate x half-range about the creek centerline per z row

// placeGrass / placeWildflowers signatures are unchanged; they now draw band candidates and
// accept with probability bandDensity(x, z) (plus the existing land and trunk rules).
// COUNTS.grass = { high: 25000, low: 8000 } and COUNTS.wildflowers = { high: 800, low: 300 } stay.
// GRASS_CENTER / GRASS_RADIUS are removed; BAND_* and bandDensity replace them.

export const COUNTS: {
  readonly trees: 18;                 // was 9
  readonly shrubs: 24;
  readonly treeCards: 20000;          // unchanged total; spread over 18 trees
  readonly shrubCards: 3600;
  readonly canopy: PlacementCounts;   // 23,600 / 8,260 (unchanged)
  readonly treeline: 90;
  readonly grass: PlacementCounts;    // 25,000 / 8,000
  readonly wildflowers: PlacementCounts; // 800 / 300
  readonly pebbles: 160; readonly rocks: 90; // rocks 70 -> 90 to seat shrubs/visual interest on leg A banks only
};

export const TREELINE_MIN_GAP = 20;  // corridorDistance - footprint radius, after the push rule
export const TREELINE_OUTER_RHO = 116;

// ---------- src/math/manualCamera.ts (new, pure) ----------
import type { Vec3, SplineData } from './cameraMath';
export interface TrunkObstacle { readonly x: number; readonly z: number; readonly radius: number }
export interface ManualState {
  readonly x: number; readonly y: number; readonly z: number;
  readonly yaw: number; readonly pitch: number;   // roll is never stored
  readonly speedF: number; readonly speedS: number; readonly idleSec: number;
}
export interface ManualInput {
  readonly forward: -1 | 0 | 1; readonly strafe: -1 | 0 | 1;
  readonly lookYaw: number; readonly lookPitch: number; readonly active: boolean;
}
export interface ManualContext {
  readonly spline: SplineData;
  readonly obstacles: readonly TrunkObstacle[];
  readonly bandLimit: number; // MANUAL_BAND_LIMIT
}
export interface ReturnState {
  readonly fromX: number; readonly fromY: number; readonly fromZ: number;
  readonly fromYaw: number; readonly fromPitch: number;
  readonly targetArc: number; readonly elapsed: number; readonly duration: number;
}
export interface ManualOutput { readonly state: ManualState; readonly position: Vec3; readonly yaw: number; readonly pitch: number }
export interface ReturnOutput { readonly state: ReturnState; readonly position: Vec3; readonly yaw: number; readonly pitch: number; readonly done: boolean }

export const MANUAL_WALK_SPEED = 1.2;        // units/s
export const MANUAL_WALK_ACCEL = 2.4;        // units/s^2 (reach speed in ~0.5 s)
export const MANUAL_LOOK_RATE_MAX = (180 * Math.PI) / 180; // rad/s cap on applied look change
export const MANUAL_PITCH_MIN = (-40 * Math.PI) / 180;
export const MANUAL_PITCH_MAX = (30 * Math.PI) / 180;
export const MANUAL_EYE = 1.7;               // target eye height above terrainH
export const MANUAL_EYE_MIN = 1.4;           // = CAM_MIN_ABOVE_TERRAIN
export const MANUAL_EYE_MAX = 2.2;
export const MANUAL_BAND_LIMIT = 16;         // max corridorDistance of the walkable band
export const MANUAL_BAND_SOFT = 4;           // soft push starts at BAND_LIMIT - SOFT
export const MANUAL_BAND_TOL = 0.5;          // hard backstop: corridorDistance <= LIMIT + TOL
export const MANUAL_TRUNK_CLEARANCE = 0.8;   // obstacle radius = flareRadius + this
export const MANUAL_IDLE_S = 20;             // idle seconds before the auto rejoin
export const RETURN_RAMP_S = 3.0;            // spline rejoin duration (matches spec 03 ramps)

export function buildTrunkObstacles(trees: readonly import('./floraPlacement').TreeSpec[]): TrunkObstacle[];
export function createManualState(from: { position: Vec3; yaw: number; pitch: number }): ManualState;
export function advanceManual(state: ManualState, input: ManualInput, dt: number, ctx: ManualContext): ManualOutput;
export function nearestArc(spline: SplineData, x: number, z: number): number;
export function createReturnState(from: ManualState, spline: SplineData): ReturnState;
export function advanceReturn(state: ReturnState, spline: SplineData, dt: number): ReturnOutput;
export function resolveBand(x: number, z: number, bandLimit: number): { x: number; z: number }; // hard backstop
export function resolveTrunks(x: number, z: number, obstacles: readonly TrunkObstacle[]): { x: number; z: number };

// ---------- src/scene/types.ts (additions; AppContract unchanged) ----------
export type CameraMode = 'auto' | 'manual' | 'returning';
export type ExperienceEventType =
  | 'glide-paused' | 'reduced-motion'
  | 'microbreak-start' | 'microbreak-phase' | 'microbreak-complete' | 'microbreak-cancel'
  | 'mode-changed';                        // new
export interface ExperienceState {
  readonly paused: boolean; readonly reduced: boolean; readonly mode: CameraMode; // new field
  readonly speed: number; readonly arcFraction: number; readonly exposure: number;
  readonly microBreak: { readonly active: boolean; readonly phase: MicroBreakPhase; readonly elapsed: number; readonly remaining: number };
}
export interface AmbientRigDeps {
  setMotionScale(s: number, immediate?: boolean): void;
}
```

## Key Functions with Formal Specifications

### Corridor and cruise (`cameraCorridor.ts`, `cameraMath.ts`)

**`shelteredRuns()`** — scans `CORRIDOR_POINTS` once and groups consecutive sheltered indices.
- Postconditions: returns the maximal runs in index order; for the current set
  `[{3,6}, {11,13}, {15,17}]`; every listed index has `sheltered === true`; the index before
  `startIndex` and after `endIndex` (mod 20) is not sheltered; pure.

**`cruiseSpeed(spline, arc)`** — generalized blend.
- Postconditions: result in `[CRUISE_REFUGE, CRUISE_PROSPECT]`; equals `CRUISE_PROSPECT` at any arc
  more than `CRUISE_BLEND/2` outside every refuge run and `CRUISE_REFUGE` more than `CRUISE_BLEND/2`
  inside any refuge run; continuous; pure. Implementation: `w = max over runs of
  min(smootherstep((a - (start - h))/CRUISE_BLEND), 1 - smootherstep((a - (end - h))/CRUISE_BLEND))`,
  `h = CRUISE_BLEND/2`; `return CRUISE_PROSPECT + (CRUISE_REFUGE - CRUISE_PROSPECT) * w`.

### Band placement (`floraPlacement.ts`)

**`bandDensity(x, z)`** = `1 - smoothstep(BAND_INNER, BAND_OUTER, corridorDistance(x, z))`.
- Postconditions: in `[0, 1]`; `== 1` when `corridorDistance <= BAND_INNER`; `== 0` when
  `corridorDistance >= BAND_OUTER`; monotone non-increasing in `corridorDistance`; 1-Lipschitz-bounded
  slope (derivative magnitude `<= 1.5 / (BAND_OUTER - BAND_INNER)`); pure.

**`placeGrass(seed, count = COUNTS.grass.high)`** — band version, cap `CAP.grass = 8`.
```ts
// one attempt, fixed 6 rng() calls:
z = lerp(BAND_Z_MIN, BAND_Z_MAX, r());
x = cxOf(z) + (2 * r() - 1) * BAND_X_HALF;      // candidate about the creek centerline
yaw = TAU * r(); uw = r(); uh = r(); ua = r();
REJECT unless isVegetationAllowed(x, z, CLEARANCE.grass)   // creek clearance 2.4, inside ±120
REJECT unless ua < bandDensity(x, z)                        // smooth band, no hard edge
d = corridorDistance(x, z)
w = 0.8 + 0.5 * uw; h = 0.7 + 0.6 * uh * (0.6 + 0.4 * smooth(2, 10, d)) // taller away from the path
y = terrainH(x, z) - SINK.grass; color = mix(DRY, LUSH, grassLushness(x, z)) jittered
```
- Expected acceptance ≈ 0.18 (band weight × land share over the candidate rectangle), so the
  cap `8 × count` has wide margin (scratch: 25,000 blades, no seed reaches the cap).
- Postconditions: length `count`; every blade satisfies the land rule and lies within `BAND_OUTER`
  of the corridor; near-path areal density `>= 2.6` blades/unit² (matches today's leg A);
  `pitch = roll = 0`, `sx = sz`; grounded in `[terrainH - 0.04, terrainH]`; deterministic; the Low
  count is an exact prefix of the High array.

**`placeWildflowers(trees, seed, count)`** — same band candidate, `CLEARANCE.wildflower = 2.8`,
at least 2.0 (xz) from every trunk base, accepted with `bandDensity(x, z) * wildflowerPatch(x, z)`
(clumped), pastel colors with channels in `[0.5, 1]`, `sy` in `[0.35, 0.6]`, head in `[0.8, 1.2]`.
Low (300) is a prefix of High (800).

**`TREE_ANCHORS`** — 18 anchors (scratch-verified: all pass `treeClearanceOk` unjittered; shelter
holds for every sheltered point; 4/300 jitter seeds need the existing anchor fallback, which
terminates because the anchors pass).

| id | z | side | offset | height | crownR | role |
|---|---|---|---|---|---|---|
| hero | -22 | +1 | 7.5 | 15.0 | 6.5 | leg A refuge (unchanged) |
| f1..f8 | … | … | … | … | … | leg A (unchanged) |
| b1 | -78 | -1 | 32.0 | 13.0 | 5.0 | leg B refuge (pts 11–13) |
| b2 | -61 | -1 | 36.0 | 13.5 | 5.2 | leg B refuge |
| b3 | -40 | -1 | 38.0 | 13.0 | 5.0 | leg B refuge |
| b4 | -51 | -1 | 25.0 | 11.5 | 4.4 | leg B framing (creek side) |
| c1 | 4 | -1 | 38.0 | 13.0 | 5.0 | leg B refuge (pts 15–17) |
| c2 | 26 | -1 | 36.0 | 13.5 | 5.2 | leg B refuge |
| c3 | 46 | -1 | 32.0 | 12.5 | 4.8 | leg B refuge |
| c4 | 15 | -1 | 25.0 | 11.5 | 4.4 | leg B framing (creek side) |
| m1 | -20 | -1 | 18.0 | 12.0 | 4.8 | meadow prospect accent |

- The `buildTree` body, jitter, clearance checks and the `shelterOk`-driven anchor fallback in
  `placeTrees` are unchanged; only the anchor table and `COUNTS.trees` grow. `canopyQuotas` already
  allocates the 20,000 tree cards proportional to cluster r² (uniform in-crown density), so no code
  change is needed for the rebalance.
- Postconditions per tree: `isVegetationAllowed(x, z, CLEARANCE.tree)`; trunk and root samples at
  `corridorDistance >= 3.5 + r`; branch and cluster samples satisfy the canopy rule (`canopyPointClear`);
  grounded `y` in `[terrainH - 0.6, terrainH - 0.10]`.

**`SHELTER` / `shelterOk`** — unchanged logic; now evaluated over 10 sheltered points. `SHELTER_RADIUS`
stays 6. Property 9 therefore covers every sheltered point.

**`placeTreeline(seed)`** — adds the push rule (decision D6).
```ts
[x, z] = squareRingPoint(p, rho);               // rho in [104, 116]
if (corridorDistance(x, z) - sx < TREELINE_MIN_GAP) [x, z] = squareRingPoint(p, TREELINE_OUTER_RHO);
REJECT unless isVegetationAllowed(x, z, CLEARANCE.treeline + sx)
REJECT unless corridorDistance(x, z) - sx >= TREELINE_MIN_GAP   // hard guard after the push
gap = corridorDistance(x, z) - sx
tint = 0.55 + 0.30 * (1 - smooth(20, 70, gap))  // nearer silhouettes blend more toward fog
color = mix(SAGE_FAR[k], FOG_COLOR, tint) jittered
```
- Postconditions: 90 silhouettes; every one has `corridorDistance - sx >= 20`; the fog-mix fraction
  is in `[0.55, 0.85]` and larger for nearer silhouettes; baked vertical shading unchanged.

### Fauna (`faunaMotion.ts`)

Butterflies and motes move from the single disk to the corridor band so they appear around the
whole loop; falling leaves already spawn from tree clusters and so follow the new groves.
- `makeButterflies` (count `FAUNA_COUNTS.butterflies = 9`): draw `z` in the band z-range, `x` about
  the creek within `BAND_X_HALF`, accept with `bandDensity(cx, cz)`, require
  `isVegetationAllowed(cx, cz, BUTTERFLY.clearance)` and `corridorDistance(cx, cz) >= BUTTERFLY.corridorMin`;
  the figure-8 amplitudes and speed bound are unchanged (`BUTTERFLY_MAX_SPEED = 1.1`).
- `makeMotes` (count `FAUNA_COUNTS.motes = 500`): base `z` spans the whole band z-range; `bx` within
  `MOTE.lateral` of `cxOf(bz)`; same oscillation and `MOTE_MAX_SPEED = 0.2`.
- Postconditions: unchanged speed and height bounds (Property 13/14 of spec 02 still hold per
  element); counts updated; deterministic in the seed.

### Manual camera (`manualCamera.ts`)

**`buildTrunkObstacles(trees)`**: one `{ x, z, radius: flareRadius + MANUAL_TRUNK_CLEARANCE }` per
tree. Postcondition: finite; `radius` in `[0.8, ~1.8]`.

**`advanceManual(state, input, dt, ctx)`** — one manual frame (dt clamped to `[0, MAX_DT]`;
non-finite → 0; dt 0 returns the input state unchanged).
```ts
// 1. Look: apply the drag deltas, clamped so |applied| <= MANUAL_LOOK_RATE_MAX * dt per axis.
yaw   = wrapAngle(state.yaw + clamp(lookYaw,   -rate, rate));
pitch = clamp(state.pitch + clamp(lookPitch, -rate, rate), MANUAL_PITCH_MIN, MANUAL_PITCH_MAX);
// 2. Walk: forward/strafe in the yaw-aligned ground plane; accelerate toward the target velocity.
fwd = (-sin yaw, 0, -cos yaw); left = (-cos yaw, 0, sin yaw);     // ground unit vectors
targetF = input.forward * MANUAL_WALK_SPEED; targetS = input.strafe * MANUAL_WALK_SPEED;
speedF = moveToward(state.speedF, targetF, MANUAL_WALK_ACCEL * dt);
speedS = moveToward(state.speedS, targetS, MANUAL_WALK_ACCEL * dt);
(speedF, speedS) rescaled so hypot(speedF, speedS) <= MANUAL_WALK_SPEED;
x += (fwd.x*speedF + left.x*speedS) * dt; z += (fwd.z*speedF + left.z*speedS) * dt;
// 3. Soft band boundary: inside the soft zone, damp outward motion; hard backstop at LIMIT + TOL.
d = corridorDistance(x, z);
if (d > bandLimit - MANUAL_BAND_SOFT) scale outward velocity component by (1 - softFrac) and
   nudge toward the nearest polyline point; then (x, z) = resolveBand(x, z, bandLimit);
// 4. Trunk push-out: iterate resolveTrunks a few times so (x, z) lies outside every obstacle.
(x, z) = resolveTrunks(x, z, obstacles);
// 5. Eye height: y = clamp(terrainH(x,z) + MANUAL_EYE, terrainH+MANUAL_EYE_MIN, terrainH+MANUAL_EYE_MAX),
//    then y = max(y, WATER_Y + CORRIDOR_MIN_WATER_HEADROOM).
// 6. Idle: idleSec = input.active ? 0 : idleSec + dt.
```
- Postconditions (any reachable state, any input, any `dt` in `(0, MAX_DT]`): `hypot(speedF, speedS)
  <= MANUAL_WALK_SPEED + 1e-9`; `|speedF' - speedF| <= MANUAL_WALK_ACCEL*dt + 1e-9` (same for S);
  each applied look change `<= MANUAL_LOOK_RATE_MAX*dt + 1e-9`; `pitch` in `[MANUAL_PITCH_MIN,
  MANUAL_PITCH_MAX]`; **no roll** is produced; `corridorDistance(x, z) <= MANUAL_BAND_LIMIT +
  MANUAL_BAND_TOL`; for every obstacle, `hypot(x - o.x, z - o.z) >= o.radius - 1e-6`; `y` in the
  eye-height band and `>= WATER_Y + 2.0`; `dt == 0` ⇒ output equals input; pure and deterministic.

**`resolveBand(x, z, limit)`**: if `corridorDistance(x, z) > limit`, move `(x, z)` along the outward
gradient back to `corridorDistance == limit` (one Newton step on the near-constant gradient, then a
bisection guard). Postcondition: `corridorDistance(result) <= limit + MANUAL_BAND_TOL`.

**`resolveTrunks(x, z, obstacles)`**: repeat up to `TRUNK_ITERS = 6` times — find the obstacle with
the deepest penetration and push `(x, z)` radially out to its rim; stop when none penetrates.
Postcondition: with the placed trunks (push-out discs disjoint within the walkable band, verified in
placement), `hypot(result - o) >= o.radius - 1e-6` for every obstacle.

**`nearestArc(spline, x, z)`**: scans the spline samples for the nearest in xz and refines locally.
Postcondition: returns an arc in `[0, SPLINE_LENGTH)`; the sampled point is within one sample
spacing of the true nearest point.

**`createReturnState(from, spline)`**: `targetArc = nearestArc(spline, from.x, from.z)`,
`duration = RETURN_RAMP_S`, `elapsed = 0`, carrying the manual pose as `from*`.

**`advanceReturn(state, spline, dt)`** — smooth rejoin.
```ts
elapsed = min(duration, elapsed + clamp(dt, 0, MAX_DT));
k = smootherstep01(elapsed / duration);
target = guardedPosition(spline, targetArc);  // same height guard as the auto rig
position = lerp(from, target, k);
// view eases toward the along-path look (spec 03 anglesToward + LOOK_AHEAD) with the combined
// view-rotation per frame clamped to VIEW_RATE_MAX * dt; roll is never written.
done = elapsed >= duration;
```
- Postconditions: continuous from the manual pose (no position jump at the start: `k(0) = 0`);
  combined view rotation per frame `<= VIEW_RATE_MAX*dt + 1e-9`; no roll; at `done` the position
  equals the guarded spline point at `targetArc` so the hand-off to the auto glide has no jump;
  pure.

### Mode machine and integration (`ambientRig.ts`)

- Construction also builds the trunk obstacles from `placeTrees()` and the manual context; initial
  mode is `auto`. New DOM listeners: `keydown`/`keyup` for WASD and arrows, `pointerdown`/`pointermove`/
  `pointerup` for mouse drag and touch drag, and a touch two-finger vertical drag for walking
  forward/back. Keys are ignored when `document.activeElement` is an `input`, `textarea`, `select`
  or `isContentEditable` element. Keys owned by the HUD (spec 06: Space, M, 1–3, B, Q) are **not**
  bound here.
- `update(dt, tSec)` (only while driven):
  - Build `ManualInput` from the accumulated key/drag state since the last frame.
  - Transitions: in `auto` (or reduced-motion window hold), any `input.active` ⇒ switch to `manual`,
    seed `ManualState` from the current pose, and if a micro-break is active call `cancelMicroBreak`
    (user decision), then emit `mode-changed`. In `manual`, `advanceManual`; when `idleSec >=
    MANUAL_IDLE_S` switch to `returning` (`createReturnState`) and emit `mode-changed`. In
    `returning`, any `input.active` ⇒ back to `manual`; otherwise `advanceReturn`, and on `done`
    switch to `auto` — resuming `advanceRig` from the rejoined arc with the prior `paused`/`reduced`
    flags intact — and emit `mode-changed`.
  - While `paused`, manual walk and look are still allowed (passive glide is what pauses, not the
    viewer); on return to `auto` the paused flag resumes (glide gain 0, view still living).
  - While `reduced`, there is no auto glide: `auto` holds the Window_View; manual input still enters
    `manual`; idle returns to the Window_View arc (the nearest-arc rejoin lands on it).
  - Parallax (spec 03) runs **only in auto** mode; manual look replaces it.
- `getState().mode` reports the current mode; `mode-changed` fires on every transition.
  `getState()` keeps `arcFraction` as the auto arc; in manual/returning it reports the nearest-arc
  fraction so the soundscape's creek proximity stays sensible (pose is read from the camera as
  before, so the soundscape is untouched).

### Orchestrator and water (`main.ts`, `creekWater.ts`)

- `main.ts` passes no new deps shape change (the rig builds obstacles from `placeTrees()` itself,
  matching how `treesFoliage` recomputes placement). The `TODO(spec 05)` gesture-unlock comment
  becomes `TODO(spec 06)`; the one-shot unlock listeners stay until the HUD replaces them.
- `creekWater.buildCreekWater` receives the renderer (already available via `scene` wiring in
  `main.ts`; pass it in) and sets `renderer.transmissionResolutionScale = 0.67` while `high`, back
  to `1.0` on `low` (Low has no transmission pass). This is fill-rate only and leaves
  `renderer.info.triangles` unchanged.

### Verifier (`scripts/verify-webgl.mjs`)

- **Vegetation coverage.** After the existing captures, stop the loop and capture the camera placed
  at a sampled subset of corridor points along leg B and the turns (indices 8, 10, 12, 14, 16, 18)
  plus leg A points 2 and 5, looking along the path. For each, compute the green-detail ratio in the
  lower 55 % of the frame (Sobel gradient magnitude > 40 restricted to green-dominant pixels,
  `G > 1.04 R` and `G > 1.04 B`). Fail if any point is below `GREEN_DETAIL_MIN = 0.12` (bare leg-B
  shots today measure 0.057–0.074; vegetated shots 0.20–0.60). Also assert no corridor point shows a
  hard grass edge (no row where the green-detail ratio jumps from `>0.3` to `<0.03` between adjacent
  10-px bands).
- **Budgets everywhere.** The draw-call and triangle budgets are asserted at every captured
  viewpoint (existing) and at the new coverage points.
- **Manual-walk check.** In one `page.evaluate` with the loop running: dispatch a synthetic
  `keydown` `KeyW`, step ~40 frames at 50 ms, assert the camera moved forward `>= 1.0` unit and roll
  stays `<= 1e-6`; dispatch a mouse drag (`pointerdown`→`pointermove`→`pointerup`) and assert the
  view yaw changed and roll stays 0; walk toward a known trunk and assert the final camera stays
  outside its push-out radius; walk outward and assert `corridorDistance <= MANUAL_BAND_LIMIT +
  tolerance`; then stop input, step `MANUAL_IDLE_S + RETURN_RAMP_S` of frames, assert
  `getState().mode` returns to `'auto'`, the per-frame rotation stayed `<= 1.0°` during the rejoin,
  roll stayed 0, and there was no position jump at the hand-off.

## Algorithmic Pseudocode

### Generalized refuge blend (`cruiseSpeed`)

```ts
ALGORITHM cruiseSpeed(spline, arc)
  a <- wrapArc(spline, arc); h <- CRUISE_BLEND / 2; w <- 0
  FOR each run IN REFUGE_RUNS DO
    enter <- smootherstep01((a - (run.start - h)) / CRUISE_BLEND)
    leave <- 1 - smootherstep01((a - (run.end - h)) / CRUISE_BLEND)
    w <- max(w, min(enter, leave))          // 1 deep in this refuge, 0 well outside it
  END FOR
  RETURN CRUISE_PROSPECT + (CRUISE_REFUGE - CRUISE_PROSPECT) * w
```
Precondition: `REFUGE_RUNS` are disjoint arc intervals. Postcondition: result in
`[CRUISE_REFUGE, CRUISE_PROSPECT]`; `== CRUISE_REFUGE` deep in any run, `== CRUISE_PROSPECT` far
from all runs.

### Trunk push-out (`resolveTrunks`)

```ts
ALGORITHM resolveTrunks(x, z, obstacles)
  FOR iter IN 0 .. TRUNK_ITERS-1 DO
    pick o with the largest penetration (o.radius - hypot(x - o.x, z - o.z)) > 0
    IF none penetrates THEN RETURN (x, z)
    n <- normalize((x, z) - (o.x, o.z))       // outward; if coincident, use (1, 0)
    (x, z) <- (o.x, o.z) + n * o.radius
  END FOR
  RETURN (x, z)
```
Precondition: push-out discs are pairwise disjoint within the walkable band (ensured by trunk
spacing in placement). Postcondition: every obstacle satisfies `hypot((x,z) - o) >= o.radius - eps`.

## Example Usage

```ts
import { placeGrass, placeTrees, COUNTS } from './math/floraPlacement';
import { buildCameraSpline, cruiseSpeed, REFUGE_RUNS } from './math/cameraMath';
import { advanceManual, buildTrunkObstacles, createManualState, MANUAL_BAND_LIMIT } from './math/manualCamera';

const grass = placeGrass();                         // 25,000 blades along the whole-loop band
const low = grass.slice(0, COUNTS.grass.low);       // Low draws the first 8,000 (exact prefix)

const spline = buildCameraSpline();
cruiseSpeed(spline, (REFUGE_RUNS[1]!.start + REFUGE_RUNS[1]!.end) / 2); // 0.50 (deep in a leg-B refuge)

const trees = placeTrees();                         // 18 trees
const ctx = { spline, obstacles: buildTrunkObstacles(trees), bandLimit: MANUAL_BAND_LIMIT };
let m = createManualState({ position: { x: 6, y: 2.1, z: 14 }, yaw: 0, pitch: 0 });
m = advanceManual(m, { forward: 1, strafe: 0, lookYaw: 0, lookPitch: 0, active: true }, 0.05, ctx).state;
```

## Prework

Property reflection consolidated the testable criteria: band-density bound, smoothness and
zero-beyond-width merge into one density property; grass and wildflower land/grounding/prefix
criteria merge per layer; the generalized `cruiseSpeed` is one property; manual speed, acceleration,
look-rate, roll-0, pitch-clamp, eye-height, band and trunk invariants are grouped into one manual
kinematics property plus a determinism/no-jump property for the rejoin; treeline distance and fog
are one property. Example-only criteria (mode-machine wiring, event delivery, DOM input handling,
`transmissionResolutionScale`, `TODO` rename, verifier thresholds) are covered by unit tests and the
headless verifier.

## Correctness Properties

*A property is a characteristic or behavior that should hold true across all valid executions of a
system — a formal statement about what the system should do. Properties bridge human-readable
specifications and machine-verifiable guarantees.*

Seeds draw from `fc.integer({ min: 0, max: 2 ** 32 - 1 })`; `dt` sequences draw from
`fc.double({ min: 1e-4, max: 0.05, noNaN: true })` with non-finite edge cases where noted; every
property runs at least 100 times and is tagged with its feature name, property number and title.

### Property 1: Band density is bounded, smooth and zero beyond the width

For any finite `(x, z)`, `bandDensity(x, z)` lies in `[0, 1]`, equals 1 when
`corridorDistance(x, z) <= BAND_INNER`, equals 0 when `corridorDistance(x, z) >= BAND_OUTER`, is
non-increasing in `corridorDistance`, and changes by at most `1.5 / (BAND_OUTER - BAND_INNER)` per
unit of `corridorDistance`.

**Validates: Requirements 3.1, 3.2, 3.3**

### Property 2: Grass and wildflowers fill the band deterministically

For any seed, `placeGrass` and `placeWildflowers` return exactly the High count, are deeply equal on
two calls, place every instance inside `BAND_OUTER` of the corridor with `isVegetationAllowed` true
for its clearance (wildflowers also at least 2.0 from every trunk base), ground each in
`[terrainH - MAX_SINK, terrainH]` with `pitch = roll = 0` and `sx = sz`, keep near-path (within
`BAND_INNER`) areal density at least 2.6 blades/unit², and return the Low count as an exact prefix of
the High array.

**Validates: Requirements 3.4, 3.5, 3.6, 3.7, 3.8**

### Property 3: Every sheltered corridor point has canopy overhead

For any seed, every sheltered corridor control point (indices 3,4,5,6,11,12,13,15,16,17) has at
least one tree cluster center within `SHELTER_RADIUS` (6) xz units whose y is above the point's y.

**Validates: Requirements 4.1, 4.5**

### Property 4: New and existing trees keep all clearances

For any seed, every one of the 18 trees satisfies `isVegetationAllowed(x, z, CLEARANCE.tree)`; every
trunk and root sample is at xz corridor distance at least `3.5 + r`; every branch sample and cluster
center satisfies the canopy rule; and each tree is grounded in `[terrainH - 0.6, terrainH - 0.10]`.
Unjittered, all 18 anchors pass every clearance.

**Validates: Requirements 4.2, 4.3, 4.6**

### Property 5: Cruise speed is bounded and refuge-aware across the whole loop

For any arc length, `cruiseSpeed` lies in `[CRUISE_REFUGE, CRUISE_PROSPECT]`; it equals
`CRUISE_REFUGE` more than `CRUISE_BLEND/2` inside every refuge run and `CRUISE_PROSPECT` more than
`CRUISE_BLEND/2` outside all refuge runs; and `REFUGE_RUNS` are disjoint, non-empty arc intervals
matching the sheltered runs of the corridor.

**Validates: Requirements 5.1, 5.2, 5.3**

### Property 6: The treeline stays clear of the corridor and hazes with distance

For any seed, every treeline silhouette has `corridorDistance(x, z) - sx >= TREELINE_MIN_GAP` (20);
each silhouette's fog-mix fraction lies in `[0.55, 0.85]` and is non-increasing in its corridor gap;
and every silhouette lies on the Chebyshev ring with radius in `[104, 116]`.

**Validates: Requirements 6.1, 6.2, 6.3**

### Property 7: Manual kinematics respect every motion bound

For any reachable `ManualState`, any `ManualInput` (including non-finite look deltas) and any `dt` in
`(0, MAX_DT]`, after `advanceManual`: the ground speed `hypot(speedF, speedS) <= MANUAL_WALK_SPEED`;
each speed component changes by at most `MANUAL_WALK_ACCEL * dt`; each applied look change is at most
`MANUAL_LOOK_RATE_MAX * dt`; no roll is produced; `pitch` lies in `[MANUAL_PITCH_MIN,
MANUAL_PITCH_MAX]`; the eye height lies in `[terrainH + MANUAL_EYE_MIN, terrainH + MANUAL_EYE_MAX]`
and at least `WATER_Y + 2.0`; and with `dt == 0` the output equals the input.

**Validates: Requirements 7.1, 7.2, 7.3, 7.4, 7.5**

### Property 8: The soft boundary and trunk push-out keep the viewer in the walkable band

For any reachable `ManualState`, any `ManualInput` and any `dt` in `(0, MAX_DT]`, after
`advanceManual` the viewer satisfies `corridorDistance(x, z) <= MANUAL_BAND_LIMIT + MANUAL_BAND_TOL`
and, for every trunk obstacle, `hypot((x, z) - (o.x, o.z)) >= o.radius - 1e-6`.

**Validates: Requirements 7.6, 7.7**

### Property 9: The idle rejoin is smooth, deterministic and jump-free

For any reachable `ManualState`, `createReturnState` targets an arc in `[0, SPLINE_LENGTH)` that is
the nearest spline point; across any `dt` sequence in `(0, MAX_DT]`, `advanceReturn` keeps the
combined view rotation per frame at most `VIEW_RATE_MAX * dt`, never writes roll, starts exactly at
the manual pose (k=0 ⇒ position equals `from`), ends exactly at the guarded spline point at
`targetArc`, and produces identical output for identical inputs.

**Validates: Requirements 8.5, 8.6, 8.7, 10.3**

### Property 10: Fauna stays within its bounds along the band

For any seed and finite motion time, `makeButterflies`, `makeMotes` and `makeLeaves` return their
counts; every butterfly center is within the band and clear of the creek and corridor; and the spec
02 per-element height and speed bounds (butterflies ≤ 1.1, motes ≤ 0.2, leaves ≤ 1.0 units/motion-s)
still hold.

**Validates: Requirements 4.7, 9.5**

## Error Handling

- **Non-finite `dt` or look deltas:** `advanceManual` and `advanceReturn` treat non-finite `dt` as 0
  and non-finite look deltas as 0, so no state changes unexpectedly.
- **Placement attempt cap:** the band generators keep the `placeWithRejection` cap; the properties
  check no tested seed reaches it, so a cap hit signals a regression in the band or land rules.
- **Shelter starvation after a corridor or tree edit:** `placeTrees` falls back jittered trees to
  their anchors until `shelterOk`; Property 3 runs across seeds, so an edit that starves a sheltered
  point fails the test.
- **Trunk discs overlap:** if two push-out discs overlapped, `resolveTrunks` could oscillate; the
  placement keeps trunk bases spaced so the discs are disjoint within the band, and a unit test
  asserts it for the shipped trees.
- **Manual input during a micro-break or pause:** entering `manual` cancels an active micro-break;
  a paused glide stays paused and resumes on return to `auto`.
- **Reduced motion:** no auto glide; `auto` holds the Window_View, manual input is still allowed, and
  the idle rejoin lands on the Window_View arc.
- **Rig not driven:** `update` returns before any write while not driven, so the verifier's manual
  poses after `stopLoop()` survive.
- **Double dispose:** the rig's new listeners are removed in the existing `once`-wrapped `dispose`.

## Testing Strategy

- **PBT (`tests/pbt/`, Vitest + fast-check, ≥ 100 runs):** band density and placement
  (`floraBand.pbt.test.ts`, Properties 1–2), trees and shelter (extend `floraTrees.pbt.test.ts`,
  Properties 3–4), cruise (extend `cameraMath.pbt.test.ts`, Property 5), treeline (Property 6),
  manual kinematics and rejoin (`manualCamera.pbt.test.ts`, Properties 7–9), fauna bounds (extend
  the spec 02 fauna tests, Property 10). Existing spec 02/03 property tests are updated in place for
  the new counts, the band, the 18 trees and the generalized refuge runs — no dead tests remain.
- **Unit (`tests/unit/`, Node and jsdom):** the mode machine (auto→manual on input, micro-break
  cancel, idle→returning→auto, reduced-motion window hold, paused behavior); `mode-changed` event
  and `getState().mode`; DOM input handling (WASD/arrows, mouse and touch drag, the touch walk
  gesture, ignoring keys in form controls, not binding HUD keys); trunk-disc disjointness for the
  shipped trees; `creekWater` setting `transmissionResolutionScale`; the `TODO(spec 06)` rename.
- **Headless (`scripts/verify-webgl.mjs`):** vegetation coverage at the corridor points, budgets
  everywhere, and the scripted manual-walk run (forward motion, drag look, trunk collision, band
  boundary, idle return with rate caps and roll 0).
- **Budget measurement (`scripts/verify-webgl.mjs` `--budget` mode, Task A):** render a synthetic
  escalating triangle load at High and Low, time frames with `requestAnimationFrame`, and report the
  triangle count that holds 60 fps with ≥ 40 % headroom on the dev machine (Apple M5), then divide by
  a conservative factor (3) for weaker integrated GPUs to propose the shipped budget. Until this
  runs, the budgets stay 800,000 / 260,000.

## Performance Considerations

- Placement still runs once at boot; the band generators draw from a larger candidate rectangle but
  accept at ≈ 0.18, well under the caps.
- Per-frame CPU adds only the manual branch (a few vector ops, one `nearestArc` scan on mode entry,
  a bounded trunk-resolution loop) — negligible against the render.
- GPU: triangle totals stay within 800,000 / 260,000 (High ≈ 770k measured-equivalent, Low ≈ 203k).
  `transmissionResolutionScale = 0.67` cuts the High transmission fill cost by ~55 % with no triangle
  change; the one-way auto downgrade to Low remains the safety net.
- Budget re-derivation (Task A) measures real frame time before any budget change; no budget is
  raised without a measurement.

## Transmission pass (investigation result)

r187 renders the transmission pass with `renderTransmissionPass(opaqueObjects, transmissiveObjects,
scene, camera)` (WebGLRenderer.js line 1795), which calls `renderObjects(opaqueObjects, scene,
camera)` — the **same** camera used for the main `renderScene`. The only per-object filter in both
passes is `object.layers.test(camera.layers)` (lines 2104, 2158), and there is no render callback
fired between the transmission pass and the main scene pass, so a mesh cannot be in the main image
but out of the transmission re-render through any supported API. `transmissionResolutionScale`
(line 298) scales the transmission render-target size only; it reduces fill cost but not the
submitted geometry, so `renderer.info.triangles` is unchanged. Conclusion: no clean per-object
opt-out exists. Chosen alternative (D2): **keep transmission in High**, hold the canopy card total
flat so the per-card 12-triangle cost (main + shadow + transmission) stays within budget, and set
`transmissionResolutionScale = 0.67` in High for a fill-rate saving. Dropping transmission would
free ~330k triangles but make the High water look like Low (no real refraction on the creek, the
centerpiece), so it is rejected unless the Task A measurement forces it.

## Security Considerations

- No network requests, no `eval`, no external assets; the bundle-size and request checks still apply.
- Manual input is read as key codes and pointer deltas only, clamped before use. No new entries on
  `window.__app`; the Experience_API is still handed to specs 06/07 through the module-scope handle.

## Dependencies

- Existing: `three@0.187.0`, spec 01–04 math and scene modules, Vite single-file build, Vitest,
  fast-check, Playwright.
- New files: `src/math/manualCamera.ts`, tests `tests/pbt/floraBand.pbt.test.ts`,
  `tests/pbt/manualCamera.pbt.test.ts`, `tests/unit/manualCamera.test.ts` and rig unit additions.
- Modified: `src/math/{cameraCorridor,cameraMath,floraPlacement,faunaMotion}.ts`,
  `src/camera/ambientRig.ts`, `src/scene/{types,creekWater,instancedGrass,treesFoliage,ambientFauna}.ts`,
  `src/main.ts`, `scripts/verify-webgl.mjs`, and the spec 02/03 tests affected by the new counts,
  band, trees and refuge runs.
