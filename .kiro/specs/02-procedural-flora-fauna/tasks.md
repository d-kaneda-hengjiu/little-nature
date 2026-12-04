# Implementation Plan: 02-procedural-flora-fauna

## Overview

Implement the flora and fauna layers in TypeScript 5 (strict) with three 0.187.0, building on the committed spec 01 code. Phase A adds the pure math modules (`src/math/cameraCorridor.ts`, `motion.ts`, `floraPlacement.ts`, `faunaMotion.ts`) with their property-based tests. Bank shrubs are placed in `floraPlacement.ts` and drawn as extra cards in the canopy mesh. Phases B to D add the Three.js builders (textures and wind, trees and shrubs, grass, ground details and fauna), each covered by Node unit tests with stub textures. Phase E wires everything into `src/main.ts` and extends `scripts/verify-webgl.mjs` with draw call and triangle budgets. Pure modules never import `three` or the DOM. All numbers (counts, clearances, sinks, budgets) come from `design.md`.

## Tasks

### Phase A: Pure math and property-based tests

- [x] 1. Implement the camera corridor
  - [x] 1.1 Create `src/math/cameraCorridor.ts`
    - Export `CORRIDOR_POINTS` (20 frozen points built from the `creekPt` table in the design, point 2 is the boot pose computed with the spec 01 formula `terrainH(cxOf(0), 0) + 3.2` at z = 14), `CORRIDOR_BOOT_INDEX`, `CORRIDOR_BOOT` (position and target `(cxOf(-20), 0.5, -20)`), `CORRIDOR_LIMIT`, `CORRIDOR_MIN_HEADROOM`, `CORRIDOR_MIN_WATER_HEADROOM`, `CORRIDOR_MAX_DEVIATION`, `CORRIDOR_LENGTH`
    - Export `corridorDistance(x, z)`, `corridorNearest(x, z)` (distance, interpolated y, arc-length fraction u) and `sampleCorridor(u)` (u modulo 1, linear along arc length)
    - Imports only `src/math/terrainHeight.ts`; no `three` or DOM
    - _Requirements: 1.1, 1.2, 1.3, 1.4, 1.5, 1.6, 1.7, 1.8_

  - [x] 1.2 Write property tests in `tests/pbt/cameraCorridor.pbt.test.ts`
    - **Property 1: Corridor shape and headroom** (u in [-10, 10], integer shifts k in [-3, 3], `numRuns: 200`)
    - **Property 2: Corridor distance is a non-negative 1-Lipschitz distance** (points in [-150, 150]^2)
    - **Validates: Requirements 1.1, 1.2, 1.3, 1.4, 1.6, 1.7, 1.8**

  - [x] 1.3 Write unit tests in `tests/unit/cameraCorridor.test.ts`
    - Boot point equals `(6.0535, 2.1496, 14)` within 1e-4 and matches the spec 01 `main.ts` formula exactly; `CORRIDOR_BOOT.target` equals `(cxOf(-20), 0.5, -20)`
    - At least one sheltered and one open point; `sampleCorridor(0)` equals point 0; `CORRIDOR_LENGTH` is about 321.7
    - _Requirements: 1.3, 1.5, 1.8_

- [x] 2. Implement the motion clock and wind field
  - [x] 2.1 Create `src/math/motion.ts`
    - Export `MAX_DT = 0.05`, `MOTION_SCALE_RATE = 0.5`, `MotionClock`, `createMotionClock`, `advanceMotionClock`, `setMotionTarget`, `WIND_DIR`, `WIND_MAX = 0.23`, `windAt(x, z, t)` exactly as specified in the design
    - Export the wind constants as named numbers so `src/scene/wind.ts` can build its GLSL from the same values
    - _Requirements: 9.1, 9.2, 9.3, 9.4, 9.5_

  - [x] 2.2 Write property tests in `tests/pbt/motion.pbt.test.ts`
    - **Property 11: Motion clock advances monotonically and eases smoothly** (time generators include NaN and ±Infinity)
    - **Property 12: Wind is bounded**
    - **Validates: Requirements 9.1, 9.2, 9.3, 9.4, 9.5**

- [x] 3. Implement flora placement in `src/math/floraPlacement.ts`
  - [x] 3.1 Add the placement core and `placeTrees`
    - Export `RGB`, `Instance`, `Segment`, `Cluster`, `TreeSpec`, `ShrubSpec`, `COUNTS` (including `shrubs: 24`, `treeCards: 20000`, `shrubCards: 3600`, canopy 23,600 / 8,260), `SEEDS` (including `shrubs`), `CLEARANCE` (including `shrub: 1.0`), `CORRIDOR_CLEARANCE`, `MAX_SINK` (including `shrub: 0.35`), `SHRUB`, `SHRUB_CORRIDOR`, `PEBBLE_MAX_D`, `PEBBLE_TOP_MAX`, `GRASS_CENTER`, `GRASS_RADIUS`, `TREELINE_FOG_TINT`, `srgbHexToLinear`
    - Add the internal `placeWithRejection(count, cap, rng, draw)` helper (fixed rng calls per attempt, throws `placement: <kind> attempt cap`) and export it for tests
    - Implement `placeTrees(seed)` from the 9-anchor table: tapered leaning trunk segments, root wedges, one branch per cluster, clusters on the crown with creek overhang, base `y0 = min(terrainH(x, z), min8 footprint at flareRadius) - 0.10` (center sample included), jitter validated against all clearances with fallback to the anchor
    - No `three` or DOM imports
    - _Requirements: 2.1, 2.2, 2.5, 3.1, 3.2, 4.1, 4.2, 4.4, 4.5_

  - [x] 3.2 Add `placeGrass`, `placeWildflowers`, `placePebbles` and `placeRocks`
    - Grass: area-uniform `sqrt(rand)` disk sampling (radius 58 at (-10, -12)), `isVegetationAllowed(x, z, 2.4)`, yaw-only, `sx = sz`, sink 0.04, cap 4x
    - Wildflowers: same disk, clearance 2.8, at least 2.0 from trunk bases, patch acceptance, pastel colors, sink 0.03, cap 60x
    - Pebbles: creek distance <= 1.8, top <= `WATER_Y - 0.045`, sink `0.3 * sy`, cap 20x
    - Rocks: clearance 0.4, creek distance <= 5.5, at least `flareRadius + 0.8` from trunk bases, sink `min(0.15, 0.35 * sy)`, cap 40x
    - Optional `count` argument on grass and wildflowers for prefix tests
    - _Requirements: 2.2, 2.3, 2.6, 2.7, 3.1, 3.2, 3.3, 3.4, 3.5, 5.1, 5.2_

  - [x] 3.3 Add `placeShrubs`
    - `placeShrubs(trees, rocks, seed = SEEDS.shrubs, count = 24)` through `placeWithRejection` with cap 80x and exactly 8 `rng()` calls per attempt: 70 % of candidates 1.0 to 2.2 units from a seeded shoreline rock, the rest on the bank band (creek distance 3.2 to 7.0, z in [-80, 50]); radius in [0.6, 1.0]
    - Accept only if `isVegetationAllowed(x, z, CLEARANCE.shrub)`, creek distance <= 7.0, z in [-80, 50], distance to every trunk base >= `flareRadius + r + 0.5`, distance to every accepted shrub >= `r + r_other`, and `shrubCorridorClear` (Envelope_Gap >= 0.6; if the gap is below 2.0, `top <= corridorNearest(x, z).y - 0.6`)
    - Base `y = min(terrainH(x, z), min8 footprint at 0.6 r) - 0.05`; cluster center `y + 0.2 r`; `top = y + 0.9 r + SHRUB.cardExtent`; ids `'s0'..'s23'`
    - _Requirements: 2.1, 2.5, 14.1, 14.2, 14.3, 14.4, 14.5, 14.6, 14.7_

  - [x] 3.4 Add `canopyQuotas`, `placeCanopyCards` and `placeTreeline`
    - `canopyQuotas(trees, shrubs)`: Tree_Cluster quotas proportional to r^2 with largest-remainder rounding summing to 20,000, then one Shrub_Cluster quota of 150 per shrub; total 23,600
    - `placeCanopyCards(trees, shrubs, seed, count = 23600)`: stride scheduling over the combined cluster list; Tree_Cards use Marsaglia shell points, `canopyClear` rejection with the 8-try fallback, scale [0.75, 1.25], warm-top and cool-underside colors; Shrub_Cards use the upper shell (`u.y < -0.2` flipped), vertical squash 0.7, shell factor [0.8, 1.0], scale [0.35, 0.55] and colors between `0x34503a` and `0x5a7550` with jitter [0.85, 1.05]; optional `count` keeps quotas based on the High total; `cardCluster` returns the combined cluster index
    - Treeline: 90 instances on the Chebyshev ring [104, 116], footprint [3, 5], height [8, 14], land and corridor clearance, grounding `y = min(terrainH(x, z), min8 footprint at sx) - 0.30` (center sample included), colors mixed 0.55 toward `0xb9c9a8`
    - _Requirements: 2.2, 2.3, 2.4, 2.6, 2.7, 3.1, 3.2, 4.2, 4.3, 7.4, 14.8, 14.9_

  - [x] 3.5 Write property tests in `tests/pbt/floraTrees.pbt.test.ts`
    - **Property 8: Tall objects keep the corridor clear** (8 samples per trunk segment and branch; every Tree_Card, Tree_Cluster and treeline instance)
    - **Property 9: Sheltered corridor points are under canopy** (Tree_Clusters only)
    - **Validates: Requirements 4.1, 4.2, 4.3, 4.4, 4.5**

  - [x] 3.6 Write property test in `tests/pbt/floraCanopy.pbt.test.ts`
    - **Property 4: Canopy prefixes are proportional** (seed and prefix length n in [1, 23,600]; tree and shrub clusters)
    - **Validates: Requirements 2.4, 14.8**

  - [x] 3.7 Write property tests in `tests/pbt/floraPlacement.pbt.test.ts`
    - **Property 3: Determinism, counts and Low prefixes** (`placeGrass(seed, 8000)` equals the first 8,000 of `placeGrass(seed)`, same for canopy 8,260 and wildflowers 300; `placeShrubs(trees, rocks, seed, n)` equals the first n of 24 for n in [0, 24])
    - **Property 5: Instance data is finite, in range and shader-compatible** (including shrub specifications, Shrub_Card scale and tint range)
    - **Validates: Requirements 2.1, 2.2, 2.3, 2.5, 2.6, 2.7, 14.1, 14.2, 14.9**

  - [x] 3.8 Write property tests in `tests/pbt/floraGround.pbt.test.ts`
    - **Property 6: Land exclusion uses the shared rule**
    - **Property 7: Grounded instances sit on the terrain**
    - **Validates: Requirements 3.1, 3.2, 3.3, 3.4, 3.5**

  - [x] 3.9 Write property test in `tests/pbt/pebbles.pbt.test.ts`
    - **Property 10: Pebbles are submerged in the channel**
    - **Validates: Requirements 5.1, 5.2**

  - [x] 3.10 Write property tests in `tests/pbt/floraShrubs.pbt.test.ts`
    - **Property 15: Shrubs sit on the banks, apart and grounded**
    - **Property 16: Shrubs stay below the camera eye height near the corridor** (every shrub envelope and every Shrub_Card from `placeCanopyCards`)
    - **Validates: Requirements 14.3, 14.4, 14.5, 14.6, 14.7, 14.8**

  - [x] 3.11 Write unit tests in `tests/unit/floraPlacement.test.ts`
    - Every unjittered tree anchor passes all land and corridor clearances (fallback safety)
    - `placeWithRejection` with an always-reject draw throws an error naming the kind
    - `srgbHexToLinear(0xb9c9a8)` is about (0.485, 0.584, 0.392); `srgbHexToLinear(0x34503a)` is about (0.034, 0.080, 0.042) and `srgbHexToLinear(0x5a7550)` about (0.102, 0.178, 0.080)
    - `canopyQuotas` sums to 23,600 with 24 shrub entries of 150
    - _Requirements: 2.8, 4.4, 7.4, 14.8, 14.9_

- [x] 4. Implement fauna motion in `src/math/faunaMotion.ts`
  - [x] 4.1 Create the module
    - Export the parameter types, `FAUNA_COUNTS`, `BUTTERFLY_MAX_SPEED = 1.1`, `LEAF_MAX_SPEED = 1.0`, `MOTE_MAX_SPEED = 0.2`, `makeButterflies`, `makeLeaves(trees)`, `makeMotes`, `butterflyPose`, `leafPose` (position, spin, envelope, cycle index), `motePosition`, using the amplitudes and frequencies in the design
    - Butterfly centers use `isVegetationAllowed(c, 3.0)` and `corridorDistance >= 4.4`; leaf `yEnd` uses the 16-sample path maximum plus 0.2
    - No `three` or DOM imports
    - _Requirements: 10.1, 10.2, 10.3, 10.4, 10.5, 10.6_

  - [x] 4.2 Write property test in `tests/pbt/faunaBounds.pbt.test.ts`
    - **Property 13: Fauna stays in its bounds**
    - **Validates: Requirements 10.1, 10.2, 10.3, 10.4, 10.6**

  - [x] 4.3 Write property test in `tests/pbt/faunaSpeed.pbt.test.ts`
    - **Property 14: Fauna speed is bounded**
    - **Validates: Requirements 10.5**

- [x] 5. Checkpoint - Phase A
  - Run `npm run typecheck` and `npm run test:pbt`. Ensure all tests pass, ask the user if questions arise.

### Phase B: Textures, wind and trees

- [x] 6. Add shared scene infrastructure
  - [x] 6.1 Extend `src/scene/types.ts`
    - Add `ProceduralTextures`, `WindHandle`, `TreesHandle`, `GrassHandle`, `FaunaHandle` as in the design; leave `AppContract` and `Metrics` unchanged
    - _Requirements: 6.3, 7.5, 8.4, 10.9, 12.4_

  - [x] 6.2 Create `src/scene/proceduralTextures.ts`
    - `createProceduralTextures()`: bark 256x256 (bezier ridges, `RepeatWrapping`), leaf 128x128 alpha card with veins, petal 64x64, glow 64x64; seeded with `mulberry32`; `SRGBColorSpace`; throws if the 2D context is null; idempotent `dispose()` freeing each texture once
    - _Requirements: 6.1, 6.2, 6.3, 6.4_

  - [x] 6.3 Create `src/scene/wind.ts`
    - `createWind()` returning `WindHandle` (own `MotionClock`, one shared `uWindTime` uniform object, `update`, `setMotionScale(s, immediate)`, `motionTime`)
    - `injectWind(shader, { strength, heightFrom, flutter })` inserting the GLSL `windAt` (constants generated from `src/math/motion.ts`) after `#include <begin_vertex>` using the instance-local conversion `transpose(im) * offW / dot(im[0], im[0])`
    - _Requirements: 9.6, 9.7_

  - [x] 6.4 Write unit tests in `tests/unit/wind.test.ts`
    - `update(t)` writes the Motion_Time into the shared uniform object; `setMotionScale(0, true)` freezes `motionTime`; the injected GLSL contains the same numeric constants as `src/math/motion.ts`
    - _Requirements: 9.6, 9.7_

- [x] 7. Implement `src/scene/treesFoliage.ts`
  - [x] 7.1 Build the merged trunk mesh
    - Convert `placeTrees()` segments into tapered tubes (10 radial sides for trunks, 6 for branches and roots) merged into one `BufferGeometry` with bark UVs; `MeshStandardMaterial({ map: tex.bark, roughness: 0.92 })`; cast and receive shadows
    - Export an internal `buildTrunkGeometry(trees)` for unit tests
    - _Requirements: 7.1, 7.3_

  - [x] 7.2 Add the canopy, treeline, quality switch and dispose
    - Canopy `InstancedMesh` (capacity 23,600) from `placeCanopyCards(trees, placeShrubs(trees, placeRocks(trees)))`, so the 3,600 Shrub_Cards share the canopy mesh, material, leaf texture, wind and depth material (no extra mesh or draw call); `MeshLambertMaterial({ map, alphaTest: 0.45, side: DoubleSide })` without `transparent`, `injectWind`, `uLeafScale`, unflipped back-face normals, instance colors, `customDepthMaterial` (`MeshDepthMaterial`, `RGBADepthPacking`, same map, alpha test, wind and `uLeafScale`)
    - Treeline `InstancedMesh` (90) of jittered `IcosahedronGeometry(1, 1)` with `MeshBasicMaterial({ toneMapped: false, fog: true })`
    - Bounding spheres computed at the High count plus 0.5; `setQuality` sets `canopy.count` and `uLeafScale` only; `update` is a no-op; idempotent `dispose()` that leaves textures alone
    - Export `buildTreesFoliage(scene, tex, wind, q): TreesHandle`
    - _Requirements: 7.1, 7.2, 7.3, 7.4, 7.5, 11.1, 11.4, 14.10_

  - [x] 7.3 Write unit tests in `tests/unit/treesFoliage.test.ts`
    - Node, plain `Scene`, stub `Texture`s, real `createWind()`: exactly three meshes added; canopy capacity 23,600 and treeline 90; the canopy instance colors at shrub card indices (from `cardCluster`) equal the `placeCanopyCards` shrub colors; canopy material `alphaTest` 0.45, `DoubleSide`, `transparent` false; `customDepthMaterial` alpha test 0.45; shadow flags; `setQuality('low')` gives count 8,260 and leaf scale 1.3 with the same geometry, `instanceMatrix` and `instanceColor` objects; two `dispose()` calls do not throw and remove the meshes
    - _Requirements: 7.1, 7.2, 7.3, 7.4, 7.5, 11.1, 11.4, 14.10_

- [x] 8. Checkpoint - Phase B
  - Run `npm run typecheck` and `npm test`. Ensure all tests pass, ask the user if questions arise.

### Phase C: Grass and wildflowers

- [x] 9. Implement `src/scene/instancedGrass.ts`
  - [x] 9.1 Build the grass blades
    - Curved tapered `PlaneGeometry(0.085, 1.05, 1, 3)` with the base at y = 0, AO vertex colors 0.35 to 1.0, softened normals; `InstancedMesh` (capacity 25,000) from `placeGrass`; `MeshLambertMaterial({ vertexColors: true, side: DoubleSide })`; `injectWind(strength 1.0)`; `uBladeWidth`; `castShadow = false`, `receiveShadow = true`
    - Export an internal `buildBladeGeometry()` for unit tests
    - _Requirements: 8.1, 8.2_

  - [x] 9.2 Add wildflowers, quality switch and dispose
    - Stem plus head geometry, `MeshLambertMaterial({ map: tex.petal, vertexColors: true, alphaTest: 0.45, side: DoubleSide })`, capacity 800 from `placeWildflowers`, `injectWind(strength 0.8, heightFrom positionY)` sharing `wind.uniforms.uWindTime`
    - `setQuality` sets grass count 25,000 / 8,000, flower count 800 / 300 and `uBladeWidth` 1.0 / 1.35; `update` is a no-op; idempotent `dispose()`
    - Export `buildInstancedGrass(scene, tex, wind, q): GrassHandle`
    - _Requirements: 8.3, 8.4, 11.2, 11.4_

  - [x] 9.3 Write unit tests in `tests/unit/instancedGrass.test.ts`
    - Blade geometry has 8 vertices, base at y = 0 and AO colors from 0.35 to 1.0; grass capacity 25,000 and flowers 800; shadow flags; the grass and flower materials reference the same `uWindTime` object after `onBeforeCompile` is invoked with a stub shader; `setQuality('low')` gives 8,000 and 300 with unchanged buffers; double `dispose()` is safe
    - _Requirements: 8.1, 8.2, 8.3, 8.4, 11.2, 11.4_

- [x] 10. Checkpoint - Phase C
  - Run `npm run typecheck` and `npm test`. Ensure all tests pass, ask the user if questions arise.

### Phase D: Ground details and fauna

- [x] 11. Implement `src/scene/ambientFauna.ts`
  - [x] 11.1 Build pebbles and rocks
    - Pebbles `InstancedMesh(IcosahedronGeometry(1, 0), 160)` from `placePebbles` with wet-stone colors, no shadow casting
    - Rocks `InstancedMesh` of seeded-jitter `IcosahedronGeometry(1, 1)` with moss vertex colors where `normal.y > 0.4`, 70 instances from `placeRocks(placeTrees())`, `castShadow = (q === 'high')`, `receiveShadow = true`
    - _Requirements: 10.7, 11.3_

  - [x] 11.2 Add butterflies, falling leaves, motes, update and handle methods
    - Butterflies: 12 wing instances; leaves: 60 instances scaled by `envelope`; motes: `Points` with 400 positions and an additive glow `PointsMaterial`; `frustumCulled = false` on all three
    - Own `MotionClock`; `update(tSec)` advances it and writes poses from `butterflyPose`, `leafPose`, `motePosition`; `setMotionScale(s, immediate)`; `setQuality` toggles rock shadow casting; idempotent `dispose()`
    - Export `buildAmbientFauna(scene, tex, q): FaunaHandle`
    - _Requirements: 9.7, 10.7, 10.8, 10.9, 11.3, 11.4_

  - [x] 11.3 Write unit tests in `tests/unit/ambientFauna.test.ts`
    - Counts 160, 70, 12, 60 and 400; after `update(1)` then `update(1.05)` a butterfly wing matrix position equals `butterflyPose` at the handle's motion time; `setMotionScale(0, true)` keeps matrices unchanged across updates; `setQuality('low')` disables rock shadows without changing buffers; double `dispose()` is safe
    - _Requirements: 9.7, 10.7, 10.8, 10.9, 11.3, 11.4_

- [x] 12. Checkpoint - Phase D
  - Run `npm run typecheck` and `npm test`. Ensure all tests pass, ask the user if questions arise.

### Phase E: Integration and verification

- [x] 13. Wire and verify
  - [x] 13.1 Wire the new layers into `src/main.ts`
    - Use `CORRIDOR_BOOT` for the camera pose; create textures, wind, trees, grass and fauna after the water and before the warm-up frame; wrap texture creation in try/catch that logs one `console.warn` and skips the flora layers
    - `stepFrame` calls `wind.update`, `trees.update`, `grass.update` and `fauna.update` with `timeMs / 1000` before rendering; `applyQuality` also calls the three new `setQuality`; internal `setMotionScale(s, immediate)` forwards to wind and fauna (not on `AppContract`)
    - `pagehide` with `persisted === false` runs a `once()` disposer: fauna, grass, trees, then textures
    - Keep `AppContract` and `getMetrics` unchanged
    - _Requirements: 12.1, 12.2, 12.3, 12.4, 12.5, 12.6_

  - [x] 13.2 Add budgets and the refuge viewpoint to `scripts/verify-webgl.mjs`
    - `DRAW_CALL_BUDGET = { high: 32, low: 20 }`, `TRIANGLE_BUDGET = { high: 800000, low: 260000 }`, failure per shot when exceeded
    - Add the `refuge` viewpoint (position `[6.8, 2.0, -26]`, target `[14.9, 7.0, -22]`, t = 5500) and log draw calls and triangles for every shot
    - _Requirements: 13.1, 13.2, 13.3_

  - [x] 13.3 Add the non-blocking fractal dimension report to `scripts/verify-webgl.mjs`
    - In the page, compute a Sobel edge map of the 240-px luma image (80th percentile threshold), box counts at 2, 4, 8, 16 and 32 px, and the least-squares slope; print `D=<value> (target 1.3-1.5: in band | out of band)` per shot without adding a failure
    - _Requirements: 13.4_

- [x] 14. Final checkpoint - Ensure all tests pass
  - Run `npm run typecheck`, `npm test`, `npm run build`, `npm run check:size` and `npm run verify:webgl`. Ensure all tests pass, ask the user if questions arise.

## Notes

- No sub-task is marked optional: the property-based tests are part of the requested scope, matching spec 01.
- Each property test file tags its tests `Feature: 02-procedural-flora-fauna, Property N: <title>` and uses at least 100 runs.
- Test files are split so that tasks writing different files can run in parallel; tasks that write the same source file (`floraPlacement.ts`, `treesFoliage.ts`, `instancedGrass.ts`, `ambientFauna.ts`, `verify-webgl.mjs`) are in separate waves.
- Task 3 order follows data dependencies: trees (3.1), rocks and groundcover (3.2), shrubs (3.3, which need trees and rocks), then canopy cards and treeline (3.4, which need trees and shrubs).
- Shrubs never count toward Property 9. If the High triangle count exceeds 800,000 in `verify-webgl`, lower `SHRUB.cardsPerShrub` (for example to 120) rather than raising the budget (design accepted decision A3).
- Tree anchors are composition, not requirements. If Property 9 (sheltered points under canopy) fails, tune the anchors or crown overhang in `placeTrees` while keeping Properties 6 to 8 passing; do not weaken the property.
- `proceduralTextures.ts` needs a DOM canvas, so it is checked by `verify-webgl` (shader compile, no GL warnings, non-blank frames) rather than Node tests.
- Draw call and triangle estimates are in the design budget tables; the verify script enforces the budgets.

## Task Dependency Graph

```json
{
  "waves": [
    { "id": 0, "tasks": ["1.1", "2.1"] },
    { "id": 1, "tasks": ["1.2", "1.3", "2.2", "3.1"] },
    { "id": 2, "tasks": ["3.2", "4.1"] },
    { "id": 3, "tasks": ["3.3", "3.9", "4.2", "4.3"] },
    { "id": 4, "tasks": ["3.4"] },
    { "id": 5, "tasks": ["3.5", "3.6", "3.7", "3.8", "3.10", "3.11"] },
    { "id": 6, "tasks": ["5"] },
    { "id": 7, "tasks": ["6.1"] },
    { "id": 8, "tasks": ["6.2", "6.3"] },
    { "id": 9, "tasks": ["6.4", "7.1"] },
    { "id": 10, "tasks": ["7.2"] },
    { "id": 11, "tasks": ["7.3"] },
    { "id": 12, "tasks": ["8"] },
    { "id": 13, "tasks": ["9.1"] },
    { "id": 14, "tasks": ["9.2"] },
    { "id": 15, "tasks": ["9.3"] },
    { "id": 16, "tasks": ["10"] },
    { "id": 17, "tasks": ["11.1"] },
    { "id": 18, "tasks": ["11.2"] },
    { "id": 19, "tasks": ["11.3"] },
    { "id": 20, "tasks": ["12"] },
    { "id": 21, "tasks": ["13.1", "13.2"] },
    { "id": 22, "tasks": ["13.3"] },
    { "id": 23, "tasks": ["14"] }
  ]
}
```
