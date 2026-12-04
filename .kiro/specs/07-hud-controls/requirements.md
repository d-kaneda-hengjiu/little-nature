# Requirements Document

## Introduction

Spec 07 adds the HUD: a small, auto-hiding overlay that lets the viewer tune Little Nature to their mood without ever being asked to. With no input the experience stays exactly as today. The glide starts on load, the HUD shows a single "Settings" chip for a few seconds and then fades away, and nothing must be clicked. When the viewer moves the pointer or presses a key, the chip returns. It opens a panel with the spec 06 environment controls (time of day, weather, wind, auto mode, the 6 moods), the experience controls (pause the glide, micro-break), the quality mode, and the sound controls (mute, master and per-layer volume). Keyboard shortcuts cover the frequent actions. The HUD replaces the temporary audio-unlock gesture listeners in `main.ts` with the Audio_Hint, the single unobtrusive prompt the product allows, shown only while the browser keeps Web Audio locked or suspended. The HUD also renders the WebGL 2 fallback message. Environment changes from the HUD keep the slow spec 06 transitions, the 0.85 audio ceiling stays provable, and the HUD adds no draw calls, no triangles and no external requests.

## Glossary

- **HUD**: `createHud` in `src/ui/hud.ts`, the DOM binding that builds the overlay, wires the controls to the injected APIs, and returns an idempotent `dispose()`.
- **HUD_Math**: the pure module `src/math/hudMath.ts` (no Three.js, no DOM): visibility state, key mapping, slider mappings, mood matching, audio hint rule and URL merge.
- **HUD_Root**: the `<section id="hud">` element the HUD appends to `document.body`.
- **Settings_Chip**: the HUD button that expands and collapses the Panel (`aria-expanded`, `aria-controls`).
- **Panel**: the HUD region `#hud-panel` that holds every control; collapsed at boot.
- **Audio_Hint**: the HUD element `#hud-audio` with a "Play sound" button and a dismiss button, shown only under the Hint_Rule.
- **Unlock_Needed**: the HUD_Math rule that says whether a user gesture should call `unlock()`: the page is visible and either the Soundscape status is `locked` with no unlock attempt yet or the status is `suspended`.
- **Hint_Rule**: the HUD_Math rule that says whether the Audio_Hint is needed: Unlock_Needed holds, the Soundscape is not muted, and the Audio_Hint is not dismissed.
- **Hint_Delay**: 1,200 ms; the Hint_Rule must hold continuously this long before the Audio_Hint is shown.
- **Visibility_State**: the HUD_Math state that decides whether the HUD_Root is shown: last Reveal_Activity time, accumulated pointer movement, and the Hold flag.
- **Idle_Timeout**: 4,000 ms without Reveal_Activity, after which the HUD hides unless a Hold is active.
- **Boot_Reveal**: 6,000 ms; the HUD is shown from boot for this long, then follows the Idle_Timeout.
- **Reveal_Activity**: a `keydown` of any key other than a Movement_Key or a bare modifier key; a `pointerdown`; a `focusin` inside the HUD_Root; or `pointermove` events with no pressed button whose movement accumulates at least 8 CSS px since the last Reveal_Activity.
- **Hold**: the state in which the pointer is over the HUD_Root or the keyboard focus is inside the HUD_Root.
- **Movement_Key**: a spec 05 manual-camera key: `KeyW`, `KeyA`, `KeyS`, `KeyD`, `ArrowUp`, `ArrowDown`, `ArrowLeft`, `ArrowRight`.
- **HUD_Key**: a key the HUD binds, by `KeyboardEvent.code`: `Space`, `KeyM`, `KeyQ`, `Digit1`, `Digit2`, `Digit3`, `KeyB`, `Escape`. Spec 05 already reserves `Space`, `KeyM`, `Digit1`, `Digit2`, `Digit3`, `KeyB` and `KeyQ` in the rig.
- **Key_Action**: the HUD_Math result of a key event: `toggle-glide`, `toggle-mute`, `cycle-quality`, `set-quality` (auto, high or low), `toggle-micro-break`, `collapse`, or none.
- **Form_Target**: an event target or focused element that is an `INPUT`, `SELECT` or `TEXTAREA` element or has editable content.
- **Button_Target**: an event target or focused element that is a `BUTTON` element.
- **Quality_Cycle**: the order `auto` → `high` → `low` → `auto`.
- **Time_Slider**: the HUD range input for the hours target, integer values 0 to 95 in steps of 15 minutes.
- **Wind_Slider**: the HUD range input for the wind target, integer values 0 to 100.
- **Level_Slider**: a HUD range input for a sound level (master, wind, creek, birds), integer values 0 to 100.
- **Clock_Text**: the `HH:MM` 24-hour text of an hours value, used as the Time_Slider `aria-valuetext`.
- **Mood_Match**: `matchMood(targets, auto)` in HUD_Math: the Mood whose bundle equals the current Targets and Auto_Mode, or none.
- **Master_Level**: the Soundscape master volume in [0, 1], default 1, applied as the master gain of the Safe_Mix.
- **Safe_Mix**: `computeSafeMix` in `src/math/audioMath.ts` (specs 04 and 06), extended with the Master_Level.
- **Soundscape**: the spec 04, 04b and 06 procedural soundscape in `src/audio/soundscape.ts`, reached through its `SoundscapeApi`.
- **Environment_API**: the spec 06 `EnvironmentApi` (`getState`, `subscribe`, `setTimeOfDay`, `setWeather`, `setWind`, `setAutoMode`, `applyMood`).
- **Experience_API**: the spec 03 and 05 `ExperienceApi` (`setGlidePaused`, `isGlidePaused`, `startMicroBreak`, `cancelMicroBreak`, `getState`, `subscribe`).
- **Targets**, **Auto_Mode**, **Mood**, **Time_Preset**, **Weather_Preset**: as defined in spec 06.
- **Env_Keys**: the URL query keys `time`, `weather`, `wind`, `auto` and `mood`.
- **URL_Sync**: the HUD behavior that writes the canonical environment query into the page URL with `history.replaceState`.
- **URL_Merge**: `mergeEnvironmentSearch(search, query)` in HUD_Math: the search string with every Env_Key removed and the canonical spec 06 query appended.
- **Fallback_Message**: the calm text shown when WebGL 2 is unavailable: "Little Nature needs WebGL 2, which this browser or device does not provide."
- **Inline_CSS**: the text of every `<style>` element in `dist/index.html`.
- **Orchestrator**: `src/main.ts`.
- **App_Contract**: `window.__app`.
- **WebGL_Verifier**: `scripts/verify-webgl.mjs`.
- **Audio_Verifier**: `scripts/verify-audio.mjs`.
- **Size_Checker**: `scripts/check-bundle-size.mjs`.

## Requirements

### Requirement 1: HUD structure and passive start

**User Story:** As a viewer, I want the scene to start without any prompt or menu in my way, so that I can simply watch, and still find the controls when I want them.

#### Acceptance Criteria

1. WHEN the Orchestrator boots with WebGL 2, THE HUD SHALL append one HUD_Root to `document.body` containing the Settings_Chip, the collapsed Panel and the hidden Audio_Hint.
2. THE HUD SHALL build every element from code with `document.createElement` and text nodes, and SHALL set no `innerHTML` from data.
3. WHEN the Settings_Chip is activated, THE HUD SHALL toggle the Panel between collapsed and expanded and SHALL set `aria-expanded` on the Settings_Chip to match.
4. WHEN `Escape` is pressed while the Panel is expanded, THE HUD SHALL collapse the Panel and move the keyboard focus to the Settings_Chip.
5. WHILE the HUD is shown, THE HUD SHALL keep every HUD element outside the Panel, Settings_Chip and Audio_Hint free of pointer events, so that canvas drags and clicks reach the manual camera.
6. THE HUD SHALL show no modal, no onboarding step, no score, no timer and no notification other than the Audio_Hint.
7. WHEN the Orchestrator boots, THE Orchestrator SHALL keep the glide, the default environment and the default sound levels identical to the spec 06 boot.

### Requirement 2: Auto-hide and reveal

**User Story:** As a viewer, I want the controls to fade away when I am not using them and come back when I move, so that the scene stays clean.

#### Acceptance Criteria

1. WHEN the HUD is created at time t0, THE Visibility_State SHALL be shown until t0 + Boot_Reveal.
2. WHEN a Reveal_Activity occurs at time t, THE Visibility_State SHALL be shown at every time in [t, t + Idle_Timeout).
3. WHILE a Hold is active, THE Visibility_State SHALL be shown.
4. WHEN Idle_Timeout has passed since the later of the last Reveal_Activity and the end of the last Hold, and the Boot_Reveal has ended, THE Visibility_State SHALL be hidden.
5. WHEN `pointermove` events with no pressed button arrive, THE Visibility_State SHALL count a Reveal_Activity each time the summed movement since the last Reveal_Activity reaches 8 CSS px, and SHALL reset the sum to 0 at every Reveal_Activity.
6. WHEN a Movement_Key or a bare modifier key (`Shift`, `Control`, `Alt`, `Meta`) is pressed, THE Visibility_State SHALL leave the shown or hidden state unchanged.
7. WHEN the HUD hides, THE HUD SHALL collapse the Panel unless a Hold is active.
8. WHILE the HUD is hidden, THE HUD SHALL set the HUD_Root opacity to 0 and pointer events to none, and SHALL keep every control in the accessibility tree and in the tab order.
9. THE Visibility_State SHALL return the same shown or hidden result for the same sequence of timed events.
10. THE HUD SHALL schedule at most one pending hide timer at a time and SHALL do no work on the animation-frame path.

### Requirement 3: Environment controls

**User Story:** As a viewer, I want to choose the time of day, the weather, the wind and a mood, so that the place matches how I feel.

#### Acceptance Criteria

1. THE Panel SHALL provide one button per Time_Preset, the Time_Slider, one radio input per Weather_Preset, the Wind_Slider, one radio input per Auto_Mode and one radio input per Mood, each with a visible text label.
2. WHEN a Time_Preset button is activated, THE HUD SHALL call `setTimeOfDay` with the Time_Preset.
3. WHEN the Time_Slider value changes to v, THE HUD SHALL call `setTimeOfDay` with v / 4 hours.
4. WHEN a Weather_Preset radio input is selected, THE HUD SHALL call `setWeather` with the Weather_Preset.
5. WHEN the Wind_Slider value changes to v, THE HUD SHALL call `setWind` with v / 100.
6. WHEN an Auto_Mode radio input is selected, THE HUD SHALL call `setAutoMode` with the Auto_Mode.
7. WHEN a Mood radio input is selected, THE HUD SHALL call `applyMood` with the Mood.
8. WHEN the Environment_API emits `targets-changed` or `auto-mode-changed`, THE HUD SHALL update every environment control from `getState()`, except the slider that currently has the keyboard focus or an active pointer drag.
9. THE HUD SHALL mark a Time_Preset button with `aria-pressed="true"` exactly when the hours target equals the Time_Preset hours.
10. THE HUD SHALL check the Mood radio input returned by Mood_Match and SHALL leave every Mood radio input unchecked when Mood_Match returns none.
11. WHILE the Panel is expanded and shown and the Auto_Mode is not `off`, THE HUD SHALL refresh the Time_Slider and its Clock_Text from `getState().hours` once per 1,000 ms.
12. THE HUD SHALL change the environment only through the Environment_API, so that every change keeps the spec 06 channel rate and acceleration limits.

### Requirement 4: Slider and readout mappings

**User Story:** As a viewer, I want sliders that land on exact values and read out clearly, so that what I set is what I get.

#### Acceptance Criteria

1. THE HUD_Math SHALL map hours h to the Time_Slider value round(4 · wrapHours(h)) mod 96 and a Time_Slider value v in [0, 95] to v / 4 hours.
2. THE HUD_Math SHALL return, for any integer v in [0, 95], the same v after mapping v to hours and back (round trip).
3. THE HUD_Math SHALL keep the circular distance between any finite hours and the hours of its Time_Slider value at or below 0.125 h.
4. THE HUD_Math SHALL map a level or wind strength x to the slider value round(100 · clamp01(x)) and a slider value v in [0, 100] to v / 100, returning v after a round trip.
5. THE HUD_Math SHALL format any finite hours as a Clock_Text matching `^([01]\d|2[0-3]):[0-5]\d$` that is at most 30 s away (circularly) from the hours.
6. IF a mapping input is non-finite, THEN THE HUD_Math SHALL return the slider value of the default (hours 17.00298, wind 0.5, level 0) instead.
7. THE HUD SHALL set `aria-valuetext` on the Time_Slider to the Clock_Text and on the Wind_Slider and each Level_Slider to the percentage followed by `%`.

### Requirement 5: Keyboard shortcuts

**User Story:** As a viewer, I want a few memorable keys for pause, sound, quality and the micro-break, so that I can act without opening the panel and without conflicting with walking.

#### Acceptance Criteria

1. THE HUD_Math SHALL map `Space` to `toggle-glide`, `KeyM` to `toggle-mute`, `KeyQ` to `cycle-quality`, `Digit1` to `set-quality` auto, `Digit2` to `set-quality` high, `Digit3` to `set-quality` low, `KeyB` to `toggle-micro-break` and `Escape` to `collapse`.
2. THE HUD_Math SHALL map every Movement_Key and every key that is not a HUD_Key to no Key_Action.
3. IF a key event has the Ctrl, Meta or Alt modifier or is an auto-repeat, THEN THE HUD_Math SHALL return no Key_Action.
4. IF the key event target or the focused element is a Form_Target, THEN THE HUD_Math SHALL return no Key_Action for every key except `Escape`.
5. IF the key event target or the focused element is a Button_Target, THEN THE HUD_Math SHALL return no Key_Action for `Space` and `Enter`, so that the native button activation runs once.
6. THE HUD_Math SHALL return the next mode of the Quality_Cycle for `cycle-quality`, so that three cycles from any mode return to that mode.
7. WHEN the HUD performs a Key_Action, THE HUD SHALL call `preventDefault()` on the key event and SHALL leave propagation unchanged.
8. THE HUD_Math SHALL return the same Key_Action for the same key input.

### Requirement 6: Experience and quality controls

**User Story:** As a viewer, I want to pause the glide, take a micro-break and choose the rendering quality, so that the experience fits my moment and my device.

#### Acceptance Criteria

1. WHEN the pause button is activated or `toggle-glide` is performed, THE HUD SHALL call `setGlidePaused` with the negation of `isGlidePaused()`.
2. WHEN the micro-break button is activated or `toggle-micro-break` is performed, THE HUD SHALL call `cancelMicroBreak` while a micro-break is active and `startMicroBreak` otherwise.
3. WHILE the Experience_API camera mode is not `auto` and no micro-break is active, THE HUD SHALL mark the micro-break button with `aria-disabled="true"` and SHALL ignore its activation.
4. WHEN the Experience_API emits `glide-paused`, `microbreak-start`, `microbreak-complete`, `microbreak-cancel` or `mode-changed`, THE HUD SHALL update `aria-pressed` on the pause and micro-break buttons from `getState()`.
5. WHEN a quality radio input is selected or `set-quality` or `cycle-quality` is performed, THE HUD SHALL call the injected quality setter, which is the App_Contract `setQuality`, with the resulting mode.
6. WHEN the HUD becomes shown, THE HUD SHALL re-read the quality mode, the Experience_API state, the Soundscape state and the Environment_API state, so that changes made through the App_Contract appear in the controls.

### Requirement 7: Volume and mute

**User Story:** As a listener, I want to mute and to set the master and layer volumes, so that the sound fits my space, with no risk of a loud spike.

#### Acceptance Criteria

1. THE Panel SHALL provide a mute toggle button and a Level_Slider for each of master, wind, creek and birds.
2. WHEN the mute button is activated or `toggle-mute` is performed, THE HUD SHALL call `setMuted` with the negation of the Soundscape `muted` state.
3. WHEN a layer Level_Slider value changes to v, THE HUD SHALL call `setLayerLevel` for that layer with v / 100.
4. WHEN the master Level_Slider value changes to v, THE HUD SHALL call `setMasterLevel` with v / 100.
5. THE Soundscape SHALL provide `setMasterLevel(level)` and `getMasterLevel()`, SHALL clamp the level with `clampLevel`, SHALL ignore a non-finite level, and SHALL report the Master_Level as `master` in its state.
6. WHILE the Soundscape is locked, THE Soundscape SHALL record the Master_Level and SHALL apply the Master_Level at unlock.
7. WHEN the Master_Level changes while unlocked, THE Soundscape SHALL ramp the master gain with the existing RAMP_TAU of 0.25 s, so that 95 % of the change takes at least 0.5 s.
8. THE Safe_Mix SHALL set the master gain to the clamped Master_Level when not muted and to 0 when muted, and SHALL keep the worst-case amplitude at or below 0.85 for any levels, any Master_Level, any mute flag and any EnvAudio.
9. WHEN the Master_Level is 1, THE Safe_Mix SHALL return exactly the spec 06 gains for the same levels, mute flag and EnvAudio.
10. THE Safe_Mix SHALL return the same layer gains for every Master_Level, and a master gain and worst-case amplitude that are monotone non-decreasing in the Master_Level.
11. WHEN the Soundscape emits a new state, THE HUD SHALL update the mute button `aria-pressed` and every Level_Slider not under focus or drag.

### Requirement 8: Audio unlock and the Audio_Hint

**User Story:** As a listener, I want sound to start from my first click or key press, and a quiet hint only when the browser holds the sound back, so that I am never interrupted otherwise.

#### Acceptance Criteria

1. THE Orchestrator SHALL remove the temporary one-shot gesture listeners marked `TODO(spec 07)` and SHALL leave audio unlocking to the HUD.
2. WHEN a trusted `pointerdown`, `keydown` or `touchend` event occurs on the window while Unlock_Needed holds, THE HUD SHALL call `unlock()` on the Soundscape from that event listener, registered in the capture phase as passive, without stopping propagation.
3. WHEN the Audio_Hint "Play sound" button is activated, THE HUD SHALL call `unlock()` on the Soundscape.
4. THE HUD SHALL call `unlock()` only from a listener of a trusted user gesture event, so that no AudioContext exists before the first user gesture.
5. THE HUD_Math SHALL report Unlock_Needed exactly when the page is visible and either the status is `locked` with no unlock attempt yet or the status is `suspended`, and SHALL report the Hint_Rule exactly when Unlock_Needed holds, the Soundscape is not muted and the Audio_Hint is not dismissed.
6. WHILE the HUD is shown and the Hint_Rule has held continuously for at least Hint_Delay, THE HUD SHALL show the Audio_Hint.
7. WHEN the Hint_Rule stops holding, THE HUD SHALL hide the Audio_Hint at once.
8. WHEN the Audio_Hint dismiss button is activated, THE HUD SHALL hide the Audio_Hint for the rest of the session without changing the Soundscape state, and later gestures SHALL still unlock the Soundscape under criterion 2.
9. IF an unlock attempt leaves the Soundscape status `locked`, THEN THE HUD SHALL treat Web Audio as unavailable, SHALL make no further unlock calls and SHALL hide the Audio_Hint for the rest of the session.
10. THE Audio_Hint SHALL use `role="status"` with `aria-live="polite"` and SHALL contain no more than one short sentence and two buttons.

### Requirement 9: WebGL 2 fallback

**User Story:** As a viewer on a device without WebGL 2, I want a calm, readable explanation, so that I know why nothing renders.

#### Acceptance Criteria

1. IF WebGL 2 is unavailable or the renderer cannot be created, THEN THE Orchestrator SHALL call the HUD `showWebGLFallback` with the `#loading` element.
2. WHEN `showWebGLFallback` runs, THE HUD SHALL show the Fallback_Message in the `#loading` element with `role="status"` and SHALL keep the `#loading` element without the class `ready`.
3. WHILE WebGL 2 is unavailable, THE Orchestrator SHALL create no HUD_Root, no AudioContext and no gesture listener.
4. IF the `#loading` element is missing, THEN THE HUD SHALL append a new element with the Fallback_Message to `document.body`.

### Requirement 10: Accessibility

**User Story:** As a keyboard or screen reader user, I want every control labeled, reachable and clearly focused, so that I can use the HUD without a mouse.

#### Acceptance Criteria

1. THE HUD_Root SHALL carry `aria-label="Scene controls"`, and THE Panel SHALL group the controls in `fieldset` elements with `legend` text (Time, Weather, Wind, Mood, Camera, Quality, Sound).
2. THE HUD SHALL give every control an accessible name through a `label` element, `legend`, visible text or `aria-label`.
3. THE HUD SHALL use native `button`, `input type="radio"` and `input type="range"` elements, so that every control is reachable with Tab and operable with the keyboard.
4. THE HUD SHALL mark toggle buttons with `aria-pressed` reflecting their state.
5. WHEN a HUD control receives keyboard focus, THE HUD SHALL show a 2 px solid outline in `#f3e7c4` with a 2 px offset through `:focus-visible`.
6. WHEN the keyboard focus enters the HUD_Root, THE Visibility_State SHALL become shown and stay shown while the focus remains inside.
7. THE HUD SHALL render text at a font size of at least 13 CSS px with the `system-ui, -apple-system, sans-serif` stack, in `#eef2e6` on a panel background of `rgba(24, 30, 22, 0.62)` or darker.

### Requirement 11: Soft styling, reduced motion and the CSS budget

**User Story:** As a viewer, I want the overlay to be soft and quiet in colour and motion, so that it never breaks the calm of the scene.

#### Acceptance Criteria

1. THE HUD SHALL use only muted, low-saturation colors from the HUD palette (`#eef2e6`, `#b7d3a0`, `#f3e7c4` and `rgba(24, 30, 22, a)` with a in [0.5, 0.8]) and no red, neon or flashing color.
2. THE HUD SHALL animate only opacity, with a 0.6 s ease transition, and SHALL use no transform, slide, bounce or blur animation.
3. WHERE the user agent reports `prefers-reduced-motion: reduce`, THE HUD SHALL apply every show and hide change with a transition duration of 0 s.
4. THE HUD SHALL keep all HUD styles in the `<style>` element of `index.html` and SHALL use no `backdrop-filter`.
5. THE Size_Checker SHALL fail when the Inline_CSS exceeds 4,096 bytes.

### Requirement 12: URL state

**User Story:** As a viewer, I want the address to keep my chosen environment, so that a reload or a shared link opens the same mood.

#### Acceptance Criteria

1. WHEN the Environment_API emits `targets-changed` or `auto-mode-changed`, THE HUD SHALL write the URL_Merge of the current search string and the current Targets and Auto_Mode with `history.replaceState` 1,000 ms after the last such event.
2. THE URL_Sync SHALL keep the URL path, the hash, `history.state` and every non-Env_Key query parameter with its order.
3. THE URL_Sync SHALL write nothing when the merged search equals the current search, and SHALL write nothing before the first `targets-changed` or `auto-mode-changed` event.
4. FOR ALL canonical environment queries, THE HUD_Math SHALL return the same query when the URL_Merge result is parsed with `parseEnvironmentQuery` (round trip).
5. THE HUD_Math SHALL return the same search string when the URL_Merge is applied twice with the same query (idempotence).
6. IF `history.replaceState` throws, THEN THE HUD SHALL stop the URL_Sync for the session and log one warning.
7. THE URL_Sync SHALL write only Env_Keys, never sound levels, quality or camera state.

### Requirement 13: Lifecycle and integration

**User Story:** As a maintainer, I want the HUD to plug in through injected APIs and clean up fully, so that it stays testable and leak-free.

#### Acceptance Criteria

1. THE Orchestrator SHALL create the HUD after the Environment_API, the Experience_API, the Soundscape and the App_Contract exist and before the `#loading` element receives the class `ready`.
2. THE Orchestrator SHALL inject the Environment_API, the Experience_API, the Soundscape, a quality getter for the requested mode and the App_Contract `setQuality` into the HUD.
3. THE HUD SHALL import nothing from `src/main.ts` and SHALL reach the scene only through the injected APIs.
4. THE Orchestrator SHALL keep every existing App_Contract field and signature unchanged and SHALL add no new App_Contract field.
5. WHEN the HUD `dispose()` runs, THE HUD SHALL remove the HUD_Root, every DOM listener, every timer and every API subscription, and repeated calls SHALL have no effect.
6. WHEN the page is hidden with `pagehide` and not persisted, THE Orchestrator SHALL dispose the HUD before the Soundscape.
7. IF an injected API call throws inside a HUD handler, THEN THE HUD SHALL log one warning per handler and keep the HUD working.

### Requirement 14: Performance and budgets

**User Story:** As a viewer on modest hardware, I want the HUD to cost nothing in rendering, so that the frame rate and download size stay as they are.

#### Acceptance Criteria

1. THE HUD SHALL add 0 draw calls and 0 triangles to every rendered frame, shown or hidden.
2. THE HUD SHALL update the DOM only on input events, API events, its hide timer, the Hint_Delay timer, the 1,000 ms auto-mode readout and the URL_Sync timer.
3. THE build SHALL keep `dist/index.html` at or below 800 KB and SHALL make zero external requests.
4. THE Orchestrator SHALL keep the triangle and draw-call budgets of spec 06 (800,000 and 32 at High, 260,000 and 20 at Low).

### Requirement 15: Verification

**User Story:** As a maintainer, I want headless checks for the HUD, the keys and the unlock path, so that regressions are caught automatically.

#### Acceptance Criteria

1. WHEN the WebGL_Verifier runs, THE WebGL_Verifier SHALL fail if the HUD_Root, the Settings_Chip or any control listed in Requirement 3.1, 6 or 7.1 is missing or has no accessible name.
2. WHEN the WebGL_Verifier waits Boot_Reveal plus 1,000 ms without input, THE WebGL_Verifier SHALL fail unless the HUD_Root is hidden, and after a pointer movement of at least 20 px SHALL fail unless the HUD_Root is shown.
3. WHEN the WebGL_Verifier presses `Space`, `KeyQ`, `KeyM` and `KeyB` with trusted keyboard input, THE WebGL_Verifier SHALL fail unless the pause state, the quality mode (and `getMetrics().quality` for High and Low), the mute state and the micro-break state change as Requirements 5 and 6 define.
4. WHEN the WebGL_Verifier presses `Space` and `KeyQ` while a HUD range input has focus, THE WebGL_Verifier SHALL fail if the pause state or the quality mode changes.
5. WHEN the WebGL_Verifier selects the `soft-rain` Mood in the Panel and waits 1,500 ms, THE WebGL_Verifier SHALL fail unless the page search contains `weather=rain` and `auto=off`.
6. WHEN the WebGL_Verifier renders the same stopped frame with the HUD shown and hidden, THE WebGL_Verifier SHALL fail if the draw calls or triangles differ, or if any WebGL or GLSL error or warning, page error or console error occurs.
7. WHEN the WebGL_Verifier loads the page with WebGL 2 disabled, THE WebGL_Verifier SHALL fail unless the `#loading` element shows the Fallback_Message and no HUD_Root exists.
8. WHEN the Audio_Verifier runs, THE Audio_Verifier SHALL fail if an AudioContext exists before the first trusted gesture, if a trusted click does not reach status `running`, if the Audio_Hint is not shown before the gesture or still shown after unlock, or if activating the Audio_Hint button on a fresh page does not reach status `running`.
9. WHEN the Audio_Verifier renders the full mix at the worst-case environment with Master_Level 1, 0.5 and 0, THE Audio_Verifier SHALL fail on a peak above 0.87, on any NaN or Infinity, if the Master_Level 0.5 render is silent or louder than the Master_Level 1 render, or if the Master_Level 0 render has a peak above 1e-6.
