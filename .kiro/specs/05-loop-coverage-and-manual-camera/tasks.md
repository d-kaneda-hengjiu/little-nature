# Implementation Plan: 05-loop-coverage-and-manual-camera

## Overview

Implement loop-wide vegetation coverage and the passive-first manual camera in TypeScript 5
(strict), building on committed specs 01–04. The work is split into small tasks, each sized for one
sub-agent: (A) budget measurement and the transmission fill-cost lever; (B) pure
corridor/camera/placement/fauna updates with property tests; (C) scene builders consuming the new
placements; (D) the pure manual-camera math plus the rig mode machine and input; (E) orchestrator
wiring and headless verification. Every number comes from `design.md` (band `BAND_INNER` 10 /
`BAND_OUTER` 22, grass 25,000 / 8,000, wildflowers 800 / 300, 18 trees with 20,000 tree cards,
sheltered points {3,4,5,6,11,12,13,15,16,17}, cruise 0.50/0.65 blend 12, treeline gap 20, manual
walk 1.2 u/s accel 2.4, pitch [-40°, +30°], band limit 16 tol 0.5, trunk clearance 0.8, idle 20 s,
return ramp 3 s). Existing spec 02/03 modules and tests are migrated in place with no dead code.
No task is optional.

## Tasks

- [x] 1. Budget measurement and transmission fill-cost lever
  - [x] 1.1 Add a `--budget` mode to `scripts/verify-webgl.mjs`
    - Render an escalating synthetic triangle load at High and Low, time frames with
      `requestAnimationFrame`, and report the triangle count that sustains 60 fps with at least 40 %
      headroom on the dev machine (Apple M5), plus a proposed shipped budget divided by a stated
      conservative factor (3) for weaker devices; print the current High/Low triangle and draw-call
      counts; do not change the enforced budgets in this task
    - Record in the run log the transmission-pass finding (no clean per-object opt-out in r187;
      `transmissionResolutionScale` is fill-only) that `design.md` documents
    - _Requirements: 2.3, 2.4, 2.5, 2.6_
  - [x] 1.2 Set `transmissionResolutionScale` in `src/scene/creekWater.ts`
    - Accept the renderer in `buildCreekWater` and set `renderer.transmissionResolutionScale = 0.67`
      while High and `1.0` while Low (Low has no transmission pass); keep the material and dispose
      logic otherwise unchanged; leave `renderer.info.triangles` unaffected
    - _Requirements: 2.6_

- [x] 2. Corridor and camera math updates
  - [x] 2.1 Update `src/math/cameraCorridor.ts`
    - Flip `sheltered` to true on points 11, 12, 13, 15, 16, 17 (coordinates unchanged); add
      `shelteredRuns()` returning the maximal consecutive sheltered runs as index intervals
    - _Requirements: 1.3, 4.4, 5.3_
  - [x] 2.2 Generalize cruise in `src/math/cameraMath.ts`
    - Replace `REFUGE_FIRST_INDEX`/`REFUGE_LAST_INDEX`/`REFUGE_ARC` with `REFUGE_RUNS` (arc
      intervals from `shelteredRuns()`) and rewrite `cruiseSpeed` to blend `CRUISE_PROSPECT` and
      `CRUISE_REFUGE` over every run with the max-weight rule; keep `WINDOW_VIEW_INDEX = 5`
    - _Requirements: 5.1, 5.2, 5.3_
  - [x] 2.3 Migrate the camera tests
    - Update `tests/pbt/cameraMath.pbt.test.ts` Property 5 and `tests/unit/cameraMath.test.ts`,
      `tests/unit/cameraCorridor.test.ts`, `tests/pbt/cameraCorridor.pbt.test.ts` for `REFUGE_RUNS`
      and the new sheltered set
    - **Property 5: Cruise speed is bounded and refuge-aware across the whole loop**
    - **Validates: Requirements 5.1, 5.2, 5.3**

- [x] 3. Placement and fauna updates
  - [x] 3.1 Add the vegetation band to `src/math/floraPlacement.ts`
    - Add `BAND_INNER`, `BAND_OUTER`, `BAND_Z_MIN/MAX`, `BAND_X_HALF` and `bandDensity`; rewrite
      `placeGrass` and `placeWildflowers` to draw band candidates and accept with the Band_Density
      (times the meadow patch for wildflowers); remove `GRASS_CENTER`/`GRASS_RADIUS`; keep counts
      25,000 / 8,000 and 800 / 300 and the Low prefix property
    - _Requirements: 3.1, 3.2, 3.3, 3.4, 3.5, 3.6, 3.7, 3.8_
  - [x] 3.2 Add the 18-tree anchor set to `src/math/floraPlacement.ts`
    - Extend `TREE_ANCHORS` to 18 (add b1–b4, c1–c4, m1), set `COUNTS.trees = 18`, raise
      `COUNTS.rocks` to 90; keep `buildTree`, the clearance checks, the shelter fallback,
      `canopyQuotas` (r²-proportional) and the 20,000 / 3,600 card split unchanged
    - _Requirements: 4.1, 4.2, 4.3, 4.6_
  - [x] 3.3 Add the treeline push-and-haze rule to `src/math/floraPlacement.ts`
    - In `placeTreeline`, push a candidate within `TREELINE_MIN_GAP` of the corridor to the outer
      ring and reject if still inside; set the fog-mix fraction to `0.55 + 0.30 (1 - smoothstep(20,
      70, gap))`
    - _Requirements: 6.1, 6.2, 6.3_
  - [x] 3.4 Distribute fauna along the band in `src/math/faunaMotion.ts`
    - Replace the disk centers for `makeButterflies` and `makeMotes` with band candidates
      (`bandDensity` acceptance, land and corridor rules); set counts (butterflies 9, motes 500);
      keep the speed and height bounds; leaves already follow the tree clusters
    - _Requirements: 4.7, 9.5_
  - [x] 3.5 Write the band property tests in `tests/pbt/floraBand.pbt.test.ts`
    - Migrate the disk assertions from `tests/pbt/floraGround.pbt.test.ts` and
      `tests/pbt/floraPlacement.pbt.test.ts` to the band
    - **Property 1: Band density is bounded, smooth and zero beyond the width**
    - **Property 2: Grass and wildflowers fill the band deterministically**
    - **Validates: Requirements 3.1, 3.2, 3.3, 3.4, 3.5, 3.6, 3.7, 3.8**
  - [x] 3.6 Update the tree and treeline property tests in `tests/pbt/floraTrees.pbt.test.ts`
    - Update for 18 trees and the new sheltered set; add the treeline property; keep
      `tests/unit/floraPlacement.test.ts` anchor coverage current
    - **Property 3: Every sheltered corridor point has canopy overhead**
    - **Property 4: New and existing trees keep all clearances**
    - **Property 6: The treeline stays clear of the corridor and hazes with distance**
    - **Validates: Requirements 4.1, 4.2, 4.3, 4.5, 4.6, 6.1, 6.2, 6.3**
  - [x] 3.7 Update the fauna property tests in `tests/pbt/faunaBounds.pbt.test.ts`
    - Update butterfly and mote generators and bounds for the band distribution and new counts
    - **Property 10: Fauna stays within its bounds along the band**
    - **Validates: Requirements 4.7, 9.5**

- [x] 4. Checkpoint - Ensure the pure math and placement tests pass
  - Run `npm run typecheck` and `npm run test:pbt`. Ensure all tests pass, ask the user if questions
    arise.

- [x] 5. Manual camera math
  - [x] 5.1 Implement `src/math/manualCamera.ts`
    - Constants and types from the design; `buildTrunkObstacles`, `createManualState`,
      `advanceManual` (look clamp, bounded walk accel, soft band boundary, trunk push-out, eye-height
      band), `resolveBand`, `resolveTrunks`, `nearestArc`, `createReturnState`, `advanceReturn`
      (smootherstep rejoin within the spec 03 view-rate cap, roll 0, no start or end jump); pure, no
      `three`/DOM
    - _Requirements: 7.1, 7.2, 7.3, 7.4, 7.5, 7.6, 7.7, 8.5, 8.6, 8.7, 10.3_
  - [x] 5.2 Write the manual property tests in `tests/pbt/manualCamera.pbt.test.ts`
    - **Property 7: Manual kinematics respect every motion bound**
    - **Property 8: The soft boundary and trunk push-out keep the viewer in the walkable band**
    - **Property 9: The idle rejoin is smooth, deterministic and jump-free**
    - **Validates: Requirements 7.1, 7.2, 7.3, 7.4, 7.5, 7.6, 7.7, 8.5, 8.6, 8.7, 10.3**

- [x] 6. Rig mode machine and input
  - [x] 6.1 Extend the experience types in `src/scene/types.ts`
    - Add `CameraMode`, the `mode` field on `ExperienceState`, and `mode-changed` to
      `ExperienceEventType`
    - _Requirements: 9.1, 9.2_
  - [x] 6.2 Add the mode machine and manual input to `src/camera/ambientRig.ts`
    - Build trunk obstacles from `placeTrees()`; implement the `auto`/`manual`/`returning` machine
      (manual input cancels an active micro-break, paused glide still allows manual look/walk,
      reduced motion holds and returns to the Window_View, parallax only in `auto`); add keydown/up
      for WASD and arrows, pointer drag and a touch walk gesture, ignoring HUD keys (Space, M, 1–3,
      B, Q) and keys while focus is in a form control; report `mode` in `getState` and emit
      `mode-changed`; keep writing nothing while not driven
    - _Requirements: 8.1, 8.2, 8.3, 8.4, 8.5, 8.6, 8.7, 8.8, 9.1, 9.3, 9.4, 9.5, 10.4_
  - [x] 6.3 Write the rig and input unit tests
    - Extend `tests/unit/ambientRig.test.ts` and add `tests/unit/manualCamera.test.ts` (DOM input):
      auto→manual on input, micro-break cancel, idle→returning→auto, reduced-motion window hold,
      paused behavior, `mode-changed` and `getState().mode`, key/drag/touch handling, HUD-key and
      form-control exclusions, trunk-disc disjointness for the shipped trees
    - _Requirements: 8.1, 8.2, 8.3, 8.4, 8.5, 8.6, 8.7, 8.8, 9.1, 9.3, 9.4, 10.4_

- [x] 7. Orchestrator wiring and headless verification
  - [x] 7.1 Wire the changes in `src/main.ts`
    - Pass the renderer to `buildCreekWater`; keep the rig construction and the module-scope
      `experience` handle; rename the `TODO(spec 05)` comment to `TODO(spec 06)`; keep `AppContract`,
      `getMetrics`, the auto-downgrade and the soundscape pose interface unchanged
    - _Requirements: 9.2, 10.2_
  - [x] 7.2 Add coverage and manual-walk checks to `scripts/verify-webgl.mjs`
    - Capture at corridor points {2, 5, 8, 10, 12, 14, 16, 18}, assert the green-detail ratio in the
      lower 55 % is at least 0.12 with no hard grass edge, and assert the budgets at each; add a
      scripted manual-walk run (synthetic WASD and drag events) verifying forward motion, drag look
      with zero roll, trunk collision push-out, the band boundary, and the idle return to `auto`
      within the view-rate cap with no position jump
    - _Requirements: 2.1, 2.2, 3.5, 10.4, 10.5, 10.6_

- [x] 8. Final checkpoint - Ensure all tests and checks pass
  - Run `npm run typecheck`, `npm test`, `npm run build`, `npm run check:size`, `npm run
    verify:webgl`, and `npm run verify:audio`. Confirm `dist/index.html` stays <= 1,048,576 bytes
    with zero external asset references. Ensure all pass, ask the user if questions arise.
  - _Requirements: 1.1, 1.2, 2.1, 2.2, 10.1_

## Notes

- No sub-task is optional: the property-based and unit tests are part of the requested scope,
  matching specs 01–04.
- Each property test file tags its tests with the feature name, property number and title and uses
  at least 100 runs; seeds are 32-bit integers and `dt`/pointer generators include non-finite edge
  cases.
- Tasks that write the same file are placed in separate waves: `floraPlacement.ts` (3.1 → 3.2 → 3.3)
  and `verify-webgl.mjs` (1.1 early, 7.2 late) never share a wave.
- Migration is in place: the spec 02/03 modules and their tests are updated for the band, the 18
  trees, the generalized refuge runs and the new counts; no dead code or dead tests remain.
- Budgets stay 800,000 / 260,000 until Task 1.1's measurement is reviewed; no budget is raised
  without a measurement.

## Task Dependency Graph

```json
{
  "waves": [
    { "id": 0, "tasks": ["1.1", "1.2", "2.1", "6.1"] },
    { "id": 1, "tasks": ["2.2", "3.1"] },
    { "id": 2, "tasks": ["3.2"] },
    { "id": 3, "tasks": ["3.3", "3.4", "2.3"] },
    { "id": 4, "tasks": ["3.5", "3.6", "3.7"] },
    { "id": 5, "tasks": ["4"] },
    { "id": 6, "tasks": ["5.1"] },
    { "id": 7, "tasks": ["5.2", "6.2"] },
    { "id": 8, "tasks": ["6.3"] },
    { "id": 9, "tasks": ["7.1"] },
    { "id": 10, "tasks": ["7.2"] },
    { "id": 11, "tasks": ["8"] }
  ]
}
```
