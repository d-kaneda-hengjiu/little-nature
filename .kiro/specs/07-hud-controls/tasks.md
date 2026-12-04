# Implementation Plan: 07-hud-controls

## Overview

Build spec 07 in TypeScript 5 (strict) with vanilla DOM and CSS. Phase A adds the pure HUD math (`src/math/hudMath.ts`), the master level in `computeSafeMix` and the Soundscape, and their property tests. Phase B adds the HUD styles to `index.html`, the Inline_CSS cap in the Size_Checker, and the DOM binding in `src/ui/hud.ts`, built in three steps on the same file. It then wires the HUD into `src/main.ts`, which replaces the temporary `TODO(spec 07)` gesture listeners and delegates the WebGL 2 fallback. Phase C extends the headless verifiers. Each task builds on the previous one and ends integrated; no task is optional. All numbers come from `design.md`.

## Tasks

### Phase A: Pure HUD math, master level and property tests

- [x] 1. HUD math
  - [x] 1.1 Create `src/math/hudMath.ts`
    - Export `HudQualityMode`, `HUD_IDLE_MS`, `HUD_BOOT_MS`, `REVEAL_MOVE_PX`, `HINT_DELAY_MS`, `URL_SYNC_DELAY_MS`, `AUTO_READOUT_MS`, `TIME_SLIDER_STEPS`, `LEVEL_SLIDER_MAX`, `QUALITY_CYCLE`, `ENV_KEYS`, `MOVEMENT_KEYS`, `MODIFIER_KEYS`
    - Implement the visibility functions `createVisibility`, `reveal`, `pointerMove`, `setHold`, `isShown`, `nextHideAt` and `revealsOnKey` (frozen results; non-finite times and distances leave the state unchanged)
    - Implement `keyAction` and `nextQuality`
    - Implement the slider and readout maps `hoursToSlider`, `sliderToHours`, `clockText`, `levelToSlider`, `windToSlider`, `sliderToLevel` and `percentText`
    - Implement `matchMood`, `pressedTimePreset`, `unlockNeeded`, `hintRule`, `stepHint`, `hintShown`, `nextHintAt` and `mergeEnvironmentSearch`
    - Import only `src/math/environment.ts` and types from `src/math/audioMath.ts`; nothing from `three` or the DOM
    - _Requirements: 2.1, 2.2, 2.3, 2.4, 2.5, 2.6, 2.9, 3.9, 3.10, 4.1, 4.2, 4.3, 4.4, 4.5, 4.6, 5.1, 5.2, 5.3, 5.4, 5.5, 5.6, 5.8, 8.5, 8.6, 8.7, 8.8, 8.9, 12.2, 12.4, 12.5, 12.7_
  - [x] 1.2 Write `tests/pbt/hudVisibility.pbt.test.ts`
    - **Property 1: Visibility follows activity, holds and the idle timeout** — **Validates: Requirements 2.1, 2.2, 2.3, 2.4, 2.5, 2.9, 10.6**
    - Compare against a reference model that recomputes the shown deadline from the event list
  - [x] 1.3 Write `tests/pbt/hudKeys.pbt.test.ts`
    - **Property 2: Key mapping is total, guarded and deterministic** — **Validates: Requirements 2.6, 5.1, 5.2, 5.3, 5.4, 5.5, 5.6, 5.8**
  - [x] 1.4 Write `tests/pbt/hudSliders.pbt.test.ts`
    - **Property 3: Slider maps round-trip and stay close** — **Validates: Requirements 4.1, 4.2, 4.3, 4.4, 4.5, 4.6**
    - **Property 4: Mood and preset display tells the truth** — **Validates: Requirements 3.9, 3.10**
  - [x] 1.5 Write `tests/pbt/hudAudioHint.pbt.test.ts`
    - **Property 5: Unlock and hint rules match their definitions** — **Validates: Requirements 8.5, 8.6, 8.7, 8.8, 8.9**
  - [x] 1.6 Write `tests/pbt/hudUrl.pbt.test.ts`
    - **Property 6: URL merge round-trips, is idempotent and preserves other parameters** — **Validates: Requirements 12.2, 12.4, 12.5, 12.7**
  - [x] 1.7 Write `tests/unit/hudMath.test.ts`
    - Assert `hoursToSlider(H_GOLDEN) = 68`, `clockText(H_GOLDEN) = '17:00'`, `clockText(23.999) = '00:00'`, `matchMood(DEFAULT_TARGETS, 'off') = 'golden-calm'`, `nextQuality('auto') = 'high'`, and the merge example `'?seed=3&mood=quiet-night'` → `'?seed=3&time=golden-hour&weather=clear&wind=0.5&auto=off'`
    - _Requirements: 3.10, 4.1, 4.5, 5.6, 12.4_

- [x] 2. Master level
  - [x] 2.1 Extend `computeSafeMix` in `src/math/audioMath.ts` with `masterLevel = 1`
    - Compute the layer gains exactly as in spec 06 (ulp guard at master 1), then set `master = clampLevel(masterLevel)`; muted still returns `SILENT_MIX`; update the doc comment with the `fl(m * S) <= S` argument
    - Add the `computeSafeMix(..., 0.5).master = 0.5` and the 4-argument at 1 equals 3-argument examples to `tests/unit/audioMath.test.ts`
    - _Requirements: 7.8, 7.9, 7.10_
  - [x] 2.2 Write `tests/pbt/audioMaster.pbt.test.ts`
    - **Property 7: The master level keeps the ceiling and changes nothing else** — **Validates: Requirements 7.8, 7.9, 7.10**
  - [x] 2.3 Add the Master_Level to `src/audio/soundscape.ts`
    - Add `setMasterLevel(level)` (`clampLevel`, non-finite ignored, unchanged ignored) and `getMasterLevel()` to `SoundscapeApi`; add `master` to `SoundscapeState`, `snapshot` and `sameState`
    - Record the level while locked; pass it to `computeSafeMix` in `layerTargets`, so the graph built at unlock and every later `applyMix` use it; the master ramps with RAMP_TAU
    - _Requirements: 7.5, 7.6, 7.7, 7.8_
  - [x] 2.4 Update `tests/unit/soundscape.test.ts`
    - Cover the clamp and non-finite handling, `state.master` and the emitted state, the level recorded while locked and applied at unlock, the master ramp target and tau (0.25 s) while unlocked, and mute still forcing master 0; adapt existing state assertions to the new `master` field
    - _Requirements: 7.5, 7.6, 7.7_

- [x] 3. Checkpoint - pure math and audio
  - Ensure all tests pass, ask the user if questions arise.

### Phase B: Styles, HUD binding and wiring

- [x] 4. Styles and the CSS budget
  - [x] 4.1 Append the HUD CSS to the `<style>` of `index.html`
    - Use the rules of the design CSS sketch: `#hud` fixed bottom-left with pointer events off, `data-state=hidden` at opacity 0, chip, panel and hint taking pointer events, the palette, a 13 px system-ui font, `:focus-visible` with a 2 px `#f3e7c4` outline, `[hidden]` display none, `#loading[role=status]`, and the reduced-motion media query; no `backdrop-filter`
    - _Requirements: 1.5, 2.8, 10.5, 10.7, 11.1, 11.2, 11.3, 11.4_
  - [x] 4.2 Add the Inline_CSS cap to `scripts/check-bundle-size.mjs`
    - Export `INLINE_CSS_CAP = 4096` and `inlineCssBytes(html)` (UTF-8 bytes of every `<style>` body, summed); `checkBundle` errors above the cap; log the Inline_CSS size; update `scripts/check-bundle-size.d.mts`
    - Add boundary cases to `tests/unit/checkBundleSize.test.ts`: 4,096 bytes pass, 4,097 fail, several `<style>` elements are summed
    - _Requirements: 11.5, 14.3_
  - [x] 4.3 Write `tests/unit/hudStyles.test.ts`
    - Read `index.html` and assert the `:focus-visible` rule, the reduced-motion media query, opacity-only transitions with no keyframes or transform animation, no `backdrop-filter`, palette-only colors in the `#hud` rules, a font size of at least 13 px, and Inline_CSS at or below 4,096 bytes
    - _Requirements: 10.5, 10.7, 11.1, 11.2, 11.3, 11.4, 11.5_

- [x] 5. HUD binding in `src/ui/hud.ts`
  - [x] 5.1 Create the HUD shell, visibility and fallback
    - Export `FALLBACK_TEXT`, `HudDeps`, `HudHandle`, `createHud` and `showWebGLFallback(loading, doc)` (role `status`, no `ready` class, appended element when `#loading` is missing)
    - Build the full DOM tree of the design with `createElement`/`textContent` (no `innerHTML`): `#hud` with `aria-label`, `#hud-panel` collapsed, `#hud-chip` with `aria-expanded`/`aria-controls`, the hidden `#hud-audio`, and all fieldsets, legends, labelled native controls and ids
    - Bind the Visibility_State: boot reveal, `pointerdown`, revealing keys, the 8 px button-less `pointermove`, Hold on pointer enter or leave and on focus in or out, one rearmed hide timer, `data-state`, collapse on hide without a Hold, chip toggle, and `Escape` collapse with focus returned to the chip
    - Add `guard(name, fn)` (one warning per name) and an idempotent `dispose()` that clears timers, removes listeners and the root, and unsubscribes the APIs
    - _Requirements: 1.1, 1.2, 1.3, 1.4, 1.6, 2.1, 2.2, 2.3, 2.4, 2.5, 2.6, 2.7, 2.8, 2.10, 9.2, 9.4, 10.1, 10.2, 10.3, 10.6, 13.3, 13.5, 13.7, 14.2_
  - [x] 5.2 Add the environment, camera and quality controls and the keyboard shortcuts
    - Wire the time preset buttons, the Time_Slider (`aria-valuetext` Clock_Text), the weather, auto and mood radios, and the Wind_Slider (`aria-valuetext` percentage) to the Environment_API setters through the HUD_Math maps
    - Resync on `targets-changed` and `auto-mode-changed`, skipping a slider under focus or drag; set `aria-pressed` with `pressedTimePreset` and check the mood with `matchMood`; run the 1 Hz readout while the panel is open and shown in an auto mode
    - Wire the pause and micro-break buttons (`aria-pressed`, `aria-disabled` outside `auto` mode) and the quality radios to the injected getter and setter
    - Add the `document` keydown handler: classify the target (`form`, `button` or `other`, also checking `activeElement`), run `keyAction`, call `preventDefault()` only when an action runs, never stop propagation
    - Re-read every state when the HUD becomes shown
    - _Requirements: 3.1, 3.2, 3.3, 3.4, 3.5, 3.6, 3.7, 3.8, 3.9, 3.10, 3.11, 3.12, 4.7, 5.7, 6.1, 6.2, 6.3, 6.4, 6.5, 6.6, 10.4_
  - [x] 5.3 Add the sound controls, audio unlock, Audio_Hint and URL_Sync
    - Wire the mute button (`aria-pressed`) and the master, wind, creek and birds Level_Sliders to `setMuted`, `setMasterLevel` and `setLayerLevel`; resync on Soundscape state, skipping a slider under focus or drag
    - Register `pointerdown`, `keydown` and `touchend` on `window` (capture, passive): call `unlock()` only for trusted events (`isTrusted`, injectable) while `unlockNeeded` holds; set `attempted`, and mark audio unavailable when the status stays `locked`
    - Drive the Audio_Hint with `hintRule`, `stepHint`, `hintShown` and the Hint_Delay timer; wire the "Play sound" (`unlock()`) and dismiss buttons; re-render on `visibilitychange`
    - Add URL_Sync: arm on `targets-changed` or `auto-mode-changed`, write `mergeEnvironmentSearch` with `history.replaceState(history.state, '', pathname + search + hash)` 1,000 ms after the last event, only when changed; stop with one warning when `replaceState` throws
    - _Requirements: 7.1, 7.2, 7.3, 7.4, 7.11, 8.2, 8.3, 8.4, 8.6, 8.7, 8.8, 8.9, 8.10, 12.1, 12.2, 12.3, 12.6, 12.7_
  - [x] 5.4 Write `tests/unit/hud.test.ts`
    - Use `// @vitest-environment jsdom`, fake timers, an injected `now`, and fake Environment, Experience and Soundscape APIs with spies and emitters
    - Cover the DOM tree and accessible names, chip and `Escape`, boot reveal and idle hide, collapse on hide, no `inert`/`tabindex="-1"`, the pointer threshold and drag exclusion, Movement_Keys not revealing, and the focus Hold
    - Cover every control calling its setter, sync on events with the focused slider skipped, the 1 Hz readout, keys with `preventDefault` and propagation kept, keys ignored on a focused range, `Space` on a focused button activating once, micro-break disabled outside `auto`, and re-read on reveal
    - Cover trusted-only unlock, the hint delay, dismiss, and unavailable audio
    - Cover the URL debounce, preservation of path, hash, state and other parameters, no write before the first event or when unchanged, and a throwing `replaceState`
    - Cover guarded handlers, idempotent dispose (0 timers, 0 subscriptions), no `requestAnimationFrame` use, no setter calls at construction, `showWebGLFallback` with and without `#loading`, and a source scan for no `innerHTML` and no `main.ts` import
    - _Requirements: 1.1, 1.3, 1.4, 1.6, 1.7, 2.7, 2.8, 2.10, 3.2, 3.8, 3.11, 5.7, 6.3, 6.6, 7.11, 8.2, 8.3, 8.8, 8.9, 9.2, 9.4, 12.1, 12.2, 12.3, 12.6, 13.3, 13.5, 13.7, 14.2_

- [x] 6. Wire the HUD into `src/main.ts`
  - Remove `UNLOCK_EVENTS`, `onFirstGesture`, `removeUnlockListeners` and the `TODO(spec 07)` block
  - Make `showFallback` delegate to `showWebGLFallback`, so no HUD, AudioContext or gesture listener exists without WebGL 2
  - Create the HUD after `app` exists and before the warm-up frame and `#loading.ready`, injecting `env.api`, `rig.api`, `sound`, `getQualityMode: () => mode` and `setQualityMode: (m) => app.setQuality(m)`
  - Call `hud?.dispose()` first in `disposeAll`; keep every App_Contract field unchanged
  - _Requirements: 1.7, 8.1, 9.1, 9.3, 13.1, 13.2, 13.4, 13.6_

- [x] 7. Checkpoint - HUD integrated
  - Ensure all tests pass, ask the user if questions arise.

### Phase C: Verification

- [x] 8. Extend `scripts/verify-webgl.mjs` with a HUD section
  - Assert the App_Contract key set is unchanged and `#hud` exists when `#loading.ready` is set; assert every listed control exists with an accessible name
  - Assert `data-state=hidden` after Boot_Reveal plus 1,000 ms without input, and `shown` after a 20 px mouse move
  - With trusted `page.keyboard`: `Space` toggles `#hud-pause[aria-pressed]` and holds the camera (moves < 0.05 units in 1 s after 4 s), then resumes; `Q` steps the checked quality Auto → High → Low → Auto with `getMetrics().quality` `high` and `low`; `M` toggles `#hud-mute[aria-pressed]`; `B` starts and cancels the micro-break
  - With `#hud-wind` focused, assert `Space` and `Q` change nothing
  - Select the `soft-rain` mood and assert `location.search` contains `weather=rain` and `auto=off` within 1,500 ms
  - Render the same stopped frame with the HUD shown and hidden and assert equal draw calls and triangles
  - Load a page with `getContext('webgl2')` forced to `null` and assert the Fallback_Message and no `#hud`
  - Fail on any WebGL or GLSL error or warning, page error or console error
  - _Requirements: 13.1, 13.4, 14.1, 14.4, 15.1, 15.2, 15.3, 15.4, 15.5, 15.6, 15.7_

- [x] 9. Extend `scripts/verify-audio.mjs`
  - Pre-gesture: 0 AudioContexts and `#hud-audio` shown after the Hint_Delay; after the trusted canvas click: exactly 1 context, `running`, and `#hud-audio` hidden
  - A fresh page where only the "Play sound" button is clicked reaches 1 context and `running`
  - Offline worst-case renders (rain 1, night 1, wind 1, sliders 1) at Master_Level 1, 0.5 and 0: peak <= 0.87, no NaN or Infinity, the 0.5 render non-silent and not louder than the 1 render, the 0 render peak <= 1e-6
  - _Requirements: 8.4, 15.8, 15.9_

- [x] 10. Final checkpoint
  - Run `npm run typecheck`, `npm run test`, `npm run build`, `npm run check:size`, `npm run verify:webgl`, `npm run verify:audio`, `npm run verify:budget`; ensure all pass, `dist/index.html` stays below 800 KB and the Inline_CSS below 4,096 bytes; ask the user if questions arise.
  - _Requirements: 11.5, 14.3, 14.4_

## Notes

- No task is optional: the property and unit tests are part of the requested scope, matching specs 01-06.
- Each property test is tagged `Feature: 07-hud-controls, Property N: <title>` and runs at least 100 times.
- Tasks that write the same file run in separate waves: `hudMath.ts` (1.1), `audioMath.ts` and `audioMath.test.ts` (2.1), `soundscape.ts` (2.3), `soundscape.test.ts` (2.4), `index.html` (4.1), the Size_Checker files (4.2), `hud.ts` (5.1, 5.2, 5.3 in consecutive waves), `hud.test.ts` (5.4), `main.ts` (6), `verify-webgl.mjs` (8), `verify-audio.mjs` (9).
- `hud.ts` (5.1 to 5.3) depends on `hudMath.ts` (1.1) and the Master_Level API (2.3). `main.ts` (6) lands after `hud.ts` is complete. The verifiers (8, 9) run on the integrated build.

## Task Dependency Graph

```json
{
  "waves": [
    { "id": 0, "tasks": ["1.1", "2.1", "4.1", "4.2"] },
    { "id": 1, "tasks": ["1.2", "1.3", "1.4", "1.5", "1.6", "1.7", "2.2", "2.3", "4.3"] },
    { "id": 2, "tasks": ["2.4"] },
    { "id": 3, "tasks": ["3"] },
    { "id": 4, "tasks": ["5.1"] },
    { "id": 5, "tasks": ["5.2"] },
    { "id": 6, "tasks": ["5.3"] },
    { "id": 7, "tasks": ["5.4", "6"] },
    { "id": 8, "tasks": ["7"] },
    { "id": 9, "tasks": ["8", "9"] },
    { "id": 10, "tasks": ["10"] }
  ]
}
```
