# Requirements Document

## Introduction

Spec 06 lets the viewer change the time of day, the weather and the wind strength of Little Nature, the same way they might choose a window to sit by. Every change moves slowly (seconds to tens of seconds) to protect Soft Fascination. With no input the scene stays as it is today: clear, golden hour with the sun at 16° elevation, gentle wind. The environment drives lights, sky, fog, exposure, the PMREM environment, night elements (moon, stars, fireflies), weather elements (clouds, mist, rain streaks, creek ripples, wet surfaces), wind on flora and fauna, and the soundscape (bird activity, wind bed, rain and crickets) while keeping the 0.85 audio ceiling and the triangle and draw-call budgets. Spec 07 (HUD) will bind to the Environment_API; this spec defines that API and a URL query preview but no UI.

## Glossary

- **Environment_Model**: the pure state in `src/math/environment.ts`: current Channels for hours, overcast, mist, rain, wind and wetness, plus the Targets, the Auto_Mode and the day-cycle anchor.
- **Channel**: a value with a velocity, advanced each frame toward a target with a velocity limit and an acceleration limit.
- **Arrival_Frame**: the frame on which a Channel reaches its target exactly and its velocity is set to 0.
- **Targets**: the hours, Weather_Preset and wind strength the Environment_Model moves toward.
- **Time_Preset**: one of `dawn` (6.2 h), `morning` (9 h), `noon` (12 h), `golden-hour` (17.00298 h), `dusk` (18.4 h), `night` (23 h).
- **Weather_Preset**: one of `clear`, `overcast`, `mist`, `rain`.
- **Mood**: one of `golden-calm`, `fresh-morning`, `misty-dawn`, `soft-rain`, `quiet-night`, `living-day`; each names a Time_Preset, a Weather_Preset, a wind strength and an Auto_Mode.
- **Auto_Mode**: `off`, `real-clock` (hours follow the local wall clock) or `day-cycle` (24 h in 1,440 s).
- **Time_Band**: the named range of hours that contains the current hours: night [20, 5), dawn [5, 7.5), morning [7.5, 11), noon [11, 15), golden-hour [15, 18), dusk [18, 20).
- **Default_Environment**: hours 17.00298 (sun 16° elevation, 215° azimuth), Weather_Preset `clear`, wind strength 0.5, Auto_Mode `off`.
- **Look_Deriver**: `deriveLook` in `src/math/environmentLook.ts`, the pure map from the Environment_Model state to the Environment_Look.
- **Environment_Look**: the derived visual parameters: sun and key light, hemisphere, fog, exposure, environment intensity, sky uniforms, visibilities of stars, fireflies and daylight fauna, treeline tint, rim color, rain streak alpha, ripple strength, wetness, wind gains.
- **Key_Light**: the single shadow-casting directional light; the sun while the sun elevation is above -5° and the moon otherwise.
- **Environment_Controller**: `createEnvironment` in `src/scene/environment.ts`, which advances the Environment_Model each frame, applies the Environment_Look to the scene, drives the PMREM re-bake and the soundscape, and implements the Environment_API.
- **Environment_API**: the interface handed from `boot()` to spec 07: `getState`, `subscribe`, `setTimeOfDay`, `setWeather`, `setWind`, `setAutoMode`, `applyMood`.
- **Environment_Event**: one of `targets-changed`, `auto-mode-changed`, `transition-start`, `transition-end`, `band-changed`.
- **Exposure_Compositor**: `composeExposure(envExposure, rigExposure)`, the final renderer exposure written by `main.ts`.
- **Rig_Exposure**: the exposure the ambient rig computes (micro-break swell, cancel ease, Fade_Cut), 0.72 at rest.
- **Environment_Map**: the PMREM texture baked from the sky and bound as `scene.environment` and as the water `envMap`.
- **Rebake_Throttle**: `needsRebake`, which decides when the Environment_Map is baked again.
- **Wind_Strength**: the wind Channel value in [0, 1].
- **Wind_Field**: `windAt` and `windAtStrength` in `src/math/motion.ts` and the matching GLSL in `src/scene/wind.ts`.
- **Rain_Streaks**: the camera-anchored `LineSegments` drawn by `src/scene/weatherFx.ts`.
- **Safe_Mix**: `computeSafeMix` in `src/math/audioMath.ts`, extended with rain and cricket gains and an `EnvAudio` input.
- **EnvAudio**: `{ windFactor, rain, night }` derived from the Environment_Model for the soundscape.
- **Weather_Audio**: `generateRainLoop` and `generateCricketLoop` in `src/math/weatherAudio.ts`.
- **Soundscape**: the spec 04 / 04b procedural soundscape in `src/audio/soundscape.ts`.
- **Query_Parser**: `parseEnvironmentQuery` in `src/math/environment.ts`.
- **Orchestrator**: `src/main.ts`.
- **App_Contract**: `window.__app`.
- **WebGL_Verifier**: `scripts/verify-webgl.mjs` (default run and `--budget` run).
- **Audio_Verifier**: `scripts/verify-audio.mjs`.

## Requirements

### Requirement 1: Environment state and transitions

**User Story:** As a viewer, I want every environment change to unfold slowly and smoothly, so that the scene never startles me.

#### Acceptance Criteria

1. THE Environment_Model SHALL hold hours in [0, 24) and overcast, mist, rain, wind and wetness values in [0, 1], each as a Channel with a finite velocity.
2. WHEN a Channel is advanced by a frame delta dt in [0, 0.05] s, THE Environment_Model SHALL change the Channel value by at most the Channel velocity limit times dt (hours 0.5 h/s, weather 0.05 /s, wind 0.05 /s, wetness 1/45 /s rising and 1/120 /s falling).
3. WHEN a Channel is advanced on a frame that is not an Arrival_Frame, THE Environment_Model SHALL change the Channel velocity by at most the Channel acceleration limit times dt (hours 0.1 h/s², weather 0.01 /s², wind 0.02 /s², wetness 0.005 /s²).
4. WHEN a Channel starts at rest with a fixed target, THE Environment_Model SHALL move the Channel value monotonically toward the target without passing the target and SHALL reach the target exactly within |distance| / vMax + vMax / aMax + 1 seconds.
5. WHEN a Target changes while a Channel is moving, THE Environment_Model SHALL continue from the current value and velocity within the rate and acceleration limits of criteria 2 and 3.
6. THE Environment_Model SHALL advance the hours Channel along the shortest circular arc to the target and SHALL move forward on an exact 12 h tie.
7. THE Environment_Model SHALL set the wetness target to the current rain value.
8. IF dt is non-finite or negative, THEN THE Environment_Model SHALL treat dt as 0 and leave every Channel unchanged.
9. THE Environment_Model SHALL produce identical results for identical inputs.

### Requirement 2: Presets, moods and the default

**User Story:** As a viewer, I want named times, weathers and moods, and an unchanged scene when I do nothing, so that the experience stays passive first.

#### Acceptance Criteria

1. THE Environment_Model SHALL map each Time_Preset to its hours as defined in the Glossary.
2. THE Environment_Model SHALL map each Weather_Preset to one-hot weather targets: `clear` to overcast 0, mist 0, rain 0; `overcast`, `mist` and `rain` to 1 on their own Channel and 0 on the other two.
3. WHEN the Orchestrator boots without an environment query, THE Environment_Controller SHALL start at rest on the Default_Environment.
4. WHILE the Environment_Model is at rest on the Default_Environment, THE Look_Deriver SHALL produce today's constants within 1e-9: sun intensity 2.4 and color `0xffd9a8` at 16° elevation and 215° azimuth, hemisphere 0.9 with `0xa9c8f0` and `0x5c7a3c`, fog `0xb9c9a8` with density 0.0065, exposure 0.72, environment intensity 0.35, water environment intensity 0.22, turbidity 4, rayleigh 2.2, mie 0.006, mie directional G 0.82, cloud coverage 0.4, cloud density 0.4, wind amplitude gain 1, wind rate 1, treeline tint 1, shadow intensity 1.
5. THE Environment_Model SHALL map each Mood to its bundle: `golden-calm` (golden-hour, clear, 0.5, off), `fresh-morning` (morning, clear, 0.35, off), `misty-dawn` (dawn, mist, 0.15, off), `soft-rain` (morning, rain, 0.3, off), `quiet-night` (night, clear, 0.2, off), `living-day` (current hours, clear, 0.5, day-cycle).
6. THE Environment_Model SHALL provide type guards that return true exactly for the listed Time_Preset, Weather_Preset, Auto_Mode and Mood literals.

### Requirement 3: Automatic time modes

**User Story:** As a viewer, I want the scene to follow the real clock or a slow day cycle, so that time passes without my input.

#### Acceptance Criteria

1. WHILE the Auto_Mode is `real-clock`, THE Environment_Model SHALL set the hours target to the local wall-clock hours on every frame.
2. WHILE the Auto_Mode is `day-cycle`, THE Environment_Model SHALL advance the hours target forward by 24 h per 1,440 s of accumulated frame time, starting from the hours value at the moment the mode started.
3. THE Environment_Model SHALL compute the real-clock and day-cycle targets so that the circular arc between two targets equals the elapsed time (real clock) or 24 h times the elapsed time over 1,440 s (day cycle), with no jump at the 24 h wrap.
4. WHEN an Auto_Mode starts, THE Environment_Model SHALL move the hours Channel to the new target within the hours limits of Requirement 1.
5. WHEN `setTimeOfDay` is called while the Auto_Mode is not `off`, THE Environment_Controller SHALL set the Auto_Mode to `off`.
6. IF the wall-clock hours are non-finite, THEN THE Environment_Model SHALL keep the previous hours target.

### Requirement 4: Time-of-day rendering

**User Story:** As a viewer, I want the light, sky and air to follow the time of day, so that each time feels like a real moment outdoors.

#### Acceptance Criteria

1. THE Look_Deriver SHALL compute the sun elevation as 62° times sin(π (hours - 6) / 12) and the sun azimuth as 215° + 15° times (hours - 17.00298), wrapped to [0°, 360°).
2. THE Look_Deriver SHALL interpolate key light intensity and color, hemisphere intensity and colors, fog color, exposure, environment intensity, turbidity, rayleigh and mie over the sun elevation from the eight keyframes at -18°, -10°, -5°, 0°, 6°, 16°, 35° and 62°, returning each keyframe value exactly at its elevation.
3. THE Look_Deriver SHALL produce a unit-length key light direction and a unit-length sky sun direction for any state.
4. THE Look_Deriver SHALL keep, for any state, key light intensity in [0, 3.2], shadow intensity in [0.25, 1], hemisphere intensity in [0.14, 1.15], every color channel in [0, 1], fog density in [0.0065, 0.0286], exposure in [0.68, 0.85], environment intensity in [0.084, 0.40], turbidity in [2.5, 12], rayleigh in [0.9, 3.0], mie in [0.004, 0.018], cloud coverage in [0.4, 0.95] and cloud density in [0.4, 0.8].
5. THE Look_Deriver SHALL change every scalar look parameter continuously with the hours, including across the 24 h wrap.
6. THE Environment_Controller SHALL write the Environment_Look to the Sky uniforms, the Key_Light, the hemisphere light, the fog, `scene.environmentIntensity` and the water environment intensity on every frame without allocating objects.
7. THE Environment_Controller SHALL place the Key_Light at 90 units along the key light direction so that shadows follow the sun or the moon.
8. THE Environment_Controller SHALL advance the Sky cloud time by dt times (0.5 + 1.0 times Wind_Strength) on every frame.

### Requirement 5: Exposure composition

**User Story:** As a viewer, I want the micro-break swell and the fade cut to keep working at every time of day, so that the rig and the environment never fight over exposure.

#### Acceptance Criteria

1. THE Exposure_Compositor SHALL return clamp(envExposure times Rig_Exposure / 0.72, 0.05, 1.0).
2. THE Exposure_Compositor SHALL return the environment exposure when the Rig_Exposure equals 0.72.
3. THE Exposure_Compositor SHALL be monotone non-decreasing in each argument.
4. IF the Rig_Exposure is non-finite, THEN THE Exposure_Compositor SHALL use 0.72 in its place.
5. THE ambient rig SHALL expose the Rig_Exposure as `rigExposure` and SHALL leave `renderer.toneMappingExposure` to the Orchestrator.
6. WHEN a frame is stepped, THE Orchestrator SHALL write the Exposure_Compositor result to `renderer.toneMappingExposure` after the rig and the Environment_Controller have updated.

### Requirement 6: Night

**User Story:** As a viewer, I want a dark but readable night with a moon, stars and fireflies, so that night feels calm instead of black.

#### Acceptance Criteria

1. WHILE the sun elevation is at or below -5°, THE Look_Deriver SHALL use the moon as the Key_Light with color `0x9fb4d8`, a fixed direction at 38° elevation and 35° azimuth, and an intensity of at most 0.35 times (1 - 0.7 times the overcast factor).
2. WHEN the sun elevation equals -5°, THE Look_Deriver SHALL return a sun intensity of 0 and a moon intensity of 0.
3. THE Environment_Controller SHALL keep Key_Light shadows enabled for the moon.
4. THE Look_Deriver SHALL compute the star visibility as (1 - smoothstep(-12°, -4°, elevation)) times (1 - overcast factor) times (1 - mist factor).
5. THE Environment_Controller SHALL draw stars as one camera-anchored `Points` object of 1,600 points at High and the first 800 at Low, with no texture, and SHALL hide the object while the star visibility is 0.
6. THE Look_Deriver SHALL compute the firefly visibility as (1 - smoothstep(-8°, -1°, elevation)) times (1 - rain).
7. THE Environment_Controller SHALL draw 64 fireflies as one additive `Points` object whose speed is at most 0.3 units per motion second and whose glow is in [0, 1], and SHALL hide the object while the firefly visibility is 0.
8. THE Look_Deriver SHALL compute the daylight factor as smoothstep(-4°, 6°, elevation) times (1 - rain), and THE Environment_Controller SHALL scale the motes' brightness and the butterflies' visible count by the daylight factor.
9. THE Environment_Controller SHALL tint the unlit treeline by the ratio of the current fog color to the default fog color, clamped per channel to [0, 1.25].
10. THE Environment_Controller SHALL set the Low water rim color to the current hemisphere sky color.

### Requirement 7: Environment map re-bake

**User Story:** As a viewer, I want reflections and ambient light to follow the moving sun without visible pops, so that the scene stays coherent.

#### Acceptance Criteria

1. THE Environment_Controller SHALL bake the Environment_Map in place into one reused PMREM render target, so that the `scene.environment` texture object stays the same across bakes.
2. THE Rebake_Throttle SHALL return true only when at least 0.5 s passed since the last bake.
3. WHEN at least 0.5 s passed since the last bake and the sun direction moved at least 1.0°, or turbidity moved at least 0.2, rayleigh at least 0.05, mie at least 0.0005, or cloud coverage or density at least 0.03, THE Rebake_Throttle SHALL return true.
4. WHEN every Channel is at rest and the baked sky parameters differ from the current ones, THE Rebake_Throttle SHALL return true once the interval of criterion 2 has passed.
5. THE Rebake_Throttle SHALL return false when the baked and current sky parameters are identical.
6. THE water material SHALL use the same Environment_Map texture object after every bake.
7. IF a bake throws, THEN THE Environment_Controller SHALL keep the previous Environment_Map, log one warning, and stop re-baking for the session.
8. THE Orchestrator SHALL report the number of completed bakes as `envBakes` in `getMetrics()`.

### Requirement 8: Overcast, mist and clouds

**User Story:** As a viewer, I want soft grey days and misty mornings, so that I can choose a quieter mood.

#### Acceptance Criteria

1. THE Look_Deriver SHALL compute the overcast factor as clamp01(overcast + 0.8 rain + 0.3 mist) and the mist factor as clamp01(mist + 0.3 rain).
2. THE Look_Deriver SHALL scale the sun intensity by (1 - 0.75 times the overcast factor), the shadow intensity to (1 - 0.75 times the overcast factor), and the hemisphere intensity by (1 + 0.15 times the overcast factor).
3. THE Look_Deriver SHALL desaturate the key light color by 0.5, the hemisphere colors by 0.55 and the fog color by 0.5, each times the overcast factor.
4. THE Look_Deriver SHALL compute the fog density as 0.0065 times (1 + 0.6 times the overcast factor + 2.8 times the mist factor).
5. THE Look_Deriver SHALL raise turbidity by 6 times the overcast factor, scale rayleigh by (1 - 0.4 times the overcast factor), scale mie by (1 + the overcast factor), and set the cloud coverage to min(0.95, 0.4 + 0.5 times the overcast factor + 0.1 times the mist factor) and the cloud density to 0.4 + 0.4 times the overcast factor.
6. THE Environment_Controller SHALL render clouds only through the existing Sky cloud uniforms, adding no geometry.

### Requirement 9: Gentle rain

**User Story:** As a viewer, I want gentle rain with streaks, creek ripples and wet surfaces, so that rain feels restful and real.

#### Acceptance Criteria

1. THE Environment_Controller SHALL draw Rain_Streaks as one `LineSegments` object of 3,000 streaks at High and the first 1,200 at Low, animated in the vertex shader inside a 30 x 16 x 30 unit box wrapped around the camera.
2. THE Rain_Streaks SHALL use an alpha of 0.32 times rain, a transparent material with depth writes off, and a slant along the wind direction scaled by the wind amplitude gain.
3. WHILE rain is below 0.01, THE Environment_Controller SHALL hide the Rain_Streaks.
4. THE creek water material SHALL add a rain-ring normal perturbation scaled by a ripple uniform equal to rain, compiled into the material in every weather so that a weather change triggers no shader recompile.
5. THE Environment_Controller SHALL lower roughness with wetness (terrain from 0.95 to 0.70; rocks and pebbles by up to 0.30 with a floor of 0.35; bark by up to 0.20) and SHALL darken albedo by up to 12 % at wetness 1.
6. WHILE the motion scale is below 1, THE Rain_Streaks SHALL fall at (0.5 + 0.5 times the motion scale) of their normal speed.

### Requirement 10: Wind strength on flora and fauna

**User Story:** As a viewer, I want to choose between calm and breezy, so that the motion matches my mood without ever looking frantic.

#### Acceptance Criteria

1. THE Wind_Field SHALL scale the wind displacement by the amplitude gain 0.25 + 1.5 times Wind_Strength through one shared uniform used by the canopy, grass and flower materials, including the canopy flutter.
2. THE Wind_Field SHALL advance the wind phase by the motion-clock delta times the rate gain 0.8 + 0.4 times Wind_Strength, so that the phase is continuous.
3. THE Wind_Field SHALL bound `windAt` by WIND_BASE_MAX = 0.23 and `windAtStrength` by WIND_MAX = 0.4025 for any strength.
4. THE Wind_Field SHALL keep the peak horizontal tip speed 0.191 times the amplitude gain times the rate gain at or below the comfort cap WIND_TIP_SPEED_MAX = 0.45 units per motion second.
5. WHILE the motion scale m is below 1, THE Wind_Field SHALL multiply the visual amplitude by 0.5 + 0.5 m in addition to the slowed motion clock.
6. THE Environment_Controller SHALL keep 90 falling leaves in the pool, the first 60 identical to today's, with an active count of round(30 + 60 times Wind_Strength).
7. WHEN a falling leaf respawns, THE Environment_Controller SHALL update the leaf's active flag and set its sway gain to 0.7 + 0.6 times Wind_Strength, so that no leaf pops or jumps.
8. THE Environment_Controller SHALL keep every falling leaf at or below 1.2 units per motion second at any Wind_Strength.
9. THE Environment_Controller SHALL show 9 butterflies while Wind_Strength is at or below 0.6 with full daylight and no rain, decreasing to 3 at Wind_Strength 1, and SHALL ease each butterfly's scale at no more than 0.5 per second.
10. THE Environment_Controller SHALL lower the butterflies by 0.1 times smoothstep(0.6, 1, Wind_Strength) while keeping a ground clearance of at least 0.1.

### Requirement 11: Soundscape follows the environment

**User Story:** As a listener, I want birds, wind and night sounds to match what I see, so that sight and sound agree.

#### Acceptance Criteria

1. THE Environment_Model SHALL map the Time_Band to a bird activity: dawn to `dawn`; morning, noon and golden-hour to `day`; dusk to `dusk`; night to `night`.
2. WHEN the bird activity of the current hours changes, THE Environment_Controller SHALL call `setBirdActivity` once with the new activity.
3. THE Environment_Controller SHALL derive EnvAudio with windFactor 0.4 + 1.2 times Wind_Strength, rain equal to the rain value, and night equal to 1 - smoothstep(-12°, -2°, sun elevation).
4. WHEN any EnvAudio field changed by more than 0.002 and at least 0.25 s passed since the last push, THE Environment_Controller SHALL pass the EnvAudio to the Soundscape.
5. WHEN the Soundscape receives an EnvAudio while unlocked, THE Soundscape SHALL ramp every affected layer gain with a time constant of 1.0 s.
6. WHEN the Soundscape receives an EnvAudio, THE Soundscape SHALL move both wind filter bases to 485 Hz times (0.8 + 0.4 times Wind_Strength), clamped to the frequency band, with the same 1.0 s time constant.
7. WHILE the Soundscape is locked, THE Soundscape SHALL record the EnvAudio and the bird activity and SHALL apply both at unlock.
8. WHILE a micro-break is in its `still` or `swell` phase, THE Soundscape SHALL duck the rain layer to 0.4 times and the cricket layer to 0.2 times their targets.

### Requirement 12: Rain and cricket synthesis

**User Story:** As a listener, I want soft rain and distant crickets made in code, so that the app stays asset-free.

#### Acceptance Criteria

1. THE Weather_Audio SHALL generate a 6 s seamless stereo rain loop from band-limited pink noise and damped-sine droplets at 1.8 to 4.8 kHz at 35 droplets per second per channel.
2. THE Weather_Audio SHALL generate an 8 s stereo cricket loop of 3 crickets with carriers at 3.9 to 4.7 kHz, 3 or 4 pulses of 12 to 18 ms per chirp, and an integer number of chirps per loop.
3. THE Weather_Audio SHALL keep every sample finite with an absolute value of at most 0.95 and a loop wrap step of at most SEAM_SAMPLE_TOL.
4. THE Weather_Audio SHALL pass every synthesized frequency through `clampFrequency` for the context sample rate.
5. THE Weather_Audio SHALL return identical buffers for identical seed and sample rate.
6. IF the sample rate is not finite and positive, THEN THE Weather_Audio SHALL throw a RangeError.
7. THE Soundscape SHALL play each loop through its own gain node into the master gain and SHALL start, stop and disconnect both with the other looped sources.

### Requirement 13: Audio ceiling with environment layers

**User Story:** As a listener, I want rain and crickets without any risk of loud spikes, so that the 0.85 ceiling stays provable.

#### Acceptance Criteria

1. THE Safe_Mix SHALL give rain a share of 0.5 times rain of the combined wind and creek budget and scale the wind and creek gains by (1 - that share).
2. THE Safe_Mix SHALL give crickets a share of 0.6 times night of the bird budget and scale the bird gain by (1 - that share).
3. THE Safe_Mix SHALL scale the wind slider level by windFactor clamped to [0.4, 1.6], capped at an effective level of 1.
4. THE Safe_Mix SHALL scale the bird gain by (1 - 0.6 times rain) and the cricket gain by (1 - 0.8 times rain).
5. THE Safe_Mix SHALL keep the worst-case amplitude, including rain times RAIN_PEAK and crickets times CRICKET_PEAK, at or below 0.85 for any levels, any mute flag and any EnvAudio.
6. WHEN the EnvAudio is the default (windFactor 1, rain 0, night 0), THE Safe_Mix SHALL return today's wind, creek and bird gains exactly and rain and cricket gains of 0.
7. IF any EnvAudio field is non-finite, THEN THE Safe_Mix SHALL treat windFactor as 1 and rain and night as 0.

### Requirement 14: Environment API for spec 07

**User Story:** As the spec 07 HUD, I want a small, validated API with events, so that I can bind controls without touching scene internals.

#### Acceptance Criteria

1. THE Orchestrator SHALL export the Environment_API from `boot()` as the module-scope `environment` handle and SHALL keep the Environment_API off the App_Contract.
2. WHEN `setTimeOfDay` receives a Time_Preset or finite hours, THE Environment_Controller SHALL set the hours target to the preset hours or to the hours wrapped into [0, 24).
3. WHEN `setWeather` receives a Weather_Preset, THE Environment_Controller SHALL set the weather target.
4. WHEN `setWind` receives a finite number, THE Environment_Controller SHALL set the wind target to the number clamped to [0, 1].
5. WHEN `setAutoMode` receives an Auto_Mode, THE Environment_Controller SHALL switch to the Auto_Mode.
6. WHEN `applyMood` receives a Mood, THE Environment_Controller SHALL set the Targets and the Auto_Mode of the Mood bundle.
7. IF a setter receives an invalid or non-finite value, THEN THE Environment_Controller SHALL ignore the call without a warning.
8. WHEN the Targets change, THE Environment_Controller SHALL emit `targets-changed`, and WHEN the Auto_Mode changes, THE Environment_Controller SHALL emit `auto-mode-changed`.
9. WHEN a Channel leaves rest after all were at rest, THE Environment_Controller SHALL emit `transition-start`, and WHEN all Channels reach rest, THE Environment_Controller SHALL emit `transition-end`.
10. WHEN the Time_Band of the current hours changes, THE Environment_Controller SHALL emit `band-changed` with the new band.
11. THE Environment_Controller SHALL return from `getState` the current hours, Time_Band, sun elevation, weather values with clear = 1 - max(overcast, mist, rain), Wind_Strength, wetness, Targets, Auto_Mode, a transitioning flag and the bird activity.
12. THE App_Contract SHALL provide `setMood(mood)`, which calls `applyMood` for a valid Mood and ignores any other value.
13. WHEN the Environment_Controller is disposed, THE Environment_Controller SHALL remove every listener and free the rain, stars, fireflies and bake resources, and repeated calls SHALL have no effect.

### Requirement 15: URL query preview

**User Story:** As a viewer before the HUD exists, I want to try presets with a URL, so that I can preview moods now.

#### Acceptance Criteria

1. WHEN the page URL contains `time`, `weather`, `wind`, `auto` or `mood` query keys, THE Orchestrator SHALL pass the Query_Parser result to the Environment_Controller as the initial state at rest.
2. THE Query_Parser SHALL accept `time` as a Time_Preset or a decimal number in [0, 24), `weather` as a Weather_Preset, `wind` as a decimal number in [0, 1], `auto` as an Auto_Mode, and `mood` as a Mood applied before the other keys.
3. IF a query key is invalid, THEN THE Query_Parser SHALL ignore that key and keep the default for it.
4. THE Query_Parser SHALL return a valid result for any input string.
5. THE Query_Parser SHALL return the same query after formatting a canonical query and parsing the result (round trip).
6. WHERE the query sets `auto=real-clock`, THE Orchestrator SHALL start the hours at the wall-clock hours.

### Requirement 16: Performance and budgets

**User Story:** As a viewer on modest hardware, I want the new environment to cost almost nothing, so that frame rate and download size stay as they are.

#### Acceptance Criteria

1. THE Environment_Controller SHALL perform no object allocation on the per-frame path except at most one EnvAudio per 0.25 s.
2. THE Orchestrator SHALL keep every frame within 800,000 triangles and 32 draw calls at High and 260,000 triangles and 20 draw calls at Low for every Time_Preset, Weather_Preset and transition frame.
3. THE Environment_Controller SHALL draw rain, stars and fireflies with line and point primitives that add 0 triangles.
4. WHEN the WebGL_Verifier runs in `--budget` mode, THE WebGL_Verifier SHALL fail if any preset's High p95 frame time exceeds the default p95 by more than max(1.0 ms, 10 %), if a time transition's p95 exceeds the default p95 by more than max(1.5 ms, 15 %), or if the median bake time exceeds 4 ms.
5. THE build SHALL keep `dist/index.html` at or below 800 KB and SHALL make zero external requests.

### Requirement 17: Verification

**User Story:** As a maintainer, I want headless checks for every preset, transition and new sound, so that regressions are caught automatically.

#### Acceptance Criteria

1. WHEN the WebGL_Verifier runs, THE WebGL_Verifier SHALL render each Time_Preset and each Weather_Preset through the URL query at High and the `night` and `rain` presets at Low, and SHALL fail on a near-uniform frame, a budget overrun, or any WebGL or GLSL error or warning.
2. WHEN the WebGL_Verifier renders the `night` preset, THE WebGL_Verifier SHALL fail if the mean frame luma is below 14 of 255.
3. WHEN the WebGL_Verifier renders the `rain` preset, THE WebGL_Verifier SHALL fail if fewer than 1,000 line primitives are drawn or if the upper part of the frame does not change between two steps.
4. WHEN the WebGL_Verifier runs, THE WebGL_Verifier SHALL check that the default boot keeps the exposure at 0.72 at the Window_View within 1e-6.
5. WHEN the WebGL_Verifier steps a `setMood('quiet-night')` transition from the default at 50 ms per frame for 40 s with the loop stopped, THE WebGL_Verifier SHALL fail if any frame-to-frame mean luma change exceeds 2.0 of 255.
6. WHEN a bake happens during that transition, THE WebGL_Verifier SHALL fail if the bake frame's luma change exceeds 2 times the largest change of the four neighboring non-bake frames plus 0.5.
7. WHEN the Audio_Verifier runs, THE Audio_Verifier SHALL render the full mix at the worst-case environment (rain 1, night 1, wind strength 1, all sliders 1) and solos of the rain and cricket layers, and SHALL fail on a peak above 0.87, any NaN or Infinity, or a silent solo.
