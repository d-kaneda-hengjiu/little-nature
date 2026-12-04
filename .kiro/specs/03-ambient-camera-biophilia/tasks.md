# Implementation Plan: 03-ambient-camera-biophilia

## Overview

Implement the passive camera and experience controller in TypeScript 5 (strict) with three 0.187.0, building on the committed spec 01 and spec 02 code. Phase A adds the pure math modules (`src/math/cameraMath.ts`, `microBreak.ts`, `rigMath.ts`) with their property-based tests, verifying the spline stays inside the proven corridor and every comfort bound holds. Phase B adds the `three`/DOM rig (`src/camera/ambientRig.ts`) with jsdom unit tests. Phase C wires the rig into `src/main.ts`, exposes the Experience_API through a module-scope handle, and extends `scripts/verify-webgl.mjs` with glide and reduced-motion checks. Pure modules never import `three` or the DOM. All numbers (cruise 0.65/0.50, look-ahead 10, gaze drop 0.6, rate caps 12/30/20 deg, parallax ±8/±4 deg, window view, micro-break phases) come from `design.md`.

## Tasks

### Phase A: Pure math and property-based tests

- [x] 1. Implement the camera spline and guards
  - [x] 1.1 Create `src/math/cameraMath.ts`
    - Build the 40 Spline_Knots (each corridor control point followed by the corridor segment midpoint) and a closed centripetal Catmull-Rom spline (alpha 0.5) evaluated in 3D
    - Export `buildCameraSpline`, `sampleSplineByArc` (arc wraps modulo length, non-finite -> arc 0, binary search in the arc table), `splineTangent`, `cruiseSpeed` (0.65 Prospect, 0.50 Refuge, smootherstep over 12 units at the index 3 and 6 boundaries), `SPLINE_LENGTH`, `WINDOW_VIEW_ARC` (arc of control point 5), `WINDOW_VIEW` (position, yaw 70 deg, pitch 1.5 deg) and the guard/speed constants
    - Build the arc-length table at `SAMPLES_PER_SPAN = 32` per span; import only `src/math/cameraCorridor.ts` and `src/math/terrainHeight.ts`
    - _Requirements: 1.1, 1.2, 1.3, 1.4, 1.5, 1.6, 1.7, 3.2, 7.6_
  - [x] 1.2 Write property tests in `tests/pbt/cameraMath.pbt.test.ts`
    - **Property 1: Spline passes through its knots and is closed and smooth** — **Validates: Requirements 1.1, 1.2, 1.3**
    - **Property 2: Arc-length table is well formed and the sampler is accurate** (arc generators include NaN and ±Infinity) — **Validates: Requirements 1.4, 1.5, 1.6**
    - **Property 3: Spline stays inside the proven corridor** — **Validates: Requirements 2.1**
    - **Property 4: Spline height stays in the comfort band** — **Validates: Requirements 2.2, 2.3, 2.4, 7.6**
    - **Property 5: Cruise speed is bounded and segment-aware** — **Validates: Requirements 3.2**
  - [x] 1.3 Write unit tests in `tests/unit/cameraMath.test.ts`
    - `cameraMath.ts` has no `three` or DOM import (Requirement 1.7); `SPLINE_LENGTH` is about 323.6
    - `WINDOW_VIEW.position` equals control point 5 `(6.7576, 1.9496, -28)` within 1e-4; `cruiseSpeed` returns 0.65 deep in a Prospect_Segment and 0.50 deep in the Refuge_Segment
    - _Requirements: 1.7, 3.2, 7.6_

- [x] 2. Implement the micro-break timeline
  - [x] 2.1 Create `src/math/microBreak.ts`
    - Export `createMicroBreakState`, `startMicroBreak` (no-op if active), `cancelMicroBreak` (no-op if idle, records the cancel ease from the current exposure), `advanceMicroBreak`, `phaseOf`, and the phase/exposure constants (`MB_TOTAL_S = 90`, phase ends 12/72/84, `MB_SWELL_PEAK = 0.82`, `MB_EXPOSURE_MAX = 0.85`, `MB_EXPOSURE_RATE_MAX = 0.05`, `MB_CANCEL_S = 3.0`)
    - The swell exposure follows smootherstep 0.72->0.82 over [72, 76], holds over [76, 80] and returns over [80, 84]; elapsed advances only by `dt` and is capped at 90; a non-finite `dt` is treated as 0; no clock or random source
    - _Requirements: 8.1, 8.3, 8.4, 8.5, 8.7, 8.9, 8.11_
  - [x] 2.2 Write property tests in `tests/pbt/microBreak.pbt.test.ts`
    - **Property 13: Micro-break phases follow the fixed timeline** — **Validates: Requirements 8.1, 8.3, 8.11**
    - **Property 14: Micro-break exposure stays in band and eases** (dt sequences, including a mid-timeline cancel) — **Validates: Requirements 8.4, 8.5, 8.7, 8.9**

- [x] 3. Implement the rig state advance
  - [x] 3.1 Create `src/math/rigMath.ts`
    - Export `createRigState` (boot pose from `CORRIDOR_BOOT`, pending 0->1 gain ramp over 3.0 s; window view when constructed reduced), `advanceRig`, `setPaused`, `parallaxTargetFromPointer`, and the rig constants (ramps 3.0/1.2/3.0 s, `SPEED_ACCEL_MAX = 1.1`, `LOOK_AHEAD = 10`, `GAZE_DROP = 0.6`, `LOOK_SMOOTH_TAU = 1.0`, yaw/pitch rate 12 deg/s, view rate 20 deg/s, angular accel 30 deg/s^2, path pitch [-10, +6], view pitch [-14, +10], parallax ±8/±4 deg, `PARALLAX_OMEGA = 2.5`, parallax rate 8 deg/s, `POINTER_IDLE_S = 3.0`, `REDUCED_MOTION_SCALE = 0.35`, fade 1.5/1.5 s, `FADE_DARK_EXPOSURE = 0.10`)
    - `advanceRig` runs the ordered steps in the design (reduced-motion edge and Fade_Cut, micro-break, gain ramp, speed with acceleration clamp and forward arc advance, look-target smoothing, rate-limited path yaw/pitch with pitch clamp, critically damped parallax with box and rate clamp, combined view rate clamp and view pitch clamp, position with the height guard); a non-finite or zero `dt` produces no change; roll is never produced
    - Imports only `src/math/cameraMath.ts`, `src/math/microBreak.ts`, `src/math/cameraCorridor.ts`, `src/math/terrainHeight.ts`
    - _Requirements: 3.1, 3.3, 3.4, 3.5, 4.1, 4.2, 4.3, 4.4, 4.5, 4.6, 5.1, 5.2, 5.3, 5.4, 5.7, 6.1, 6.2, 6.5, 6.6, 7.2, 7.3, 7.5, 8.2, 8.6, 10.3, 10.4, 10.5_
  - [x] 3.2 Write property tests in `tests/pbt/rigMath.pbt.test.ts`
    - **Property 6: Glide speed and arc advance within bounds** — **Validates: Requirements 3.3, 3.4, 3.5**
    - **Property 7: View changes are slow, pitch-bounded and roll-free** — **Validates: Requirements 4.2, 4.3, 4.4, 4.5, 4.6**
    - **Property 8: Pointer parallax stays in its box and damps without overshoot** (pointer generators include null and non-finite) — **Validates: Requirements 5.1, 5.2, 5.3, 5.7**
    - **Property 9: Parallax returns to zero after the pointer is idle** — **Validates: Requirements 5.4**
    - **Property 10: Gain ramps are continuous and reach their target** — **Validates: Requirements 3.1, 6.1, 6.2, 6.6, 8.2, 8.6**
    - **Property 11: While paused the view keeps living** — **Validates: Requirements 6.5**
    - **Property 12: Reduced motion holds the window view** — **Validates: Requirements 7.2, 7.3, 7.5, 7.7**
    - **Property 15: The rig is deterministic and has no time jump** — **Validates: Requirements 10.3, 10.4, 10.5**
  - [x] 3.3 Write unit tests in `tests/unit/rigMath.test.ts`
    - `createRigState` returns the `CORRIDOR_BOOT` position and a pending 0->1 ramp over 3.0 s; constructed reduced it returns the `WINDOW_VIEW` pose (Requirements 3.1, 7.1)
    - `setPaused` with the current paused value leaves the state unchanged (Requirement 6.3); `rigMath.ts` has no `three` or DOM import
    - _Requirements: 3.1, 6.3, 7.1_

- [x] 4. Checkpoint - Ensure all pure-math tests pass
  - Run `npm run typecheck` and `npm run test:pbt`. Ensure all tests pass, ask the user if questions arise.

### Phase B: Ambient rig (three + DOM)

- [x] 5. Implement the ambient rig
  - [x] 5.1 Add the experience types to `src/scene/types.ts`
    - Add `ExperienceEventType`, `ExperienceEvent`, `ExperienceState`, `ExperienceApi`, `AmbientRigDeps` and `AmbientRig` (extends `ExperienceApi` and `Disposable`, adds `setDriven` and `update`); keep `AppContract` unchanged
    - _Requirements: 9.1, 9.4, 10.1_
  - [x] 5.2 Create `src/camera/ambientRig.ts`
    - `createAmbientRig(camera, renderer, deps)` builds the spline once, creates the rig state, reads and listens to `matchMedia('(prefers-reduced-motion: reduce)')`, and adds `pointermove` (ignoring `pointerType === 'touch'`), `pointerleave` and `blur` listeners that update the stored pointer NDC, `pointerMoved` flag and parallax target
    - `setDriven` records Driven_Mode; `update(dt, tSec)` returns immediately when not driven, otherwise builds the `RigInput`, calls `advanceRig`, writes `camera.position`, composes the quaternion from `Euler(pitch, yaw, 0, 'YXZ')`, sets `renderer.toneMappingExposure`, and dispatches queued events synchronously in order (catching and warning once per throwing listener)
    - Implement the Experience_API (`setGlidePaused`, `isGlidePaused`, `startMicroBreak`, `cancelMicroBreak`, `getState`, `subscribe`) over the pure helpers, emit the six event types, and call `deps.setMotionScale(0.35)` / `setMotionScale(1.0)` on reduced-motion edges; `dispose` is idempotent (`once`) and removes every listener and subscriber
    - _Requirements: 5.5, 5.6, 7.1, 7.4, 7.8, 8.8, 8.10, 9.1, 9.2, 9.3, 9.4, 10.1, 10.2, 10.7_
  - [x] 5.3 Write unit tests in `tests/unit/ambientRig.test.ts`
    - Using a fake camera/renderer and a jsdom window with a stubbed `matchMedia`: the Experience_API exposes the six methods; `subscribe` returns an unsubscribe that stops delivery and events arrive in emission order; a throwing listener is isolated and logged once; `getState` returns the documented fields
    - Touch pointer events are ignored and `pointerleave`/`blur` zero the parallax target (Requirements 5.5, 5.6); boot under stubbed reduced motion renders the window view (Requirement 7.1); reduced-motion edges call `deps.setMotionScale` with 0.35 and 1.0 (Requirement 7.4); `cancelMicroBreak` while idle and `startMicroBreak` while active are no-ops and emit no event (Requirements 8.8, 8.10); `setDriven(false)` leaves the camera and exposure unchanged (Requirement 10.2); `dispose` twice removes listeners once (Requirement 10.7)
    - _Requirements: 5.5, 5.6, 7.1, 7.4, 8.8, 8.10, 9.1, 9.2, 9.3, 9.4, 10.2, 10.7_

### Phase C: Orchestrator integration and headless verification

- [x] 6. Wire the rig into `src/main.ts`
  - Create the rig with `createAmbientRig(camera, renderer, { setMotionScale })` after the camera and before the warm-up frame; store `rig.api` in a module-scope `experience` handle for specs 04 and 05 (not on `__app`)
  - Call `rig.update(dt, tSec)` in `stepFrame` before `renderer.render`; `startLoop` calls `rig.setDriven(true)`, `stopLoop` calls `rig.setDriven(false)`; the warm-up `stepFrame(0)` uses the boot pose with `dt` 0
  - Add `rig.dispose()` to the `pagehide` (`!persisted`) disposer; keep `AppContract`, `getMetrics` and the auto-downgrade unchanged
  - _Requirements: 9.5, 10.1, 10.2, 10.3, 10.6, 10.7, 10.8_

- [x] 7. Add glide and reduced-motion checks to `scripts/verify-webgl.mjs`
  - After the existing captures (which keep `stopLoop()` and manual poses): `startLoop()`, call `stepFrame` 120 times at 50 ms steps recording the camera position and quaternion, `stopLoop()`; fail when total displacement is below 1.0, any frame roll exceeds 1e-6 rad, any between-frame rotation exceeds 1.0 deg, or `gl.getError()` is non-zero
  - Emulate `prefers-reduced-motion: reduce` with `page.emulateMedia`, run 120 frames, assert the camera equals `WINDOW_VIEW` within 1e-3 units and 0.01 deg and exposure 0.72 within 1e-6, and capture a `window` shot that passes the draw-call, triangle and non-blank checks; reset the emulation, run 120 frames, assert the camera moved at least 1.0 from the window view
  - Log the displacement, maximum per-frame rotation and roll of every glide check
  - _Requirements: 11.1, 11.2, 11.3, 11.4, 11.5_

- [x] 8. Final checkpoint - Ensure all tests pass
  - Run `npm run typecheck`, `npm test`, `npm run build`, `npm run check:size` and `npm run verify:webgl`. Ensure all tests pass, ask the user if questions arise.

## Notes

- No sub-task is marked optional: the property-based tests are part of the requested scope, matching specs 01 and 02.
- Each property test file tags its tests `Feature: 03-ambient-camera-biophilia, Property N: <title>` and uses at least 100 runs; `dt` sequences draw from `fc.double({ min: 1e-4, max: 0.05, noNaN: true })`, and edge-case criteria add NaN and ±Infinity generators.
- Pure modules (`cameraMath.ts`, `microBreak.ts`, `rigMath.ts`) import nothing from `three` or the DOM; only `ambientRig.ts` and `main.ts` touch `three` and the browser.
- The spline gets its smoothness-vs-corridor fit from the 40-knot set (corridor points plus segment midpoints); if a future corridor edit pushes the measured deviation above `CORRIDOR_MAX_DEVIATION`, add more midpoint knots per segment rather than widening the corridor, because spec 02 clearances are proven against the 1.0 deviation.
- The rig writes the camera only in Driven_Mode, so `verify-webgl.mjs` keeps setting manual poses after `stopLoop()`; the glide checks run with the loop started.
- Tasks that write the same file are placed in separate waves: `cameraMath.ts` (1.1), `rigMath.ts` (3.1), `types.ts` (5.1), `ambientRig.ts` (5.2), `main.ts` (6) and `verify-webgl.mjs` (7) each own their file; the test files are distinct, so test tasks run in parallel with each other.

## Task Dependency Graph

```json
{
  "waves": [
    { "id": 0, "tasks": ["1.1", "2.1"] },
    { "id": 1, "tasks": ["1.2", "1.3", "2.2", "3.1"] },
    { "id": 2, "tasks": ["3.2", "3.3"] },
    { "id": 3, "tasks": ["4"] },
    { "id": 4, "tasks": ["5.1"] },
    { "id": 5, "tasks": ["5.2"] },
    { "id": 6, "tasks": ["5.3", "6"] },
    { "id": 7, "tasks": ["7"] },
    { "id": 8, "tasks": ["8"] }
  ]
}
```
