# Design Document: 02-procedural-flora-fauna

## Overview

Adds the living layers of Little Nature on top of spec 01: a camera corridor (the future passive camera path), seeded deterministic placement for trees, canopy leaf cards, low bank shrubs (extra leaf-card clusters in the canopy mesh), a distant treeline, grass, wildflowers, pebbles and shoreline rocks, procedural canvas textures, shared wind, and slow ambient fauna (butterflies, falling leaves, pollen motes). All placement and motion math is pure TypeScript in `src/math/` and is covered by fast-check properties. The scene builders in `src/scene/` only turn plain arrays into `InstancedMesh` matrices, colors and shader uniforms. Notation: TypeScript 5 (strict), three 0.187.0, WebGL 2, GLSL through `onBeforeCompile`.

Visual intent (design targets, not acceptance criteria): Prospect-Refuge layering, with an overhead canopy refuge over the creek, mid-story bank shrubs beside the shoreline rocks, and lush groundcover with open meadow prospect on the return leg. Mid-range fractal complexity (box-counting D of about 1.3 to 1.5) comes from branching crowns, clumped wildflowers and the leaf texture. `scripts/verify-webgl.mjs` reports D per screenshot without failing.

### Facts from spec 01 (verified against the committed code)

| Fact | Source |
|---|---|
| World is `WORLD_SIZE = 240` (x, z in ±120); `WATER_Y = -0.35`; `WATER_HALF_WIDTH = 2.2` | `src/math/terrainHeight.ts` |
| `isVegetationAllowed(x, z, c)` is true iff inside ±120 and `distanceToCreek >= 2.2 + c` | `src/math/terrainHeight.ts` |
| Max terrain gradient 0.44 on the carved bank, 0.36 elsewhere; channel floor about -1.05 | spec 01 design |
| Water ribbon half-width 3.0; ripple amplitude 0.042 | `src/scene/creekWater.ts` |
| `FogExp2(0xb9c9a8, 0.0065)`; sun elevation 16°, azimuth 215°; shadow camera ortho ±70, far 260 | `src/scene/skyLighting.ts` |
| Boot camera at `(cxOf(0), terrainH(cxOf(0), 0) + 3.2, 14)` = `(6.0535, 2.1496, 14)` looking at `(cxOf(-20), 0.5, -20)` | `src/main.ts` |
| `stepFrame` clamps dt to 0.05 s; `applyQuality` is a no-op when the resolved quality is unchanged; one-way auto downgrade | `src/main.ts` |
| High: 5 draw calls / 132,504 triangles (sky, terrain, water, plus transmission re-render of sky and terrain). Low: 3 / 67,692. No shadow casters yet | `scripts/verify-webgl.mjs` logs |
| The transmission pass calls `renderObjects(opaqueObjects)` with no per-object exclusion, so every opaque mesh is drawn twice in `high` | `three/src/renderers/WebGLRenderer.js` r187 |
| `InstancedMesh.computeBoundingSphere()` iterates `this.count` instances | `three/src/objects/InstancedMesh.js` r187 |
| `fog_fragment` runs after `tonemapping_fragment` and `colorspace_fragment`; the fog color uniform is in output color space | `meshbasic.glsl.js`, `WebGLMaterials.js` r187 |

### Accepted decisions

| # | Decision | Consequence |
|---|---|---|
| A1 | The High triangle budget stays as designed: 25,000 grass blades and the transmission re-render of every opaque mesh are accepted. | High estimate about 778,000 triangles with shrubs (about 735,000 without). `verify-webgl` budgets stay at 800,000 (High) and 260,000 (Low); draw call budgets stay at 32 and 20. The one-way auto downgrade to Low remains the safety net. |
| A2 | Bank shrubs form the mid-story layer as 24 extra leaf-card clusters inside the existing canopy `InstancedMesh`. | No extra draw call or material. Canopy capacity grows from 20,000 to 23,600 cards (Low prefix 7,000 to 8,260). Shrubs never count as shelter for sheltered corridor points (Property 9). |
| A3 | If the measured High triangle count exceeds the 800,000 budget, reduce `SHRUB.cardsPerShrub` (for example from 150 to 120) instead of raising the budget. | 120 cards per shrub saves about 8,600 triangles in High. `COUNTS.shrubCards`, the canopy capacity and the Low prefix are recomputed from the new value; the 800,000 and 260,000 budgets stay fixed. |

## Main Algorithm/Workflow

```mermaid
sequenceDiagram
    participant M as main.ts
    participant C as math/cameraCorridor.ts
    participant P as math/floraPlacement.ts
    participant F as math/faunaMotion.ts
    participant X as scene/proceduralTextures.ts
    participant W as scene/wind.ts
    participant T as scene/treesFoliage.ts
    participant G as scene/instancedGrass.ts
    participant A as scene/ambientFauna.ts
    M->>C: CORRIDOR_BOOT (camera pose)
    M->>X: createProceduralTextures()
    M->>W: createWind()
    M->>T: buildTreesFoliage(scene, tex, wind, q)
    T->>P: placeTrees, placeRocks, placeShrubs, placeCanopyCards, placeTreeline
    P->>C: corridorNearest(x, z)
    M->>G: buildInstancedGrass(scene, tex, wind, q)
    G->>P: placeGrass, placeWildflowers
    M->>A: buildAmbientFauna(scene, tex, q)
    A->>P: placePebbles, placeRocks
    A->>F: butterfly / leaf / mote params
    loop stepFrame(timeMs)
        M->>W: update(tSec)  (advances wind motion clock, sets uWindTime)
        M->>T: update(tSec)
        M->>G: update(tSec)
        M->>A: update(tSec)  (CPU poses from faunaMotion)
        M->>M: renderer.render(scene, camera)
    end
    M->>T: setQuality(q) sets mesh.count, uLeafScale
    M->>G: setQuality(q) sets mesh.count, uBladeWidth
    M->>A: setQuality(q) toggles rock castShadow
```

## Architecture

```mermaid
graph TD
    main[src/main.ts] --> trees[scene/treesFoliage.ts]
    main --> grass[scene/instancedGrass.ts]
    main --> fauna[scene/ambientFauna.ts]
    main --> tex[scene/proceduralTextures.ts]
    main --> wind[scene/wind.ts]
    main --> corr[math/cameraCorridor.ts]
    trees --> place[math/floraPlacement.ts]
    grass --> place
    fauna --> place
    fauna --> fm[math/faunaMotion.ts]
    wind --> motion[math/motion.ts]
    fauna --> motion
    place --> corr
    place --> th[math/terrainHeight.ts]
    place --> prng[math/prng.ts]
    fm --> th
    fm --> prng
    corr --> th
```

Pure modules (`src/math/*`) import nothing from `three` or the DOM. Only `proceduralTextures.ts` touches the DOM (`document.createElement('canvas')`), so it is covered by the headless smoke test instead of Node tests.

## Components and Interfaces

| Component | File | Interface | Pure |
|---|---|---|---|
| Camera corridor | `src/math/cameraCorridor.ts` | `CORRIDOR_POINTS`, `CORRIDOR_BOOT`, `corridorDistance`, `corridorNearest`, `sampleCorridor` | yes |
| Flora placement | `src/math/floraPlacement.ts` | `placeTrees`, `placeShrubs`, `placeCanopyCards`, `canopyQuotas`, `placeTreeline`, `placeGrass`, `placeWildflowers`, `placePebbles`, `placeRocks`, `COUNTS`, `CLEARANCE`, `MAX_SINK`, `SHRUB`, `SHRUB_CORRIDOR` | yes |
| Motion clock and wind | `src/math/motion.ts` | `createMotionClock`, `advanceMotionClock`, `setMotionTarget`, `windAt` | yes |
| Fauna motion | `src/math/faunaMotion.ts` | `makeButterflies`, `makeLeaves`, `makeMotes`, `butterflyPose`, `leafPose`, `motePosition` | yes |
| Procedural textures | `src/scene/proceduralTextures.ts` | `createProceduralTextures(): ProceduralTextures` | DOM |
| Shared wind | `src/scene/wind.ts` | `createWind(): WindHandle`, `injectWind(shader, opts)` | three |
| Trees and foliage | `src/scene/treesFoliage.ts` | `buildTreesFoliage(scene, tex, wind, q): TreesHandle` | three |
| Grass and wildflowers | `src/scene/instancedGrass.ts` | `buildInstancedGrass(scene, tex, wind, q): GrassHandle` | three |
| Ground details and fauna | `src/scene/ambientFauna.ts` | `buildAmbientFauna(scene, tex, q): FaunaHandle` | three |
| Orchestrator | `src/main.ts` | unchanged `window.__app: AppContract` | DOM |

Full signatures are in Core Interfaces/Types below.

## Data Models

- `CorridorPoint`: absolute `x, y, z` plus `sheltered`. 20 points, closed loop. Validation: `|x|, |z| <= 100`, headroom constants hold on the whole polyline.
- `Instance`: position, `yaw/pitch/roll` (Euler order `YXZ`), `sx/sy/sz`, linear `color`. Validation: all fields finite; color channels in `[0, 1]`; per-kind scale ranges in the placement section; grass and wildflowers have `pitch = roll = 0` and `sx = sz`; leaf cards have `sx = sy = sz`.
- `TreeSpec`: trunk base, `height`, radii, `trunk`/`roots`/`branches` segments and `clusters`. Validation: clearance rules in the placement section.
- `ShrubSpec`: ground base `x, y, z`, radius `r` in `[0.6, 1.0]`, one hemispherical `cluster`, and the envelope top `top`. Validation: land, trunk, spacing, grounding and corridor rules in the `placeShrubs` section.
- `ButterflyParams`, `LeafParams`, `MoteParams`: seeded motion parameters. Validation: amplitudes and frequencies within the ranges that give the stated speed bounds.
- `MotionClock`: `time` (motion seconds), `lastSec`, `scale`, `target`. Validation: `scale, target` in `[0, 1]`, `time` non-decreasing.

## Core Interfaces/Types

```ts
// ---------- src/math/cameraCorridor.ts (pure) ----------
export interface CorridorPoint {
  readonly x: number; readonly y: number; readonly z: number; // absolute world coordinates
  readonly sheltered: boolean; // true where the path passes under canopy
}
export const CORRIDOR_POINTS: readonly CorridorPoint[]; // closed loop, 20 points, last connects to first
export const CORRIDOR_BOOT_INDEX = 2;
export const CORRIDOR_BOOT: { position: readonly [number, number, number]; target: readonly [number, number, number] };
export const CORRIDOR_LIMIT = 100;          // |x|, |z| <= 100 for every point
export const CORRIDOR_MIN_HEADROOM = 2.5;   // y - terrainH(x, z) along the whole polyline
export const CORRIDOR_MIN_WATER_HEADROOM = 2.0; // y - WATER_Y along the whole polyline
export const CORRIDOR_MAX_DEVIATION = 1.0;  // contract for spec 03: spline stays within 1.0 (xz) of the polyline
export interface CorridorNearest { distance: number; y: number; u: number } // u = arc-length fraction in [0, 1)
export function corridorDistance(x: number, z: number): number;
export function corridorNearest(x: number, z: number): CorridorNearest;
export function sampleCorridor(u: number): { x: number; y: number; z: number }; // u wraps modulo 1
export const CORRIDOR_LENGTH: number;       // xz arc length of the loop (about 321.7)

// ---------- src/math/floraPlacement.ts (pure) ----------
export type RGB = readonly [number, number, number]; // linear, each channel in [0, 1]

/** Generic instance record. Euler order is 'YXZ' (yaw, then pitch, then roll). */
export interface Instance {
  readonly x: number; readonly y: number; readonly z: number;
  readonly yaw: number; readonly pitch: number; readonly roll: number;
  readonly sx: number; readonly sy: number; readonly sz: number;
  readonly color: RGB;
}

export interface Segment { readonly a: readonly [number, number, number]; readonly b: readonly [number, number, number]; readonly r0: number; readonly r1: number }
export interface Cluster { readonly x: number; readonly y: number; readonly z: number; readonly r: number }
export interface TreeSpec {
  readonly id: string;               // 'hero' | 'f1'..'f8'
  readonly x: number; readonly y: number; readonly z: number; // trunk base (sunk, see SINK table)
  readonly height: number; readonly baseRadius: number; readonly flareRadius: number;
  readonly trunk: readonly Segment[];   // tapered, leaning polyline from base to crown
  readonly roots: readonly Segment[];   // 3 to 5 flared root wedges
  readonly branches: readonly Segment[]; // one per cluster, upward from the trunk
  readonly clusters: readonly Cluster[];
}

/** Low, roughly hemispherical bank shrub. Its cards live in the canopy InstancedMesh. */
export interface ShrubSpec {
  readonly id: string;               // 's0'..'s23'
  readonly x: number; readonly y: number; readonly z: number; // ground base (sunk, see SINK table)
  readonly r: number;                // horizontal radius in [0.6, 1.0]
  readonly cluster: Cluster;         // center (x, y + 0.2 r, z), radius r; cards use a vertical squash of 0.7
  readonly top: number;              // envelope top: y + 0.9 r + SHRUB.cardExtent
}

export interface PlacementCounts { readonly high: number; readonly low: number }
export const COUNTS: {
  readonly trees: 9;
  readonly shrubs: 24;                   // same 24 shrubs in High and Low; Low draws fewer cards per shrub
  readonly treeCards: 20000;             // canopy cards on tree clusters (quota total)
  readonly shrubCards: 3600;             // 24 * SHRUB.cardsPerShrub
  readonly canopy: PlacementCounts;      // 23,600 / 8,260 (Low = 0.35 * High, a prefix)
  readonly treeline: 90; readonly grass: PlacementCounts; // 25,000 / 8,000
  readonly wildflowers: PlacementCounts; // 800 / 300
  readonly pebbles: 160; readonly rocks: 70;
};
export const SEEDS: { trees: number; shrubs: number; canopy: number; treeline: number; grass: number; wildflowers: number; pebbles: number; rocks: number };

export const CLEARANCE: {   // minClearance argument of isVegetationAllowed
  readonly tree: 2.0; readonly treeline: 1.0; /* plus footprint radius */ readonly grass: 2.4;
  readonly wildflower: 2.8; readonly rock: 0.4;
  readonly shrub: 1.0;          // shrub center creek distance >= 3.2
};
export const SHRUB: {
  readonly rMin: 0.6; readonly rMax: 1.0;
  readonly zMin: -80; readonly zMax: 50; readonly maxCreekDistance: 7.0;
  readonly rockAnchorChance: 0.7;              // share of candidates drawn beside a shoreline rock
  readonly rockOffsetMin: 1.0; readonly rockOffsetMax: 2.2;
  readonly centerLift: 0.2; readonly squash: 0.7; // cluster center y = base + 0.2 r; shell height 0.7 r
  readonly cardsPerShrub: 150;
  readonly cardScaleMin: 0.35; readonly cardScaleMax: 0.55;
  readonly cardExtent: 0.9;                    // 1.118 * 0.55 * 1.3 (Low leaf scale) + 0.10 wind sway, rounded up
  readonly trunkMargin: 0.5;                   // center distance to a trunk base >= flareRadius + r + 0.5
  readonly attemptCap: 80;
  readonly lowHex: 0x34503a; readonly topHex: 0x5a7550; // darker, slightly cooler than the tree canopy
};
export const SHRUB_CORRIDOR: { // rule for low objects, see placeShrubs
  readonly minGap: 0.6;   // corridorDistance(center) - (r + cardExtent) >= 0.6, always
  readonly tallGap: 2.0;  // when the gap is below 2.0 ...
  readonly eyeGap: 0.6;   // ... the envelope top must be at least 0.6 below the corridor eye height
};
export const CORRIDOR_CLEARANCE: {
  readonly trunk: 3.5;          // horizontal, from trunk axis surface: distance >= 3.5 + radius
  readonly canopyHorizontal: 1.5; // cards/clusters/branches closer than this ...
  readonly canopyVertical: 1.5;   // ... must be at least this far above the corridor y
  readonly treeline: 6.0;       // horizontal, plus footprint radius
};
export const MAX_SINK: {        // grounded y in [terrainH - MAX_SINK, terrainH]
  readonly grass: 0.04; readonly wildflower: 0.03; readonly rock: 0.15; readonly pebble: 0.06;
  readonly shrub: 0.35;         // footprint rule, see SINK table; minimum sink 0.05
  readonly tree: 0.6;           // flare exception, see SINK table
  readonly treeline: 2.4;       // footprint exception, see SINK table
};
export const PEBBLE_MAX_D = 1.8;           // distanceToCreek of every pebble (inside WATER_HALF_WIDTH 2.2)
export const PEBBLE_TOP_MAX = WATER_Y - 0.045; // top below the lowest ripple trough
export const GRASS_CENTER: readonly [number, number] = [-10, -12];
export const GRASS_RADIUS = 58;

export function placeTrees(seed?: number): readonly TreeSpec[];
export function placeShrubs(trees: readonly TreeSpec[], rocks: readonly Instance[], seed?: number, count?: number): readonly ShrubSpec[]; // count defaults to COUNTS.shrubs
/** Combined cluster list used by the canopy: all tree clusters in tree order, then one cluster per shrub. */
export function canopyQuotas(trees: readonly TreeSpec[], shrubs: readonly ShrubSpec[]): readonly { cluster: Cluster; quota: number; kind: 'tree' | 'shrub' }[];
export function placeCanopyCards(trees: readonly TreeSpec[], shrubs: readonly ShrubSpec[], seed?: number, count?: number): readonly Instance[]; // count defaults to COUNTS.canopy.high; quotas always use the High total
export function cardCluster(cards: readonly Instance[]): readonly number[]; // index into canopyQuotas per card (diagnostic)
export function placeTreeline(seed?: number): readonly Instance[];
export function placeGrass(seed?: number, count?: number): readonly Instance[]; // count defaults to the High count
export function placeWildflowers(trees: readonly TreeSpec[], seed?: number, count?: number): readonly Instance[];
export function placePebbles(seed?: number): readonly Instance[];
export function placeRocks(trees: readonly TreeSpec[], seed?: number): readonly Instance[];
export function srgbHexToLinear(hex: number): RGB;
export const TREELINE_FOG_TINT = 0.55;     // mix fraction toward the fog color

// ---------- src/math/motion.ts (pure) ----------
export const MAX_DT = 0.05;
export const MOTION_SCALE_RATE = 0.5; // max |d scale / dt| per second while easing
export interface MotionClock { readonly time: number; readonly lastSec: number | null; readonly scale: number; readonly target: number }
export function createMotionClock(): MotionClock;           // time 0, lastSec null, scale 1, target 1
export function advanceMotionClock(c: MotionClock, tSec: number): MotionClock;
export function setMotionTarget(c: MotionClock, s: number, immediate: boolean): MotionClock;
export const WIND_DIR: readonly [number, number];           // normalized (0.8, 0.6)
export const WIND_MAX = 0.23;
export function windAt(x: number, z: number, t: number): readonly [number, number]; // mirrors GLSL windAt

// ---------- src/math/faunaMotion.ts (pure) ----------
export interface Vec3 { x: number; y: number; z: number }
export interface ButterflyParams { cx: number; cy: number; cz: number; heading: number; ax: number; ay: number; az: number; omega: number; phase: number; tint: RGB }
export interface LeafParams { x0: number; y0: number; z0: number; yEnd: number; period: number; offset: number; driftX: number; driftZ: number; swayAxis: number; spin: number }
export interface MoteParams { bx: number; by: number; bz: number; a: number; b: number; c: number }
export const FAUNA_COUNTS: { butterflies: 6; leaves: 60; motes: 400 };
export const BUTTERFLY_MAX_SPEED = 1.1; export const LEAF_MAX_SPEED = 1.0; export const MOTE_MAX_SPEED = 0.2; // units per motion-second
export function makeButterflies(seed?: number): readonly ButterflyParams[];
export function makeLeaves(trees: readonly TreeSpec[], seed?: number): readonly LeafParams[];
export function makeMotes(seed?: number): readonly MoteParams[];
export function butterflyPose(p: ButterflyParams, t: number): { pos: Vec3; yaw: number; flap: number };
export function leafPose(p: LeafParams, t: number): { pos: Vec3; spin: number; envelope: number; cycle: number };
export function motePosition(p: MoteParams, t: number): Vec3;

// ---------- src/scene/types.ts (additions; AppContract is unchanged) ----------
export interface ProceduralTextures extends Disposable {
  bark: Texture; leaf: Texture; petal: Texture; glow: Texture; // CanvasTexture, SRGBColorSpace
}
export interface WindHandle {
  readonly uniforms: { uWindTime: { value: number } };  // one shared object for every wind material
  update(tSec: number): void;
  setMotionScale(s: number, immediate?: boolean): void;
  readonly motionTime: number;
}
export interface TreesHandle extends Disposable {
  trunks: Mesh; canopy: InstancedMesh; treeline: InstancedMesh;
  update(tSec: number): void; setQuality(q: ResolvedQuality): void;
}
export interface GrassHandle extends Disposable {
  grass: InstancedMesh; flowers: InstancedMesh;
  update(tSec: number): void; setQuality(q: ResolvedQuality): void;
}
export interface FaunaHandle extends Disposable {
  pebbles: InstancedMesh; rocks: InstancedMesh; butterflies: InstancedMesh; leaves: InstancedMesh; motes: Points;
  update(tSec: number): void; setQuality(q: ResolvedQuality): void;
  setMotionScale(s: number, immediate?: boolean): void;
}
```

## Key Functions with Formal Specifications

### Camera corridor (`src/math/cameraCorridor.ts`)

```ts
const creekPt = (z: number, off: number, h: number, sheltered: boolean): CorridorPoint => {
  const x = cxOf(z) + off;
  return { x, y: terrainH(x, z) + h, z, sheltered };
};
// Leg A follows the creek heading -z (boot looks down it); leg B returns through the open west meadow.
export const CORRIDOR_POINTS = Object.freeze([
  creekPt(40, 0, 3.2, false),
  creekPt(27, 0, 3.2, false),
  { x: cxOf(0), y: terrainH(cxOf(0), 0) + 3.2, z: 14, sheltered: false }, // boot pose, exactly main.ts 01 formula
  creekPt(0, 0.5, 3.0, true),
  creekPt(-14, 0.5, 3.0, true),
  creekPt(-28, 0.0, 3.0, true),   // under the hero tree
  creekPt(-42, -0.5, 3.0, true),
  creekPt(-56, 0, 3.2, false),
  creekPt(-70, 0, 3.4, false),
  creekPt(-82, -6, 3.6, false),
  creekPt(-86, -16, 3.8, false),
  creekPt(-80, -26, 4.0, false),
  creekPt(-62, -30, 4.0, false),
  creekPt(-40, -32, 4.0, false),  // open meadow prospect
  creekPt(-18, -32, 4.0, false),
  creekPt(4, -32, 4.0, false),
  creekPt(26, -30, 4.0, false),
  creekPt(46, -26, 3.8, false),
  creekPt(58, -16, 3.6, false),
  creekPt(56, -6, 3.4, false),
]);
export const CORRIDOR_BOOT = { position: [P[2].x, P[2].y, P[2].z], target: [cxOf(-20), 0.5, -20] };
```

Measured with the committed heightfield (scratch script `tmp/design02-corridor.mts`): max |x|, |z| = 86.0; segment lengths 10.37 to 23.60; loop length 321.7; headroom above terrain 3.00 at control points and 2.90 minimum on 0.25-unit polyline samples; minimum height above `WATER_Y` 2.30; boot point equals `(6.0535, 2.1496, 14)`.

**`corridorDistance(x, z)`**
- Preconditions: `x`, `z` finite.
- Postconditions: returns the minimum Euclidean xz distance from `(x, z)` to the 20 closed-loop segments; result `>= 0`; equals 0 at every control point; 1-Lipschitz (`|d(p) - d(q)| <= |p - q|`); pure.
- Loop invariant (segment loop): `best` is the minimum over the segments visited so far.

**`corridorNearest(x, z)`**: same nearest segment as `corridorDistance`; `y` is the linear interpolation of the segment endpoint heights at the projection parameter; `u` is the arc-length fraction in `[0, 1)`.

**`sampleCorridor(u)`**: `u' = u - floor(u)`; walks cumulative segment lengths and interpolates linearly. Postcondition: `sampleCorridor(0)` equals `sampleCorridor(1)` equals point 0; every sample satisfies the headroom constants.

### Placement (`src/math/floraPlacement.ts`)

All generators share these rules:
- One `mulberry32(seed)` stream per generator, consumed in a fixed order, so output is a pure function of the seed.
- Rejection sampling draws candidates in sequence and appends accepted ones. The High set is the first `COUNTS.x.high` accepted candidates; the Low set is the first `COUNTS.x.low` entries of the same array (exact prefix, by construction).
- Every generator has an attempt cap (`ATTEMPT_CAP x count`); exceeding it throws `Error('placement: <kind> attempt cap')`. The properties check that no seed reaches the cap.
- Land exclusion always calls `isVegetationAllowed(x, z, CLEARANCE.kind)`. No generator re-implements a creek-distance rule for land.
- Colors are linear RGB computed from sRGB hex palettes with `srgbHexToLinear`, then jittered and clamped to `[0, 1]`.

**SINK table (ground y = `terrainH(x, z) - sink`)**

| Kind | Sink rule | Max sink | Reason |
|---|---|---|---|
| Grass | 0.04 | 0.04 | hide the blade base |
| Wildflower | 0.03 | 0.03 | hide the stem base |
| Rock | `min(0.15, 0.35 * sy)` | 0.15 | rocks sit into the bank |
| Pebble | `0.3 * sy` (sy <= 0.10) | 0.06 | bedded in the channel floor |
| Tree trunk base | `min(terrainH(x, z), min over 8 footprint samples at flareRadius of terrainH)` minus 0.10 | 0.6 (min 0.10) | flared roots must not float on the 0.44 bank slope: `0.44 * 1.0 + 0.10 = 0.54 < 0.6`; including the center sample keeps `y <= terrainH - 0.10` when the center sits in a hollow |
| Treeline | `min(terrainH(x, z), min over 8 footprint samples at sx of terrainH)` minus 0.30 | 2.4 (min 0.30) | footprint radius up to 5 at gradient 0.36: `1.8 + 0.3 = 2.1 < 2.4`; including the center sample keeps `y <= terrainH - 0.30` |
| Shrub base | `min(terrainH(x, z), min over 8 footprint samples at 0.6 r of terrainH)` minus 0.05 | 0.35 (min 0.05) | the shrub skirt must not float on the bank: `0.44 * 0.6 * 1.0 + 0.05 = 0.314 < 0.35`; including the center sample keeps `y <= terrainH - 0.05` |

**`placeTrees(seed = SEEDS.trees)`**

Hand-authored anchors give the Prospect-Refuge composition. The seed adds bounded jitter; a jittered tree that fails any clearance falls back to its exact anchor, and the anchors are verified to pass.

| id | z | side | creek offset | height | crown R | corridorDistance (anchor) | ground |
|---|---|---|---|---|---|---|---|
| hero | -22 | +1 (east) | 7.5 | 15.0 | 6.5 | 7.67 | 0.72 |
| f1 | 6 | -1 | 6.5 | 12.0 | 4.5 | 7.03 | 0.31 |
| f2 | -4 | +1 | 7.0 | 12.5 | 4.8 | 6.45 | 0.56 |
| f3 | -12 | -1 | 6.0 | 11.5 | 4.4 | 6.45 | 0.40 |
| f4 | -34 | -1 | 6.5 | 13.0 | 5.0 | 5.48 | 0.52 |
| f5 | -40 | +1 | 8.0 | 12.0 | 4.6 | 8.18 | 0.83 |
| f6 | -50 | -1 | 7.0 | 11.0 | 4.2 | 6.10 | 0.66 |
| f7 | 22 | +1 | 9.0 | 11.0 | 4.0 | 8.91 | 0.37 |
| f8 | -64 | +1 | 8.5 | 12.0 | 4.4 | 7.51 | 0.94 |

```ts
function buildTree(anchor, rng): TreeSpec {
  const x0 = cxOf(anchor.z) + anchor.side * anchor.offset, z0 = anchor.z;
  const baseRadius = 0.034 * anchor.height;            // 0.37 .. 0.51
  const flareRadius = 1.9 * baseRadius;                // <= 0.97
  const y0 = Math.min(terrainH(x0, z0), min8(terrainH on circle(x0, z0, flareRadius))) - 0.10; // center + 8 samples
  // Lean toward the creek (refuge overhang), at most 4 degrees.
  const leanDir = [-anchor.side, 0];  const lean = Math.tan(deg(2 + 2 * rng()));   // <= 0.0699
  // Trunk: 6 segments (hero 8), radius tapers 1.0 -> 0.35 of baseRadius, slight S-curve.
  // Crown center: 0.72 * height above y0, shifted toward the creek by lean * 0.72H + 0.3 * R (overhang).
  // Clusters: hero 9, framing 6; centers at 0.55 R from the crown center,
  //   elevation in [-20 deg, 70 deg], azimuth evenly spaced + jitter; one top cluster;
  //   cluster radius r in [0.32 R, 0.45 R].
  // Branches: from trunk height fraction in [0.45, 0.85] to each cluster center, r0 = 0.32 * trunk radius there, r1 = 0.04.
  // Roots: 3 (framing) or 4 (hero) wedges from y0 + 0.5 down to y0 - 0.25, splayed to flareRadius.
}
```
- Postconditions per tree: `isVegetationAllowed(x, z, CLEARANCE.tree)`; every trunk segment endpoint `p` and midpoint satisfy `corridorDistance(p.x, p.z) >= 3.5 + r(p)`; every branch sample (8 per branch) and cluster center `q` with horizontal `corridorDistance < r_q + 1.5` satisfies `q.y - r_q >= corridorNearest(q).y + 1.5`; `y` in `[terrainH - 0.6, terrainH - 0.10]`.
- Lowest cluster bottom by construction: `0.72H - 0.19R - 0.45R` above `y0`: hero 6.64, smallest framing (f7) 5.36, versus corridor heights of about 2.0 near the creek.

**`placeShrubs(trees, rocks, seed = SEEDS.shrubs)`** (24 shrubs, cap 80x)

Shrubs are the mid-story layer on the creek banks. Most candidates start beside a shoreline rock from `placeRocks(trees)`, so shrubs and rocks read as one bank composition. Every attempt consumes exactly 8 `rng()` calls in this order, so the output for a smaller `count` is a prefix of the output for 24.
```ts
// one attempt
mode = rng(); k = floor(rng() * rocks.length); ang = 2 * PI * rng(); off = rng();
zr = rng(); side = rng() < 0.5 ? -1 : 1; dr = rng(); r = 0.6 + 0.4 * rng();
IF mode < SHRUB.rockAnchorChance THEN                    // beside rock k
  rad = 1.0 + 1.2 * off; x = rocks[k].x + rad * cos(ang); z = rocks[k].z + rad * sin(ang)
ELSE                                                     // free bank candidate
  z = -80 + 130 * zr; x = cxOf(z) + side * (3.2 + 3.8 * dr)
REJECT unless all of:
  isVegetationAllowed(x, z, CLEARANCE.shrub)             // creek distance >= 3.2
  distanceToCreek(x, z) <= 7.0 AND -80 <= z <= 50
  for every tree t: |(x, z) - (t.x, t.z)| >= t.flareRadius + r + 0.5
  for every accepted shrub s: |(x, z) - (s.x, s.z)| >= r + s.r    // no overlapping shrubs
  shrubCorridorClear(x, z, r, top)                       // rule below
y = min(terrainH(x, z), min8(terrainH on circle(x, z, 0.6 r))) - 0.05
cluster = { x, y: y + 0.2 r, z, r }; top = y + 0.9 r + SHRUB.cardExtent
```
- **Corridor rule for low objects (`shrubCorridorClear`).** With `env = r + SHRUB.cardExtent` (the farthest any card or swaying leaf tip can reach horizontally from the center) and `gap = corridorDistance(x, z) - env`:
  1. `gap >= SHRUB_CORRIDOR.minGap` (0.6) always, so no leaf crosses into a 0.6-unit tube around the camera path;
  2. IF `gap < SHRUB_CORRIDOR.tallGap` (2.0) THEN `top <= corridorNearest(x, z).y - SHRUB_CORRIDOR.eyeGap` (0.6), so a shrub beside the path stays below the camera eye height.
  Shrubs may therefore stand much closer to the corridor than trees (trunk rule 3.5 plus radius; canopy 1.5 above the eye inside 1.5 units), but never at eye height within 2.0 units of the path.
- Feasibility: leg A runs at creek offsets 0 to 0.5, so a bank shrub at creek distance >= 3.2 has `corridorDistance >= 2.7` and `gap >= 2.7 - 1.9 = 0.8 >= 0.6`. Near leg A the eye height is about 1.95; small shrubs (r = 0.6, top = base + 1.44) on the lower bank pass rule 2, and larger shrubs pass by standing farther out (`gap >= 2.0`, creek distance of about 4 or more). Leg B is 26 to 32 units west of the creek, so it never constrains bank shrubs.
- Postconditions: length `count` (default 24); every shrub satisfies all rejection predicates; `y` in `[terrainH - 0.35, terrainH - 0.05]`; all fields finite; ids `'s0'..'s23'` in acceptance order.
- Loop invariant: every accepted shrub satisfies the predicates against the trees and all earlier shrubs.

**`canopyQuotas(trees, shrubs)`**: the tree clusters (in tree order, then cluster order) get integer quotas proportional to `r_c^2` (largest-remainder rounding) that sum to `COUNTS.treeCards` = 20,000; each shrub cluster, appended after all tree clusters in shrub order, gets `SHRUB.cardsPerShrub` = 150. The quotas sum to `COUNTS.canopy.high` = 23,600.

**`placeCanopyCards(trees, shrubs, seed = SEEDS.canopy)`** (23,600 cards: 20,000 on trees, 3,600 on shrubs)
```ts
// quotas from canopyQuotas(trees, shrubs); N = 23,600.
// Order: stride scheduling over the combined tree + shrub cluster list, so every prefix is proportional.
FOR k IN 0 .. N-1:
  c = argmax over clusters of (quota_c * (k + 1) / N - emitted_c)   // ties -> lowest index
  IF kind_c = 'tree' THEN
    REPEAT  // rejection, cap 8 tries, then use the cluster center direction straight up
      u = uniformUnitVector(rng)                         // Marsaglia
      pos = cluster_c.center + u * cluster_c.r * (0.75 + 0.25 * rng())
    UNTIL canopyClear(pos)                               // corridor rule below
    s = 0.75 + 0.5 * rng()                               // uniform scale, sx = sy = sz = s
    warm = smoothstep(-0.6, 0.8, u.y)                    // upper canopy warmer, underside cooler
    color = clamp01(mix(COOL_UNDERSIDE, WARM_TOP, warm) * (0.88 + 0.24 * rng()))
  ELSE  // shrub: upper hemisphere shell, no rejection (the shrub envelope already clears the corridor)
    u = uniformUnitVector(rng); IF u.y < -0.2 THEN u.y = -u.y   // keeps a fixed rng count
    pos = cluster_c.center + (u.x * r, 0.7 * u.y * r, u.z * r) * (0.8 + 0.2 * rng())
    s = 0.35 + 0.2 * rng()                               // uniform scale in [0.35, 0.55]
    t = smoothstep(-0.2, 0.9, u.y)
    color = clamp01(mix(lin(SHRUB.lowHex), lin(SHRUB.topHex), t) * (0.85 + 0.2 * rng()))
  yaw = atan2(u.x, u.z) + (rng() - 0.5) * 0.8; pitch = (rng() - 0.5) * 1.2; roll = rng() * 2 * PI
  emitted_c += 1
```
- `canopyClear(p)`: `corridorDistance(p.x, p.z) >= 1.5` OR `p.y >= corridorNearest(p.x, p.z).y + 1.5`. It applies to tree cards only.
- Shrub card bounds: horizontal distance from the shrub center `<= r`, `y <= cluster.y + 0.7 r`, so the card plus its maximum extent (`SHRUB.cardExtent`) stays inside the shrub envelope used by `shrubCorridorClear`.
- Shrub tint range: with `lo = srgbHexToLinear(0x34503a)` = (0.034, 0.080, 0.042) and `hi = srgbHexToLinear(0x5a7550)` = (0.102, 0.178, 0.080), every shrub card channel lies in `[0.85 * lo, 1.05 * hi]`. These colors are a darker, slightly cooler green than the tree canopy palette.
- Loop invariant: after `k + 1` cards, for every tree or shrub cluster `|emitted_c - quota_c * (k + 1) / N| < 1 + 1e-9` (stride scheduling bound). The Low prefix of 8,260 therefore has at least `floor(0.35 * quota_c) - 1` cards per cluster: about 7,000 tree cards and at least 51 cards on each of the 24 shrubs (about 1,260 in total).
- Postconditions: length 23,600; uniform scale in `[0.75, 1.25]` for tree cards and `[0.35, 0.55]` for shrub cards; colors in `[0, 1]`; every tree card satisfies `canopyClear`.

**`placeTreeline(seed = SEEDS.treeline)`** (90 silhouettes)
- Candidates on the square ring with Chebyshev radius `rho` in `[104, 116]`: perimeter parameter `p = (k + 0.5 + 0.8 * (rng() - 0.5)) / 90` mapped to the square of side `2 * rho`.
- Footprint `sx = sz` in `[3.0, 5.0]`, height `sy` in `[8, 14]`, yaw random.
- Accept iff `isVegetationAllowed(x, z, CLEARANCE.treeline + sx)` and `corridorDistance(x, z) >= CORRIDOR_CLEARANCE.treeline + sx` (the ring is at least 18 units from the corridor, so this never rejects for the current loop; it guards future corridor edits).
- Color: `mix(srgbHexToLinear(SAGE_FAR[k % 3]), srgbHexToLinear(0xb9c9a8), TREELINE_FOG_TINT)` times `0.94 + 0.12 * rng()`, clamped.

**Fog fade (decision 5).** `FogExp2` factor is `f(d) = 1 - exp(-(0.0065 d)^2)`: 0.014 at 18, 0.237 at 80, 0.290 at 90, 0.345 at 100, 0.400 at 110, 0.456 at 120. Distance alone cannot fade the treeline: the nearest corridor approach to the ring is 18 units (corridor point z = -86 to ring z = -104). The treeline therefore uses an unlit `MeshBasicMaterial({ toneMapped: false, fog: true })` whose instance colors are pre-mixed 55 % toward the fog color, so the visible haze blend is `h = 1 - (1 - 0.55)(1 - f)`: 0.556 at 18, 0.68 at 90 (boot view toward +z), 0.71 at 100, 0.75 at 118 (boot view toward -z). `toneMapped: false` keeps the silhouettes in the same space as the fog color, which `fog_fragment` applies after tone mapping.

**`placeGrass(seed = SEEDS.grass)`** (25,000 blades, cap 4x)
```ts
r = GRASS_RADIUS * Math.sqrt(rng()); th = 2 * PI * rng();      // area-uniform disk
x = GRASS_CENTER[0] + r * cos(th); z = GRASS_CENTER[1] + r * sin(th);
IF !isVegetationAllowed(x, z, 2.4) REJECT                     // former d < 4.6 rule
yaw = 2 * PI * rng(); pitch = roll = 0                        // yaw-only rotation
w = 0.8 + 0.5 * rng(); h = 0.7 + 0.6 * rng() * (0.6 + 0.4 * smoothstep(4.6, 12, d)) // taller away from the bank
sx = sz = w; sy = h; y = terrainH(x, z) - 0.04
color = clamp01(mix(GRASS_DRY, GRASS_LUSH, n(x, z)) * (0.9 + 0.2 * rng()))
```
Expected acceptance about 0.9 (the creek strip covers about 10 % of the disk), so the 4x cap has a wide margin.

**`placeWildflowers(trees, seed)`** (800, cap 60x): same disk; accept iff `isVegetationAllowed(x, z, 2.8)`, horizontal distance to every trunk base `>= 2.0`, and `rng() < patch(x, z)` with `patch = smoothstep(0.55, 0.85, 0.5 + 0.5 * sin(0.21 x + 1.3) * cos(0.17 z - 0.4))` (clumped meadow patches). Stem height `sy` in `[0.35, 0.6]`, head `sx = sz` in `[0.8, 1.2]`, yaw-only, pastel color from `{0xf4efe6, 0xf2e2a0, 0xd9c8ec, 0xf1cdd2}` with channels in `[0.5, 1]` after linearization and jitter. `y = terrainH - 0.03`.

**`placePebbles(seed)`** (160, cap 20x): `z` uniform in `[-80, 50]`, lateral offset `t` in `[-1.8, 1.8]`, `x = cxOf(z) + t`; `sx, sz` in `[0.06, 0.18]`, `sy = 0.55 * max(sx, sz)`; `y = terrainH - 0.3 * sy`; accept iff `distanceToCreek <= PEBBLE_MAX_D` and `y + sy <= PEBBLE_TOP_MAX`. Channel floor at d = 1.8 is -0.619, so the top is at most -0.52 (margin 0.13 below `-0.395`).

**`placeRocks(trees, seed)`** (70, cap 40x): `z` uniform in `[-80, 50]`, side random, `d` in `[2.6, 5.5]`; accept iff `isVegetationAllowed(x, z, 0.4)`, `distanceToCreek <= 5.5`, and horizontal distance to every trunk base `>= flareRadius + 0.8`. `sx, sz` in `[0.25, 0.75]`, `sy = (0.45 + 0.3 * rng()) * max(sx, sz)`, yaw random, pitch and roll in `[-0.2, 0.2]`; `y = terrainH - min(0.15, 0.35 * sy)`; mossy gray-green colors.

### Motion (`src/math/motion.ts`)

```ts
export function advanceMotionClock(c: MotionClock, tSec: number): MotionClock {
  const dt = c.lastSec === null || !Number.isFinite(tSec) ? 0 : clamp(tSec - c.lastSec, 0, MAX_DT);
  const step = MOTION_SCALE_RATE * dt;
  const scale = clamp(c.scale + clamp(c.target - c.scale, -step, step), 0, 1);
  return { time: c.time + dt * scale, lastSec: Number.isFinite(tSec) ? tSec : c.lastSec, scale, target: c.target };
}
export function setMotionTarget(c: MotionClock, s: number, immediate: boolean): MotionClock {
  const target = Number.isFinite(s) ? clamp(s, 0, 1) : c.target;
  return { ...c, target, scale: immediate ? target : c.scale };
}
export function windAt(x: number, z: number, t: number): readonly [number, number] {
  const a = Math.sin((0.8 * x + 0.6 * z) * 0.11 - 0.9 * t);
  const b = Math.sin((-0.35 * x + 0.94 * z) * 0.37 - 1.7 * t + 1.7);
  const s = 0.16 * (0.5 + 0.5 * a) + 0.07 * b;   // s in [-0.07, 0.23]
  return [WIND_DIR[0] * s, WIND_DIR[1] * s];
}
```
- `advanceMotionClock` postconditions: `0 <= time' - time <= MAX_DT * max(scale, scale')`; `scale'` in `[0, 1]`; `|scale' - scale| <= MOTION_SCALE_RATE * dt`; a non-finite `tSec` changes nothing.
- `windAt` postconditions: finite, `|w| <= WIND_MAX`; the GLSL `windAt` in `scene/wind.ts` uses the same constants (unit test compares the constant strings).

### Fauna motion (`src/math/faunaMotion.ts`)

All poses take motion time `t` (from a `MotionClock`), so real speed is `scale * speed(t) <= scale * MAX_SPEED`, and `s = 0` freezes all fauna.

```ts
// Butterfly: slow figure-8 (Lissajous 1:2) with a small vertical bob.
// ax = 2.4, az = 1.6, ay = 0.25, omega in [0.30, 0.35]:
// speed <= omega * sqrt(ax^2 + az^2 + (3 ay)^2) = 0.35 * 2.98 = 1.04 < BUTTERFLY_MAX_SPEED
export function butterflyPose(p, t) {
  const w = p.omega * t + p.phase;
  const lx = p.ax * Math.sin(w), lz = (p.az / 2) * Math.sin(2 * w), ly = p.ay * Math.sin(3 * w + 0.7);
  // local (lx, lz) rotated by heading; flap = 0.7 * sin(2 * PI * 1.6 * t + phase)
}
// Centers: inside the grass disk, isVegetationAllowed(c, 3.0), corridorDistance >= 4.4 (ax + 2),
// cy = terrainH(cx, cz) + 1.4, so y >= ground + 0.29 (ground varies <= 0.36 * 2.4 within the path).

// Falling leaf: cycle u = frac((t + offset) / period); y = y0 - u * (y0 - yEnd);
// horizontal = start + drift * u * period + 0.6 * (sin(1.1 t + phase) - sin(phase)) * swayAxis;
// |drift| <= 0.12, vertical speed (y0 - yEnd) / period <= 0.61  (period = fall / 0.55 * [0.9, 1.1]),
// speed <= sqrt(0.61^2 + (0.12 + 0.66)^2) = 0.99 < LEAF_MAX_SPEED.
// envelope = smoothstep(0, 0.08, u) * (1 - smoothstep(0.9, 1, u)) -> 0 at the wrap (no pop).
// yEnd = max over 16 samples of the drift path of max(terrainH, WATER_Y) + 0.2.
// Spawn: a seeded cluster from placeTrees, a point on its lower hemisphere.

// Pollen mote: base in z in [-60, 30], |x - cxOf(z)| <= 14, by = max(terrainH, WATER_Y) + [1.0, 3.5];
// pos = base + (0.8 sin(0.13 t + a), 0.4 sin(0.21 t + b), 0.8 cos(0.11 t + c));
// speed <= sqrt(0.104^2 + 0.084^2 + 0.088^2) = 0.16 < MOTE_MAX_SPEED.
```
- Bounds postconditions: butterfly horizontal offset from center `<= sqrt(ax^2 + az^2) = 2.89`, `|y - cy| <= ay`, `y >= terrainH(x, z) + 0.2`; leaf `y >= max(terrainH(x, z), WATER_Y) + 0.05` and inside ±120; mote `y >= max(terrainH(x, z), WATER_Y) + 0.1`, offset per axis within (0.8, 0.4, 0.8).
- Speed postcondition (all three): for any `t` and `h` in `(0, 0.05]` (leaves: within the same cycle), `|pose(t + h) - pose(t)| <= MAX_SPEED * h`.

### Scene builders

**`createProceduralTextures(): ProceduralTextures`** (`src/scene/proceduralTextures.ts`)
- Bark 256x256: warm muted brown base `#6b5a48`, 22 vertical cubic-bezier ridges (dark `#4a3d31`, light edge `#857158`), seeded with `mulberry32(0xBA4C)`; `RepeatWrapping` on both axes.
- Leaf 128x128: transparent background, 6 to 8 broad-leaf silhouettes (two quadratic curves per leaf) radiating from the lower center, light neutral green `#c9d8b0` so instance colors tint it, subtle darker midrib and 3 side veins; alpha is the shape.
- Petal 64x64: 5 rounded white petals around a warm yellow center; alpha from the shape.
- Glow 64x64: radial gradient white alpha 1 to alpha 0.
- Every texture: `colorSpace = SRGBColorSpace`, `needsUpdate = true`. `dispose()` is idempotent and disposes all four once. If `getContext('2d')` returns null, the function throws.

**`createWind(): WindHandle`** (`src/scene/wind.ts`)
- Holds a `MotionClock`; `update(tSec)` advances it and writes `uniforms.uWindTime.value = clock.time`.
- Exports `injectWind(shader, opts: { strength: number; heightFrom: 'uvY' | 'positionY'; flutter: number })`, which adds `uniform float uWindTime;`, the GLSL `windAt` (same constants as `src/math/motion.ts`), and code after `#include <begin_vertex>`:
```glsl
#ifdef USE_INSTANCING
  vec3 instPos = instanceMatrix[3].xyz;                     // world, the mesh has an identity transform
  mat3 im = mat3(instanceMatrix);
  vec2 w = windAt(instPos.xz, uWindTime) * STRENGTH;
  float hf = HEIGHT_FACTOR;                                 // uv.y or position.y, 0 at the base
  vec3 offW = vec3(w.x, 0.0, w.y) * hf * hf;
  // Valid when im = R * diag(s, sy, s) with yaw-only R, or any R with uniform scale.
  transformed += transpose(im) * offW / dot(im[0], im[0]);
  transformed.y -= 0.5 * dot(offW, offW);                   // keeps blade length roughly constant
  transformed += normal * FLUTTER * sin(uWindTime * 3.1 + dot(instPos, vec3(1.7, 2.3, 1.1))) * hf;
#endif
```
- Each material sets `customProgramCacheKey` to a unique string per variant. `setMotionScale(s, immediate)` calls `setMotionTarget`.
- Instance-matrix invariants needed by the local-space conversion: grass and wildflowers use yaw-only rotation with `sx = sz`; leaf cards use uniform scale. The placement properties check both.

**`buildTreesFoliage(scene, tex, wind, q): TreesHandle`**
- Trunks: one merged `BufferGeometry` for all 9 trees (tapered tube per segment, 10 radial sides for trunk, 6 for branches and roots, UV v along length times 3 for bark repeat), `MeshStandardMaterial({ map: tex.bark, roughness: 0.92 })`, `castShadow = true`, `receiveShadow = true`. About 4,700 triangles.
- Canopy cards come from `placeCanopyCards(trees, placeShrubs(trees, placeRocks(trees)))`. `placeRocks` is pure and cheap (70 rocks), so the trees builder recomputes it instead of depending on the fauna builder; both builders see identical rocks.
- Canopy: `InstancedMesh(cardGeometry, canopyMat, 23600)` holding the 20,000 tree cards and the 3,600 shrub cards in stride-scheduled order, card = `PlaneGeometry(1, 1, 2, 1)` with its base at the card center (4 triangles); `MeshLambertMaterial({ map: tex.leaf, alphaTest: 0.45, side: DoubleSide })`, no `transparent`. `onBeforeCompile`: `injectWind(strength 0.45, heightFrom uvY, flutter 0.03)`, `transformed.xy *= uLeafScale`, and back faces use the unflipped normal (thin-leaf lighting, injected after `#include <normal_fragment_begin>`). `setColorAt` for the warm/cool tree colors and the darker shrub colors. `castShadow = true`, `receiveShadow = true`. Shrub cards share this material, the leaf texture, the wind injection, `uLeafScale` and the depth material below; they differ only in instance matrix and color, so shrubs add no draw call.
- Canopy shadows: `canopy.customDepthMaterial = new MeshDepthMaterial({ depthPacking: RGBADepthPacking, map: tex.leaf, alphaTest: 0.45, side: DoubleSide })` with the same `injectWind` call and `uLeafScale` uniform object, so the shadow matches the swaying cards.
- Treeline: `InstancedMesh(IcosahedronGeometry(1, 1) with seeded vertex jitter and the base moved to y = 0, MeshBasicMaterial({ toneMapped: false, fog: true }), 90)` (80 triangles each), instance colors from `placeTreeline`, `castShadow = false`.
- Bounding spheres: `computeBoundingSphere()` with the High count, then radius `+= 0.5` for wind. The Low prefix stays inside the High sphere.
- `setQuality(q)`: `canopy.count = COUNTS.canopy[q]`; `uLeafScale.value = q === 'high' ? 1.0 : 1.3`. No buffers are reallocated.
- `update(tSec)`: no CPU work (wind is a shared uniform); kept for a uniform builder interface.
- `dispose()` (idempotent): removes the 3 meshes, disposes the geometries, the 3 materials and the depth material. Textures are owned by `ProceduralTextures`.

**`buildInstancedGrass(scene, tex, wind, q): GrassHandle`**
- Blade: `PlaneGeometry(0.085, 1.05, 1, 3)` translated so the base is at y = 0; taper `x *= 1 - 0.85 v`; curve `z += 0.12 v^2`; vertex color AO from 0.35 at the base to 1.0 at the tip; normals set toward +Y blended with the face normal (0.6 / 0.4) for soft lighting. 6 triangles per blade.
- `InstancedMesh(blade, MeshLambertMaterial({ vertexColors: true, side: DoubleSide }), 25000)`, `castShadow = false`, `receiveShadow = true`; `injectWind(strength 1.0, heightFrom uvY, flutter 0)`; `transformed.x *= uBladeWidth`.
- Wildflowers: merged stem quad (vertex color dark green) plus a horizontal head quad at the stem top (vertex color white) using `tex.petal`, `MeshLambertMaterial({ map: tex.petal, vertexColors: true, alphaTest: 0.45, side: DoubleSide })`, 800 instances, `injectWind(strength 0.8, heightFrom positionY, flutter 0)` so flowers sway in phase with the grass.
- `setQuality(q)`: `grass.count = COUNTS.grass[q]`, `flowers.count = COUNTS.wildflowers[q]`, `uBladeWidth.value = q === 'high' ? 1.0 : 1.35`.
- `dispose()` (idempotent): removes both meshes, disposes geometries and materials.

**`buildAmbientFauna(scene, tex, q): FaunaHandle`**
- Pebbles: `InstancedMesh(IcosahedronGeometry(1, 0), MeshStandardMaterial({ roughness: 0.7, vertexColors: false }), 160)` with wet-stone instance colors (20 triangles each); `castShadow = false`.
- Rocks: `IcosahedronGeometry(1, 1)` with seeded jitter, vertex color moss where `normal.y > 0.4` (`MeshStandardMaterial({ vertexColors: true, roughness: 0.9 })`), 70 instances (80 triangles each); `castShadow = (q === 'high')`, `receiveShadow = true`.
- Butterflies: one `InstancedMesh` of 12 wing quads (2 per butterfly), `MeshLambertMaterial({ map: tex.petal, alphaTest: 0.45, side: DoubleSide })`, soft pastel tints; `frustumCulled = false`.
- Falling leaves: one `InstancedMesh` of 60 small cards using `tex.leaf` and `alphaTest: 0.45`; instance scale = base scale times `envelope`; `frustumCulled = false`.
- Motes: `Points` with 400 positions, `PointsMaterial({ map: tex.glow, color: 0xffe3a0, size: 0.08, sizeAttenuation: true, transparent: true, depthWrite: false, blending: AdditiveBlending, fog: true })`; `frustumCulled = false`.
- `update(tSec)`: advances its own `MotionClock`, writes the butterfly, leaf and mote poses (78 matrices and 1,200 floats), sets `needsUpdate`.
- `setQuality(q)`: `rocks.castShadow = q === 'high'`. `setMotionScale(s, immediate)`: `setMotionTarget` on its clock.
- `dispose()` (idempotent): removes all 5 objects and disposes their geometries and materials.

### Orchestrator changes (`src/main.ts`)

```ts
camera.position.set(...CORRIDOR_BOOT.position); camera.lookAt(...CORRIDOR_BOOT.target); // same numbers as 01
const textures = createProceduralTextures();
const wind = createWind();
const trees = buildTreesFoliage(scene, textures, wind, quality);
const grass = buildInstancedGrass(scene, textures, wind, quality);
const fauna = buildAmbientFauna(scene, textures, quality);

function applyQuality(next) { if (next === quality) return; quality = next;
  water.setQuality(next); sky.resize(next); trees.setQuality(next); grass.setQuality(next); fauna.setQuality(next); }

function stepFrame(timeMs) { /* existing dt, fps, downgrade */
  const tSec = timeMs / 1000;
  water.update(tSec); wind.update(tSec); trees.update(tSec); grass.update(tSec); fauna.update(tSec);
  renderer.render(scene, camera); frame++; }

/** Not on AppContract; spec 03 calls it for prefers-reduced-motion. */
function setMotionScale(s: number, immediate = false) { wind.setMotionScale(s, immediate); fauna.setMotionScale(s, immediate); }

const disposeAll = once(() => { fauna.dispose(); grass.dispose(); trees.dispose(); textures.dispose(); });
window.addEventListener('pagehide', (e) => { if (!e.persisted) disposeAll(); });
```
`setMotionScale` is kept referenced by an internal `motion` object so TypeScript strict mode does not flag it; the `AppContract` shape and `getMetrics` are unchanged. If `createProceduralTextures` throws, `main.ts` logs one `console.warn('flora disabled: ...')` and boots the spec 01 scene without the flora layers.

### Draw call and triangle budget

| Pass | High draw calls | Low draw calls |
|---|---|---|
| Shadow (trunks, canopy, rocks; rocks High only) | 3 | 2 |
| Main: sky, terrain, water, trunks, canopy, treeline, grass, flowers, pebbles, rocks, butterflies, leaves, motes | 13 | 13 |
| Transmission re-render of the 11 opaque meshes (all main except water and motes) | 11 | 0 |
| **Total (estimate)** | **27** | **15** |
| **Budget enforced by verify-webgl** | **<= 32** | **<= 20** |

| Item | Triangles High | Triangles Low |
|---|---|---|
| Spec 01 (terrain 64,800, water 2,880, sky 12) | 67,692 | 67,692 |
| Grass (6 per blade) | 150,000 | 48,000 |
| Canopy (4 per card; High 20,000 tree + 3,600 shrub, Low prefix 8,260) | 94,400 | 33,040 |
| Trunks, treeline (7,200), flowers (4 each), pebbles (3,200), rocks (5,600), fauna (144) | about 24,000 | about 22,000 |
| Shadow pass (canopy incl. shrub cards, trunks, rocks in High) | about 106,000 | about 39,000 |
| Transmission re-render (all opaque except water) | about 334,000 | 0 |
| **Total (estimate)** | **about 778,000** | **about 210,000** |
| **Budget enforced by verify-webgl** | **<= 800,000** | **<= 260,000** |

Shrubs add 14,400 triangles per High pass that draws the canopy (main, shadow, transmission), about 43,200 in total, and about 10,100 in Low (main and shadow). Draw calls are unchanged because shrub cards live in the canopy mesh. The High estimate leaves about 22,000 triangles (2.7 %) of headroom under the unchanged 800,000 budget (accepted decision A1). If the measured High count exceeds the budget, lower `SHRUB.cardsPerShrub` (120 cards saves about 8,600 triangles) instead of raising the budget (accepted decision A3). The transmission pass doubles every opaque mesh in High, which is the largest cost; the existing one-way auto downgrade to Low is the safety net. Bundle impact is code only (about 27 KB estimated) against the 553 KB current size.

### `scripts/verify-webgl.mjs` changes
- Add `DRAW_CALL_BUDGET = { high: 32, low: 20 }` and `TRIANGLE_BUDGET = { high: 800000, low: 260000 }`; fail when a shot exceeds them.
- Add a `refuge` viewpoint under the hero canopy: position `[6.8, 2.0, -26]`, target `[14.9, 7.0, -22]`, t = 5500.
- Log `drawCalls`, `triangles`, and the fractal estimate per shot.
- Non-blocking fractal report: Sobel edge map of the 240-px luma image, threshold at the 80th percentile of gradient magnitude, box counts at sizes 2, 4, 8, 16, 32 px, least-squares slope of `log N` against `log(1/size)`; prints `D=1.41 (target 1.3-1.5: in band)`. It never adds a failure.

## Algorithmic Pseudocode

### Stride-scheduled rejection placement (shared skeleton)

```ts
function placeWithRejection<T>(count: number, cap: number, rng: () => number,
                               draw: (rng) => T | null): T[] {
  const out: T[] = [];
  let attempts = 0;
  WHILE out.length < count DO
    INVARIANT: every element of out satisfies the acceptance predicate
    INVARIANT: out is a prefix of the output for any larger count with the same seed
    IF ++attempts > cap * count THEN throw new Error('placement: attempt cap');
    const c = draw(rng);                    // consumes a fixed number of rng() calls per attempt
    IF c !== null THEN out.push(c);
  END WHILE
  RETURN out;
}
```
Preconditions: `count >= 0`, `cap >= 1`. Postconditions: `out.length === count`; deterministic in the seed. Each attempt consumes a fixed number of `rng()` calls, so earlier outputs do not depend on `count`.

### Building instance matrices

```ts
function writeInstances(mesh: InstancedMesh, items: readonly Instance[]): void {
  const m = new Matrix4(), q = new Quaternion(), e = new Euler(0, 0, 0, 'YXZ'), p = new Vector3(), s = new Vector3(), c = new Color();
  FOR i IN 0 .. items.length - 1 DO
    const it = items[i];
    e.set(it.pitch, it.yaw, it.roll, 'YXZ'); q.setFromEuler(e);
    m.compose(p.set(it.x, it.y, it.z), q, s.set(it.sx, it.sy, it.sz));
    mesh.setMatrixAt(i, m); mesh.setColorAt(i, c.setRGB(...it.color)); // linear working space
  END FOR
  mesh.instanceMatrix.needsUpdate = true; mesh.instanceColor!.needsUpdate = true;
}
```
Loop invariant: instances `0..i-1` equal their placement records. Called once per mesh at build time.

## Example Usage

```ts
import { placeGrass, placeTrees, placeRocks, placeShrubs, placeCanopyCards, COUNTS } from './math/floraPlacement';
import { corridorDistance, CORRIDOR_POINTS } from './math/cameraCorridor';

const grass = placeGrass();                       // 25,000 blades, same every run
const low = grass.slice(0, COUNTS.grass.low);     // what Low draws (mesh.count = 8,000)
const trees = placeTrees();
const shrubs = placeShrubs(trees, placeRocks(trees)); // 24 bank shrubs
const cards = placeCanopyCards(trees, shrubs);    // 23,600 cards; Low draws the first 8,260
corridorDistance(CORRIDOR_POINTS[2]!.x, CORRIDOR_POINTS[2]!.z); // 0 (boot point)

// Headless: deterministic frame after a fixed stepFrame sequence
await page.evaluate(() => {
  const a = window.__app; a.stopLoop(); a.setQuality('low');
  a.stepFrame(1000); a.stepFrame(1050);
  return a.getMetrics();                           // drawCalls <= 20, triangles <= 260,000
});
```

## Correctness Properties

*A property is a characteristic or behavior that should hold true across all valid executions of a system-essentially, a formal statement about what the system should do. Properties serve as the bridge between human-readable specifications and machine-verifiable correctness guarantees.*

Seeds are drawn from `fc.integer({ min: 0, max: 2 ** 32 - 1 })`; every property runs at least 100 times. Example-only criteria (builder flags, texture sizes, orchestrator wiring, verifier budgets) are covered by unit tests and the headless verifier, as listed in the Testing Strategy.

### Property 1: Corridor shape and headroom

For any u in [-10, 10], `sampleCorridor(u)` equals `sampleCorridor(u + k)` for any integer k in [-3, 3] (within 1e-9), lies within |x|, |z| <= 100, is at least 2.5 above `terrainH` and at least 2.0 above `WATER_Y`. The control points number 20, form a closed loop whose segment xz lengths are in [5, 30], and point 2 equals the spec 01 boot position.

**Validates: Requirements 1.1, 1.2, 1.3, 1.4, 1.8**

### Property 2: Corridor distance is a non-negative 1-Lipschitz distance

For any finite points p and q in [-150, 150]^2, `corridorDistance(p) >= 0` and `|corridorDistance(p) - corridorDistance(q)| <= |p - q| + 1e-9`; for any control point c, `corridorDistance(c.x, c.z) <= 1e-9`.

**Validates: Requirements 1.6, 1.7**

### Property 3: Determinism, counts and Low prefixes

For any seed, each placement function (including `placeShrubs` and `placeCanopyCards` with shrubs) returns deeply equal output on two calls and returns exactly the High_Set count of its kind (24 shrubs, 23,600 Canopy_Cards). The generator run with the Low count returns exactly the first Low-count entries of the High_Set (8,260 Canopy_Cards, 8,000 grass blades, 300 wildflowers), and for any n in [0, 24] `placeShrubs(trees, rocks, seed, n)` returns exactly the first n shrubs.

**Validates: Requirements 2.1, 2.2, 2.3, 14.1, 14.2**

### Property 4: Canopy prefixes are proportional

For any seed and any prefix length n in [1, 23,600], every Tree_Cluster's and every Shrub_Cluster's card count in the first n cards differs from `quota_c * n / 23,600` by less than 1 + 1e-9, where the quotas from `canopyQuotas` sum to 23,600 and every Shrub_Cluster quota is 150.

**Validates: Requirements 2.4, 14.8**

### Property 5: Instance data is finite, in range and shader-compatible

For any seed, every field of every instance, tree specification and shrub specification is finite, every color channel is in [0, 1], every scale lies in its documented range (shrub radius in [0.6, 1.0], Tree_Card scale in [0.75, 1.25], Shrub_Card scale in [0.35, 0.55]), every Shrub_Card color channel lies in `[0.85 * lin(0x34503a), 1.05 * lin(0x5a7550)]`, grass and wildflower instances have `pitch = roll = 0` and `sx = sz`, and Canopy_Cards have `sx = sy = sz`.

**Validates: Requirements 2.5, 2.6, 2.7, 14.1, 14.9**

### Property 6: Land exclusion uses the shared rule

For any seed, every grass, wildflower, rock, tree and treeline instance satisfies `isVegetationAllowed(x, z, c)` with its kind's clearance; grass and wildflowers lie inside the radius-58 disk around (-10, -12); wildflowers are at least 2.0 and rocks at least `flareRadius + 0.8` from every trunk base; rocks have creek distance at most 5.5.

**Validates: Requirements 3.1, 3.3, 3.4, 3.5**

### Property 7: Grounded instances sit on the terrain

For any seed, every Grounded_Instance has `terrainH(x, z) - Max_Sink(kind) <= y <= terrainH(x, z)`.

**Validates: Requirements 3.2**

### Property 8: Tall objects keep the corridor clear

For any seed, every trunk sample point is at xz corridor distance at least 3.5 plus its radius; every Tree_Card, Tree_Cluster center and branch sample within 1.5 xz units of the Corridor_Polyline is at least 1.5 above `corridorNearest(x, z).y`; every treeline instance is at xz corridor distance at least 6.0 plus its footprint radius.

**Validates: Requirements 4.1, 4.2, 4.3, 4.4**

### Property 9: Sheltered corridor points are under canopy

For any seed, every sheltered control point has at least one canopy cluster center within 6 xz units whose y is above the control point's y. Only Tree_Clusters from `placeTrees` count; Shrub_Clusters are excluded.

**Validates: Requirements 4.5**

### Property 10: Pebbles are submerged in the channel

For any seed, every pebble has `distanceToCreek <= 1.8` and `y + sy <= WATER_Y - 0.045`.

**Validates: Requirements 5.1, 5.2**

### Property 11: Motion clock advances monotonically and eases smoothly

For any clock state with scale and target in [0, 1], any previous time and any next time (including NaN and ±Infinity), `advanceMotionClock` gives `0 <= time' - time <= 0.05 * max(scale, scale')`, `scale'` in [0, 1] and `|scale' - scale| <= 0.5 * dt`; a non-finite time leaves time, scale and target unchanged. For any s (including non-finite), `setMotionTarget` yields a target in [0, 1] equal to `clamp(s, 0, 1)` for finite s and unchanged otherwise, and with the immediate flag the scale equals the target.

**Validates: Requirements 9.1, 9.2, 9.3, 9.4**

### Property 12: Wind is bounded

For any finite x, z in [-150, 150] and t in [-1e5, 1e5], `windAt(x, z, t)` is finite with magnitude at most 0.23.

**Validates: Requirements 9.5**

### Property 13: Fauna stays in its bounds

For any seed, fauna index and finite motion time t in [0, 1e5], the generators return 6, 60 and 400 parameter sets; butterflies stay within 2.89 xz units and `ay` vertical units of their center and at least 0.2 above `terrainH`; falling leaves stay inside ±120 and at least 0.05 above `max(terrainH, WATER_Y)`, with envelope 0 at cycle phase 0 and below 1e-6 at phase 1 - 1e-9; motes stay within (0.8, 0.4, 0.8) of their base and at least 0.1 above `max(terrainH, WATER_Y)`.

**Validates: Requirements 10.1, 10.2, 10.3, 10.4, 10.6**

### Property 14: Fauna speed is bounded

For any seed, fauna index, t in [0, 1e5] and h in (0, 0.05], the displacement between the poses at t and t + h is at most `MAX_SPEED * h + 1e-9` (butterflies 1.1, motes 0.2, falling leaves 1.0 when both times fall in the same cycle).

**Validates: Requirements 10.5**

### Property 15: Shrubs sit on the banks, apart and grounded

For any seed, every shrub center satisfies `isVegetationAllowed(x, z, 1.0)`, has creek distance at most 7.0 and z in [-80, 50]; is at least `flareRadius + r + 0.5` from every trunk base and at least `r_i + r_j` from every other shrub center in xz; and has base `y` in `[terrainH(x, z) - 0.35, terrainH(x, z) - 0.05]`.

**Validates: Requirements 14.3, 14.4, 14.5**

### Property 16: Shrubs stay below the camera eye height near the corridor

For any seed, every shrub has `Envelope_Gap = corridorDistance(x, z) - (r + 0.9) >= 0.6`; every shrub with `Envelope_Gap < 2.0` has `top <= corridorNearest(x, z).y - 0.6`; and every Shrub_Card lies within r of its shrub center in xz and at most `0.7 r` above its Shrub_Cluster center, so it stays inside the Shrub_Envelope.

**Validates: Requirements 14.6, 14.7, 14.8**

## Error Handling

- **2D canvas context unavailable:** `createProceduralTextures` throws; `main.ts` warns once and boots without flora. `window.__app` keeps the same shape.
- **Placement attempt cap exceeded:** the generator throws a descriptive `Error`; properties check every seed in the tested range stays under the cap, so this indicates a code change that broke the composition.
- **Jittered tree violates a clearance:** the tree falls back to its anchor; anchors are verified by a unit test.
- **Shrub candidates exhausted:** `placeShrubs` throws `placement: shrub attempt cap` after 80 x 24 attempts; Property 15 and Property 16 run across random seeds, so a corridor or tree change that starves the banks fails the tests first.
- **Non-finite time or motion scale:** `advanceMotionClock` ignores a non-finite `tSec`; `setMotionTarget` ignores a non-finite `s` and clamps finite values to `[0, 1]`.
- **Quality switch:** only `mesh.count`, uniforms and `castShadow` change; no geometry, buffer or texture is reallocated, and `setQuality` with an unchanged quality is a no-op.
- **Double dispose:** every handle's `dispose` is wrapped in `once()`; `ProceduralTextures.dispose` is separate so shared textures are freed exactly once.

## Testing Strategy

- **PBT (`tests/pbt/`, Vitest + fast-check, at least 100 runs each):** corridor, placement, motion clock and wind, fauna motion. Seeds come from `fc.integer({ min: 0, max: 2 ** 32 - 1 })`. Each test is tagged `Feature: 02-procedural-flora-fauna, Property N: ...`.
- **Unit (`tests/unit/`, Node, no renderer):** builders are constructed with stub `Texture` objects and a real `createWind()`; tests check counts, `mesh.count` after `setQuality`, unchanged `instanceMatrix.array` identity after switching (no reallocation), cast and receive shadow flags, the canopy `customDepthMaterial` alpha test, shrub cards present in the canopy mesh with no extra scene child, and double `dispose()`.
- **Headless (`scripts/verify-webgl.mjs`):** textures, shader compilation (no GLSL warnings), draw call and triangle budgets, non-blank frames, fractal D report.

## Performance Considerations

- Placement runs once at boot: about 25,000 + 23,600 + 800 + 300 candidates plus at most 1,920 shrub attempts with one `terrainH` and at most 20 corridor segment tests each; expected under 60 ms on a laptop CPU.
- Per frame CPU: water ripple (spec 01), 78 fauna matrices and 400 mote positions.
- GPU: see the budget tables. Alpha-tested leaves avoid transparent sorting; the only transparent additions are the 400 motes.
- Memory: instance buffers are sized for High at boot (about 3.2 MB for grass, canopy including shrub cards, and flower matrices plus colors) so a switch never reallocates.

## Security Considerations

- No network requests, no `eval`, no external assets; `check-bundle-size.mjs` and the verify script's request listener still enforce this.
- No new entries on `window.__app`.

## Dependencies

- Existing: `three@0.187.0` (`InstancedMesh`, `CanvasTexture`, `MeshDepthMaterial`, `RGBADepthPacking`, `Points`), Vite single-file build, Vitest, fast-check, Playwright.
- New files: `src/math/{cameraCorridor,floraPlacement,motion,faunaMotion}.ts`, `src/scene/{proceduralTextures,wind,treesFoliage,instancedGrass,ambientFauna}.ts`, additions to `src/scene/types.ts`, changes to `src/main.ts` and `scripts/verify-webgl.mjs`, tests under `tests/pbt/` and `tests/unit/`.
