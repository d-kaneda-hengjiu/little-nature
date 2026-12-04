# Requirements Document

## Introduction

Procedural Soundscape adds a zero-asset Web Audio biophilic soundscape to Little Nature, built on specs 01-03 (implemented and committed). All audio is synthesized in code: a steady 1/f pink-noise breeze and foliage bed, a soft low-passed creek murmur whose level and stereo pan follow the camera's distance to the creek, and sparse stochastic birdsong. The mix is calibrated for calm cognitive work: continuous water never dominates and no change startles. Every DSP computation (noise generation, seamless loop construction, the safe-mix solver, frequency clamps, the LFO cutoff map, the deterministic bird planner, the creek proximity and pan map, and ramp helpers) is pure and property-tested in `src/math/audioMath.ts`. The Web Audio graph and lifecycle live in `src/audio/soundscape.ts`, which builds its node graph from any `BaseAudioContext` so the same builder renders into an `OfflineAudioContext` for headless verification, exposes a small `SoundscapeApi` handed to spec 05 from `boot()`, and never changes the `window.__app` `AppContract` shape.

## Glossary

- **Audio_Math**: The pure module `src/math/audioMath.ts`. It imports only from `src/math/` (`prng.ts`, `terrainHeight.ts`) and uses no Web Audio, `three`, or DOM.
- **Soundscape**: The module `src/audio/soundscape.ts` that owns the `AudioContext`, builds the node graph, runs the lifecycle, reacts to Experience events, applies per-frame creek updates, and implements the Soundscape_API.
- **Orchestrator**: The module `src/main.ts` that owns `boot()`, `stepFrame` and `window.__app`.
- **Audio_Verifier**: The headless script `scripts/verify-audio.mjs`.
- **Graph_Builder**: The function `buildAudioGraph(ctx, buffers, config)` that wires the node graph from any `BaseAudioContext`.
- **Base_Context**: Any `BaseAudioContext`, that is an `AudioContext` live or an `OfflineAudioContext`.
- **Sample_Rate**: The `sampleRate` of the Base_Context, in Hz.
- **Nyquist_Margin**: The value `NYQUIST_MARGIN * Sample_Rate` with `NYQUIST_MARGIN = 0.45`; the usable upper frequency bound.
- **Frequency_Band**: The closed interval `[FREQ_MIN, FREQ_MAX] = [40, 18000]` Hz.
- **Pink_Noise**: Paul Kellet's 7-state (b0..b6) refined pink filter with 0.11 scaling, driven by `mulberry32` white noise.
- **Brown_Noise**: A leaky integrator of white noise with one-pole DC removal.
- **Norm_Target**: The peak-normalization target `NORM_TARGET = 0.95`.
- **Seamless_Loop**: A loop buffer of `LOOP_LEN_S = 6` seconds built from `LOOP_LEN_S + CROSSFADE_S` seconds of raw noise with an equal-power cos/sin crossfade over `CROSSFADE_S = 0.75` seconds.
- **Wind_Layer**: The pink-noise breeze and foliage bed through a bandpass then lowpass, both LFO-modulated.
- **Creek_Layer**: The filtered brown/pink creek murmur with a lowpass, a `StereoPannerNode`, and a proximity gain.
- **Bird_Layer**: The sparse birdsong of FM/sine phrases through an envelope, a panner, and a feedback delay.
- **Wind_Cutoff**: The realized filter cutoff produced by `windCutoff`, sweeping `[WIND_CUTOFF_MIN, WIND_CUTOFF_MAX] = [220, 750]` Hz over a `[12, 20]` second LFO cycle.
- **Bird_Phrase**: One planned phrase with an onset, a pan, and 2 or 3 Bird_Notes.
- **Bird_Note**: One note with a start offset, a duration, a frequency in `[BIRD_FREQ_MIN, BIRD_FREQ_MAX] = [2200, 4200]` Hz, and an attack/release envelope that starts and ends at gain 0.
- **Inter_Onset_Interval**: The time between two consecutive Bird_Phrase onsets, bounded to `[BIRD_IOI_MIN_S, BIRD_IOI_MAX_S] = [5, 14]` seconds.
- **Safe_Mix**: The output of `computeSafeMix(levels, muted)`: linear node gains `master`, `wind`, `creek`, `birds`.
- **Layer_Level**: A per-layer slider value in `[0, 1]`; defaults wind 0.35, creek 0.22, birds 0.18.
- **Master_Ceiling**: The provable upper bound `MASTER_CEILING = 0.85` on the worst-case total amplitude.
- **Layer_Budget**: The fixed per-layer amplitude budgets `WIND_BUDGET = 0.34`, `CREEK_BUDGET = 0.26`, `BIRD_BUDGET = 0.25`, summing to the Master_Ceiling.
- **Delay_Feedback**: The bird feedback-delay gain, clamped to `DELAY_FEEDBACK_MAX = 0.45`, strictly below 1.
- **Delay_Steady_Gain**: The steady-state amplification `1 / (1 - Delay_Feedback)` of the feedback delay.
- **Compressor**: The `DynamicsCompressorNode` second safety stage with `{ threshold: -18 dB, knee: 12 dB, ratio: 4, attack: 0.08 s, release: 0.4 s, makeupGain: 0 dB }`.
- **Ramp_Tau**: The `setTargetAtTime` time constant `RAMP_TAU = 0.25` seconds used for control changes.
- **Min_Ramp**: The minimum control-ramp span `MIN_RAMP_S = 0.5` seconds.
- **Param_Update_Rate**: The creek per-frame control throttle `PARAM_UPDATE_HZ = 10` Hz.
- **Creek_Control**: The output of `creekControl(pose)`: a `gainFactor` in `[0, 1]` and a `pan` in `[-1, 1]`.
- **Camera_Pose**: The `{ x, z, yaw }` camera pose supplied per frame.
- **Experience_API**: The spec 03 `ExperienceApi` passed to the Soundscape from `boot()`.
- **Experience_Event**: A spec 03 event of type `glide-paused`, `reduced-motion`, `microbreak-start`, `microbreak-phase`, `microbreak-complete`, or `microbreak-cancel`.
- **Soundscape_Status**: One of `locked`, `starting`, `running`, `suspended`, `muted`.
- **Soundscape_API**: The object `{ getState, subscribe, unlock, setMuted, setLayerLevel, getLayerLevels }` handed to spec 05.
- **Frame_Delta**: The clamped frame delta `dt` in `[0, 0.05]` seconds from the Orchestrator `stepFrame`.

## Requirements

### Requirement 1: Synthesized Noise Beds

**User Story:** As the author of the soundscape, I want pink and brown noise generated from code, so that the breeze and creek beds exist with no audio files.

#### Acceptance Criteria

1. WHEN `generatePinkNoise(seed, length)` is called with an integer `length` at least 1, THE Audio_Math SHALL return a `Float32Array` of exactly `length` samples produced by the Pink_Noise filter driven by `mulberry32(seed)`.
2. WHEN `generateBrownNoise(seed, length)` is called with an integer `length` at least 1, THE Audio_Math SHALL return a `Float32Array` of exactly `length` samples produced by the Brown_Noise integrator with one-pole DC removal.
3. WHEN either noise generator is called twice with the same `seed` and `length`, THE Audio_Math SHALL return identical samples.
4. THE Audio_Math SHALL peak-normalize each generated noise buffer so that its absolute peak equals Norm_Target, except that an all-zero raw signal SHALL remain all zeros.
5. THE Audio_Math SHALL keep every generated noise sample finite and within `[-0.95, 0.95]`.
6. THE Audio_Math SHALL keep the mean of a Brown_Noise buffer within `1e-3` of zero.

### Requirement 2: Seamless Loops

**User Story:** As a listener, I want the beds to loop with no click and no level dip, so that the soundscape stays continuous and calm.

#### Acceptance Criteria

1. WHEN `buildSeamlessLoop(raw, sampleRate)` is called with `raw` of length `round((LOOP_LEN_S + CROSSFADE_S) * sampleRate)` and a finite positive `sampleRate`, THE Audio_Math SHALL return a `Float32Array` of `round(LOOP_LEN_S * sampleRate)` samples using an equal-power cos/sin crossfade over Crossfade_Seconds.
2. THE Audio_Math SHALL keep the first and last samples of a Seamless_Loop within `SEAM_SAMPLE_TOL` of each other.
3. THE Audio_Math SHALL keep the short-window root-mean-square measured across the loop seam within `SEAM_RMS_TOL` of the loop-interior root-mean-square.
4. THE Audio_Math SHALL keep every Seamless_Loop sample finite and within `[-1, 1]`.
5. THE Soundscape SHALL build the Wind_Layer buffer as mono and the Creek_Layer buffer as stereo, each at the Sample_Rate of the Base_Context.

### Requirement 3: Provable Master Ceiling

**User Story:** As a listener, I want a guaranteed safe output level, so that the soundscape can never clip or blast.

#### Acceptance Criteria

1. WHEN `computeSafeMix(levels, muted)` is called, THE Audio_Math SHALL return `master`, `wind`, `creek`, and `birds` gains that are each finite and at least 0.
2. IF `muted` is true, THEN THE Audio_Math SHALL return a Safe_Mix whose every field is 0.
3. THE Audio_Math SHALL keep the worst-case total amplitude, defined as `master` times the sum over layers of the layer node gain times the layer peak bound, at or below Master_Ceiling for every `levels` in `[0, 1]^3`, with equality only when every Layer_Level equals 1.
4. THE Audio_Math SHALL fold the Delay_Steady_Gain into the bird peak bound used in the worst-case total, so the bird feedback delay is included in the Master_Ceiling guarantee.
5. THE Graph_Builder SHALL route the summed layers through the Compressor as a second safety stage with `makeupGain` fixed at 0 decibels so the Compressor never raises the level.

### Requirement 4: Frequency Bounds

**User Story:** As the author of the soundscape, I want every filter and oscillator frequency provably in range, so that no node is ever configured out of band.

#### Acceptance Criteria

1. WHEN `clampFrequency(hz, sampleRate)` is called, THE Audio_Math SHALL return a finite value within `[FREQ_MIN, min(FREQ_MAX, Nyquist_Margin)]`, and IF `hz` is non-finite THEN THE Audio_Math SHALL return `FREQ_MIN`.
2. THE Audio_Math SHALL keep every Wind_Cutoff value, over the full LFO phase, within `[220, 750]` Hz and inside the Frequency_Band below the Nyquist_Margin for every Sample_Rate in `[22050, 96000]`.
3. THE Audio_Math SHALL produce the Wind_Cutoff as a base offset `(WIND_CUTOFF_MAX + WIND_CUTOFF_MIN) / 2` plus a scaled sine of depth `(WIND_CUTOFF_MAX - WIND_CUTOFF_MIN) / 2`, so the realized sweep spans exactly `[220, 750]` Hz.
4. THE Audio_Math SHALL keep every Bird_Note frequency and the Creek_Layer filter frequency within the Frequency_Band and below the Nyquist_Margin for every Sample_Rate in `[22050, 96000]`.
5. THE Graph_Builder SHALL set every `BiquadFilterNode` frequency and every `OscillatorNode` frequency to a `clampFrequency` result.

### Requirement 5: Deterministic Bird Planner

**User Story:** As a listener, I want sparse, natural, non-repeating birdsong, so that the scene feels alive without demanding attention.

#### Acceptance Criteria

1. WHEN `planBirdPhrases(seed, horizonSec)` is called with `horizonSec` at least 0, THE Audio_Math SHALL return Bird_Phrases ordered by onset, with the first onset and every Inter_Onset_Interval within `[5, 14]` seconds, and every onset at or below `horizonSec`.
2. THE Audio_Math SHALL give each Bird_Phrase 2 or 3 Bird_Notes.
3. THE Audio_Math SHALL give each Bird_Note a frequency within `[2200, 4200]` Hz and an envelope that starts and ends at gain 0 with a `BIRD_ATTACK_S` rise, a `BIRD_RELEASE_S` fall, and a peak gain in `(0, 1]`.
4. WHEN `planBirdPhrases` is called twice with the same `seed` and `horizonSec`, THE Audio_Math SHALL return identical Bird_Phrases.
5. THE Audio_Math SHALL place each Bird_Phrase pan within `[-1, 1]`.
6. THE Soundscape SHALL schedule Bird_Phrases ahead of time using `AudioContext.currentTime` look-ahead and advance only a cursor over the planned phrases.

### Requirement 6: Feedback Stability

**User Story:** As a listener, I want the birdsong reverb-like tail to stay stable, so that it never builds up or rings.

#### Acceptance Criteria

1. THE Graph_Builder SHALL set the Delay_Feedback gain to a value at or below `0.45` and strictly below 1.
2. THE Audio_Math SHALL use `Delay_Steady_Gain = 1 / (1 - Delay_Feedback)` as the delay contribution in the bird peak bound.

### Requirement 7: Smooth Transitions

**User Story:** As a listener doing focused work, I want every volume and mute change to glide, so that nothing ever startles me.

#### Acceptance Criteria

1. WHEN the Soundscape changes any master, layer, mute, or micro-break control gain, THE Soundscape SHALL ramp the `AudioParam` with `setTargetAtTime` using Ramp_Tau after calling `cancelAndHoldAtTime` at the current time.
2. THE Audio_Math SHALL provide ramp helpers that never express a control change faster than Min_Ramp allows.
3. THE Soundscape SHALL change no control `AudioParam` with an immediate `setValueAtTime` step during normal operation.
4. THE Soundscape SHALL throttle Creek_Layer proximity and pan control updates to at most Param_Update_Rate using `setTargetAtTime`.

### Requirement 8: Creek Proximity and Pan

**User Story:** As a listener gliding past the creek, I want the water to rise as I approach and sit on the correct side, so that the soundscape matches what I see.

#### Acceptance Criteria

1. WHEN `creekControl(pose)` is called, THE Audio_Math SHALL return a `gainFactor` within `[0, 1]` that equals 1 at zero horizontal distance to `cxOf(pose.z)` and decreases monotonically to a floor by the far distance `CREEK_FAR`.
2. THE Audio_Math SHALL return a Creek_Control `pan` within `[-1, 1]` derived from the creek side relative to `pose.yaw`.
3. THE Audio_Math SHALL keep `gainFactor` and `pan` continuous in `pose.x`, `pose.z`, and `pose.yaw`.
4. IF any component of `pose` is non-finite, THEN THE Audio_Math SHALL return a `gainFactor` that is finite and within `[0, 1]` and a `pan` of 0.
5. WHILE the Soundscape_Status is `running`, THE Soundscape SHALL update the Creek_Layer gain and pan each frame from `creekControl` applied to the Camera_Pose, subject to the Param_Update_Rate throttle.

### Requirement 9: Soundscape API and Levels

**User Story:** As the author of the HUD (spec 05), I want a small API to unlock, mute, and set layer levels, so that I can control the soundscape without reaching into the audio graph.

#### Acceptance Criteria

1. THE Soundscape SHALL implement the Soundscape_API with `getState()`, `subscribe(listener)`, `unlock()`, `setMuted(muted)`, `setLayerLevel(layer, level)`, and `getLayerLevels()`.
2. WHEN `subscribe(listener)` is called, THE Soundscape SHALL return an unsubscribe function and deliver each later Soundscape_State change to the listener.
3. WHEN `setLayerLevel(layer, level)` is called with any real `level`, THE Soundscape SHALL store a value clamped to `[0, 1]` for that layer and reflect it in `getLayerLevels()`.
4. WHEN `getState()` is called, THE Soundscape SHALL return the Soundscape_Status, the muted flag, the Layer_Levels, and the Sample_Rate, with the Sample_Rate equal to 0 while the status is `locked`.
5. THE Orchestrator SHALL keep the Soundscape_API in a module-scope variable for the spec 05 factory and SHALL keep the `AppContract` fields and the `getMetrics` fields identical to spec 01.

### Requirement 10: Autoplay-Safe Lifecycle

**User Story:** As a visitor, I want sound to begin only after I interact, so that the page never autoplays audio or logs autoplay warnings.

#### Acceptance Criteria

1. WHILE no `unlock()` has been called, THE Soundscape SHALL not construct an `AudioContext` and SHALL report the status `locked`.
2. WHEN `unlock()` is called while the status is `locked`, THE Soundscape SHALL construct the `AudioContext`, generate the loop buffers, wire the graph through the Graph_Builder, resume the context, and move through `starting` to `running`.
3. WHEN `document.hidden` becomes true while the status is `running`, THE Soundscape SHALL suspend the context and report the status `suspended`.
4. WHEN the page becomes visible while the status is `suspended`, THE Soundscape SHALL resume the context and report the status `running` only IF it was `running` before suspension and the muted flag is false.
5. WHEN `setMuted(true)` is called, THE Soundscape SHALL ramp the master gain to 0 while keeping the sources running, and WHEN `setMuted(false)` is called, THE Soundscape SHALL ramp the master gain back to the Safe_Mix master.
6. IF the context reports `statechange` to `suspended` or an interruption, THEN THE Soundscape SHALL track the state and resume only under the Requirement 10.4 condition.
7. IF `window.AudioContext` is unavailable or its constructor throws, THEN THE Soundscape SHALL log one `console.warn`, remain `locked`, and keep `update`, `setMuted`, and `setLayerLevel` as safe no-ops.
8. WHEN `dispose()` is called, THE Soundscape SHALL stop the sources and close the context, and a second `dispose()` call SHALL have no effect.

### Requirement 11: Experience Integration

**User Story:** As a listener taking a Micro-Break, I want the soundscape to soften and then restore gently, so that the pause feels restful.

#### Acceptance Criteria

1. THE Soundscape SHALL consume the Experience_API passed from `boot()` and SHALL NOT import the Orchestrator module.
2. WHEN a `microbreak-phase` Experience_Event names the `still` or `swell` phase, THE Soundscape SHALL ease the Creek_Layer and Bird_Layer budgets down and let the Wind_Layer breathe, using the long time constant `MB_DUCK_TAU`.
3. WHEN a `microbreak-complete` or `microbreak-cancel` Experience_Event arrives, THE Soundscape SHALL restore the layer budgets with the long time constant `MB_DUCK_TAU` and MAY add one soft, slow bird phrase as a non-alarming completion cue.
4. WHEN a `reduced-motion` Experience_Event arrives, THE Soundscape SHALL leave the audio mix unchanged.
5. WHILE the Soundscape_Status is `locked`, THE Soundscape SHALL ignore Experience_Events without error.

### Requirement 12: Orchestrator Wiring and Per-Frame Update

**User Story:** As the Orchestrator, I want to create and drive the soundscape without changing the app contract, so that the audio layer integrates cleanly.

#### Acceptance Criteria

1. WHEN the Orchestrator boots, THE Orchestrator SHALL create the Soundscape as `locked`, pass it the Experience_API and a Camera_Pose accessor, and keep its Soundscape_API in a module-scope variable.
2. WHILE the user loop runs, THE Orchestrator SHALL call `update(dt, pose)` on every `stepFrame` with the Frame_Delta and the current Camera_Pose.
3. WHEN `update(dt, pose)` is called while the status is `locked` or with a non-finite or non-positive `dt`, THE Soundscape SHALL make no audio change.
4. WHEN the page is hidden without being persisted, THE Orchestrator SHALL call `dispose()` on the Soundscape as part of its existing `pagehide` disposer.
5. THE Orchestrator SHALL add nothing to `window.__app`.

### Requirement 13: Context-Agnostic Graph and Headless Verification

**User Story:** As a release engineer, I want to verify the soundscape headlessly, so that level-safety and autoplay regressions are caught without a display.

#### Acceptance Criteria

1. THE Graph_Builder SHALL accept any Base_Context and SHALL use only `AudioBufferSourceNode`, `BiquadFilterNode`, `GainNode`, `StereoPannerNode`, `DelayNode`, `OscillatorNode`, and `DynamicsCompressorNode`, with no `ScriptProcessorNode` and no `AudioWorklet`.
2. WHEN the Audio_Verifier loads the built page before any gesture, THE Audio_Verifier SHALL fail IF an `AudioContext` exists or any console warning fired.
3. WHEN the Audio_Verifier dispatches a synthetic gesture and calls `unlock()`, THE Audio_Verifier SHALL fail IF the Soundscape_Status is not `running`.
4. WHEN the Audio_Verifier renders the Graph_Builder into an `OfflineAudioContext` for at least 3 seconds, THE Audio_Verifier SHALL fail IF the rendered peak exceeds `0.85` plus a `0.02` margin, any sample is NaN, or any single layer is silent when soloed.
5. THE Orchestrator build SHALL keep `dist/index.html` at or below 1,048,576 bytes with zero external asset references.
