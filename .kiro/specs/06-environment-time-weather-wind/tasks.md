# Implementation Plan: 06-environment-time-weather-wind

## Overview

Build spec 06 in TypeScript 5 (strict), three 0.187.0, WebGL 2. Phase A adds the pure environment math and property tests (`src/math/environment.ts`, `src/math/environmentLook.ts`, and extensions to `motion.ts`, `faunaMotion.ts`, `audioMath.ts`, `weatherAudio.ts`). Phase B wires time-of-day rendering, the in-place PMREM re-bake and night (sky, stars, moon, fireflies, exposure composition in the rig). Phase C adds weather (clouds, mist, rain streaks, creek ripples, wet surfaces). Phase D wires wind strength through the shared uniform and the fauna. Phase E adds the audio layers and the budget proof. Phase F adds the controller, the API, the query preview, the `main.ts` wiring and the verifier checks. Each task builds on the previous one and ends integrated; no task is optional. All numbers come from `design.md`.

## Tasks

### Phase A: Pure environment math and property tests

- [x] 1. Environment model and look math
  - [x] 1.1 Create `src/math/environment.ts`
    - Export the types, `TIME_PRESET_HOURS`, `H_GOLDEN`, `WEATHER_TARGETS`, `DEFAULT_TARGETS`, `LIMITS`, `DAY_CYCLE_S`, `TIME_BANDS`, `MOODS`, and the guards `isTimePreset`/`isWeatherPreset`/`isAutoMode`/`isMood`
    - Implement `wrapHours`, `hoursArc` (shortest arc in `(-12, 12]`, forward on the 12 h tie), `advanceChannel`, `advanceHours`, `createEnvironmentModel`, `setTargets`, `setAuto`, `autoTargetHours`, `advanceEnvironment`, `isSettled`, `timeBandOf`, `birdActivityOf`, `localClockHours`, `parseEnvironmentQuery`
    - Import nothing from `three` or the DOM
    - _Requirements: 1.1, 1.2, 1.3, 1.4, 1.5, 1.6, 1.7, 1.8, 1.9, 2.1, 2.2, 2.5, 2.6, 3.1, 3.2, 3.3, 3.6, 14.11, 15.2, 15.3, 15.4, 15.5_
  - [x] 1.2 Create `src/math/environmentLook.ts`
    - Export `ELEV_KEYS`, `KEY_SWITCH_ELEV`, the moon and exposure constants, `REBAKE`, the keyframe tables, and `EnvironmentLook`/`SkyParams`/`EnvAudio`/`WetMaterialLook`
    - Implement `sunElevationDeg`, `sunAzimuthDeg`, `directionFromAngles` (matching `Vector3.setFromSphericalCoords(1, 90° - e, az)`), `keyframe`, `createLook`, `deriveLook`, `composeExposure`, `needsRebake`, `environmentAudio`, `wetLook`, `makeStars`
    - Import only `src/math/environment.ts` and `src/math/audioMath.ts` constants
    - _Requirements: 4.1, 4.2, 4.3, 4.4, 4.5, 5.1, 5.2, 5.3, 5.4, 6.1, 6.2, 6.4, 6.6, 6.9, 7.2, 7.3, 7.4, 7.5, 8.1, 8.2, 8.3, 8.4, 8.5, 9.5, 11.3_
  - [x] 1.3 Write `tests/pbt/environmentModel.pbt.test.ts`
    - **Property 1: Channels are rate-bounded and acceleration-bounded** — **Validates: Requirements 1.1, 1.2, 1.3, 1.6, 1.8, 1.9**
    - **Property 2: From rest a channel converges monotonically with no overshoot** — **Validates: Requirements 1.4**
    - **Property 3: Interrupted transitions stay smooth** — **Validates: Requirements 1.5, 1.7, 1.9, 3.4**
    - **Property 12: Presets, moods and query parsing are total** — **Validates: Requirements 2.6, 15.2, 15.3, 15.4, 15.5**
    - **Property 13: Automatic modes are continuous, monotone and wrap without jumps** — **Validates: Requirements 3.2, 3.3, 3.6**
    - **Property 14: Time bands and bird activity are total and consistent** — **Validates: Requirements 2.1, 11.1**
  - [x] 1.4 Write `tests/pbt/environmentLook.pbt.test.ts`
    - **Property 4: Derived look parameters are bounded for any state** — **Validates: Requirements 4.3, 4.4, 6.1, 6.4, 6.6, 6.9, 8.1, 8.2, 8.3, 8.4, 8.5, 9.5**
    - **Property 5: Look parameters are continuous in the state and the key light switch is dark** — **Validates: Requirements 4.1, 4.5, 6.2**
    - **Property 6: Exposure composition is bounded and neutral at the rig baseline** — **Validates: Requirements 5.1, 5.2, 5.3, 5.4**
    - **Property 7: Re-bake throttle respects the interval and the thresholds** — **Validates: Requirements 7.2, 7.3, 7.4, 7.5**
  - [x] 1.5 Write `tests/unit/environmentLook.test.ts`
    - Assert the default look equals today's constants within 1e-9 (Requirement 2.4) and the preset elevations (3.2°, 43.8°, 62°, 16°, -6.5°, -59.9°) and keyframe tables match the design
    - _Requirements: 2.3, 2.4, 4.1, 4.2_

- [x] 2. Wind strength math in `src/math/motion.ts`
  - Rename the bound to `WIND_BASE_MAX = 0.23`, add `WIND_MAX = 0.4025`, `WIND_AMP_GAIN_*`, `WIND_TIP_SPEED_*`, `DEFAULT_WIND_STRENGTH`, and `windAmpGain`, `windRate`, `reducedWindFactor`, `windAtStrength`, `windTipSpeedBound`, `advanceWindPhase`
  - Keep `windAt` and `WIND_DIR` unchanged; `windAtStrength(x, z, t, 0.5)` equals `windAt`
  - Update the spec 02 `tests/pbt/motion.pbt.test.ts` `windAt` assertion to use `WIND_BASE_MAX`
  - _Requirements: 10.2, 10.3, 10.4, 10.5_

- [x] 3. Fauna wind math in `src/math/faunaMotion.ts`
  - Set `FAUNA_COUNTS.leaves = LEAF_POOL = 90` with the first 60 identical to today's draw; add `LEAF_MAX_SPEED_WIND`, `activeLeafCount`, `leafSwayGain`, the optional `swayGain` argument of `leafPose`, `butterflyTargetCount`, `BUTTERFLY_WIND_DROP`, `butterflyDrop`, `FIREFLY_COUNT`, `FIREFLY_MAX_SPEED`, `FireflyParams`, `makeFireflies`, `fireflyState`
  - Update spec 02 fauna tests for the 90-leaf pool
  - _Requirements: 6.7, 10.6, 10.7, 10.8, 10.9, 10.10_

- [x] 4. Extend `src/math/audioMath.ts`
  - Add `RAIN_PEAK`, `CRICKET_PEAK`, the share and level constants, `DEFAULT_ENV_AUDIO`, `windLevelFactor`, `windCutoffBase`; widen `SafeMix` with `rain` and `crickets`; extend `worstCaseAmplitude` and `computeSafeMix` with the optional `EnvAudio`
  - Update the spec 04 `tests/pbt/audio.pbt.test.ts` and `tests/unit/audioMath.test.ts` to the widened `SafeMix` (default env reproduces today's values exactly)
  - _Requirements: 8.2, 11.3, 13.1, 13.2, 13.3, 13.4, 13.5, 13.6, 13.7_

- [x] 5. Create `src/math/weatherAudio.ts`
  - Implement `generateRainLoop` (6 s seamless stereo, band-limited pink plus damped-sine droplets, `clampFrequency`, peak 0.95) and `generateCricketLoop` (8 s stereo, seamless by integer chirp count, `clampFrequency`, peak 0.95)
  - Import only `src/math/audioMath.ts` and `src/math/prng.ts`
  - _Requirements: 12.1, 12.2, 12.3, 12.4, 12.5, 12.6_

- [x] 6. Write `tests/pbt/windStrength.pbt.test.ts`, `tests/pbt/faunaWind.pbt.test.ts`, `tests/pbt/audioEnvironment.pbt.test.ts`
  - **Property 8: Wind gain is bounded by WIND_MAX and the comfort cap** — **Validates: Requirements 10.1, 10.2, 10.3, 10.4, 10.5**
  - **Property 9: Fauna stays within its bounds in any wind** — **Validates: Requirements 6.7, 6.8, 10.6, 10.7, 10.8, 10.9, 10.10**
  - **Property 10: The extended safe mix never exceeds the ceiling** — **Validates: Requirements 11.8, 13.1, 13.2, 13.3, 13.4, 13.5, 13.6, 13.7**
  - **Property 11: Rain and cricket loops are bounded, deterministic and in band** — **Validates: Requirements 11.6, 12.1, 12.2, 12.3, 12.4, 12.5, 12.6**

- [x] 7. Checkpoint - pure math
  - Ensure all tests pass, ask the user if questions arise.

### Phase B: Time-of-day rendering, PMREM and night

- [x] 8. Exposure ownership in the rig
  - [x] 8.1 Stop the rig writing `renderer.toneMappingExposure`; add `readonly rigExposure` to `AmbientRig` returning the value the rig computes today (baseline 0.72, swell, cancel, Fade_Cut)
    - Update `src/scene/types.ts` (`AmbientRig`, `ExperienceApi` unchanged) and `src/camera/ambientRig.ts`
    - _Requirements: 5.5_
  - [x] 8.2 Update `tests/unit/ambientRig.test.ts` and `tests/unit/manualCamera.test.ts`
    - Assert `rigExposure` follows the old `toneMappingExposure` values and the rig no longer writes the renderer
    - _Requirements: 5.5_

- [x] 9. Sky, lighting, PMREM and night
  - [x] 9.1 Implement sky, PMREM and night in `src/scene/skyLighting.ts`
    - Add `apply(look, camera)` (Sky uniforms incl. cloud `time`, key light direction/color/intensity/shadow intensity, hemisphere, fog, `scene.environmentIntensity`), the moon branch of the single key light, the in-place PMREM re-bake (`CubeCamera` + `WebGLCubeRenderTarget` + `fromCubemap(target)`, stable `scene.environment` object, bake failure handling, `bakes` counter), `rebakeIfNeeded(look, tSec, settled)`, `setQuality`, and the camera-anchored star `Points` (1,600 / 800 prefix, no texture)
    - Extend `SkyLighting` in `src/scene/types.ts`
    - _Requirements: 4.2, 4.6, 4.7, 4.8, 6.1, 6.2, 6.3, 6.4, 6.5, 7.1, 7.2, 7.3, 7.4, 7.5, 7.7_
  - [x] 9.2 Write `tests/unit/skyLighting.test.ts`
    - Key-light sun/moon switch, star counts and hide-at-0, the env texture object is identical across bakes, bake counting and failure handling, dispose frees the cube target and camera
    - _Requirements: 6.5, 7.1, 7.6, 7.7_

- [x] 10. Fireflies and daylight fauna
  - [x] 10.1 Implement fireflies and daylight fauna in `src/scene/ambientFauna.ts`
    - Add the 64-point additive firefly `Points` (hidden at visibility 0), the 90-leaf gated pool with per-respawn sway gain, the wind-driven butterfly count easing and drop, and daylight mote dimming; add `setWetness` and `setEnvironment(wind, daylight, fireflies, rain)` to `FaunaHandle`
    - _Requirements: 6.6, 6.7, 6.8, 9.5, 10.6, 10.7, 10.8, 10.9, 10.10_
  - [x] 10.2 Update `tests/unit/ambientFauna.test.ts`
    - Firefly pool size and hide, leaf gate at respawn, butterfly easing, 90-leaf instance capacity
    - _Requirements: 6.7, 10.6, 10.9_

### Phase C: Weather rendering

- [x] 11. Rain streaks
  - [x] 11.1 Create `src/scene/weatherFx.ts`
    - One `LineSegments` with a `ShaderMaterial` (3,000 / 1,200 prefix, 30x16x30 camera box, wind slant, alpha `0.32 * rain`, transparent, `depthWrite: false`, hidden while `rain < 0.01`, reduced-motion fall speed); `update(tSec, look, camera, wind)` and `dispose`
    - _Requirements: 9.1, 9.2, 9.3, 9.6, 16.3_
  - [x] 11.2 Write `tests/unit/weatherFx.test.ts`
    - Draw range per quality, hidden when dry, alpha tracks rain, dispose frees the geometry and material
    - _Requirements: 9.1, 9.2, 9.3_

- [x] 12. Creek ripples and water look
  - [x] 12.1 Implement ripples and wet look in `src/scene/creekWater.ts`
    - Add the rain-ring normal term to both materials (compiled in all weather, stable cache key), `setLook(rippleStrength, rimColor, envIntensity)`, and the wet-roughness/albedo write; keep `scene.environment` as the bound `envMap`
    - _Requirements: 6.10, 7.6, 9.4, 9.5_
  - [x] 12.2 Update `tests/unit/creekWater.test.ts`
    - Ripple GLSL present, env texture identity after a bake, `setLook` writes, rim color follows the hemisphere
    - _Requirements: 6.10, 7.6, 9.4_

- [x] 13. Wet surfaces in `src/scene/terrainMesh.ts` and `src/scene/treesFoliage.ts`
  - Add `setWetness(w)` (terrain roughness 0.95→0.70, bark by 0.20, rocks/pebbles by 0.30 floor 0.35, albedo darken up to 12 %) and `setTreelineTint(rgb)`; extend `TerrainHandle`/`TreesHandle`
  - _Requirements: 6.9, 9.5_

### Phase D: Wind strength wiring

- [x] 14. Shared wind amplitude in `src/scene/wind.ts`
  - Add the `uWindAmp` uniform to `WindHandle.uniforms`, multiply the GLSL displacement (incl. flutter) by `uWindAmp`, integrate the phase with `advanceWindPhase(windRate(s))`, and add `setStrength(s)` and `reducedWindFactor` composition with `setMotionScale`
  - Update `tests/unit/wind.test.ts` for the `uWindAmp` GLSL and `setStrength`
  - _Requirements: 10.1, 10.2, 10.5_

### Phase E: Audio integration

- [x] 15. Rain and cricket layers
  - [x] 15.1 Add the layers to `src/audio/soundscape.ts`
    - Generate the rain and cricket loops in `createLoopBuffers`; add the two layer gains to `buildAudioGraph` (start, stop, dispose with the other sources); add `setEnvironmentAudio(env)`/`getEnvironmentAudio()` to `SoundscapeApi` (record while locked, 1.0 s ramp while unlocked, wind filter bases to `windCutoffBase(s)`); extend `MB_DUCK` with rain and crickets and cap by the env-aware full mix
    - _Requirements: 11.5, 11.6, 11.7, 11.8, 12.7, 13.1, 13.2_
  - [x] 15.2 Update `tests/unit/soundscape.test.ts`
    - Rain and cricket nodes exist/start/dispose, `setEnvironmentAudio` ramp tau and wind-base move, the duck includes the new layers, locked recording applied at unlock
    - _Requirements: 11.5, 11.6, 11.7, 11.8, 12.7_

### Phase F: Controller, API, wiring, verification

- [x] 16. Environment controller
  - [x] 16.1 Create `src/scene/environment.ts`
    - `createEnvironment(deps)`: owns the model and preallocated look; `update(dt, tSec, camera)` advances the model, derives the look, applies it to the injected handles, drives `rebakeIfNeeded`, pushes `EnvAudio` (<= 4 Hz, on change) and `setBirdActivity` (on band change); implements `EnvironmentApi` (setters with validation, `applyMood`, `getState`, `subscribe`, events); idempotent `dispose`
    - Add `EnvironmentSnapshot`, `EnvironmentEvent`, `EnvironmentApi` to `src/scene/types.ts`
    - _Requirements: 3.5, 4.6, 4.7, 4.8, 6.8, 6.9, 6.10, 7.8, 11.1, 11.2, 11.3, 11.4, 14.2, 14.3, 14.4, 14.5, 14.6, 14.7, 14.8, 14.9, 14.10, 14.11, 14.13, 16.1_
  - [x] 16.2 Write `tests/unit/environment.test.ts`
    - Fake handles and fake soundscape: API setters and validation, events, auto-off on `setTimeOfDay`, `applyMood`, bird activity only on change, audio push throttle, re-bake counting, no allocation growth on the frame path, dispose
    - _Requirements: 3.5, 11.2, 11.4, 14.7, 14.8, 14.9, 14.10, 16.1_

- [x] 17. Wire the environment into `src/main.ts`
  - Build the environment with injected handles, `soundscape` and `clockHours` (`localClockHours` at most once per second); apply `parseEnvironmentQuery(location.search)` at boot; export the `environment` handle; add `setMood` to `AppContract` and `envBakes` to `Metrics`; write `composeExposure(look.exposure, rig.rigExposure)` to `renderer.toneMappingExposure` each frame after the rig and environment update; rename the `TODO(spec 06)` comment to `TODO(spec 07)`
  - _Requirements: 5.6, 7.8, 14.1, 14.12, 15.1, 15.6_

- [x] 18. Extend `scripts/verify-webgl.mjs`
  - Render each Time_Preset and Weather_Preset via the query (night and rain also at Low): non-blank, budgets, no GL errors, night luma >= 14, rain >= 1,000 lines and upper-frame change; default boot exposure 0.72 at the Window_View; the stepped `setMood('quiet-night')` transition luma-jump and bake-pop checks; the `--budget` environment section (preset p95, transition p95, bake median)
  - _Requirements: 16.2, 16.4, 17.1, 17.2, 17.3, 17.4, 17.5, 17.6_

- [x] 19. Extend `scripts/verify-audio.mjs`
  - Add offline renders of the full mix at the worst-case environment (rain 1, night 1, wind 1, sliders 1) and solos of the rain and cricket layers; assert peak <= 0.87, no NaN, non-silent solos
  - _Requirements: 17.7_

- [x] 20. Final checkpoint
  - Run `npm run typecheck`, `npm run test`, `npm run build`, `npm run check:size`, `npm run verify:webgl`, `npm run verify:audio`, `npm run verify:budget`; ensure all pass and `dist/index.html` stays below 800 KB; ask the user if questions arise.
  - _Requirements: 16.5_

## Notes

- No task is optional: the property and unit tests are part of the requested scope, matching specs 01-05.
- Each property test is tagged `Feature: 06-environment-time-weather-wind, Property N: <title>` and runs at least 100 times; seeds are 32-bit integers and sample rates are drawn from `[22050, 96000]`.
- Tasks that write the same file run in separate waves: `motion.ts` (2), `faunaMotion.ts` (3), `audioMath.ts` (4), `types.ts` (8.1, 9, 10, 16), `ambientFauna.ts` (10), `creekWater.ts` (12), `terrainMesh.ts`/`treesFoliage.ts` (13), `wind.ts` (14), `soundscape.ts` (15), `environment.ts` (16), `main.ts` (17), `verify-webgl.mjs` (18), `verify-audio.mjs` (19).
- The rig exposure change (8.1) lands before `main.ts` (17) composes exposure. The controller (16) depends on all scene handle extensions (9, 10, 11, 12, 13, 14) and the soundscape layers (15).

## Task Dependency Graph

```json
{
  "waves": [
    { "id": 0, "tasks": ["1.1", "2", "3", "4", "8.1"] },
    { "id": 1, "tasks": ["1.2", "5", "8.2"] },
    { "id": 2, "tasks": ["1.3", "1.4", "1.5", "6", "9.1"] },
    { "id": 3, "tasks": ["7"] },
    { "id": 4, "tasks": ["9.2", "10.1", "11.1", "12.1", "13", "14", "15.1"] },
    { "id": 5, "tasks": ["10.2", "11.2", "12.2", "15.2", "16.1"] },
    { "id": 6, "tasks": ["16.2", "17"] },
    { "id": 7, "tasks": ["18", "19"] },
    { "id": 8, "tasks": ["20"] }
  ]
}
```
