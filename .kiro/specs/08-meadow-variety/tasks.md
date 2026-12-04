# Implementation Plan: 08-meadow-variety

## Overview

Build spec 08 in TypeScript 5 (strict) with three 0.187.0 and GLSL through `onBeforeCompile`. Phase A records the baseline: it adds the meadow section and the Baseline_Table to the WebGL_Verifier and fills the table from a run on the unmodified code. Phase B adds the pure `src/math/meadowField.ts`, rewires `placeGrass` and `placeWildflowers` to it, and adds the property and unit tests. Phase C adds the Flower_Atlas, the bounds pad, and the grass and flower shader patches in the existing two meshes. Phase D turns the meadow section into gates (draw calls, triangles, Boot_Luma, Green_Share, mesh census, wind motion, p95) and the Fractal_D report. Phase E is follow-up tuning from the visual review: it lowers the drooping archetype droop limit so no blade lies flat. Each task builds on the previous ones and ends integrated; no task is optional. All numbers come from `design.md`.

## Tasks

### Phase A: Baseline

- [x] 1. Add the meadow section and the Baseline_Table to `scripts/verify-webgl.mjs`
  - Add the Meadow_Shots `meadow-path` (corridor point 2, eye 0.9 above `terrainH`, 12° down along the corridor tangent), `meadow-tussock` (corridor point 14, eye 0.9, 30° down at the ground 2 to 4 units ahead) and `meadow-drift` (corridor point 16, eye 1.2, 8° down across the band), computed in the page from `window.__lnMath`; render them at High and Low with the loop stopped and save `tmp/shots/meadow-<name>-<quality>.jpg`
  - Report per Standard_Shot and Meadow_Shot: draw calls, triangles, mean luma, Green_Share (mean G / (R + G + B)) and Fractal_D; fail on GL errors, GLSL warnings and near-uniform frames as the other sections do
  - Add `MEADOW_BASELINE` (per shot and quality: draw calls, triangles, luma, Green_Share, Fractal_D) and `BASELINE_P95_MS` (the spec 06 default High p95 from `tmp/budget.log`, 6.50 ms)
  - Run `npm run verify:webgl` on the unmodified code and write the measured values into `MEADOW_BASELINE`; keep the spec 02 Standard_Shot values in the table (High boot luma 124.0, Low boot luma 134.0; Fractal_D High 1.58 / 1.50 / 1.57 / 1.55 and Low 1.60 / 1.49 / 1.55 / 1.54 for boot / overview / upstream / refuge) and the `before` column of `tmp/meadow-report.log`
  - The section only reports in this task; the gates are added in task 8
  - _Requirements: 12.1, 12.2, 13.1, 13.2, 14.1, 16.1, 16.2_

### Phase B: Pure meadow math, placement and property tests

- [x] 2. Meadow field
  - [x] 2.1 Create `src/math/meadowField.ts`
    - Export `CLUMP`, `DENSITY_PATCH`, `ARCHETYPES`, `TIP_TINT`, `TIP_STRENGTH`, `MEADOW_TINT`, `SPECIES_ORDER`, `SPECIES`, `DRIFT`, `ATLAS` and the types `BladeArchetype`, `BladeShape`, `FlowerSpecies`, `SpeciesSpec`, `ClumpCell`, `AtlasRect` with the values of the design tables (M2, M3, M7, M9, M10, M13, M14, species table)
    - Implement `hash2`, `valueNoise2` (smoothstep-interpolated lattice noise, non-finite coordinates replaced by 0), `fbm2`, `clumpCell`, `clumpTransform`, `densityPatch`, `strawBlend`, `meadowGrassColor`, `bladeArchetype`, `bladeShape`, `bladeTaper`, `bladeYaw`, `bladeCenterline` (exact arc with the 1e-4 straight switch), `driftSpecies`, `speciesByShare`, `flowerSpeciesFor`, `atlasCellRect` and `atlasCellOf`
    - Import nothing from `three`, the DOM or `src/math/floraPlacement.ts` (which will import this module, so a back-import would form a cycle); keep a private sRGB-hex-to-linear helper and a local `RGB` type that is structurally identical to the one in `floraPlacement.ts`
    - _Requirements: 1.1, 1.2, 1.3, 1.4, 1.5, 2.1, 2.2, 2.3, 2.4, 3.1, 3.3, 5.1, 5.2, 5.3, 5.4, 5.5, 5.8, 5.9, 5.10, 5.11, 7.1, 7.2, 7.3, 7.5, 8.7, 9.1, 9.3, 10.1, 10.2_
  - [x] 2.2 Write `tests/pbt/meadowField.pbt.test.ts`
    - **Property 1: Meadow noise fields are bounded, deterministic and Lipschitz** — **Validates: Requirements 1.2, 1.3, 1.4, 1.5, 3.1, 3.3**
    - **Property 2: The clump transform stays in its cell and contracts toward the hashed center** — **Validates: Requirements 2.1, 2.2, 2.3, 2.4**
    - **Property 4: Blade shapes follow their archetype and tussock** — **Validates: Requirements 2.6, 5.1, 5.2, 5.3, 5.4, 5.5, 5.8, 7.5**
    - **Property 5: The blade centerline preserves length and stays above ground** — **Validates: Requirements 5.9, 5.10, 5.11**
    - **Property 6: Meadow colour is bounded and keeps today's luminance** — **Validates: Requirements 7.1, 7.2, 7.3**
    - **Property 10: Atlas cells tile the texture without overlap** — **Validates: Requirements 8.7**
  - [x] 2.3 Write `tests/unit/meadowField.test.ts`
    - Source scan: no `three` import and no DOM globals
    - Constants equal the design tables; species shares sum to 1; every palette entry has luminance >= 0.45 and saturation <= 0.75 in linear RGB
    - The today-equivalent blade (lean 0, bend 0.2255) has its arc tip within 0.01 units of today's baked tip `(0, 1.05, 0.12)` after scaling by 1.05
    - _Requirements: 1.1, 9.1, 9.3_

- [x] 3. Placement
  - [x] 3.1 Rewire `placeGrass` in `src/math/floraPlacement.ts`
    - Export `GrassBlade`; draw 11 numbers per attempt in the order of M16 before any rejection; apply `clumpTransform` and run the band, land and `bandDensity * densityPatch` tests on the transformed point
    - Set yaw with `bladeYaw`, the shape with `bladeShape` (radial distance only for contracted blades), `sy` from the archetype range with the spec 02 path shortening, `sx = sz = 0.8 + 0.5 uw`, and the colour with `meadowGrassColor` over the Today_Grass_Color
    - Raise `CAP.grass` to 12 and update the doc comments (draw count, acceptance, cap margin)
    - Keep `tests/pbt/floraBand.pbt.test.ts` (spec 05 Property 2 near-path density >= 2.6 and the shipped band-distribution test) passing unchanged
    - _Requirements: 2.5, 2.6, 3.2, 4.1, 4.2, 4.3, 4.4, 4.5, 4.6, 4.7, 4.8, 4.9, 5.1, 5.6, 7.4, 7.5, 15.1_
  - [x] 3.2 Rewire `placeWildflowers` in `src/math/floraPlacement.ts`
    - Export `Wildflower`; draw 10 numbers per attempt in the order of M16 before any rejection; keep the land, trunk, `wildflowerPatch` and band tests as today
    - Set the species with `flowerSpeciesFor`, `sy`, head scale and tilt from the species ranges, `cell` from the species, and the colour from the palette variant times the brightness in [0.92, 1.0]; remove `WILDFLOWER_PALETTE`
    - Tune the drift offsets within ±0.05 of the design values only if the shipped species shares leave ±6 points of the table or a share falls below 8 %, and record the final values in the design table
    - _Requirements: 9.2, 9.4, 9.5, 9.6, 9.7, 9.8, 10.2, 10.3, 10.4, 15.1_
  - [x] 3.3 Write `tests/pbt/grassVariety.pbt.test.ts`
    - Memoize one grass set per seed; use the spec 05 heavy timeout
    - **Property 3: Clumped grass keeps the placement invariants** — **Validates: Requirements 2.5, 3.2, 4.1, 4.2, 4.3, 4.4, 4.5, 5.6**
    - **Property 7: Tussocks make the grass measurably clumped** — **Validates: Requirements 2.7**
  - [x] 3.4 Write `tests/pbt/flowerSpecies.pbt.test.ts`
    - **Property 8: Flower species follow the species table and keep the placement invariants** — **Validates: Requirements 9.2, 9.4, 9.5, 9.6, 9.7, 10.2, 10.3**
    - **Property 9: Drifts are coherent** — **Validates: Requirements 10.1, 10.4**
  - [x] 3.5 Update `tests/pbt/floraPlacement.pbt.test.ts`
    - In spec 02 Property 5, keep the grass ranges and replace the wildflower `sy` in [0.35, 0.6], `sx` in [0.8, 1.2] and channels in [0.5, 1] checks with the per-species ranges and the palette rule; keep the tag and add a note pointing to spec 08 Requirement 9
    - _Requirements: 9.2, 9.3_
  - [x] 3.6 Extend `tests/unit/floraPlacement.test.ts` with shipped-seed statistics
    - Mean widthK in [0.97, 1.03]; archetype shares within 3 points of 0.45 / 0.30 / 0.25; mean Relative_Luminance within 3 % of Today_Grass_Color over the same blades and no clamped channel; blade density binned by `densityPatch` quintile increases; index of dispersion at least 1.5
    - Every species share at least 8 % and within 6 points of the table; same-species share of flower pairs under 2.0 units at least 55 %
    - `CAP.grass` is 12, and a rejecting draw throws `placement: grass attempt cap` after 12 x count attempts
    - _Requirements: 2.7, 3.2, 4.8, 4.9, 5.1, 5.7, 7.4, 9.8, 10.4_

- [x] 4. Checkpoint - pure math and placement
  - Ensure all tests pass, including the unchanged spec 05 Property 2 and band-distribution tests in `tests/pbt/floraBand.pbt.test.ts`; ask the user if questions arise.

### Phase C: Atlas, shaders and the existing meshes

- [x] 5. Textures and bounds
  - [x] 5.1 Add the Flower_Atlas to `src/scene/proceduralTextures.ts` and `src/scene/types.ts`
    - Add `flowerAtlas: Texture` to `ProceduralTextures`; implement `drawFlowerAtlas(ctx, rng)` on a 256 x 128 canvas with `mulberry32(ATLAS_SEED)`: daisy, buttercup, yarrow, clover and dandelion in cells 0 to 4 within a 28 px radius of each cell center, cell 5 filled opaque white, cells 6 and 7 transparent, using the `ATLAS` constants
    - Keep the `petal` texture for the butterflies; set `SRGBColorSpace`; make `dispose()` free all five textures once
    - _Requirements: 8.1, 8.2, 8.3, 8.4, 8.5, 8.6_
  - [x] 5.2 Write `tests/unit/proceduralTextures.test.ts`
    - Stub `document.createElement('canvas')` with a recording 2D context (translate, arc, ellipse, fillRect, stroke calls with the current transform)
    - Assert five textures, atlas canvas 256 x 128, `petal` 64 x 64, `SRGBColorSpace` on the atlas, every cell 0 to 4 drawing call inside its cell minus a 4 px margin, a full-cell fill in cell 5, no drawing in cells 6 and 7, identical call logs on two builds, and dispose freeing five textures once
    - _Requirements: 8.1, 8.2, 8.3, 8.4, 8.5, 8.6_
  - [x] 5.3 Add the bounds pad to `computePaddedBounds` in `src/scene/treesFoliage.ts`
    - Add an optional `pad = BOUNDS_PAD` argument; existing callers keep 0.5
    - Add a case to `tests/unit/treesFoliage.test.ts` that an explicit pad of 1.5 grows the radius by 1.5
    - _Requirements: 6.1_

- [x] 6. Grass and flowers in `src/scene/instancedGrass.ts`
  - [x] 6.1 Add the blade shape, width and tip tint to the grass
    - Export `BLADE_SHAPE_GLSL` generated from the meadow constants with `glslFloat` (`BLADE_W`, `BLADE_H`, taper constants, `bladeSpine` with the 1e-4 switch, `TIP_TINT`, `TIP_STRENGTH`)
    - In `buildGrass`, add the `aBlade` `InstancedBufferAttribute` (itemSize 4, capacity 25,000) from the placed shapes; call `computePaddedBounds(mesh, capacity, 1.5)`
    - Extend `patchGrassShader`: wind first (unchanged), then the declarations, the normal chunk after `beginnormal_vertex`, the shape and width chunk directly after `begin_vertex` (so it runs before the wind), the tip tint after `color_vertex`, and `UNFLIP_BACK_NORMAL`; warn once and skip a part whose anchor is missing
    - Set the cache key `grass:shape1:${windCacheKey(GRASS_WIND)}`; keep `buildBladeGeometry`, `uBladeWidth`, the flags and the quality switch unchanged
    - _Requirements: 5.9, 6.1, 6.2, 6.3, 6.4, 6.5, 6.6, 6.7, 7.6, 7.7, 12.4, 13.5, 15.4_
  - [x] 6.2 Add the species atlas, tilt and UV mapping to the flowers
    - Add `aHead` (0 for the 4 stem vertices, 1 for the 4 head vertices) to `buildFlowerGeometry`; add the `aFlower` `InstancedBufferAttribute` (itemSize 2: cell, tilt; capacity 800) from the placed flowers
    - Add `patchFlowerShader`: wind first (unchanged), the head normal rotation after `beginnormal_vertex`, the head tilt with the `length(instanceMatrix[0].xyz) / length(instanceMatrix[1].xyz)` vertical correction directly after `begin_vertex`, the atlas cell UV and the stem UV (0.375, 0.25) after `uv_vertex`, and `UNFLIP_BACK_NORMAL`
    - Use `tex.flowerAtlas` as the map with alpha test 0.45 and `DoubleSide`; change the builder parameter to `Pick<ProceduralTextures, 'flowerAtlas'>`; set the cache key `flowers:atlas1:${windCacheKey(FLOWER_WIND)}`; remove the `STEM_UV` petal constant
    - Keep `src/main.ts` passing `textures` unchanged and confirm `npm run typecheck` passes
    - _Requirements: 11.1, 11.2, 11.3, 11.4, 11.5, 12.4, 13.5, 15.2, 15.3, 15.4_
  - [x] 6.3 Update `tests/unit/instancedGrass.test.ts`
    - Grass: `aBlade` itemSize 4 and count 25,000 equal to the placed shapes; 6 triangles; the patched vertex shader contains `bladeSpine`, the shape chunk before the wind chunk, the normal chunk after `beginnormal_vertex` and the tip tint after `color_vertex`; `uWindTime` and `uWindAmp` are the wind handle's objects; stable cache key; the stub shader without anchors compiles to an unchanged part with one warning
    - Flowers: `aHead` values, `aFlower` itemSize 2 and count 800 equal to the placed cells and tilts; 4 triangles; map is `flowerAtlas`, alpha test 0.45, double-sided; the tilt chunk before the wind chunk and the atlas UV after `uv_vertex`
    - Builder: `setQuality` keeps every attribute object and changes only counts and `uBladeWidth`; `update` changes no buffer version; dispose removes both meshes and frees geometries (with their attributes) and materials once, leaving textures alone; keep the existing `buildBladeGeometry` cases
    - _Requirements: 6.1, 6.2, 6.3, 6.4, 6.5, 6.6, 6.7, 7.6, 11.1, 11.2, 11.3, 11.4, 11.5, 12.4, 13.5, 15.2, 15.3, 15.4_

- [x] 7. Checkpoint - meadow integrated
  - Ensure all tests pass and `npm run typecheck` and `npm run build` succeed; ask the user if questions arise.

### Phase D: Verification

- [x] 8. Turn the meadow section of `scripts/verify-webgl.mjs` into gates
  - Fail when a Standard_Shot or Meadow_Shot has draw calls different from `MEADOW_BASELINE`, triangles more than 0.5 % above it, or triangles above 800,000 (High) or 260,000 (Low)
  - Fail when the `boot` Boot_Luma differs from the baseline by more than 4.0 or its Green_Share by more than 0.02, at High or Low
  - Mesh census: exactly one mesh named `grass` with instance capacity 25,000 and one named `wildflowers` with 800
  - Wind motion: render `meadow-tussock` at High twice 500 ms apart and fail when fewer than 2 % of the lower-55 % pixels change luma by at least 2
  - Print Fractal_D, baseline and delta per shot, a `D regression` note above +0.02 (never a failure), and append the before and after table to `tmp/meadow-report.log`
  - In `--budget` mode, fail when the default High p95 exceeds the p95 of the spec 07 reference build (commit `630b88f`, cached under `tmp/budget-ref/`) measured in the same run by more than max(0.5 ms, 8 %), comparing medians of 5 interleaved per-round p95 values; print both values and the delta and append them to `tmp/budget.log`; without a reference build warn and fall back to `BASELINE_P95_MS` (otherwise informational only); keep the spec 06 environment section unchanged
  - _Requirements: 12.1, 12.2, 12.3, 13.1, 13.2, 13.4, 14.1, 14.2, 14.3, 16.1, 16.2, 16.3, 16.4_

- [x] 9. Final checkpoint
  - Run `npm run typecheck`, `npm run test`, `npm run build`, `npm run check:size`, `npm run verify:webgl`, `npm run verify:audio` and `npm run verify:budget`; ensure all pass and `dist/index.html` stays below 800 KB
  - Read `tmp/meadow-report.log`; if any shot shows a `D regression` note, tune `CLUMP.kMax`, `CLUMP.looseShare` or `DENSITY_PATCH.min` within the design ranges and rerun, then record the final before and after Fractal_D values in the Notes below; ask the user if questions arise.
  - _Requirements: 12.5, 13.3, 13.4, 14.1, 14.2, 16.5_

### Phase E: Follow-up tuning

- [x] 10. Reduce the drooping archetype droop limit (visual review of `tmp/shots/compare-meadow-drift-after.jpg`)
  - In `src/math/meadowField.ts` `ARCHETYPES.drooping`, change `bend` to `range(0.7, 1.1)` and `lean` to `range(0, 0.25)`; leave share, widthK, sy and the other archetypes unchanged (design M7)
  - `tests/unit/meadowField.test.ts`: pin `ARCHETYPES.drooping` to bend [0.7, 1.1] and lean [0, 0.25]; add an assertion that every archetype has `lean[1] + bend[1] <= 1.40`
  - `tests/pbt/meadowField.pbt.test.ts`: narrow the Property 5 `leanArb` / `bendArb` maxima to 0.25 and 1.1 (keep the constant 0 cases and the `2 lean + bend <= 2.2` filter); in Property 4 add the check that every shape `bladeShape` returns has Tip_Angle `lean + bend <= 1.40`; keep the tip-height check `y(1) >= 0.35`
  - `tests/pbt/grassVariety.pbt.test.ts`: add a `tipAngle` failure reason (`lean + bend <= 1.40 + EPS`) next to the `lean+bend` check so every placed blade is covered; the archetype range checks read `ARCHETYPES` and need no other change
  - Confirm the grass bounds pad stays 1.5 (design M17, sideways tip reach about 0.93 units)
  - Re-check that the spec 05 coverage and green-detail gates, the `boot` Boot_Luma within ±4.0 and Green_Share within ±0.02, the index of dispersion >= 1.5 and the near-path density >= 2.6 still pass
  - Run `npm run typecheck`, `npm run test`, `npm run build`, `npm run check:size`, `npm run verify:webgl` and `npm run verify:budget`; ensure all pass and `dist/index.html` stays below 800 KB
  - Regenerate `tmp/shots/compare-meadow-drift-after.jpg` with `node tmp/compare-shots.mjs`; ask the user if questions arise
  - _Requirements: 2.7, 4.6, 5.4, 5.10, 5.12, 12.5, 13.1, 13.2, 13.4_

## Notes

- No task is optional: the property and unit tests are part of the requested scope, matching specs 01 to 07.
- Each property test is tagged `Feature: 08-meadow-variety, Property N: <title>` and runs at least 100 times.
- Tasks that write the same file run in separate waves: `verify-webgl.mjs` (1, 8), `meadowField.ts` (2.1), `floraPlacement.ts` (3.1, 3.2 in consecutive waves), `proceduralTextures.ts` and `types.ts` (5.1), `treesFoliage.ts` and its test (5.3), `instancedGrass.ts` (6.1, 6.2 in consecutive waves), `instancedGrass.test.ts` (6.3), and each new test file once.
- Task 1 runs on the unmodified scene: in its wave only unwired files (`meadowField.ts`) and a default-preserving change (`computePaddedBounds` keeps pad 0.5) land, so the Baseline_Table measures today's meadow.
- Fractal_D before (spec 07 checkpoint): High boot 1.58, overview 1.50, upstream 1.57, refuge 1.55; Low boot 1.60, overview 1.49, upstream 1.55, refuge 1.54. The after values are filled in at task 9.
- Fractal_D at task 9 (before → after, delta): High boot 1.58 → 1.57 (−0.01), overview 1.50 → 1.51 (+0.01), upstream 1.57 → 1.56 (−0.01), refuge 1.55 → 1.55 (0.00), meadow-path 1.59 → 1.56 (−0.03), meadow-tussock 1.61 → 1.52 (−0.09), meadow-drift 1.61 → 1.62 (+0.01); Low boot 1.60 → 1.59 (−0.01), overview 1.49 → 1.49 (0.00), upstream 1.55 → 1.54 (−0.01), refuge 1.54 → 1.54 (0.00), meadow-path 1.65 → 1.65 (0.00), meadow-tussock 1.53 → 1.57 (+0.04, `D regression` note), meadow-drift 1.60 → 1.60 (0.00).
- The Low meadow-tussock note remains (report only, design M20). `CLUMP.kMax` was swept across its whole design range [0.28, 0.60]: 0.50 → +0.03, 0.40 → +0.03, 0.28 → +0.04, so contraction strength does not drive it. `CLUMP.looseShare` (30 %, Requirement 2 glossary) and `DENSITY_PATCH.min` (0.6, Requirement 3.1) are fixed values with no range, so they were not changed. The likely cause is the blade-shape variety (broad and drooping blades add edges to the sparse 8,000-blade ground view); at High the same shot drops by 0.09. `CLUMP.kMax` stays 0.60.

## Task Dependency Graph

```json
{
  "waves": [
    { "id": 0, "tasks": ["1", "2.1", "5.3"] },
    { "id": 1, "tasks": ["2.2", "2.3", "3.1", "5.1"] },
    { "id": 2, "tasks": ["3.2", "5.2"] },
    { "id": 3, "tasks": ["3.3", "3.4", "3.5", "3.6"] },
    { "id": 4, "tasks": ["4"] },
    { "id": 5, "tasks": ["6.1"] },
    { "id": 6, "tasks": ["6.2"] },
    { "id": 7, "tasks": ["6.3"] },
    { "id": 8, "tasks": ["7"] },
    { "id": 9, "tasks": ["8"] },
    { "id": 10, "tasks": ["9"] },
    { "id": 11, "tasks": ["10"] }
  ]
}
```
