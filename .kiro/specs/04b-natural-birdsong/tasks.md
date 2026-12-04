# Implementation Plan: 04b-natural-birdsong

## Overview

Rebuild the spec 04 bird layer in TypeScript 5 (strict) so it sounds natural, without touching the wind and creek layers. Phase A adds the pure song math in a new `src/math/birdSong.ts` (syllables, curves, templates, activity profiles, planner, distance map, air filter coefficient, reverb impulse, completion cue) and updates the bird peak bound in `src/math/audioMath.ts` to `BIRD_PEAK = 1.12 * (1 + 0.6 * 1) = 1.792`. Phase B changes `src/audio/soundscape.ts`: the feedback echo becomes a `ConvolverNode` reverb (`normalize = false`), songs are played with `setValueCurveAtTime` curves through a per-song one-pole `IIRFilterNode`, and the scheduler gains `setBirdActivity`/`getBirdActivity`. Phase C updates `scripts/verify-audio.mjs` (event scheduling plus a spectral check) and removes the old planner and delay helpers. All numbers come from `design.md`.

## Tasks

### Phase A: Pure song math and property tests

- [x] 1. Implement the bird song math
  - [x] 1.1 Update the bird peak bound in `src/math/audioMath.ts`
    - Add `HARMONIC_MAX_GAIN = 0.12`, `BIRD_DRY_MAX = 1`, `BIRD_SEND_MAX = 0.6`, `REVERB_L1 = 1`; set `BIRD_VOICE_PEAK = 1 + HARMONIC_MAX_GAIN` and `BIRD_PEAK = BIRD_VOICE_PEAK * (BIRD_DRY_MAX + BIRD_SEND_MAX * REVERB_L1)` (1.792), and update the doc comments of `BIRD_PEAK` and `worstCaseAmplitude`
    - Keep the old planner and delay helpers for now (the cleanup is task 6)
    - Update the assertions that pin the old `BIRD_PEAK = 1 / (1 - 0.45)` in `tests/pbt/audio.pbt.test.ts` (Property 6) and `tests/unit/audioMath.test.ts` to the new formula
    - _Requirements: 6.1, 6.2_
  - [x] 1.2 Create `src/math/birdSong.ts` with types, tables, and syllable functions
    - Export the types and constants of the design (`BirdActivity`, `BirdTemplateId`, `ContourShape`, `BirdSyllable`, `BirdSong`, `BirdEvent`, `ActivityProfile`, `SyllableCurves`, `DistanceControl`, all `SYLLABLE_*`, `TRILL_*`, `FLUTTER_*`, `BIRD_SYL_FREQ_*`, `CURVE_*`, `PHRASE_*`, `SINGER_*`, `RESPONSE_*`, `BIRD_EVENT_*`, `BIRD_DIST_*`, distance, reverb, and `CUE_*` constants), the frozen `TEMPLATES` and `ACTIVITY_PROFILES` tables, and `isBirdActivity`
    - Implement `syllableFrequencyAt`, `syllableGainAt`, `syllableCurves` (1000 points per second, at least 16, exact 0 gain at both ends), `carsonBounds`, `songCarsonBounds`, and `harmonicAllowed`
    - Import only `src/math/prng.ts` and `src/math/audioMath.ts`
    - _Requirements: 1.2, 1.6, 1.7, 1.8, 2.1, 4.1, 4.6, 5.3_
  - [x] 1.3 Add the distance map, air filter coefficient, and reverb impulse to `src/math/birdSong.ts`
    - `birdDistanceControl(d)` (dry `(8/d)^0.35`, send 0.35 to 0.6, cutoff `12000 * (8/d)^0.5`, `d` clamped to `[8, 60]`, non-finite maps to 60)
    - `onePoleCoefficient(fc, sr)` returning `p = exp(-2π clampFrequency(fc, sr) / sr)` in `[0, 1)`
    - `generateReverbImpulse(seed, sr)`: two decorrelated 1.2 s channels, 8 early taps in `[0.007, 0.06]` s, velvet tail at 250 pulses/s from 0.02 s with T60 0.9 s, 50 ms end fade, 40/60 L1 split, each channel L1 `<= 1` after Float32 storage, sample 0 equal to 0
    - _Requirements: 3.2, 3.3, 3.5, 5.4_
  - [x] 1.4 Add the event planner and the completion cue to `src/math/birdSong.ts`
    - `planBirdEvents(seed, horizonSec, activity)`: two singers per template (opposite pan signs, `|pan|` in `[0.2, 0.75]`, distances at least 6 m apart, pitch and tempo factors), events with `onset = max(onset + ioi, prevEnd + 0.3)`, weighted template choice, syllable drawing per template with `fitSyllable` into `[1500, 7000]` Hz, duration clamps and truncation to `<= 2.0` s with at least 3 syllables, optional response from the other singer 0.35 to 0.9 s after the call, activity gain scale on peak gains, invalid activity treated as `day`, prefix-stable stopping test
    - `completionCueSong(seed, index)`: `thrush` or `whistle`, no trill, time x1.3 with clamps, gain x0.6, `|pan| <= 0.375`, 20 m, onset 0
    - _Requirements: 1.1, 1.3, 1.4, 1.5, 2.2, 2.3, 2.4, 2.5, 2.6, 3.1, 4.2, 5.1, 6.3, 7.6_
  - [x] 1.5 Write property tests in `tests/pbt/birdSyllable.pbt.test.ts`
    - **Property 1: Planned syllables are in spec** — **Validates: Requirements 1.1, 1.2, 1.3, 1.4, 1.5, 5.1**
    - **Property 2: Envelope curves start and end at zero and stay bounded** — **Validates: Requirements 1.6, 1.7, 1.8**
    - **Property 3: Every instantaneous frequency is in band at every sample rate** — **Validates: Requirements 5.1, 5.2, 5.3**
  - [x] 1.6 Write property tests in `tests/pbt/birdSong.pbt.test.ts`
    - **Property 4: Songs and events are well formed** — **Validates: Requirements 2.1, 2.2, 2.4, 2.5, 3.1**
    - **Property 5: Event timing follows the activity and songs never overlap** — **Validates: Requirements 4.1, 4.2, 6.3**
    - **Property 6: Planning is deterministic and prefix-stable** — **Validates: Requirements 2.6**
    - **Property 10: The completion cue is soft and in spec** — **Validates: Requirements 7.5, 7.6**
    - **Property 11: Activity validation is total** — **Validates: Requirements 4.6**
  - [x] 1.7 Write property tests in `tests/pbt/birdSpace.pbt.test.ts`
    - **Property 7: Distance and air filter are monotone and gain-bounded** — **Validates: Requirements 3.2, 3.3, 5.4**
    - **Property 8: The reverb impulse is bounded and deterministic** — **Validates: Requirements 3.5**
    - **Property 9: The bird peak bound holds and the ceiling is unchanged** — **Validates: Requirements 6.1, 6.2**
  - [x] 1.8 Write unit tests in `tests/unit/birdSong.test.ts`
    - Template and activity tables match the design; `day` IOI is `[5, 14]` and is the planner's fallback; `BIRD_PEAK` is 1.792; `birdSong.ts` imports nothing outside `src/math/`; a fixed-seed 3600 s day plan has a response fraction in `[0.12, 0.28]`
    - _Requirements: 2.1, 2.4, 4.1, 6.1_

- [x] 2. Checkpoint - Ensure all pure-math tests pass
  - Run `npm run typecheck` and `npm run test:pbt`. Ensure all tests pass, ask the user if questions arise.

### Phase B: Graph, scheduling, and activity

- [x] 3. Update the soundscape bird layer
  - [x] 3.1 Replace the echo with the reverb in `buildAudioGraph`
    - Add `reverb: AudioBuffer` (2 channels) to `LoopBuffers`, filled in `createLoopBuffers` from `generateReverbImpulse(seed ^ REVERB_SEED_SALT, ctx.sampleRate)`
    - Create `birds.reverb` as a `ConvolverNode` with `normalize = false` set before `buffer`, connect it to `birds.gain`, connect `birds.gain` to `master`
    - Remove the `DelayNode`, feedback, wet, and bus nodes, `feedbackGain`, `delayFeedback`/`delayTimeSec` config, and their constants; add the reverb to `dispose()`; update the module doc and the allowed-node list
    - Leave the wind and creek code unchanged
    - _Requirements: 3.4, 3.6, 7.1, 7.3, 7.7_
  - [x] 3.2 Implement song scheduling in `src/audio/soundscape.ts`
    - Add `scheduleBirdSong(graph, song, startTime)` and `scheduleBirdEvent(graph, event, startTime)` as in the design: per-song one-pole `IIRFilterNode([1 - p], [1, -p])`, panner, dry and send gains, fundamental oscillator with clamped `setValueCurveAtTime` frequency segments, envelope `setValueCurveAtTime` segments, optional harmonic oscillator gated by `harmonicAllowed`, voice tracking, self-disconnect on `ended`, `try` guard that skips a failing song
    - Remove `scheduleBirdPhrase`, `BIRD_GLIDE_RATIO`, `completionCuePhrase`, and the soundscape's own `CUE_GAIN_SCALE`, `CUE_TIME_SCALE`, `CUE_PAN_SCALE`, and `CUE_SEED_SALT` (now in `birdSong.ts`); switch `scheduleCompletionCue` to `completionCueSong(seed, cueCount)` and `scheduleBirdSong`, keeping `CUE_DELAY_S` and `CUE_GAP_S`
    - _Requirements: 3.3, 5.2, 5.3, 5.4, 6.4, 7.5_
  - [x] 3.3 Switch the scheduler to events and add the activity API
    - `planChunk` uses `planBirdEvents(chunkSeed, BIRD_PLAN_CHUNK_S, activity)`; `tickBirds` schedules events with `scheduleBirdEvent` and keeps the late-drop and `birdBusyUntil` rules
    - Add `setBirdActivity(activity)` and `getBirdActivity()` to `SoundscapeApi` and `createSoundscape`: default `day`, recorded while locked, invalid or unchanged values ignored, re-plan from `max(currentTime, birdBusyUntil + BIRD_EVENT_GAP_S)` while running, already scheduled events kept
    - _Requirements: 4.3, 4.4, 4.5, 4.6, 4.7, 6.3_
  - [x] 3.4 Update graph and scheduling unit tests in `tests/unit/soundscape.test.ts`
    - Extend the fake `BaseAudioContext` with `createConvolver`, `createIIRFilter`, and `setValueCurveAtTime` recording; remove `DelayNode` expectations
    - Test the reverb node (`normalize` false before `buffer`, 2-channel 1.2 s buffer, connected to `birds.gain`), the allowed node types, `scheduleBirdSong` node counts and coefficients, non-overlapping in-band curve segments, the harmonic gate at 22,050 Hz, and self-disconnect on `ended`
    - _Requirements: 3.3, 3.4, 3.6, 5.2, 5.3, 7.3_
  - [x] 3.5 Add activity, cue, duck, and dispose unit tests in `tests/unit/soundscape.test.ts`
    - Default `day`; locked `setBirdActivity` used at unlock; invalid values ignored; a change while running re-plans after `birdBusyUntil + 0.3` and keeps scheduled events; `getBirdActivity` reflects changes
    - Micro-break duck ramps `birds.gain` to 0.2x and restores; the completion cue does not overlap a scheduled song; `dispose()` stops bird oscillators and disconnects the convolver; existing wind, creek, lifecycle, and ramp tests still pass
    - _Requirements: 4.3, 4.4, 4.5, 4.6, 4.7, 6.4, 7.2, 7.4, 7.5, 7.7_

- [x] 4. Checkpoint - Ensure all unit and property tests pass
  - Run `npm run typecheck` and `npm test`. Ensure all tests pass, ask the user if questions arise.

### Phase C: Verification and cleanup

- [x] 5. Update headless audio verification
  - [x] 5.1 Switch `scripts/verify-audio.mjs` to bird events
    - Export `planBirdEvents` and `scheduleBirdEvent` from the on-the-fly bundle instead of `planBirdPhrases` and `scheduleBirdPhrase`; schedule `day` events back to back with the existing gap in the full-mix and bird-solo renders; keep the peak `<= 0.87`, NaN, and non-silent solo checks and update the comments
    - _Requirements: 8.1_
  - [x] 5.2 Add the bird spectral sanity check to `scripts/verify-audio.mjs`
    - On the `solo-birds` render: 1024-point Hann FFT frames, hop 512, voiced at frame RMS `>= 0.005`, dominant bin in 1 to 8 kHz; require at least 20 voiced frames, a p10-p90 dominant-frequency spread of at least 600 Hz, and at least 25% of consecutive voiced pairs moving by at least 2 bins; print the measured values; set the final thresholds at about two thirds of the measured seeded values if those are higher, and never above them
    - _Requirements: 8.2_

- [x] 6. Remove the old bird planner and delay helpers
  - Delete `planBirdPhrases`, `birdNoteEnvelope`, `BirdNote`, `BirdPhrase`, `EnvelopePoint` (if unused), the old note constants (`BIRD_FREQ_MIN/MAX`, `BIRD_NOTES_*`, `BIRD_NOTE_*`, `BIRD_GAP_*`, `BIRD_PEAK_GAIN_*`, `BIRD_STEP_RATIO`, `BIRD_ATTACK_S`, `BIRD_RELEASE_S`), `DELAY_FEEDBACK_MAX`, `clampDelayFeedback`, and `delaySteadyGain` from `src/math/audioMath.ts`; keep `BIRD_IOI_MIN_S`, `BIRD_IOI_MAX_S`, `BIRD_PAN_MAX`, `MIN_SUPPORTED_SAMPLE_RATE`, and `BIRD_PLAN_MAX_HORIZON_S`
  - Remove the matching bird tests from `tests/pbt/audioBirdCreek.pbt.test.ts` (keep the creek Property 8 tests), `tests/pbt/audioFreq.pbt.test.ts` (keep wind and clamp tests), `tests/pbt/audio.pbt.test.ts` (Property 6 delay checks), and `tests/unit/audioMath.test.ts`; confirm with a search that no file in `src/`, `tests/`, or `scripts/` references a removed name
  - _Requirements: 7.1_

- [x] 7. Final checkpoint - Ensure all tests and checks pass
  - Run `npm run typecheck`, `npm test`, `npm run build`, `npm run check:size`, `npm run verify:webgl`, and `npm run verify:audio`. Confirm `dist/index.html` stays `<= 1,048,576` bytes with zero external requests and report its size against 635,426 bytes before this spec. Ensure all pass, ask the user if questions arise.
  - _Requirements: 8.1, 8.2, 8.3_

## Notes

- No task is optional: the property and unit tests are part of the requested scope, matching specs 01-05.
- Each property test is tagged `Feature: 04b-natural-birdsong, Property N: <title>` and runs at least 100 times; seeds are 32-bit integers and sample rates are drawn from `[22050, 96000]`.
- Between tasks 3.1 and 3.4, `tests/unit/soundscape.test.ts` may not typecheck because graph fields change; checkpoint 4 is the first point where the full suite must pass.
- Tasks that write the same file run in separate waves: `audioMath.ts` (1.1, 6), `birdSong.ts` (1.2, 1.3, 1.4), `soundscape.ts` (3.1, 3.2, 3.3), `soundscape.test.ts` (3.4, 3.5), `verify-audio.mjs` (5.1, 5.2), and `audio.pbt.test.ts` / `audioMath.test.ts` (1.1, 6). Task 6 runs after 5.1 because the verifier bundle imports the old planner until then.

## Task Dependency Graph

```json
{
  "waves": [
    { "id": 0, "tasks": ["1.1"] },
    { "id": 1, "tasks": ["1.2"] },
    { "id": 2, "tasks": ["1.3"] },
    { "id": 3, "tasks": ["1.4"] },
    { "id": 4, "tasks": ["1.5", "1.6", "1.7", "1.8"] },
    { "id": 5, "tasks": ["2"] },
    { "id": 6, "tasks": ["3.1"] },
    { "id": 7, "tasks": ["3.2"] },
    { "id": 8, "tasks": ["3.3"] },
    { "id": 9, "tasks": ["3.4"] },
    { "id": 10, "tasks": ["3.5"] },
    { "id": 11, "tasks": ["4"] },
    { "id": 12, "tasks": ["5.1"] },
    { "id": 13, "tasks": ["5.2", "6"] },
    { "id": 14, "tasks": ["7"] }
  ]
}
```
