# Requirements Document

## Introduction

Ambient Camera and Biophilia adds the passive exploration camera and the experience controller of Little Nature on top of spec 01-core-scene-terrain and spec 02-procedural-flora-fauna. On load the viewer glides slowly along a smoothed spline that stays inside the camera corridor proven by spec 02, with rate-limited, roll-free view changes, optional subtle pointer parallax, a pause API, a stationary Prospect-Refuge window view for `prefers-reduced-motion: reduce`, and a 90-second Micro-Break with a soft exposure swell. All path, speed, view and timeline math is pure and property-tested; the rig only applies the results to the `PerspectiveCamera` and the renderer exposure. The `window.__app` contract keeps its shape, and the headless verifier keeps its manual camera poses.

## Glossary

- **Camera_Math**: The pure module `src/math/cameraMath.ts` that builds the closed camera spline, its arc-length table, the cruise speed profile and the path guards. It imports only from `src/math/`.
- **Rig_Math**: The pure module `src/math/rigMath.ts` that advances the rig state (glide, view follower, pointer parallax, reduced-motion transition, exposure) by one frame delta.
- **Micro_Break_Timeline**: The pure module `src/math/microBreak.ts` that advances the 90-second Micro_Break phases and its exposure curve.
- **Ambient_Rig**: The module `src/camera/ambientRig.ts` that owns the rig state, reads pointer input and the reduced-motion preference, writes the camera pose and exposure, and implements the Experience_API.
- **Orchestrator**: The module `src/main.ts` that owns `stepFrame`, the animation loop and `window.__app` (spec 01).
- **Verifier**: The headless script `scripts/verify-webgl.mjs`.
- **Corridor_Polyline**: The closed polyline through the 20 `CORRIDOR_POINTS` of spec 02.
- **Spline_Knots**: The 40 points the camera spline passes through: the 20 corridor control points in order, each followed by the midpoint of the corridor segment to the next control point.
- **Camera_Spline**: The closed centripetal Catmull-Rom spline (alpha 0.5) through the Spline_Knots.
- **Arc_Length**: The 3D distance s along the Camera_Spline from knot 0, in [0, Spline_Length).
- **Spline_Length**: The total Arc_Length of the closed Camera_Spline (about 323.6 units).
- **Arc_Fraction**: u = s / Spline_Length, in [0, 1).
- **Frame_Delta**: The frame delta dt in seconds computed by the Orchestrator `stepFrame`, clamped to [0, 0.05].
- **Refuge_Segment**: The Arc_Length interval between the first and the last consecutive sheltered corridor control points (control points 3 to 6).
- **Prospect_Segment**: Every Arc_Length outside the Refuge_Segment.
- **Cruise_Speed**: The glide speed at full Glide_Gain for an Arc_Length: 0.65 units per second on Prospect_Segments and 0.50 units per second on the Refuge_Segment.
- **Glide_Gain**: A value in [0, 1] that multiplies the Cruise_Speed; 0 means the camera is still.
- **Gain_Ramp**: A smootherstep transition of the Glide_Gain from its current value to a target value over a stated duration.
- **Look_Target**: The point the camera looks toward: the Camera_Spline point 10 units of Arc_Length ahead, lowered by 0.6 units, exponentially smoothed in time.
- **Path_Yaw** and **Path_Pitch**: The camera yaw and pitch produced by the view follower before Parallax_Offset is added. Yaw is the rotation about the world Y axis; pitch is positive when looking up.
- **Parallax_Offset**: The yaw and pitch offset added to Path_Yaw and Path_Pitch from pointer position.
- **View_Yaw** and **View_Pitch**: Path_Yaw plus the yaw Parallax_Offset, and Path_Pitch plus the pitch Parallax_Offset.
- **Window_View**: The stationary reduced-motion pose: position at corridor control point 5 `(6.7576, 1.9496, -28)`, yaw 70 degrees, pitch 1.5 degrees.
- **Reduced_Motion_Preference**: The value of the media query `(prefers-reduced-motion: reduce)`.
- **Fade_Cut**: The reduced-motion entry transition: the exposure fades down over 1.5 seconds, the camera cuts to the Window_View, and the exposure fades back up over 1.5 seconds.
- **Micro_Break**: A 90-second guided pause with the phases settle, still, swell and resume.
- **Exposure_Baseline**: The renderer tone mapping exposure 0.72 of spec 01.
- **Experience_API**: The object of type `ExperienceApi` that the Ambient_Rig exposes to specs 04 and 05: `setGlidePaused`, `isGlidePaused`, `startMicroBreak`, `cancelMicroBreak`, `getState` and `subscribe`.
- **Experience_Event**: An event delivered to Experience_API subscribers: `glide-paused`, `reduced-motion`, `microbreak-start`, `microbreak-phase`, `microbreak-complete` or `microbreak-cancel`.
- **Driven_Mode**: The state in which the Ambient_Rig advances and writes the camera: the user-facing loop has not been stopped with `stopLoop()`.

## Requirements

### Requirement 1: Closed Camera Spline

**User Story:** As the author of the passive camera, I want a smooth closed spline through the corridor with an accurate arc-length parameterization, so that the camera can glide at a controlled speed without kinks at any point of the loop.

#### Acceptance Criteria

1. THE Camera_Math SHALL build the Camera_Spline as a closed centripetal Catmull-Rom spline with alpha 0.5 through the 40 Spline_Knots in corridor order.
2. THE Camera_Math SHALL return each Spline_Knot position within 1e-9 units when the Camera_Spline is sampled at the Arc_Length of that knot, including the 20 corridor control points.
3. THE Camera_Math SHALL return positions within 1e-9 units of each other at Arc_Length 0 and at Spline_Length, and unit tangents that differ by at most 1e-4 radians on the two sides of every Spline_Knot, including the seam between knot 39 and knot 0.
4. THE Camera_Math SHALL build an arc-length table of 32 samples per spline span whose cumulative lengths strictly increase.
5. WHEN the Camera_Spline is sampled at an Arc_Length s, THE Camera_Math SHALL return the point whose reference arc length differs from s modulo Spline_Length by at most 0.02 units.
6. IF the Camera_Spline is sampled at a non-finite Arc_Length, THEN THE Camera_Math SHALL return the point at Arc_Length 0.
7. THE Camera_Math SHALL import only modules from `src/math/`.

### Requirement 2: Spline Inside the Proven Corridor

**User Story:** As a viewer, I want the camera to stay inside the corridor that spec 02 cleared of trunks, foliage and shrubs, so that the camera never clips through the scene.

#### Acceptance Criteria

1. THE Camera_Math SHALL keep the xz distance from the Camera_Spline to the Corridor_Polyline at or below `CORRIDOR_MAX_DEVIATION` (1.0 units) for every Arc_Fraction u in [0, 1).
2. THE Camera_Math SHALL keep the Camera_Spline height y within `terrainH(x, z) + 1.4 <= y <= terrainH(x, z) + 4.5` for every Arc_Fraction u in [0, 1).
3. THE Camera_Math SHALL keep the Camera_Spline height at least `CORRIDOR_MIN_WATER_HEADROOM` (2.0 units) above `WATER_Y` for every Arc_Fraction u in [0, 1).
4. THE Camera_Math SHALL keep the Camera_Spline height at least `corridorNearest(x, z).y - 0.1` for every Arc_Fraction u in [0, 1).

### Requirement 3: Passive Glide and Speed

**User Story:** As a viewer, I want to glide slowly through the creek and meadow without any input, so that the scene offers Soft Fascination from the first frame.

#### Acceptance Criteria

1. WHEN the Orchestrator marks the app ready, THE Ambient_Rig SHALL hold the `CORRIDOR_BOOT` position and the orientation toward the `CORRIDOR_BOOT` target and start a Gain_Ramp from 0 to 1 over 3.0 seconds in the direction of increasing Arc_Length.
2. THE Camera_Math SHALL set the Cruise_Speed to 0.65 units per second on Prospect_Segments and 0.50 units per second on the Refuge_Segment, blended by a smootherstep over 12 units of Arc_Length centered on each Refuge_Segment boundary.
3. THE Rig_Math SHALL set the glide speed to the Cruise_Speed at the current Arc_Length multiplied by the Glide_Gain, so that the glide speed stays in [0, 0.65] and stays in [0.50, 0.65] while the Glide_Gain equals 1.
4. THE Rig_Math SHALL limit the change of the glide speed between two consecutive frames to 1.1 units per second squared times the Frame_Delta for every Frame_Delta in (0, 0.05].
5. THE Rig_Math SHALL advance the Arc_Length by the glide speed times the Frame_Delta, modulo Spline_Length, in the direction of increasing Arc_Length.

### Requirement 4: Comfortable View Direction

**User Story:** As a viewer prone to motion discomfort, I want slow, roll-free view changes with bounded pitch, so that the glide never causes visual discomfort.

#### Acceptance Criteria

1. THE Rig_Math SHALL compute the Look_Target from the Camera_Spline point 10 units of Arc_Length ahead of the camera, lowered by 0.6 units and exponentially smoothed with a time constant of 1.0 seconds.
2. THE Rig_Math SHALL change the Path_Yaw and the Path_Pitch by at most 12 degrees per second times the Frame_Delta per frame for every Frame_Delta in (0, 0.05].
3. THE Rig_Math SHALL change the Path_Yaw rate and the Path_Pitch rate by at most 30 degrees per second squared times the Frame_Delta per frame.
4. THE Rig_Math SHALL keep the Path_Pitch within [-10, +6] degrees and the View_Pitch within [-14, +10] degrees.
5. THE Ambient_Rig SHALL set the camera orientation from View_Yaw and View_Pitch only, with a roll of exactly 0.
6. THE Rig_Math SHALL change the View_Yaw and the View_Pitch by at most 20 degrees per second times the Frame_Delta per frame, except on the single frame on which a Fade_Cut moves the camera to the Window_View.

### Requirement 5: Pointer Parallax

**User Story:** As a viewer, I want the view to lean slightly toward my pointer and settle back when I stop moving, so that the scene feels responsive without demanding interaction.

#### Acceptance Criteria

1. WHEN a mouse or pen pointer moves over the window, THE Ambient_Rig SHALL set the parallax target to minus the pointer x position in normalized device coordinates times 8 degrees of yaw and the pointer y position in normalized device coordinates times 4 degrees of pitch.
2. THE Rig_Math SHALL keep the Parallax_Offset within ±8 degrees of yaw and ±4 degrees of pitch for every pointer input sequence.
3. THE Rig_Math SHALL move the Parallax_Offset toward the parallax target as a critically damped spring with an angular frequency of 2.5 radians per second and a rate of at most 8 degrees per second on each axis.
4. WHEN the pointer has not moved for 3.0 seconds of accumulated Frame_Delta, THE Rig_Math SHALL set the parallax target to zero and bring the Parallax_Offset within 0.05 degrees of zero within a further 3.0 seconds.
5. IF a pointer event has the pointer type `touch`, THEN THE Ambient_Rig SHALL ignore the event.
6. IF the pointer leaves the window or the window loses focus, THEN THE Ambient_Rig SHALL set the parallax target to zero.
7. IF a pointer position is not finite, THEN THE Rig_Math SHALL keep the previous parallax target.

### Requirement 6: Pause and Resume

**User Story:** As a viewer, I want to pause and resume the glide gently, so that I can linger on a view while the scene keeps living.

#### Acceptance Criteria

1. WHEN `setGlidePaused(true)` is called, THE Ambient_Rig SHALL start a Gain_Ramp from the current Glide_Gain to 0 over 1.2 seconds, so that the glide speed equals 0 once 1.2 seconds of Frame_Delta have accumulated.
2. WHEN `setGlidePaused(false)` is called while no Micro_Break holds the glide and the Reduced_Motion_Preference is not active, THE Ambient_Rig SHALL start a Gain_Ramp from the current Glide_Gain to 1 over 3.0 seconds.
3. WHEN `setGlidePaused` is called with the current paused value, THE Ambient_Rig SHALL keep the rig state unchanged.
4. WHILE the glide is paused, THE Orchestrator SHALL keep updating the water, wind, foliage and fauna on every frame.
5. WHILE the glide is paused, THE Rig_Math SHALL keep updating the Look_Target smoothing, the view follower and the Parallax_Offset.
6. WHEN a new Gain_Ramp target is shorter in duration than the remaining time of the running Gain_Ramp toward the same target, THE Rig_Math SHALL restart the Gain_Ramp from the current Glide_Gain with the shorter duration.

### Requirement 7: Reduced Motion Window View

**User Story:** As a viewer who prefers reduced motion, I want a stationary window view under the canopy looking out across the creek, so that I get the Prospect-Refuge setting without any camera travel.

#### Acceptance Criteria

1. WHEN the Orchestrator boots while the Reduced_Motion_Preference is active, THE Ambient_Rig SHALL render the warm-up frame from the Window_View without a Fade_Cut.
2. WHEN the Reduced_Motion_Preference becomes active at runtime, THE Ambient_Rig SHALL perform a Fade_Cut in which the Glide_Gain ramps to 0 over 1.2 seconds, the exposure eases to 0.10 over 1.5 seconds, the camera moves to the Window_View with zero Parallax_Offset, and the exposure eases back over 1.5 seconds.
3. WHILE the Reduced_Motion_Preference is active and no Fade_Cut is in progress, THE Ambient_Rig SHALL keep the camera position and orientation equal to the Window_View and the Parallax_Offset equal to zero.
4. WHEN the Reduced_Motion_Preference becomes active, THE Ambient_Rig SHALL call the Orchestrator motion scale function with the value 0.35 and easing, and WHEN the Reduced_Motion_Preference ends, THE Ambient_Rig SHALL call the motion scale function with the value 1.0 and easing.
5. WHEN the Reduced_Motion_Preference ends, THE Ambient_Rig SHALL resume gliding from the Window_View Arc_Length with a Gain_Ramp from 0 to 1 over 3.0 seconds and turn the view under the limits of Requirement 4 without a cut.
6. THE Camera_Math SHALL define the Window_View position as the Camera_Spline point at the Arc_Length of corridor control point 5, so that the Window_View satisfies Requirement 2 and every spec 02 corridor clearance.
7. IF the Reduced_Motion_Preference changes while a Fade_Cut is in progress, THEN THE Ambient_Rig SHALL complete the Fade_Cut and then apply the latest Reduced_Motion_Preference.
8. WHILE in Driven_Mode, THE Ambient_Rig SHALL read the Reduced_Motion_Preference once per frame.

### Requirement 8: Micro-Break

**User Story:** As a viewer, I want an optional 90-second Micro-Break that slows to stillness and closes with a soft brightening, so that I get a short guided attention-restoration pause.

#### Acceptance Criteria

1. WHEN `startMicroBreak()` is called while no Micro_Break is active, THE Micro_Break_Timeline SHALL start a 90-second Micro_Break with the phases settle [0, 12) seconds, still [12, 72) seconds, swell [72, 84) seconds and resume [84, 90] seconds, and THE Ambient_Rig SHALL emit a `microbreak-start` Experience_Event.
2. WHILE the Micro_Break is in the settle phase, THE Rig_Math SHALL ramp the Glide_Gain to 0 over 12 seconds.
3. WHILE the Micro_Break is in the still or swell phase, THE Rig_Math SHALL keep the glide speed at 0.
4. WHILE the Micro_Break is in the swell phase, THE Micro_Break_Timeline SHALL raise the exposure from 0.72 to 0.82 over 4 seconds, hold 0.82 for 4 seconds and return to 0.72 over 4 seconds, each change following a smootherstep.
5. THE Micro_Break_Timeline SHALL keep the Micro_Break exposure within [0.72, 0.85] and change the exposure by at most 0.05 per second times the Frame_Delta per frame.
6. WHILE the Micro_Break is in the resume phase and the glide is not paused and the Reduced_Motion_Preference is not active, THE Rig_Math SHALL ramp the Glide_Gain to 1 over 6 seconds.
7. WHEN the Micro_Break elapsed time reaches 90 seconds, THE Micro_Break_Timeline SHALL end the Micro_Break with the exposure equal to the Exposure_Baseline, and THE Ambient_Rig SHALL emit one `microbreak-complete` Experience_Event.
8. WHEN the Micro_Break enters a new phase, THE Ambient_Rig SHALL emit a `microbreak-phase` Experience_Event that names the phase.
9. WHEN `cancelMicroBreak()` is called while a Micro_Break is active, THE Micro_Break_Timeline SHALL ease the exposure to the Exposure_Baseline over 3.0 seconds at a rate of at most 0.1 per second, THE Rig_Math SHALL start a Gain_Ramp to 1 over 3.0 seconds unless the glide is paused or the Reduced_Motion_Preference is active, and THE Ambient_Rig SHALL emit one `microbreak-cancel` Experience_Event.
10. WHEN `startMicroBreak()` is called while a Micro_Break is active or `cancelMicroBreak()` is called while no Micro_Break is active, THE Ambient_Rig SHALL keep the rig state unchanged.
11. THE Micro_Break_Timeline SHALL advance the Micro_Break elapsed time only by the Frame_Delta.

### Requirement 9: Experience API and Events

**User Story:** As the author of the audio (spec 04) and HUD (spec 05) layers, I want a small API and event stream for the glide and the Micro-Break, so that I can show hints and shape audio without reaching into the rig.

#### Acceptance Criteria

1. THE Ambient_Rig SHALL implement the Experience_API with `setGlidePaused(paused)`, `isGlidePaused()`, `startMicroBreak()`, `cancelMicroBreak()`, `getState()` and `subscribe(listener)`.
2. WHEN `subscribe(listener)` is called, THE Ambient_Rig SHALL return an unsubscribe function and deliver every later Experience_Event to the listener synchronously during the frame update, in emission order.
3. IF an Experience_Event listener throws, THEN THE Ambient_Rig SHALL log one `console.warn` for that listener and deliver the event to the remaining listeners.
4. WHEN `getState()` is called, THE Ambient_Rig SHALL return the paused flag, the reduced-motion flag, the glide speed, the Arc_Fraction, the exposure and the Micro_Break state with its active flag, phase, elapsed time and remaining time.
5. THE Orchestrator SHALL keep the Experience_API in a module-scope variable for the spec 04 and spec 05 factories and keep the `AppContract` fields and the `getMetrics` fields identical to spec 01.

### Requirement 10: Loop Integration and Determinism

**User Story:** As a verification tool, I want the rig driven only by `stepFrame` time and to leave manual camera poses alone after `stopLoop()`, so that headless runs stay deterministic and the existing viewpoint captures keep working.

#### Acceptance Criteria

1. WHILE in Driven_Mode, THE Orchestrator SHALL call the Ambient_Rig update with the Frame_Delta on every `stepFrame`, and THE Ambient_Rig SHALL write the camera pose and the renderer exposure before the frame is rendered.
2. WHILE not in Driven_Mode, THE Ambient_Rig SHALL leave its state, the camera pose and the renderer exposure unchanged.
3. WHEN the Rig_Math is advanced with a Frame_Delta of 0, such as the first frame after the tab becomes visible or the WebGL context is restored, THE Rig_Math SHALL return the same camera pose and exposure as the previous frame.
4. WHEN the Rig_Math is started from the same state and advanced with the same sequence of inputs and Frame_Deltas, THE Rig_Math SHALL produce identical camera poses, exposures and Experience_Events.
5. THE Rig_Math and the Micro_Break_Timeline SHALL compute every output from the rig state, the inputs and the Frame_Delta only, with no clock or random source.
6. THE Ambient_Rig SHALL leave the quality mode and the Resolved_Quality unchanged, so that the spec 01 Requirement 8.4 auto downgrade remains the only automatic quality change.
7. WHEN the page is hidden without being persisted, THE Orchestrator SHALL dispose the Ambient_Rig, which removes its pointer, leave and blur listeners and its subscribers, and a second dispose call SHALL have no effect.
8. WHEN the Orchestrator boots, THE Orchestrator SHALL create the Ambient_Rig after the camera and before the warm-up frame.

### Requirement 11: Headless Verification of the Glide

**User Story:** As a release engineer, I want the verifier to check that the camera glides, stays roll-free and reaches the window view, so that regressions in the rig are caught without a display.

#### Acceptance Criteria

1. WHEN the Verifier has captured the existing viewpoints, THE Verifier SHALL start the loop, call `stepFrame` 120 times at 50-millisecond steps in one synchronous block, stop the loop, and fail IF the camera moved less than 1.0 units, the absolute roll exceeds 1e-6 radians, the view rotated by more than 1.0 degree between two consecutive frames, or `gl.getError()` is not zero.
2. WHEN the Verifier emulates `prefers-reduced-motion: reduce` and runs 120 frames at 50-millisecond steps, THE Verifier SHALL fail IF the camera position differs from the Window_View by more than 1e-3 units, the orientation differs by more than 0.01 degrees, or the renderer exposure differs from 0.72 by more than 1e-6.
3. WHEN the Verifier is at the Window_View, THE Verifier SHALL capture a `window` frame that passes the spec 02 draw call, triangle and non-blank checks.
4. WHEN the Verifier resets the reduced-motion emulation and runs 120 frames at 50-millisecond steps, THE Verifier SHALL fail IF the camera moved less than 1.0 units from the Window_View.
5. THE Verifier SHALL log the camera displacement, the maximum per-frame rotation and the roll of every glide check.
