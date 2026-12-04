# Implementation Plan: 04-procedural-soundscape

## Overview

Implement the zero-asset Web Audio soundscape in TypeScript 5 (strict), building on the committed specs 01-03. Phase A adds the pure DSP math (`src/math/audioMath.ts`) with fast-check property tests: noise generation and normalization, seamless loops, frequency clamps, the wind LFO cutoff map, the deterministic bird planner, the creek proximity/pan map, the safe-mix solver, and ramp helpers. Phase B adds the Web Audio graph and lifecycle (`src/audio/soundscape.ts`) with unit tests over a minimal fake `BaseAudioContext`. Phase C wires the soundscape into `src/main.ts` (create as `locked`, update in `stepFrame`, dispose on `pagehide`, pass the spec 03 `ExperienceApi`) and adds the headless `scripts/verify-audio.mjs`. All numbers come from `design.md` (`NORM_TARGET` 0.95, `LOOP_LEN_S` 6, `CROSSFADE_S` 0.75, budgets 0.34/0.26/0.25 summing to 0.85, feedback `<= 0.45`, `RAMP_TAU` 0.25 s, `MIN_RAMP_S` 0.5 s, birds 5-14 s / 2-3 notes / 2200-4200 Hz, compressor threshold -18 / knee 12 / ratio 4 / attack 0.08 / release 0.4 / makeupGain 0). Pure math imports only `src/math/prng.ts` and `src/math/terrainHeight.ts`; only `soundscape.ts` and `main.ts` touch Web Audio and the DOM.

## Tasks

### Phase A: Pure DSP math and property-based tests

- [x] 1. Implement the audio math module
  - [x] 1.1 Create `src/math/audioMath.ts` with the data types and all constants
    - Export `SoundLayer`, `SoundscapeStatus`, `LayerLevels`, `SafeMix`, `BirdNote`, `BirdPhrase`, `CreekControl`, `CameraPose` and every constant from the design (`NORM_TARGET`, `LOOP_LEN_S`, `CROSSFADE_S`, `FREQ_MIN/MAX`, `NYQUIST_MARGIN`, `MASTER_CEILING`, `WIND/CREEK/BIRD_BUDGET`, `DELAY_FEEDBACK_MAX`, `RAMP_TAU`, `MIN_RAMP_S`, `PARAM_UPDATE_HZ`, `MB_DUCK_TAU`, bird and wind-LFO constants, `DEFAULT_LEVELS`, peak bounds, `SEAM_SAMPLE_TOL`, `SEAM_RMS_TOL`, `CREEK_FAR`)
    - Import only `src/math/prng.ts` and `src/math/terrainHeight.ts`
    - _Requirements: 3.1, 4.1, 6.2_
  - [x] 1.2 Implement noise generation and normalization
    - `generatePinkNoise` (Kellet 7-state, 0.11 scaling), `generateBrownNoise` (leaky integrator + one-pole DC removal), and a shared peak-normalize-to-`NORM_TARGET` helper (all-zero stays zero)
    - _Requirements: 1.1, 1.2, 1.3, 1.4, 1.5, 1.6_
  - [x] 1.3 Implement seamless loop construction
    - `buildSeamlessLoop(raw, sampleRate)` with the equal-power cos/sin crossfade over `CROSSFADE_S`; output length `round(LOOP_LEN_S*sampleRate)`, finite, within `[-1, 1]`
    - _Requirements: 2.1, 2.2, 2.3, 2.4_
  - [x] 1.4 Implement frequency clamps and the wind LFO cutoff map
    - `clampFrequency(hz, sampleRate)` (band + Nyquist margin, non-finite -> `FREQ_MIN`) and `windCutoff(phase, which)` (base + depth*sin spanning exactly `[220, 750]`)
    - _Requirements: 4.1, 4.2, 4.3, 4.5_
  - [x] 1.5 Implement the deterministic bird planner
    - `planBirdPhrases(seed, horizonSec)` using `mulberry32`: ordered onsets, inter-onset in `[5, 14]` s, 2-3 notes, note freq in `[2200, 4200]` clamped to the margin, envelopes starting and ending at 0, pan in `[-1, 1]`
    - _Requirements: 4.4, 5.1, 5.2, 5.3, 5.4, 5.5_
  - [x] 1.6 Implement the creek map and the safe-mix solver and ramp helper
    - `creekControl(pose)` (gainFactor in `[0, 1]`, 1 at distance 0, monotone to a floor at `CREEK_FAR`; pan in `[-1, 1]` from the creek side vs yaw; safe defaults for non-finite), `computeSafeMix(levels, muted)` (budgeted gains with the provable worst-case `<= 0.85`, folding the delay steady gain into the bird peak bound), and `rampDurationOk`
    - _Requirements: 3.1, 3.2, 3.3, 3.4, 6.1, 6.2, 7.2, 8.1, 8.2, 8.3, 8.4, 9.3_
  - [x] 1.7 Write property tests in `tests/pbt/audio.pbt.test.ts`
    - **Property 1: Safe mix is bounded and well formed** — **Validates: Requirements 3.1, 3.2, 3.3**
    - **Property 3: Noise buffers are finite and bounded** — **Validates: Requirements 1.1, 1.2, 1.3, 1.4, 1.5, 1.6**
    - **Property 4: Loops are seamless** — **Validates: Requirements 2.1, 2.2, 2.3, 2.4**
    - **Property 6: Feedback is stable and folded into the bound** — **Validates: Requirements 6.1, 6.2**
    - **Property 7: Ramp helpers never exceed the rate floor** — **Validates: Requirements 7.2**
    - **Property 9: Layer level clamping is total** (via `computeSafeMix` clamping) — **Validates: Requirements 9.3**
  - [x] 1.8 Write property tests in `tests/pbt/audioFreq.pbt.test.ts` and `tests/pbt/audioBirdCreek.pbt.test.ts`
    - **Property 2: All synthesized frequencies are in band** (sample rates `[22050, 96000]`, full LFO phase) — **Validates: Requirements 4.1, 4.2, 4.3, 4.4**
    - **Property 5: Bird planner is deterministic and in spec** — **Validates: Requirements 5.1, 5.2, 5.3, 5.4, 5.5**
    - **Property 8: Creek mapping is bounded and continuous** (pose generators include non-finite components) — **Validates: Requirements 8.1, 8.2, 8.3, 8.4**
  - [x] 1.9 Write unit tests in `tests/unit/audioMath.test.ts`
    - `audioMath.ts` has no Web Audio, `three`, or DOM import; budgets sum to `0.85`; `BIRD_PEAK` equals `1/(1-0.45)`; `DEFAULT_LEVELS` are 0.35/0.22/0.18; `clampFrequency` edge values; `windCutoff` reaches exactly 220 and 750
    - _Requirements: 3.3, 4.3, 6.2_

- [x] 2. Checkpoint - Ensure all pure-math tests pass
  - Run `npm run typecheck` and `npm run test:pbt`. Ensure all tests pass, ask the user if questions arise.

### Phase B: Web Audio graph and lifecycle

- [x] 3. Implement the soundscape graph and lifecycle
  - [x] 3.1 Create `src/audio/soundscape.ts` graph builder
    - `buildAudioGraph(ctx, buffers, config)` accepting any `BaseAudioContext`, wiring the wind (pink loop -> bandpass -> lowpass -> gain, two LFO osc->depth->filter.frequency chains), creek (stereo loop -> lowpass -> panner -> gain), birds (osc -> envelope gain -> panner -> gain, with a feedback `DelayNode` whose gain is `<= 0.45`), master gain, and the `DynamicsCompressorNode` (`threshold -18`, `knee 12`, `ratio 4`, `attack 0.08`, `release 0.4`, `makeupGain 0`); every filter/oscillator frequency is a `clampFrequency` result; no `ScriptProcessorNode`, no `AudioWorklet`
    - _Requirements: 2.5, 3.5, 4.5, 5.6, 6.1, 13.1_
  - [x] 3.2 Implement the lifecycle state machine and the Soundscape_API
    - `createSoundscape({ experience, getPose })` returning `Soundscape`; `unlock()` constructs the context, builds buffers (wind mono, creek stereo at `ctx.sampleRate`), wires the graph, resumes, and transitions `locked -> starting -> running`; `setMuted`, `setLayerLevel` (clamped), `getLayerLevels`, `getState` (sampleRate 0 while locked), `subscribe`; `document.hidden` suspend and conditional resume; `statechange`/interruption handling; `AudioContext`-unavailable warning path; idempotent `dispose()`; all control changes via `cancelAndHoldAtTime` then `setTargetAtTime(RAMP_TAU)`; creek updates throttled to `PARAM_UPDATE_HZ`; bird scheduler with `currentTime` look-ahead
    - _Requirements: 2.5, 7.1, 7.3, 7.4, 8.5, 9.1, 9.2, 9.3, 9.4, 10.1, 10.2, 10.3, 10.4, 10.5, 10.6, 10.7, 10.8_
  - [x] 3.3 Implement the Experience reaction and per-frame update
    - Subscribe to the passed `ExperienceApi`; on `microbreak-phase` `still`/`swell` duck creek and birds and let wind breathe with `MB_DUCK_TAU`; on `microbreak-complete`/`microbreak-cancel` restore and add one soft bird phrase; `reduced-motion` leaves the mix unchanged; `update(dt, pose)` applies throttled `creekControl`, a no-op while `locked` or with non-finite/non-positive `dt`
    - _Requirements: 8.5, 11.1, 11.2, 11.3, 11.4, 11.5, 12.3_
  - [x] 3.4 Write unit tests in `tests/unit/soundscape.test.ts`
    - Minimal fake `BaseAudioContext`: no `ScriptProcessorNode`/`AudioWorklet`; control params use `setTargetAtTime`/`cancelAndHoldAtTime`, never `setValueAtTime` jumps; lifecycle `locked -> starting -> running -> suspended -> running` and `muted`; `update` no-op while locked; `dispose()` twice stops sources and closes once; feedback gain `<= 0.45`; compressor settings match the design; `setLayerLevel` clamps; micro-break events duck and restore; `AudioContext`-unavailable path warns once and stays `locked`
    - _Requirements: 3.5, 6.1, 7.1, 7.3, 7.4, 9.1, 9.2, 9.3, 9.4, 10.1, 10.5, 10.7, 10.8, 11.2, 11.3, 11.5, 13.1_

- [x] 4. Checkpoint - Ensure all soundscape unit tests pass
  - Run `npm run typecheck` and `npm test`. Ensure all tests pass, ask the user if questions arise.

### Phase C: Orchestrator integration and headless verification

- [x] 5. Wire the soundscape into `src/main.ts`
  - Create the soundscape with `createSoundscape({ experience: rig.api, getPose })` after the rig and before the warm-up frame; store the `SoundscapeApi` in a module-scope `soundscape` handle for spec 05 (not on `__app`)
  - Add a small `readYaw(camera)` helper in `main.ts` (YXZ yaw from the camera quaternion) and a `getPose()` that returns plain numbers `{ x, z, yaw }`, so the soundscape never imports `three`
  - Temporary until spec 05: register one-shot `pointerdown`/`keydown`/`touchend` listeners that call `soundscape.unlock()` on the first user gesture and remove themselves; mark it with a `TODO(spec 05)` comment so the HUD hint replaces it
  - Call `soundscape.update(dt, pose)` in `stepFrame` after `rig.update`; add `soundscape.dispose()` to the existing `pagehide` (`!persisted`) disposer; keep `AppContract`, `getMetrics`, and the auto-downgrade unchanged
  - _Requirements: 9.5, 12.1, 12.2, 12.3, 12.4, 12.5_

- [x] 6. Add headless audio verification
  - Create `scripts/verify-audio.mjs` and the `verify:audio` npm script: load the built page, assert no `AudioContext` and no console warnings before a gesture; dispatch a synthetic gesture, call `unlock()`, assert `getState().status === 'running'`; render `buildAudioGraph` into an `OfflineAudioContext` for >= 3 s and assert peak `<= 0.85 + 0.02`, no NaN, and each soloed layer non-silent
  - _Requirements: 13.2, 13.3, 13.4_

- [x] 7. Final checkpoint - Ensure all tests and checks pass
  - Run `npm run typecheck`, `npm test`, `npm run build`, `npm run check:size`, `npm run verify:webgl`, and `npm run verify:audio`. Confirm `dist/index.html` stays `<= 1,048,576` bytes with zero external asset references. Ensure all pass, ask the user if questions arise.
  - _Requirements: 13.5_

## Notes

- No sub-task is marked optional: the property-based and unit tests are part of the requested scope, matching specs 01-03.
- Each property test file tags its tests `Feature: 04-procedural-soundscape, Property N: <title>` and uses at least 100 runs; sample-rate generators draw from `[22050, 96000]`, seeds from 32-bit integers, levels and poses include non-finite and out-of-range values.
- Pure math (`audioMath.ts`) imports nothing from Web Audio, `three`, or the DOM; only `soundscape.ts` and `main.ts` touch Web Audio and the browser.
- The safety ceiling is enforced twice: `computeSafeMix` proves the worst-case amplitude sum `<= 0.85` in pure math, and the `DynamicsCompressorNode` (with `makeupGain 0`) is an independent second stage.
- Tasks that write the same file are placed in separate waves: the `audioMath.ts` sub-tasks (1.1-1.6) each edit the one file, so they run in sequential waves; `soundscape.ts` (3.1-3.3), `main.ts` (5), and `verify-audio.mjs` (6) each own their file; the test files (1.7, 1.8, 1.9) are distinct and run in parallel.

## Task Dependency Graph

```json
{
  "waves": [
    { "id": 0, "tasks": ["1.1"] },
    { "id": 1, "tasks": ["1.2"] },
    { "id": 2, "tasks": ["1.3"] },
    { "id": 3, "tasks": ["1.4"] },
    { "id": 4, "tasks": ["1.5"] },
    { "id": 5, "tasks": ["1.6"] },
    { "id": 6, "tasks": ["1.7", "1.8", "1.9"] },
    { "id": 7, "tasks": ["2"] },
    { "id": 8, "tasks": ["3.1"] },
    { "id": 9, "tasks": ["3.2"] },
    { "id": 10, "tasks": ["3.3"] },
    { "id": 11, "tasks": ["3.4"] },
    { "id": 12, "tasks": ["4"] },
    { "id": 13, "tasks": ["5"] },
    { "id": 14, "tasks": ["6"] },
    { "id": 15, "tasks": ["7"] }
  ]
}
```
