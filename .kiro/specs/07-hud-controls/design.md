# Design Document: 07-hud-controls

## Overview

Spec 07 adds the HUD: a vanilla-DOM overlay in `src/ui/hud.ts` that lets the viewer tune the scene to their mood and then gets out of the way. The HUD is passive first. On load the glide runs, the default environment and sound are unchanged, and the HUD shows only a small "Settings" chip for 6 s (Boot_Reveal). After that it fades out and returns on pointer movement, a tap or a key press. The chip expands a panel with:

- **Environment** (spec 06 `EnvironmentApi`): 6 time presets plus a 15-minute time slider, 4 weather presets, a wind slider, the auto mode (off, day cycle, real clock) and the 6 moods.
- **Camera** (spec 03/05 `ExperienceApi`): pause or resume the glide, start or cancel the micro-break.
- **Quality**: Auto, High, Low through the existing `__app.setQuality`.
- **Sound** (spec 04/06 `SoundscapeApi`): mute, master volume, and the wind, creek and bird layer volumes.

Keyboard shortcuts cover the frequent actions: `Space` pause, `M` mute, `Q` cycle quality, `1`/`2`/`3` set quality, `B` micro-break, `Escape` collapse. They use only the keys that spec 05 already reserves for the HUD, so the W/A/S/D/arrow manual camera never conflicts.

The HUD takes over audio unlocking from the temporary `TODO(spec 07)` listeners in `main.ts`. A trusted pointer or key gesture anywhere still unlocks the soundscape, as today. The Audio_Hint is the single prompt the product allows. It is a small "Sound is paused" pill with a "Play sound" button, shown only while the browser keeps Web Audio locked or suspended. The HUD also owns the WebGL 2 fallback message and mirrors the chosen environment into the URL with `history.replaceState`.

All state logic that can be pure is pure and lives in `src/math/hudMath.ts`: the visibility timer state, key mapping, slider mappings, mood matching, the unlock and hint rules, and the URL merge. It is property-tested with fast-check without a DOM. `src/ui/hud.ts` only binds that logic to the DOM and the injected APIs and returns an idempotent `dispose()`.

Notation: TypeScript 5 (strict), three 0.187.0 (untouched by this spec), vanilla HTML/CSS, Vitest + fast-check, jsdom for the HUD unit tests.

### Facts measured against the committed code

| Fact | Value | Source |
|---|---|---|
| `dist/index.html` | 687,979 bytes (target 819,200, cap 1,048,576) | `ls -l dist` |
| Inline CSS today | 535 bytes in the one `<style>` of `index.html` | `index.html` |
| HUD keys reserved by the rig | `Space`, `KeyM`, `Digit1`, `Digit2`, `Digit3`, `KeyB`, `KeyQ` (`HUD_KEYS`); the rig binds only W/A/S/D and arrows (`MOVE_KEYS`) | `ambientRig.ts` lines 89-102 |
| Rig key guards | ignores Ctrl/Meta/Alt, auto-repeat and form targets (`INPUT`, `TEXTAREA`, `SELECT`, contentEditable) | `ambientRig.ts` `isFormTarget`, line 326 |
| Temporary unlock | `UNLOCK_EVENTS = pointerdown, keydown, touchend` on `window`, capture, passive, one-shot, marked `TODO(spec 07)` | `main.ts` |
| Fallback | `showFallback` writes `FALLBACK_TEXT` into `#loading` | `main.ts` |
| Master gain | `computeSafeMix` always returns `master = 1` when not muted; there is no master volume | `audioMath.ts` line 650 |
| Layer levels | `setLayerLevel(wind | creek | birds)`, defaults 0.35 / 0.22 / 0.18; rain and crickets are environment-driven, not user levels | `audioMath.ts`, `soundscape.ts` |
| Master ramp | `rampParam(ctx, graph.master.gain, t.master, RAMP_TAU)`, `RAMP_TAU = 0.25` s (95 % in 0.75 s) | `soundscape.ts` `applyMix` |
| Compressor | after the master gain: threshold -18 dB, knee 12, ratio 4 | `COMPRESSOR_SETTINGS` |
| Soundscape status | `locked` before unlock and when Web Audio is unavailable; `starting`; `muted`; `suspended` while hidden or not `running`; `running` | `createSoundscape` docs |
| `unlock()` when a context exists | resumes a suspended context unless starting, hidden or muted; idempotent otherwise | `soundscape.ts` `unlock` |
| Environment events | `targets-changed` and `auto-mode-changed` fire only from API calls; day-cycle and real-clock target updates emit nothing | `scene/environment.ts` lines 197-204 |
| Query helpers | `parseEnvironmentQuery` (total) and `formatEnvironmentQuery` (canonical, round trip proven by spec 06 Property 12) | `math/environment.ts` |
| verify-audio unlock check | a trusted `page.mouse.click` at the viewport center must create exactly one context and reach `running` | `verify-audio.mjs` lines 368-406 |
| Unit test environment | Vitest `environment: 'node'`; DOM tests opt in with `// @vitest-environment jsdom` | `vite.config.ts`, `ambientRig.test.ts` |

### Resolved decisions

| # | Decision | Value or consequence |
|---|---|---|
| H1 | **Pure and DOM split.** `src/math/hudMath.ts` holds every rule that has inputs and outputs: visibility, key mapping, quality cycle, slider maps, Clock_Text, mood matching, unlock and hint rules, URL merge. It imports only `src/math/environment.ts` and types from `src/math/audioMath.ts`, and defines its own `HudQualityMode` instead of importing the scene types (which import `three`). `src/ui/hud.ts` binds the DOM. | Every rule is fast-check-testable in Node. The DOM file stays thin. |
| H2 | **DOM from code, CSS in `index.html`.** `hud.ts` builds the tree with `createElement` and `textContent` (no `innerHTML`). All HUD CSS lives in the existing `<style>` of `index.html` (sketch below, about 1.6 KB, total about 2.2 KB). The Size_Checker gains an Inline_CSS cap of 4,096 bytes. There is no `backdrop-filter`, because it re-composites the WebGL canvas every frame. | Inline CSS stays under 4 KB and is checked. 0 GPU cost from the HUD. |
| H3 | **Layout.** The chip sits bottom-left (16 px inset). The panel opens above it, 300 px wide, scrolls inside `100vh - 96px`, collapsed at boot. The Audio_Hint is a pill centered at the bottom. The HUD_Root itself has `pointer-events: none`; only the chip, the panel and the hint take pointer events, so canvas drags reach the rig everywhere else. | Nothing covers the view by default. |
| H4 | **Visibility.** Boot_Reveal 6,000 ms, Idle_Timeout 4,000 ms. Reveal_Activity: `pointerdown`; `keydown` except Movement_Keys and bare modifiers; `focusin` inside the HUD; and every 8 CSS px of summed button-less `pointermove`. A drag with a pressed button never reveals. Hold (pointer over the HUD or focus inside) keeps it shown. Hidden means `opacity: 0` and `pointer-events: none`. The controls stay in the tab order and the accessibility tree, so Tab or a screen reader focus reveals the HUD (no `inert`). The panel collapses when the HUD hides without a Hold. | Walking with WASD or drag-looking does not pop the HUD. The returning HUD is just the chip. Auto-hide never hides content from assistive technology. |
| H5 | **Keys.** `Space` toggle glide, `KeyM` toggle mute, `KeyQ` cycle Auto→High→Low, `Digit1/2/3` set Auto/High/Low, `KeyB` toggle micro-break, `Escape` collapse. Keys are ignored with Ctrl/Meta/Alt or auto-repeat. Every key except `Escape` is ignored on a Form_Target. `Space`/`Enter` are ignored on a Button_Target, so a focused button activates once natively. `preventDefault()` only when an action runs; propagation is never stopped. The listener sits on `document` (bubble phase), like the rig's. | No new key beyond the reserved set plus `Escape`. No conflict with spec 05. Native radio and range arrow keys keep working, because the rig and the HUD both skip form targets. |
| H6 | **Environment controls.** Six preset buttons plus a 0–95 range (15 min steps; `aria-valuetext` "HH:MM"). Weather, auto mode and mood are native radio groups; wind is a 0–100 range. Every `input` event calls the setter at once, with no extra throttling: the environment already limits rate and acceleration, so dragging the slider glides the sun as slowly as a preset does. Controls resync from `getState()` on `targets-changed` and `auto-mode-changed`, except a slider under focus or drag. While the panel is open in an auto mode, a 1 Hz readout refreshes the time slider, because auto-driven hours emit no events. | Transitions stay exactly as slow as spec 06. No per-frame DOM work. |
| H7 | **Mood display.** `matchMood(targets, auto)` checks the mood whose bundle equals the current targets and auto mode exactly (`living-day` matches any hours with `clear`, 0.5, `day-cycle`). Otherwise no mood is checked. The default boot shows `golden-calm` checked, because the default environment is its bundle. | The radio state always tells the truth. A manual tweak after a mood unchecks it. |
| H8 | **Master volume.** `computeSafeMix(levels, muted, env, masterLevel = 1)`: layer gains are computed exactly as in spec 06 (including the ulp guard at master 1). Then `master = clampLevel(masterLevel)`. Because `m <= 1` implies `fl(m * x) <= x`, the worst case stays `<= 0.85`. At `masterLevel = 1` the result is bit-identical to spec 06. The Soundscape gains `setMasterLevel`, `getMasterLevel` and `state.master`; the master gain ramps with the existing RAMP_TAU. Rain and crickets get no user slider, because they are part of the chosen weather and time and are already bounded by budget shares. | The ceiling proof is unchanged. One slider controls everything, including rain and crickets. |
| H9 | **Audio unlock.** The temporary listeners are removed from `main.ts`. The HUD registers `pointerdown`, `keydown` and `touchend` on `window` (capture, passive, no `stopPropagation`). Each event calls `soundscape.unlock()` only when it is trusted (`event.isTrusted`, injectable for jsdom) and `unlockNeeded` holds. The first trusted gesture anywhere still starts the sound, so the experience stays passive and verify-audio's center click stays valid. After an attempt that leaves the status `locked` (no Web Audio), the HUD stops trying and never shows the hint. | No AudioContext before a trusted gesture. Gesture listeners stay registered for system suspensions (iOS interruptions), where `unlock()` resumes. |
| H10 | **Audio_Hint.** Shown only while the HUD is shown and the Hint_Rule (Unlock_Needed, not muted, not dismissed) has held for 1,200 ms. The delay hides the short `suspended` blip while a context resumes after the tab becomes visible. Content: "Sound is paused." with a "Play sound" button and a "×" dismiss button (`aria-label="Dismiss"`). `role="status"`, `aria-live="polite"`. It fades with the rest of the HUD. Dismissing hides only the hint; gestures still unlock. | One calm prompt, never modal, never persistent on an idle screen. |
| H11 | **URL state: yes.** On `targets-changed` or `auto-mode-changed`, the HUD writes `mergeEnvironmentSearch(location.search, {targets, auto})` with `history.replaceState(history.state, '', path + search + hash)`, 1,000 ms after the last event. The merge drops every Env_Key (including `mood`, which explicit keys override anyway) and appends the canonical `formatEnvironmentQuery`. Other parameters keep their order. Nothing is written before the first event or when unchanged. A throwing `replaceState` (sandboxed iframe, `file:`) stops the sync after one warning. Justification: a reload or a shared link reopens the same mood, at zero network cost and with no history entries; the spec 06 parser and formatter already exist and round-trip. Sound levels, quality and camera state are not written, because they are device or session preferences, not a scene. | Bookmarkable moods. Back and forward history stay clean. |
| H12 | **Quality.** The Orchestrator injects `getQualityMode()` (the requested `mode`, not the resolved quality) and `setQualityMode = app.setQuality`. The HUD re-reads every state when it becomes shown, so a script call to `__app.setQuality` appears on the next reveal. | No App_Contract change. |
| H13 | **App_Contract unchanged.** The verifier reads HUD state from the DOM: `#hud[data-state]`, `aria-pressed`, `aria-expanded`, `checked`, `location.search`. It reads quality through `getMetrics().quality`. | Existing fields untouched; no new field. |
| H14 | **Fallback.** `showWebGLFallback(loading, doc)` in `hud.ts` writes the unchanged Fallback_Message into `#loading` with `role="status"`, or appends a new element when `#loading` is missing. `main.ts`'s `showFallback` delegates to it. No HUD_Root, AudioContext or listener exists on that path. | One owner for all user-facing text. |
| H15 | **Reduced motion and styling.** Only opacity animates (0.6 s ease, like `#loading`). `@media (prefers-reduced-motion: reduce)` sets every HUD transition to `none`. The palette is muted sage and cream on a dark translucent green: text `#eef2e6`, accent `#b7d3a0`, focus `#f3e7c4`, surfaces `rgba(24,30,22,0.62–0.66)`. The font is 13 px `system-ui`. | Soft Fascination: no red, no neon, no motion beyond a fade. |
| H16 | **Robustness and testability.** Every handler runs inside `guard(name, fn)`, which logs one warning per handler name and keeps the HUD alive. `createHud` takes `doc`, `win`, `now`, `isTrusted` and `reducedMotion` by injection, with browser defaults. Timers use `win.setTimeout`, so Vitest fake timers drive them. | jsdom unit tests cover every DOM path, including trusted-gesture unlock. |

### Budgets

- **Rendering:** 0 draw calls, 0 triangles and 0 GPU passes, because the HUD is plain DOM above the canvas with no `backdrop-filter` or `filter`. Checked by the WebGL_Verifier (shown and hidden frames identical).
- **Per frame:** no work. DOM writes happen only on input, API events, the hide timer, the hint timer, the 1 Hz auto readout (panel open in an auto mode) and the URL timer.
- **Bundle:** `hudMath.ts` about 3 KB and `hud.ts` about 9 to 12 KB minified (estimate), plus about 1.6 KB of CSS. `dist/index.html` is expected near 702 KB, below the 800 KB target.
- **Inline CSS:** 535 + about 1,631 = about 2,166 bytes, below 4,096 (checked by `check:size`).
- **Audio:** worst case unchanged at `<= 0.85`; no new nodes.

### CSS sketch (about 1.6 KB, appended to the `index.html` `<style>`)

```css
#hud{position:fixed;left:16px;bottom:16px;z-index:2;color:#eef2e6;font:13px/1.4 system-ui,-apple-system,sans-serif;pointer-events:none;transition:opacity .6s ease}
#hud[data-state=hidden]{opacity:0}
#hud[data-state=hidden] *{pointer-events:none!important}
#hud-chip,#hud-panel,#hud-audio{pointer-events:auto}
#hud button,#hud label{font:inherit;color:inherit}
#hud button{background:rgba(24,30,22,.62);border:1px solid rgba(238,242,230,.28);border-radius:14px;padding:5px 11px;margin:2px;cursor:pointer}
#hud button[aria-pressed=true]{background:rgba(183,211,160,.32);border-color:#b7d3a0}
#hud button[aria-disabled=true]{opacity:.5;cursor:default}
#hud-panel{width:min(300px,calc(100vw - 32px));max-height:calc(100vh - 96px);overflow:auto;margin-bottom:8px;padding:10px 12px;background:rgba(24,30,22,.66);border-radius:12px}
#hud fieldset{border:0;margin:0 0 8px;padding:0}
#hud legend{padding:0;margin-bottom:3px;color:#b7d3a0;font-weight:600}
#hud label{display:inline-flex;align-items:center;gap:4px;margin:2px 8px 2px 0}
#hud input{accent-color:#b7d3a0;margin:0}
#hud input[type=range]{width:100%}
#hud .row{display:flex;align-items:center;gap:8px}
#hud .row span{min-width:64px}
#hud :focus-visible{outline:2px solid #f3e7c4;outline-offset:2px}
#hud-audio{position:fixed;left:50%;bottom:16px;transform:translateX(-50%);display:flex;align-items:center;gap:6px;padding:4px 6px 4px 12px;background:rgba(24,30,22,.62);border-radius:16px}
#hud-audio[hidden],#hud-panel[hidden]{display:none}
#loading[role=status]{padding:24px;text-align:center;line-height:1.5}
@media (prefers-reduced-motion:reduce){#hud,#hud *{transition:none!important}}
```

## Main Algorithm/Workflow

```mermaid
sequenceDiagram
    participant U as Viewer
    participant H as ui/hud.ts
    participant HM as math/hudMath.ts
    participant E as EnvironmentApi
    participant X as ExperienceApi
    participant S as SoundscapeApi
    participant A as __app.setQuality
    U->>H: pointermove / pointerdown / keydown / focusin
    H->>HM: reveal / pointerMove / setHold (Visibility_State)
    H->>H: data-state=shown, re-read all states, (re)arm hide timer at nextHideAt
    U->>H: trusted gesture (capture, window)
    H->>HM: unlockNeeded(status, attempted, pageHidden)
    H->>S: unlock()  (only if needed)
    U->>H: keydown (document)
    H->>HM: keyAction(KeyInput)
    alt toggle-glide
        H->>X: setGlidePaused(!isGlidePaused())
    else toggle-mute
        H->>S: setMuted(!getState().muted)
    else cycle-quality / set-quality
        H->>A: setQuality(nextQuality(mode) or mode)
    else toggle-micro-break
        H->>X: cancelMicroBreak() or startMicroBreak()
    end
    U->>H: control input (preset, slider, radio)
    H->>E: setTimeOfDay / setWeather / setWind / setAutoMode / applyMood
    E-->>H: targets-changed / auto-mode-changed
    H->>H: sync controls (skip focused or dragged slider), matchMood
    H->>HM: mergeEnvironmentSearch(location.search, state)  (after 1,000 ms)
    H->>H: history.replaceState (only if changed)
    S-->>H: state (status, muted, levels, master)
    H->>HM: hintRule + hint timer (HINT_DELAY_MS)
    H->>H: show or hide #hud-audio
```

## Architecture

```mermaid
graph TD
    main[src/main.ts] -->|createHud deps| hud[src/ui/hud.ts]
    main -->|showWebGLFallback| hud
    hud --> hm[src/math/hudMath.ts]
    hm --> em[src/math/environment.ts]
    hm -.->|types| am[src/math/audioMath.ts]
    hud -->|EnvironmentApi| env[src/scene/environment.ts]
    hud -->|ExperienceApi| rig[src/camera/ambientRig.ts]
    hud -->|SoundscapeApi incl. setMasterLevel| ss[src/audio/soundscape.ts]
    hud -->|getQualityMode, setQuality| main
    ss --> am
    css[index.html style] -.->|styles #hud| hud
```

`hud.ts` never imports `main.ts`. `main.ts` passes closures and API handles into `createHud`. That keeps the existing injection pattern and avoids an import cycle that would re-run `boot()`. `hudMath.ts` imports nothing from `three` or the DOM; `URLSearchParams` is an ECMAScript-hosted global that `environment.ts` already uses in Node tests.

## Components and Interfaces

| Component | File | Change | Pure |
|---|---|---|---|
| HUD math | `src/math/hudMath.ts` (new) | visibility state, key mapping, quality cycle, slider maps, Clock_Text, `matchMood`, `pressedTimePreset`, unlock and hint rules, hint timer, `mergeEnvironmentSearch` | yes |
| Audio math | `src/math/audioMath.ts` | `computeSafeMix(levels, muted, env, masterLevel = 1)` | yes |
| Soundscape | `src/audio/soundscape.ts` | `setMasterLevel`, `getMasterLevel`, `SoundscapeState.master`, master recorded while locked | Web Audio |
| HUD | `src/ui/hud.ts` (new) | `createHud(deps)`, `showWebGLFallback(loading, doc)`, `FALLBACK_TEXT` | DOM |
| Styles | `index.html` | HUD CSS appended to the existing `<style>` | static |
| Orchestrator | `src/main.ts` | remove `UNLOCK_EVENTS` and the one-shot listeners, delegate the fallback, create the HUD with injected deps, dispose it first | DOM |
| Size checker | `scripts/check-bundle-size.mjs` (+ `.d.mts`) | `INLINE_CSS_CAP = 4096`, `inlineCssBytes(html)`, error above the cap | Node |
| Verifiers | `scripts/verify-webgl.mjs`, `scripts/verify-audio.mjs` | HUD presence, auto-hide, keys, focus guard, URL, draw-call identity, fallback; hint and master-level audio checks | Node |

## Data Models

- `Visibility { shownUntil, hold, moveSum }`: `shownUntil` is a finite time in ms; `moveSum` is in `[0, REVEAL_MOVE_PX)`; shown at time t exactly when `hold || t < shownUntil`.
- `KeyInput { code, ctrl, meta, alt, repeat, target }`: `target` is `'form' | 'button' | 'other'`, the stricter of the event target and the focused element.
- `KeyAction`: `{ type: 'toggle-glide' | 'toggle-mute' | 'cycle-quality' | 'toggle-micro-break' | 'collapse' }` or `{ type: 'set-quality', mode: HudQualityMode }`.
- `HintInput { status, muted, pageHidden, attempted, dismissed }`: `status` is a `SoundscapeStatus`.
- `HintTimer { since }`: `since` is `null` while the Hint_Rule is false, otherwise the time it became true.
- Slider values: time integer in `[0, 95]`; wind and levels integer in `[0, 100]`.
- `EnvironmentQuery` (spec 06): the URL payload; `mergeEnvironmentSearch` returns `''` or a string starting with `?`.
- `SoundscapeState` (spec 04) gains `master: number` in `[0, 1]`.

## Core Interfaces/Types

```ts
// ---------- src/math/hudMath.ts (new, pure) ----------
import {
  DEFAULT_TARGETS, MOODS, TIME_PRESET_HOURS, formatEnvironmentQuery, wrapHours,
  type AutoMode, type EnvironmentQuery, type EnvironmentTargets, type Mood, type TimePreset,
} from './environment';
import type { SoundscapeStatus } from './audioMath';

export type HudQualityMode = 'auto' | 'high' | 'low'; // structurally equal to QualityMode

export const HUD_IDLE_MS = 4000;
export const HUD_BOOT_MS = 6000;
export const REVEAL_MOVE_PX = 8;
export const HINT_DELAY_MS = 1200;
export const URL_SYNC_DELAY_MS = 1000;
export const AUTO_READOUT_MS = 1000;
export const TIME_SLIDER_STEPS = 96;          // 15 min
export const LEVEL_SLIDER_MAX = 100;
export const QUALITY_CYCLE: readonly HudQualityMode[] = Object.freeze(['auto', 'high', 'low']);
export const ENV_KEYS: readonly string[] = Object.freeze(['time', 'weather', 'wind', 'auto', 'mood']);
export const MOVEMENT_KEYS: ReadonlySet<string>;  // KeyW KeyA KeyS KeyD ArrowUp ArrowDown ArrowLeft ArrowRight
export const MODIFIER_KEYS: ReadonlySet<string>;  // ShiftLeft/Right ControlLeft/Right AltLeft/Right MetaLeft/Right

// Visibility (Requirement 2)
export interface Visibility { readonly shownUntil: number; readonly hold: boolean; readonly moveSum: number }
export function createVisibility(t0: number): Visibility;                    // shownUntil = t0 + HUD_BOOT_MS
export function reveal(v: Visibility, t: number): Visibility;                // shownUntil = max(shownUntil, t + IDLE), moveSum = 0
export function pointerMove(v: Visibility, t: number, distPx: number): Visibility;
export function setHold(v: Visibility, t: number, hold: boolean): Visibility; // release: shownUntil = max(shownUntil, t + IDLE)
export function isShown(v: Visibility, t: number): boolean;                  // hold || t < shownUntil
export function nextHideAt(v: Visibility): number | null;                    // null while hold
export function revealsOnKey(code: string): boolean;                         // false for MOVEMENT_KEYS and MODIFIER_KEYS

// Keys (Requirement 5)
export type KeyTarget = 'form' | 'button' | 'other';
export interface KeyInput {
  readonly code: string; readonly ctrl: boolean; readonly meta: boolean; readonly alt: boolean;
  readonly repeat: boolean; readonly target: KeyTarget;
}
export type KeyAction =
  | { readonly type: 'toggle-glide' | 'toggle-mute' | 'cycle-quality' | 'toggle-micro-break' | 'collapse' }
  | { readonly type: 'set-quality'; readonly mode: HudQualityMode };
export function keyAction(k: KeyInput): KeyAction | null;
export function nextQuality(m: HudQualityMode): HudQualityMode;

// Sliders and readouts (Requirement 4)
export function hoursToSlider(h: number): number;     // non-finite -> hoursToSlider(DEFAULT_TARGETS.hours) = 68
export function sliderToHours(v: number): number;     // v clamped to an integer in [0, 95], / 4
export function clockText(h: number): string;         // "HH:MM", nearest minute, wraps 24:00 -> 00:00
export function levelToSlider(x: number): number;     // round(100 * clamp01(x)); NaN -> 0
export function windToSlider(s: number): number;      // like levelToSlider; NaN -> 50
export function sliderToLevel(v: number): number;     // integer in [0, 100] / 100
export function percentText(v: number): string;       // "35 %"

// Environment display (Requirement 3)
export function matchMood(t: EnvironmentTargets, auto: AutoMode): Mood | null;
export function pressedTimePreset(hours: number): TimePreset | null; // exact equality with TIME_PRESET_HOURS

// Audio unlock and hint (Requirement 8)
export interface HintInput {
  readonly status: SoundscapeStatus; readonly muted: boolean; readonly pageHidden: boolean;
  readonly attempted: boolean; readonly dismissed: boolean;
}
export function unlockNeeded(i: HintInput): boolean;
export function hintRule(i: HintInput): boolean;
export interface HintTimer { readonly since: number | null }
export function stepHint(h: HintTimer, rule: boolean, t: number): HintTimer;
export function hintShown(h: HintTimer, hudShown: boolean, t: number): boolean;
export function nextHintAt(h: HintTimer): number | null; // since + HINT_DELAY_MS

// URL (Requirement 12)
export function mergeEnvironmentSearch(search: string, q: EnvironmentQuery): string;
```

```ts
// ---------- src/math/audioMath.ts (changed signature) ----------
export function computeSafeMix(
  levels: LayerLevels,
  muted: boolean,
  env: EnvAudio = DEFAULT_ENV_AUDIO,
  masterLevel = 1,
): SafeMix;
```

```ts
// ---------- src/audio/soundscape.ts (additions) ----------
export interface SoundscapeState {
  readonly status: SoundscapeStatus;
  readonly muted: boolean;
  readonly levels: LayerLevels;
  readonly master: number;      // Master_Level in [0, 1], default 1 (new)
  readonly sampleRate: number;
}
export interface SoundscapeApi {
  // ...existing members unchanged...
  /** Master_Level in [0, 1] (clampLevel; non-finite ignored). Recorded while locked; RAMP_TAU glide while unlocked. */
  setMasterLevel(level: number): void;
  getMasterLevel(): number;
}
```

```ts
// ---------- src/ui/hud.ts (new) ----------
import type { EnvironmentApi, ExperienceApi, QualityMode, Disposable } from '../scene/types';
import type { SoundscapeApi } from '../audio/soundscape';

export const FALLBACK_TEXT =
  'Little Nature needs WebGL 2, which this browser or device does not provide.';

export interface HudDeps {
  readonly environment: EnvironmentApi;
  readonly experience: ExperienceApi;
  readonly soundscape: SoundscapeApi;
  /** Requested quality mode (not the resolved one). */
  readonly getQualityMode: () => QualityMode;
  /** `__app.setQuality`. */
  readonly setQualityMode: (mode: QualityMode) => void;
  readonly doc?: Document;                       // default: document
  readonly win?: Window;                         // default: window
  readonly now?: () => number;                   // default: performance.now()
  readonly isTrusted?: (e: Event) => boolean;    // default: e.isTrusted === true
  readonly reducedMotion?: boolean;              // default: matchMedia('(prefers-reduced-motion: reduce)')
}

export interface HudHandle extends Disposable {
  readonly root: HTMLElement;   // #hud
}

export function createHud(deps: HudDeps): HudHandle;
export function showWebGLFallback(loading: HTMLElement | null, doc?: Document): void;
```

DOM tree built by `createHud` (ids are the verifier's contract):

```text
section#hud[aria-label="Scene controls"][data-state=shown|hidden]
  div#hud-panel[role=region][aria-label="Settings"][hidden]
    fieldset "Mood"     radio[name=hud-mood] x6 (golden-calm ... living-day)
    fieldset "Time"     button[data-time=dawn|morning|noon|golden-hour|dusk|night][aria-pressed] x6
                        div.row label "Time" input#hud-time[type=range min=0 max=95 step=1][aria-valuetext=HH:MM] span
                        radio[name=hud-auto] x3 (off "Fixed", day-cycle "Day cycle", real-clock "Real clock")
    fieldset "Weather"  radio[name=hud-weather] x4
    fieldset "Wind"     div.row label "Strength" input#hud-wind[type=range 0..100]
    fieldset "Camera"   button#hud-pause[aria-pressed] "Pause glide (Space)"
                        button#hud-break[aria-pressed][aria-disabled] "Micro-break (B)"
    fieldset "Quality"  radio[name=hud-quality] x3 (auto, high, low) "(Q, 1-3)"
    fieldset "Sound"    button#hud-mute[aria-pressed] "Mute (M)"
                        input#hud-vol-master, #hud-vol-wind, #hud-vol-creek, #hud-vol-birds [type=range 0..100]
  button#hud-chip[aria-expanded][aria-controls=hud-panel] "Settings"
  div#hud-audio[role=status][aria-live=polite][hidden]
    span "Sound is paused."  button "Play sound"  button[aria-label=Dismiss] "×"
```

The panel comes before the chip in DOM order, so it renders above the chip in the normal flow without absolute positioning. Tab order then goes panel first when it is expanded, which is acceptable because `Escape` returns the focus to the chip.

## Key Functions with Formal Specifications

### Visibility (`createVisibility`, `reveal`, `pointerMove`, `setHold`, `isShown`, `nextHideAt`)

- `createVisibility(t0) = { shownUntil: t0 + HUD_BOOT_MS, hold: false, moveSum: 0 }`.
- `reveal(v, t) = { ...v, shownUntil: max(v.shownUntil, t + HUD_IDLE_MS), moveSum: 0 }`. A reveal never shortens a pending Boot_Reveal.
- `pointerMove(v, t, d)`: a non-finite or negative `d` counts as 0. `s = v.moveSum + d`. If `s >= REVEAL_MOVE_PX`, return `reveal(v, t)`; otherwise return `{ ...v, moveSum: s }`.
- `setHold(v, t, true) = { ...v, hold: true }`. `setHold(v, t, false) = { ...v, hold: false, shownUntil: max(v.shownUntil, t + HUD_IDLE_MS) }`, so releasing a Hold restarts the idle period.
- `isShown(v, t) = v.hold || t < v.shownUntil`. `nextHideAt(v) = v.hold ? null : v.shownUntil`.
- Non-finite `t` leaves the state unchanged. Every function returns a new frozen object and is deterministic.

### `keyAction(k)`

```text
if k.ctrl or k.meta or k.alt or k.repeat: return null
if k.target == 'form' and k.code != 'Escape': return null
if k.target == 'button' and k.code in {'Space', 'Enter', 'NumpadEnter'}: return null
switch k.code:
  Space -> toggle-glide;  KeyM -> toggle-mute;  KeyQ -> cycle-quality
  Digit1 -> set-quality auto;  Digit2 -> set-quality high;  Digit3 -> set-quality low
  KeyB -> toggle-micro-break;  Escape -> collapse
  otherwise -> null
```

`nextQuality(m) = QUALITY_CYCLE[(indexOf(m) + 1) % 3]`; an unknown value returns `'auto'`.

### Slider maps

- `hoursToSlider(h)`: `w = wrapHours(h)` (non-finite → `DEFAULT_TARGETS.hours`); return `Math.round(4 * w) % 96`. 17.00298 h → 68 (17:00).
- `sliderToHours(v)`: `i = clamp(round(v), 0, 95)` (non-finite → 68); return `i / 4`.
- `clockText(h)`: `m = Math.round(wrapHours(h) * 60) % 1440`; return `pad2(floor(m / 60)) + ':' + pad2(m % 60)`.
- `levelToSlider(x) = Math.round(100 * clamp01(x))` with NaN → 0; `windToSlider` is the same with NaN → 50; `sliderToLevel(v) = clamp(round(v), 0, 100) / 100`.

### `matchMood(t, auto)`

For each mood in `MOODS` order: `time === null` matches when `auto === b.auto && t.weather === b.weather && t.wind === b.wind`; otherwise it matches when `t.hours === TIME_PRESET_HOURS[b.time]` and the weather, wind and auto mode are equal. The first match is returned, else `null`. The 6 bundles are pairwise distinct (`living-day` is the only `day-cycle` bundle), so at most one mood matches.

### Unlock and hint rules

```text
unlockNeeded(i) = !i.pageHidden && ((i.status == 'locked' && !i.attempted) || i.status == 'suspended')
hintRule(i)     = unlockNeeded(i) && !i.muted && !i.dismissed
stepHint(h, rule, t) = rule ? { since: h.since ?? t } : { since: null }
hintShown(h, hudShown, t) = hudShown && h.since != null && t - h.since >= HINT_DELAY_MS
```

`attempted` becomes true when the HUD calls `unlock()` while the status is `locked`. If the status is still `locked` right after that synchronous call (no Web Audio, or the constructor threw), the HUD sets `unavailable` and never calls `unlock()` again. The muted state does not block an unlock: unlocking while muted builds the graph with the master at 0, which is harmless and lets a later unmute play at once.

### `mergeEnvironmentSearch(search, q)`

```text
p = new URLSearchParams(search)            // total; a throwing input is treated as ''
for k in ENV_KEYS: p.delete(k)
rest = p.toString()
env  = formatEnvironmentQuery(q)           // "time=..&weather=..&wind=..&auto=.."
return '?' + (rest ? rest + '&' : '') + env
```

Spec 06 proves `parse(format(q)) = q` for canonical `q`, and parsing ignores the other keys, so `parse(merge(s, q)) = q`. Deleting and appending the same keys makes the merge idempotent. Non-Env_Keys pass through `URLSearchParams` in order. Their serialization may normalize percent-encoding (for example a space becomes `+`), which keeps their decoded values.

### `computeSafeMix(levels, muted, env, masterLevel = 1)`

The body of spec 06 runs unchanged with `master = 1`, including the ulp guard, and yields the layer gains `L`. The function then returns `{ master: clampLevel(masterLevel), ...L }`, or `SILENT_MIX` when muted. For `m = clampLevel(masterLevel) <= 1`, `worstCaseAmplitude = fl(m * S)` with `S <= 0.85` the guarded sum, and IEEE rounding is monotone, so `fl(m * S) <= fl(1 * S) = S <= 0.85`. At `masterLevel = 1`, `clampLevel(1) = 1` and the result is identical to spec 06.

## Algorithmic Pseudocode

### HUD event binding (in `createHud`)

```text
state: vis = createVisibility(now()), hint = {since: null}, expanded = false,
       attempted = false, unavailable = false, dismissed = false, hideTimer = null,
       hintTimer = null, urlTimer = null, readoutTimer = null, urlEnabled = true, urlArmed = false

render():                                    // called after every state change, never per frame
  t = now(); shown = isShown(vis, t)
  root.dataset.state = shown ? 'shown' : 'hidden'
  if !shown and !vis.hold and expanded: collapse()
  rule = hintRule({status, muted, pageHidden: doc.hidden, attempted, dismissed: dismissed || unavailable})
  hint = stepHint(hint, rule, t)
  audioEl.hidden = !hintShown(hint, shown, t)
  rearm(hideTimer, nextHideAt(vis)); rearm(hintTimer, rule && !hintShown(...) ? nextHintAt(hint) : null)
  rearm(readoutTimer, expanded && shown && env.auto != 'off' ? AUTO_READOUT_MS : null)

onActivity():  wasShown = isShown(vis, now()); vis = reveal(vis, now()); if !wasShown: syncAll(); render()

window capture (pointerdown | keydown | touchend), passive:
  if isTrusted(e) and !unavailable and unlockNeeded(...): 
     wasLocked = status == 'locked'; soundscape.unlock(); attempted ||= wasLocked
     if wasLocked and soundscape.getState().status == 'locked': unavailable = true
  if e.type == 'pointerdown' or (e.type == 'keydown' and revealsOnKey(e.code)): onActivity()

document pointermove: if e.buttons == 0: vis = pointerMove(vis, now(), hypot(dx, dy)); render-if-changed
root pointerenter / pointerleave, focusin / focusout (focus leaving root): vis = setHold(...); render()

document keydown (bubble):
  a = keyAction({code, ctrl, meta, alt, repeat, target: classify(e.target, doc.activeElement)})
  if a: e.preventDefault(); perform(a)       // never stopPropagation

environment.subscribe(e):
  if e.type in {targets-changed, auto-mode-changed}: syncEnvironment(); urlArmed = true; rearm(urlTimer, URL_SYNC_DELAY_MS)
urlTimer fires: s = mergeEnvironmentSearch(location.search, {targets, auto})
  if urlEnabled and s != location.search: try history.replaceState(history.state, '', pathname + s + hash)
                                          catch: urlEnabled = false; warnOnce
experience.subscribe: syncCamera(); soundscape.subscribe: syncSound(); render()
doc visibilitychange: render()
```

### Dispose

```text
dispose = once(() => {
  clear hideTimer, hintTimer, urlTimer, readoutTimer
  remove window capture listeners, document listeners, root listeners
  unsubscribe environment, experience, soundscape
  root.remove()
})
```

## Example Usage

```ts
// src/main.ts (excerpt)
import { createHud, showWebGLFallback, type HudHandle } from './ui/hud';

function showFallback(loading: HTMLElement | null): void {
  showWebGLFallback(loading);
}

let hud: HudHandle | null = null;
const disposeAll = once(() => {
  hud?.dispose(); // first: releases the API subscriptions and gesture listeners
  env.dispose();
  // ...unchanged...
});

const app: AppContract = { /* unchanged */ };
hud = createHud({
  environment: env.api,
  experience: rig.api,
  soundscape: sound,
  getQualityMode: () => mode,
  setQualityMode: (m) => app.setQuality(m),
});
rig.setDriven(userWantsLoop);
stepFrame(0);
app.ready = true;
loading?.classList.add('ready');
```

```ts
// tests (pure)
expect(sliderToHours(hoursToSlider(TIME_PRESET_HOURS.noon))).toBe(12);
expect(keyAction({ code: 'KeyQ', ctrl: false, meta: false, alt: false, repeat: false, target: 'other' }))
  .toEqual({ type: 'cycle-quality' });
expect(matchMood(DEFAULT_TARGETS, 'off')).toBe('golden-calm');
expect(mergeEnvironmentSearch('?seed=3&mood=quiet-night', { targets: DEFAULT_TARGETS, auto: 'off' }))
  .toBe('?seed=3&time=golden-hour&weather=clear&wind=0.5&auto=off');
```

## Correctness Properties

*A property is a characteristic or behavior that should hold true across all valid executions of a system — a formal statement about what the system should do. Properties bridge human-readable specifications and machine-verifiable guarantees.*

Generators: event timelines as arrays of `{ dt: fc.double({ min: 0, max: 8000, noNaN: true }), kind: fc.constantFrom('reveal', 'move', 'hold-on', 'hold-off', 'tick'), dist: fc.double({ min: 0, max: 20 }) }` plus non-finite edge cases; key codes from `fc.oneof(fc.constantFrom(...HUD keys, ...movement keys, ...modifier codes, 'Enter', 'NumpadEnter', 'Tab', 'KeyH'), fc.string())`; hours from `fc.double({ min: -1e6, max: 1e6 })` plus `NaN` and `±Infinity`; slider values from `fc.integer({ min: 0, max: 95 })` and `fc.integer({ min: 0, max: 100 })`; moods, presets and modes from `fc.constantFrom`; canonical queries from presets, slider-grid hours (`v / 4`) and wind on the 1/100 grid; search prefixes from `fc.array(fc.tuple(fc.stringMatching(/^[a-z]{1,6}$/), fc.string()))` serialized with `URLSearchParams`; levels and EnvAudio from `fc.double` including non-finite and out-of-range values. Every property runs at least 100 times and its test is tagged with the feature name `07-hud-controls`, the property number and the property title (format in the Testing Strategy).

Reflection on redundancy: the key-code reveal rule (2.6) joins the key mapping property because both classify codes. The Hold part of focus (10.6) joins the visibility model. The pressed-preset rule (3.9) and mood matching (3.10) form one display property. Dismiss and unavailability (8.8, 8.9) join the unlock and hint property. Path, hash and state preservation (12.2) is DOM-only and stays a unit test; the parameter part joins the URL property.

### Property 1: Visibility follows activity, holds and the idle timeout

For any creation time `t0` and any timeline of reveals, pointer moves, hold changes and ticks, the HUD is shown at time `t` exactly when a Hold is active or `t` is before the latest of `t0 + HUD_BOOT_MS`, `r + HUD_IDLE_MS` for every reveal time `r` (including each time the summed pointer movement since the last reveal reached `REVEAL_MOVE_PX`), and `h + HUD_IDLE_MS` for every hold release time `h`; `moveSum` stays in `[0, REVEAL_MOVE_PX)` and resets to 0 at every reveal; `nextHideAt` is `null` exactly while a Hold is active; non-finite times and distances leave the state unchanged; and replaying the same timeline gives the same states.

**Validates: Requirements 2.1, 2.2, 2.3, 2.4, 2.5, 2.9, 10.6**

### Property 2: Key mapping is total, guarded and deterministic

For any key input, `keyAction` returns the action of the HUD_Key table for `Space`, `KeyM`, `KeyQ`, `Digit1`, `Digit2`, `Digit3`, `KeyB` and `Escape` when no Ctrl, Meta or Alt modifier is set, the key is not an auto-repeat and the target is `other`. It returns `null` for every other code, including every Movement_Key, and whenever a modifier or repeat is set. It returns `null` for every code except `Escape` on a `form` target, and `null` for `Space`, `Enter` and `NumpadEnter` on a `button` target. Identical input gives identical output. Three `nextQuality` steps from any mode return to that mode and visit `auto`, `high` and `low` once each. `revealsOnKey` is false exactly for Movement_Keys and bare modifier codes.

**Validates: Requirements 2.6, 5.1, 5.2, 5.3, 5.4, 5.5, 5.6, 5.8**

### Property 3: Slider maps round-trip and stay close

For any integer `v` in `[0, 95]`, `hoursToSlider(sliderToHours(v)) = v`. For any finite hours `h`, `hoursToSlider(h)` is an integer in `[0, 95]` whose hours are within 0.125 h of `h` on the circle, and `clockText(h)` matches `^([01]\d|2[0-3]):[0-5]\d$` and is within 30 s of `h` on the circle. For any integer `v` in `[0, 100]`, `levelToSlider(sliderToLevel(v)) = v` and `windToSlider(sliderToLevel(v)) = v`. For any number `x`, `levelToSlider(x)` and `windToSlider(x)` are integers in `[0, 100]`. Non-finite inputs map to the defaults (time slider 68, wind slider 50, level slider 0).

**Validates: Requirements 4.1, 4.2, 4.3, 4.4, 4.5, 4.6**

### Property 4: Mood and preset display tells the truth

For any Mood `m` and any finite current hours `h`, `matchMood` of `moodTargets(m, h)` returns `m`. For any targets and auto mode, a non-null `matchMood` result names a bundle whose weather, wind and auto mode equal the inputs and whose time is `null` or has hours equal to the target hours. For any hours, `pressedTimePreset` returns a preset exactly when the hours equal that preset's hours.

**Validates: Requirements 3.9, 3.10**

### Property 5: Unlock and hint rules match their definitions

For any status, muted flag, page-hidden flag, attempted flag and dismissed flag, `unlockNeeded` equals `!pageHidden && ((status = locked && !attempted) || status = suspended)` and is independent of `muted` and `dismissed`. `hintRule` equals `unlockNeeded && !muted && !dismissed`, so a `locked` status after an attempt never needs an unlock or a hint. For any timeline of rule values and HUD shown flags, `hintShown` at time `t` is true exactly when the HUD is shown and the rule has been true continuously since some time `s <= t - HINT_DELAY_MS`, and it becomes false on the first step where the rule is false.

**Validates: Requirements 8.5, 8.6, 8.7, 8.8, 8.9**

### Property 6: URL merge round-trips, is idempotent and preserves other parameters

For any search string `s` and any canonical environment query `q`, `parseEnvironmentQuery(mergeEnvironmentSearch(s, q))` equals `q`. `mergeEnvironmentSearch(mergeEnvironmentSearch(s, q), q)` equals `mergeEnvironmentSearch(s, q)`. The non-Env_Key parameters of the result, in order, equal the non-Env_Key parameters of `s` as decoded by `URLSearchParams`. The result contains exactly the Env_Keys `time`, `weather`, `wind` and `auto` once each, and no `mood`.

**Validates: Requirements 12.2, 12.4, 12.5, 12.7**

### Property 7: The master level keeps the ceiling and changes nothing else

For any layer levels, any mute flag, any EnvAudio and any master levels `a <= b` (including non-finite and out-of-range values), `computeSafeMix(levels, muted, env, a)` returns finite non-negative gains with `worstCaseAmplitude <= 0.85`. Its master equals `clampLevel(a)` when not muted and 0 when muted. Its layer gains equal those of `computeSafeMix(levels, muted, env)`. Its master and worst case are at most those for `b`. `computeSafeMix(levels, muted, env, 1)` equals `computeSafeMix(levels, muted, env)` field by field.

**Validates: Requirements 7.8, 7.9, 7.10**

## Error Handling

- **Throwing API call:** every DOM handler and subscription callback runs inside `guard(name, fn)`. A throw logs one `console.warn` per handler name (`[hud] <name> failed`) and the HUD keeps working. The verifiers treat warnings as failures, so a throwing path in the shipped build is caught.
- **Invalid values:** the HUD only passes literals from its own enumerations and slider values mapped by HUD_Math. The spec 06 setters and `setLayerLevel` and `setMasterLevel` also validate, so a tampered DOM value is ignored downstream.
- **Web Audio missing:** after an unlock attempt that leaves the status `locked`, the HUD marks audio unavailable, never shows the hint and makes no more unlock calls. The volume controls still record levels, which the Soundscape keeps.
- **Suspended context:** a later trusted gesture calls `unlock()`, which resumes. The hint appears only after 1,200 ms of continuous suspension while the page is visible.
- **`history.replaceState` failure:** caught once, warns once, and URL_Sync stops for the session.
- **Missing `#loading`:** `showWebGLFallback` appends its own status element to `document.body`.
- **`matchMedia` missing:** reduced motion counts as off. The CSS media query still applies where the browser supports it.
- **Dispose:** `once`-guarded. It clears all four timers, removes the window, document and root listeners, unsubscribes the three APIs and removes the HUD_Root. Later events and timer callbacks find the `disposed` flag and return.
- **Page hidden:** the hint rule includes `pageHidden`; `visibilitychange` re-renders the HUD. There is no per-frame loop to pause.

## Testing Strategy

PBT applies to `src/math/hudMath.ts` and the `computeSafeMix` extension, which are pure functions with large input spaces. The DOM binding, CSS and browser behavior use example-based jsdom unit tests and the headless verifiers, because rendering and wiring do not vary meaningfully with generated input. fast-check (already a dev dependency) is the PBT library. Each correctness property is implemented by a single property test with at least 100 runs, tagged `Feature: 07-hud-controls, Property N: <title>`.

### Property-based tests (fast-check, at least 100 runs each)

- `tests/pbt/hudVisibility.pbt.test.ts`: Property 1, against a small reference model that recomputes the shown deadline from the event list.
- `tests/pbt/hudKeys.pbt.test.ts`: Property 2.
- `tests/pbt/hudSliders.pbt.test.ts`: Properties 3 and 4.
- `tests/pbt/hudAudioHint.pbt.test.ts`: Property 5.
- `tests/pbt/hudUrl.pbt.test.ts`: Property 6.
- `tests/pbt/audioMaster.pbt.test.ts`: Property 7. The spec 04 and spec 06 safe-mix properties keep running unchanged on the 3-argument call.

### Unit tests

- `tests/unit/hudMath.test.ts`: concrete values: `hoursToSlider(H_GOLDEN) = 68`, `clockText(H_GOLDEN) = '17:00'`, `clockText(23.999) = '00:00'`, `matchMood(DEFAULT_TARGETS, 'off') = 'golden-calm'`, the merge example from "Example Usage", and `nextQuality('auto') = 'high'`.
- `tests/unit/hud.test.ts` (`// @vitest-environment jsdom`, fake timers, fake Environment, Experience and Soundscape APIs with spies and `subscribe` emitters):
  - DOM tree, ids, accessible names, native elements and `aria-*` attributes.
  - Chip toggle and `Escape` with focus return.
  - Boot reveal, idle hide, panel collapse on hide, `data-state`, and no `inert` or `tabindex="-1"`.
  - Pointer threshold and drag exclusion, Movement_Keys not revealing, focus Hold.
  - Every control calling its setter with the mapped value. Sync on events, skipping a focused slider. The 1 Hz auto readout.
  - Keys performing actions with `preventDefault` and propagation kept. Keys ignored on a focused range input. `Space` on a focused button activating once.
  - Micro-break disabled outside `auto`. Re-read of all states on reveal.
  - Trusted-only unlock (injected `isTrusted`), the hint delay, dismiss, and unavailable audio.
  - URL debounce, preservation of path, hash, `history.state` and other parameters, no write before the first event or when unchanged, and a single warning on a throwing `replaceState`.
  - Guarded handlers, idempotent dispose that leaves 0 timers and 0 subscriptions, and no `requestAnimationFrame` use.
  - `showWebGLFallback` with and without `#loading`.
  - A source scan asserting no `innerHTML` and no import of `main.ts`.
- `tests/unit/hudStyles.test.ts`: reads `index.html` and checks the `:focus-visible` rule, the reduced-motion media query, opacity-only transitions, no `backdrop-filter`, palette-only colors in the `#hud` rules, and a font size of at least 13 px.
- `tests/unit/soundscape.test.ts`: `setMasterLevel` clamps and ignores non-finite values, `state.master` and the emitted state, recording while locked and applying at unlock, a RAMP_TAU master ramp while unlocked, and mute still forcing master 0.
- `tests/unit/audioMath.test.ts`: `computeSafeMix(..., 0.5).master = 0.5` and `computeSafeMix(..., 1)` equal to the 3-argument call for `DEFAULT_LEVELS`.
- `tests/unit/checkBundleSize.test.ts`: Inline_CSS of exactly 4,096 bytes passes and 4,097 bytes fails; several `<style>` elements are summed.

### Headless verification

- `verify:webgl` (new HUD section, default run):
  - The App_Contract key set is unchanged, and `#hud` exists once `#loading.ready` is set.
  - Every listed control exists with an accessible name.
  - `#hud[data-state=hidden]` after Boot_Reveal plus 1,000 ms with no input, and `shown` after a 20 px mouse move.
  - Trusted `Space` toggles `#hud-pause[aria-pressed]` and the camera holds (moves < 0.05 units in 1 s after 4 s), then `Space` resumes.
  - `Q` moves the checked quality radio Auto → High → Low → Auto, with `getMetrics().quality` equal to `high` and `low` on those steps.
  - `M` toggles `#hud-mute[aria-pressed]`. `B` starts and cancels the micro-break (`#hud-break[aria-pressed]`).
  - With `#hud-wind` focused, `Space` and `Q` change nothing.
  - Choosing the `soft-rain` mood writes `weather=rain` and `auto=off` into `location.search` within 1,500 ms.
  - The same stopped frame has equal draw calls and triangles with the HUD shown and hidden.
  - A page with `getContext('webgl2')` forced to `null` shows the Fallback_Message and has no `#hud`.
  - No WebGL or GLSL errors or warnings, page errors or console errors anywhere.
- `verify:audio`:
  - Pre-gesture: 0 AudioContexts, and `#hud-audio` shown after the hint delay.
  - After a trusted canvas click: exactly 1 context, `running`, `#hud-audio` hidden.
  - A fresh page where only the "Play sound" button is clicked: 1 context, `running`.
  - Offline worst-case renders at Master_Level 1, 0.5 and 0: peak <= 0.87, no NaN, 0.5 non-silent and not louder than 1, and 0 silent (peak <= 1e-6).
- `check:size`: bundle <= 800 KB target (cap 1 MiB) and Inline_CSS <= 4,096 bytes.
- `verify:budget`: unchanged gates, run in the final checkpoint to show that the HUD costs nothing.

## Performance Considerations

- No `requestAnimationFrame`, no per-frame DOM reads or writes, and no layout thrash: visibility changes write one `data-state` attribute.
- Opacity transitions on a small fixed element composite cheaply. There is no `backdrop-filter`, `filter` or `box-shadow` blur over the canvas.
- Event handlers are O(1). `pointermove` does one `hypot` and one comparison, and renders only when the state changes.
- Memory: about 60 DOM nodes and 4 timers at most.

## Security Considerations

- No network requests, no `eval`, no `innerHTML`. All text is static English set through `textContent`.
- URL input reaches the app only through the spec 06 total parser, at boot. The HUD writes only canonical, enumerated values. The query is never reflected into the DOM or a selector.
- `unlock()` runs only from trusted gestures, so scripts cannot start audio behind the user's back. The HUD exposes nothing on `window`.

## Dependencies

- Existing: Web DOM APIs (`history.replaceState`, `matchMedia`, Pointer Events), Web Audio through the Soundscape, Vitest with jsdom, fast-check, Playwright.
- New files: `src/math/hudMath.ts`, `src/ui/hud.ts`, `tests/pbt/hudVisibility.pbt.test.ts`, `tests/pbt/hudKeys.pbt.test.ts`, `tests/pbt/hudSliders.pbt.test.ts`, `tests/pbt/hudAudioHint.pbt.test.ts`, `tests/pbt/hudUrl.pbt.test.ts`, `tests/pbt/audioMaster.pbt.test.ts`, `tests/unit/hudMath.test.ts`, `tests/unit/hud.test.ts`, `tests/unit/hudStyles.test.ts`.
- Modified: `src/math/audioMath.ts`, `src/audio/soundscape.ts`, `src/main.ts`, `index.html`, `scripts/check-bundle-size.mjs` and `.d.mts`, `scripts/verify-webgl.mjs`, `scripts/verify-audio.mjs`, `tests/unit/soundscape.test.ts`, `tests/unit/audioMath.test.ts`, `tests/unit/checkBundleSize.test.ts`.
