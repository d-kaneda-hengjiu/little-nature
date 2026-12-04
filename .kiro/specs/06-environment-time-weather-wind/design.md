# Design Document: 06-environment-time-weather-wind

## Overview

Spec 06 adds three environment dimensions the viewer can change to match their mood: **time of day** (dawn, morning, noon, golden hour, dusk, night), **weather** (clear, overcast, mist, gentle rain) and **wind strength** (calm to breezy). One pure `EnvironmentModel` in `src/math/` holds the current values and the targets. Every change moves through acceleration-limited channels over seconds to tens of seconds. Every visual and audio parameter is a pure, bounded function of the current state. With no input the scene is today's scene: clear, golden hour with the sun at 16° elevation and 215° azimuth, wind as today. Two optional automatic modes exist: `real-clock` follows the local wall clock, and `day-cycle` runs a full day in 24 minutes (`DAY_CYCLE_S = 1440`).

The scene side applies the derived parameters by uniform and property writes only. It re-bakes the PMREM environment in place when the sky changes past a threshold. It adds stars, a moon key light, fireflies, rain streaks, creek rain ripples and a wet look. The soundscape gains a rain layer and a night cricket layer, follows time of day with `setBirdActivity`, and follows wind strength with the wind bed level and filter cutoff. The provable 0.85 ceiling is kept by reallocating budget shares inside an extended `computeSafeMix`. Spec 07 (HUD) binds to `EnvironmentApi`, which `boot()` exports like `experience` and `soundscape`. Before spec 07 ships, a URL query previews presets.

Notation: TypeScript 5 (strict), three 0.187.0, WebGL 2, GLSL through `onBeforeCompile` or `ShaderMaterial`. Renumbering: the HUD is spec 07. The `TODO(spec 06)` gesture-unlock comment in `main.ts` becomes `TODO(spec 07)`.

### Facts measured against the committed code

| Fact | Value | Source |
|---|---|---|
| Current High / Low triangles and draw calls | 777,392 / 27 and 209,112 / 15 (budgets 800,000 / 32 and 260,000 / 20) | `tmp/budget.log` |
| `verify:budget` sustained-load proposal (not applied) | High 740,000, Low 760,000 | `tmp/budget.log` |
| `dist/index.html` | 646,492 bytes | `ls dist` |
| Sky defaults in use | turbidity 4, rayleigh 2.2, mie 0.006, mieG 0.82; three r187 `Sky` clouds: coverage 0.4, density 0.4, scale 0.0002, speed 0.00002, elevation 0.5, `time` 0 | `skyLighting.ts`, `Sky.js` |
| Lights and fog | sun `0xffd9a8` 2.4, hemi `0xa9c8f0` / `0x5c7a3c` 0.9, `FogExp2(0xb9c9a8, 0.0065)`, `scene.environmentIntensity` 0.35 | `skyLighting.ts` |
| Exposure | renderer 0.72; the rig writes `toneMappingExposure` itself: baseline `MB_EXPOSURE_BASELINE` 0.72, swell peak 0.82, max 0.85, Fade_Cut floor `FADE_DARK_EXPOSURE` 0.1 | `ambientRig.ts` line 182, `microBreak.ts`, `rigMath.ts` |
| PMREM | `pmrem.fromScene(envScene)` once; `fromScene` allocates a new render target per call; `fromCubemap(tex, renderTarget)` can reuse a target | `PMREMGenerator.js` lines 92, 174 |
| Water env | water binds `scene.environment` as its own `envMap` at 0.22; Low rim tint is a fixed `0xa9c8f0` | `creekWater.ts` |
| Unlit treeline | `MeshBasicMaterial`, `toneMapped: false`, colors pre-mixed toward the fixed fog `0xb9c9a8` | `treesFoliage.ts` line 412, `floraPlacement.ts` line 966 |
| Wind | `windAt` magnitude <= 0.23 (`WIND_A_AMP + WIND_B_AMP`); per-material strength baked into GLSL (canopy 0.45, grass 1.0, flowers 0.8); canopy flutter 0.03 | `motion.ts`, `wind.ts` |
| Fauna | 9 butterflies (18 wing instances), 60 falling leaves (2 triangles, no shadow), 500 additive motes | `faunaMotion.ts`, `ambientFauna.ts` |
| Audio budgets | wind 0.34, creek 0.26, birds 0.25, sum 0.85; peaks wind 1.0, creek 1.951, birds 1.792; wind cutoff sweep [220, 750] Hz | `audioMath.ts` |
| Reduced motion | `REDUCED_MOTION_SCALE = 0.35` through `setMotionScale` | `rigMath.ts` |

### Resolved decisions

| # | Decision | Value or consequence |
|---|---|---|
| E1 | **State model.** One `EnvironmentModel`: hours in [0, 24), weather intensities `overcast`, `mist`, `rain` in [0, 1] (clear is implied, `clear = 1 - max(o, m, r)`), wind strength in [0, 1], wetness in [0, 1]. Each value is a `Channel { value, vel }` advanced by `advanceChannel` with a velocity limit and an acceleration limit. Weather targets are one-hot per preset, so each weather channel moves monotonically toward 0 or 1 and no normalization is needed. | Value continuous; rate <= vMax; acceleration <= aMax except on the arrival frame; no overshoot from rest. |
| E2 | **Channel limits.** hours vMax 0.5 h/s, aMax 0.1 h/s² (golden hour to night 17 s, noon to night 21.4 s, longest 12 h arc 29 s); weather vMax 0.05 /s, aMax 0.01 /s² (full change 25 s); wind vMax 0.05 /s, aMax 0.02 /s² (0 to 1 in 22.5 s); wetness follows rain, vMax 1/45 /s up and 1/120 /s down, aMax 0.005 /s². Hours take the shortest arc; an exact 12 h tie goes forward. | Seconds to tens of seconds, never abrupt. |
| E3 | **Sun path.** Elevation `e(h) = 62° * sin(π (h - 6) / 12)` (sunrise 6:00, noon 62°, sunset 18:00, midnight -62°). Azimuth `az(h) = 215° + 15° * (h - H_GOLDEN)` with `H_GOLDEN = 18 - (12/π) asin(16/62) = 17.00298` h, so the default is exactly 16° / 215°. | Presets: dawn 6.2 h (3.2°), morning 9 h (43.8°), noon 12 h (62°), golden hour 17.003 h (16°), dusk 18.4 h (-6.5°), night 23 h (-59.9°). |
| E4 | **Keyframes over elevation.** Eight keys at e = -18, -10, -5, 0, 6, 16, 35, 62. Between keys the value is `a + (b - a) * smoothstep(t)`, and `t = 1` returns `b` exactly. The 16° key equals today's constants. Colors interpolate per channel in linear RGB. | Default derived parameters equal today's within 1e-9. |
| E5 | **Exposure composition.** `final = clamp(envExposure * rigExposure / MB_EXPOSURE_BASELINE, 0.05, 1.0)`. The rig stops writing `renderer.toneMappingExposure` and exposes `rigExposure`. `main.ts` writes the composed value every frame after `rig.update` and `environment.update`. | Default 0.72 * 0.72 / 0.72 = 0.72. Swell, cancel and Fade_Cut keep their exact relative curves at every time of day. Range [0.0944, 1.0]. |
| E6 | **Night.** One shadow-casting key light. It is the sun while `e > -5°` and the moon (`0x9fb4d8`, max 0.35, fixed at elevation 38°, azimuth 35°) while `e <= -5°`. Both intensities are exactly 0 at `e = -5°`, so the direction switch is invisible. Moon shadows stay on (same single shadow map, no extra cost). Stars: one `Points` (1,600 High / 800 Low, prefix draw range), no texture, camera-anchored at radius 500. Fireflies: a 64-point additive pool in `ambientFauna`. Motes and butterflies fade out at night. | Night draw calls: 27 - motes - butterflies + stars + fireflies = 27 (High). |
| E7 | **PMREM in place.** Keep one `WebGLCubeRenderTarget` (256) plus a `CubeCamera` for the sky-only scene and one PMREM target. Re-bake with `pmrem.fromCubemap(cube.texture, pmremTarget)`. The `scene.environment` texture object never changes, so the water binding follows with no rebinding and no recompile. Throttle: re-bake when the sun moved >= 1.0°, or turbidity changed >= 0.2, rayleigh >= 0.05, mie >= 0.0005, cloud coverage or density >= 0.03, and >= 0.5 s passed since the last bake. One settle bake runs when all channels are at rest and the baked sky differs from the current one. | Stepwise with small steps (decided against a two-map crossfade, see "PMREM strategy"). Expected bake cost 1 to 2 ms on Apple M5 (estimate; measured by `verify:budget`, gate median <= 4 ms). At most 2 bakes/s = at most 3.3 % of frames at 60 fps, so the p95 frame time is not affected by bakes. |
| E8 | **Weather looks.** Derived factors `O = clamp01(o + 0.8 r + 0.3 m)` (overcast) and `M = clamp01(m + 0.3 r)` (mist). Overcast dims the key light by up to 75 %, lowers shadow intensity to 0.25, desaturates hemisphere and fog colors, raises turbidity by up to 6 and cloud coverage from 0.4 to 0.9. Mist raises fog density from 0.0065 to at most 0.0286. Clouds use the three r187 `Sky` cloud uniforms only (no new geometry); cloud `time` drifts at `0.5 + 1.0 * wind` s per s. | 0 triangles, 0 draw calls for clouds. |
| E9 | **Rain streaks.** One `LineSegments` with a `ShaderMaterial`: 3,000 streaks High / 1,200 Low (prefix draw range), positions computed in the vertex shader inside a 30 x 16 x 30 box wrapped around the camera, slanted by the wind, alpha `0.32 * rain`. Transparent, `depthWrite: false`, so it is not in the shadow or transmission passes. `visible = false` while `rain < 0.01`. | 0 triangles (lines count in `info.render.lines`), +1 draw call only while raining. Fallback if lines are too faint: instanced 2-triangle quads, 6,000 / 2,400 triangles. |
| E10 | **Creek ripples and wet look.** The water material gets a rain-ring normal term (2 x 2 hashed cells of 0.6 units, expanding rings) scaled by `uRain`, compiled in at all times (no recompile on weather change). Wetness lowers roughness (terrain 0.95 to 0.70, rocks and pebbles by 0.30 with a floor of 0.35, bark by 0.20) and darkens albedo by up to 12 %. | Uniform and material-field writes only. |
| E11 | **Wind strength.** Amplitude gain `windAmpGain(s) = 0.25 + 1.5 s` (1.0 at the default s = 0.5) through a new shared `uWindAmp` uniform. Rate gain `windRate(s) = 0.8 + 0.4 s` integrates into the wind phase, so the phase never jumps. `WIND_BASE_MAX = 0.23` bounds `windAt`; the new `WIND_MAX = 0.23 * 1.75 = 0.4025` bounds strength 1. Comfort cap: the peak horizontal tip speed `0.191 * windAmpGain * windRate <= 0.4011 <= WIND_TIP_SPEED_MAX = 0.45` units per motion second. Reduced motion multiplies the amplitude by `0.5 + 0.5 m` with `m` the motion-clock scale (0.675 at 0.35) on top of the slowed clock. | Default visuals unchanged. |
| E12 | **Wind on fauna.** Falling leaves: pool 90 (the first 60 are today's leaves), active count `30 + 60 s` (60 at default), per-leaf sway gain `0.7 + 0.6 s` frozen at each respawn; leaf speed bound becomes 1.19 at s = 1 (`LEAF_MAX_SPEED_WIND = 1.2`; 0.991 at default). Butterflies: visible count 9 for s <= 0.6, down to 3 at s = 1, flying up to 0.1 lower (ground clearance stays >= 0.1). Count changes ease the per-instance scale at 0.5 /s. | +30 leaf instances: +120 triangles High (main + transmission), +60 Low. |
| E13 | **Audio budget shares.** Rain takes share `ρs = 0.5 * rain` of the combined wind and creek budget (0.60); crickets take share `cs = 0.6 * night` of the bird budget (0.25). Wind strength scales the wind slider level by `windLevelFactor(s) = 0.4 + 1.2 s` (1.0 at default) clamped so the effective level is <= 1. Rain also scales birds by `1 - 0.6 rain` and crickets by `1 - 0.8 rain`. | Worst case `(W + C)(1 - ρs) + (W + C) ρs + B (1 - cs) + B cs = 0.85` for any input. |
| E14 | **Rain and cricket sound.** Both are code-generated looped `AudioBuffer`s generated at unlock: rain is a 6 s seamless stereo loop (band-limited pink hiss plus damped-sine droplets, 1.8 to 4.8 kHz, 35 per s per channel); crickets are an 8 s stereo loop of 3 synthetic crickets (carrier 3.9 to 4.7 kHz, 3 to 4 pulses of 12 to 18 ms per chirp, an integer number of chirps per loop, so the loop is seamless by construction). Both are peak-normalized to 0.95 per channel and connect straight to their layer gain, so `RAIN_PEAK = CRICKET_PEAK = 1.0`. | About 5.4 MB of Float32 at 48 kHz (rain 2.3 MB, crickets 3.1 MB); generation < 30 ms (estimate). |
| E15 | **Bird activity.** Time bands: night [20, 5), dawn [5, 7.5), morning [7.5, 11), noon [11, 15), golden hour [15, 18), dusk [18, 20). Activity: dawn band gives `dawn`; morning, noon and golden hour give `day`; dusk gives `dusk`; night gives `night`. `setBirdActivity` is called only when the band's activity changes. | Default 17.003 h gives `day` (unchanged). |
| E16 | **`setMood` on `window.__app`.** Implemented as a thin preset bundle over `EnvironmentApi.applyMood` (6 moods). It satisfies the tech steering contract and gives the headless verifier a transition driver without exposing the full API. `EnvironmentApi` itself stays off `window.__app`. `Metrics` gains `envBakes` (diagnostic). | `AppContract` gains one method and `Metrics` one field; nothing is removed or renamed. |
| E17 | **Query preview.** `?time=<preset or hours>&weather=<preset>&wind=<0..1>&auto=<off|real-clock|day-cycle>&mood=<mood>` applied at boot as the initial state (no transition). Each key is validated on its own; an invalid key is ignored; `mood` is applied first and explicit keys override it. | Total parser: any string gives a valid result. |

### Budgets

- **Triangles:** High 777,392 + 120 (30 extra leaves in main and transmission) = 777,512 <= 800,000; Low 209,112 + 60 = 209,172 <= 260,000. Rain, stars and fireflies are lines and points (0 triangles). Butterflies hidden in strong wind, rain or night only reduce the count.
- **Draw calls:** clear day 27 / 15 (unchanged). Worst transition frame (rain + stars + fireflies all visible, motes and butterflies still visible) 30 / 18 <= 32 / 20.
- **Per-frame CPU:** five channel steps, about 60 keyframe interpolations and about 45 uniform or field writes into preallocated objects. No allocation per frame. Estimated < 0.05 ms. Fireflies add 64 position writes per frame.
- **GPU:** rain is one line pass (<= 6,000 vertices, no fragment-heavy work); stars <= 1,600 points; ripples add 4 ring evaluations per water fragment; the cloud shader already runs today.
- **p95 frame time (High, `verify:budget`):** each preset p95 <= default p95 + max(1.0 ms, 10 %); a time transition with re-bakes p95 <= default p95 + max(1.5 ms, 15 %); bake median <= 4 ms.
- **Bundle:** estimated +25 to +35 KB minified; `dist/index.html` stays near 680 KB, below the 800 KB target and the 1,048,576-byte limit.

### PMREM strategy

A real crossfade needs two environment maps blended in every lit material's shader, which means patching the shader of every standard and physical material (terrain, bark, canopy, grass, flowers, rocks, pebbles, butterflies, water). That costs a second cube-UV texture fetch per fragment and a fragile `onBeforeCompile` on materials that already have one. `scene.environmentIntensity` is a single scalar and cannot blend two textures. The stepwise approach is cheaper and sufficient here:

1. The environment contributes at most 0.40 of the ambient term (`environmentIntensity`) and the water binds it at 0.22, so one 1° sun step or one threshold-sized sky change shifts the environment term by a few percent of 0.40.
2. During the fastest time transition (sun up to about 11° per s combined), bakes run every 0.5 s, so each step is about 5.5° while lights, fog and sky change continuously around it.
3. A settle bake makes the final map match the final sky exactly.
4. `verify:webgl` measures the frame-to-frame luma jump at bake frames against neighboring frames (Requirement 17.6). If it fails, the threshold drops to 0.5° and the interval to 0.25 s (the bake budget still holds at 4 bakes/s).

## Main Algorithm/Workflow

```mermaid
sequenceDiagram
    participant M as main.ts stepFrame
    participant R as ambientRig
    participant E as scene/environment.ts
    participant EM as math/environment.ts
    participant EL as math/environmentLook.ts
    participant S as scene handles (sky, water, wind, trees, grass, fauna, weatherFx, terrain)
    participant A as soundscape
    M->>R: update(dt, tSec)  (pose, rigExposure; no renderer exposure write)
    M->>E: update(dt, tSec, camera)
    E->>EM: advanceEnvironment(model, dt, clockHours)
    E->>EL: deriveLook(state, look)  (writes into a preallocated look)
    E->>S: apply(look) (uniform and field writes)
    E->>S: sky.rebakeIfNeeded(look, tSec)  (throttled, in place)
    E->>A: setEnvironmentAudio(envAudio)  (<= 4 Hz, only on change)
    E->>A: setBirdActivity(activity)  (only when the band activity changes)
    M->>M: renderer.toneMappingExposure = composeExposure(look.exposure, rig.rigExposure)
    M->>A: update(dt, pose)
    M->>S: water/wind/trees/grass/fauna update(tSec)
    M->>M: renderer.render(scene, camera)
```

## Architecture

```mermaid
graph TD
    main[src/main.ts] --> env[scene/environment.ts]
    main --> rig[camera/ambientRig.ts]
    main --> ss[audio/soundscape.ts]
    hud[spec 07 HUD, later] -.->|EnvironmentApi| env
    env --> em[math/environment.ts]
    env --> el[math/environmentLook.ts]
    env --> sky[scene/skyLighting.ts]
    env --> wfx[scene/weatherFx.ts]
    env --> water[scene/creekWater.ts]
    env --> wind[scene/wind.ts]
    env --> trees[scene/treesFoliage.ts]
    env --> terr[scene/terrainMesh.ts]
    env --> fauna[scene/ambientFauna.ts]
    env -->|setEnvironmentAudio, setBirdActivity| ss
    el --> em
    el --> mo[math/motion.ts]
    el --> am[math/audioMath.ts]
    fauna --> fm[math/faunaMotion.ts]
    fm --> mo
    ss --> wa[math/weatherAudio.ts]
    ss --> am
    wa --> am
    wa --> prng[math/prng.ts]
```

Pure modules (`src/math/*`) import nothing from `three` or the DOM. `scene/environment.ts` is the only new module that ties the model to scene handles and the soundscape; it receives every dependency by injection (handles, soundscape, `clockHours`), so it is unit-testable with fakes. `main.ts` owns the exposure write (`composeExposure`) and the query read.

## Components and Interfaces

| Component | File | Change | Pure |
|---|---|---|---|
| Environment model | `src/math/environment.ts` (new) | state, channels, presets, moods, auto modes, bands, bird activity map, query parser | yes |
| Environment look | `src/math/environmentLook.ts` (new) | sun path, keyframes, `deriveLook`, `composeExposure`, `needsRebake`, `environmentAudio`, `wetLook`, `makeStars` | yes |
| Wind math | `src/math/motion.ts` | `WIND_BASE_MAX`, new `WIND_MAX`, gains, comfort bound, phase advance | yes |
| Fauna math | `src/math/faunaMotion.ts` | 90-leaf pool, leaf gate and sway gain, butterfly count and drop, fireflies | yes |
| Audio math | `src/math/audioMath.ts` | `EnvAudio`, extended `SafeMix`, `computeSafeMix`, `worstCaseAmplitude`, wind level and cutoff maps | yes |
| Weather audio | `src/math/weatherAudio.ts` (new) | rain and cricket loop generators | yes |
| Environment controller | `src/scene/environment.ts` (new) | `createEnvironment(deps)`: update, API, events, audio push, re-bake driver | injected deps |
| Sky and lighting | `src/scene/skyLighting.ts` | `apply(look, camera)`, in-place PMREM re-bake, key light (sun or moon), stars, cloud time | three |
| Weather effects | `src/scene/weatherFx.ts` (new) | rain `LineSegments` | three |
| Creek water | `src/scene/creekWater.ts` | rain-ripple shader term, `setLook` (ripple, rim color, env intensity) | three |
| Wind | `src/scene/wind.ts` | `uWindAmp` uniform, `setStrength`, rate-integrated phase | three |
| Trees, terrain, fauna | `src/scene/{treesFoliage,terrainMesh,ambientFauna}.ts` | wetness, treeline tint, leaf gate, butterflies, fireflies, mote dimming | three |
| Ambient rig | `src/camera/ambientRig.ts` | stop writing renderer exposure; expose `rigExposure` | three + DOM |
| Soundscape | `src/audio/soundscape.ts` | rain and cricket layers, `setEnvironmentAudio`, wind filter bases | Web Audio |
| Orchestrator | `src/main.ts` | wiring, query, `environment` export, `setMood`, exposure compositor, `envBakes` | DOM |
| Verifiers | `scripts/verify-webgl.mjs`, `scripts/verify-audio.mjs` | preset renders, transition and bake checks, budget section, rain and cricket renders | Node |

## Data Models

- `Channel { value, vel }`: finite; hours `value` in `[0, 24)`, others in `[0, 1]`; `|vel| <= max(vMaxUp, vMaxDown)` of its limits.
- `EnvironmentTargets { hours, weather, wind }`: `hours` in `[0, 24)`; `weather` one of the four presets; `wind` in `[0, 1]`.
- `EnvironmentModel { state, targets, auto, cycleAnchorHours, cycleElapsedS }`: `auto` one of three modes; `cycleAnchorHours` in `[0, 24)`; `cycleElapsedS >= 0` and finite.
- `EnvironmentLook`: one mutable object per environment, written by `deriveLook`; every field finite and inside the bounds of `deriveLook`.
- `SkyParams`: the subset of the look that drives the sky and the PMREM bake; `sunDir` unit length.
- `EnvAudio { windFactor, rain, night }`: `windFactor` in `[0.4, 1.6]`, `rain` and `night` in `[0, 1]` (clamped by `computeSafeMix` as well).
- `EnvironmentSnapshot`: read-only view for the API; `weather.clear = 1 - max(overcast, mist, rain)`.
- `EnvironmentQuery { targets, auto }`: always valid after `parseEnvironmentQuery`.

## Core Interfaces/Types

```ts
// ---------- src/math/environment.ts (new, pure) ----------
export type TimePreset = 'dawn' | 'morning' | 'noon' | 'golden-hour' | 'dusk' | 'night';
export type WeatherPreset = 'clear' | 'overcast' | 'mist' | 'rain';
export type AutoMode = 'off' | 'real-clock' | 'day-cycle';
export type Mood = 'golden-calm' | 'fresh-morning' | 'misty-dawn' | 'soft-rain' | 'quiet-night' | 'living-day';
export type TimeBand = TimePreset; // the band that contains the current hours

export interface Channel { readonly value: number; readonly vel: number }
export interface ChannelLimits { readonly vMaxUp: number; readonly vMaxDown: number; readonly aMax: number }

export interface EnvironmentState {
  readonly hours: Channel;    // value in [0, 24)
  readonly overcast: Channel; // [0, 1]
  readonly mist: Channel;     // [0, 1]
  readonly rain: Channel;     // [0, 1]
  readonly wind: Channel;     // [0, 1]
  readonly wetness: Channel;  // [0, 1]; target is rain.value
}
export interface EnvironmentTargets {
  readonly hours: number;            // [0, 24)
  readonly weather: WeatherPreset;
  readonly wind: number;             // [0, 1]
}
export interface EnvironmentModel {
  readonly state: EnvironmentState;
  readonly targets: EnvironmentTargets;
  readonly auto: AutoMode;
  readonly cycleAnchorHours: number; // day-cycle start hours
  readonly cycleElapsedS: number;    // accumulated clamped dt since the day-cycle started
}

export const TIME_PRESET_HOURS: Readonly<Record<TimePreset, number>>; // dawn 6.2, morning 9, noon 12, golden-hour H_GOLDEN, dusk 18.4, night 23
export const H_GOLDEN: number;              // 18 - (12/π) asin(16/62) = 17.00298
export const WEATHER_TARGETS: Readonly<Record<WeatherPreset, { o: 0 | 1; m: 0 | 1; r: 0 | 1 }>>;
export const DEFAULT_TARGETS: EnvironmentTargets; // { hours: H_GOLDEN, weather: 'clear', wind: 0.5 }
export const LIMITS: Readonly<{ hours: ChannelLimits; weather: ChannelLimits; wind: ChannelLimits; wetness: ChannelLimits }>;
export const DAY_CYCLE_S = 1440;            // 24 h in 24 min (1 h per real minute)
export const TIME_BANDS: readonly { band: TimeBand; from: number; to: number }[]; // night [20,5), dawn [5,7.5), morning [7.5,11), noon [11,15), golden-hour [15,18), dusk [18,20)
export const MOODS: Readonly<Record<Mood, { time: TimePreset; weather: WeatherPreset; wind: number; auto: AutoMode }>>;

export function isTimePreset(v: unknown): v is TimePreset;
export function isWeatherPreset(v: unknown): v is WeatherPreset;
export function isAutoMode(v: unknown): v is AutoMode;
export function isMood(v: unknown): v is Mood;
export function wrapHours(h: number): number;                 // [0, 24); non-finite -> NaN-free fallback by caller
export function hoursArc(from: number, to: number): number;   // shortest signed arc in (-12, 12]
export function advanceChannel(c: Channel, target: number, dt: number, lim: ChannelLimits): Channel;
export function advanceHours(c: Channel, target: number, dt: number, lim: ChannelLimits): Channel; // circular
export function createEnvironmentModel(t?: Partial<EnvironmentTargets>, auto?: AutoMode, clockHours?: number): EnvironmentModel; // at rest on its targets
export function setTargets(m: EnvironmentModel, patch: Partial<EnvironmentTargets>): EnvironmentModel;
export function setAuto(m: EnvironmentModel, auto: AutoMode, clockHours: number): EnvironmentModel;
export function autoTargetHours(m: EnvironmentModel, clockHours: number): number | null; // null when auto is off
export function advanceEnvironment(m: EnvironmentModel, dt: number, clockHours: number): EnvironmentModel;
export function isSettled(s: EnvironmentState, t: EnvironmentTargets): boolean;
export function timeBandOf(hours: number): TimeBand;
export function birdActivityOf(hours: number): 'dawn' | 'day' | 'dusk' | 'night';
export function localClockHours(epochMs: number, tzOffsetMin: number): number; // continuous, [0, 24)
export interface EnvironmentQuery { readonly targets: EnvironmentTargets; readonly auto: AutoMode }
export function parseEnvironmentQuery(search: string): EnvironmentQuery; // total; invalid keys ignored

// ---------- src/math/environmentLook.ts (new, pure) ----------
export type Rgb = [number, number, number]; // linear RGB
export interface SkyParams {
  turbidity: number; rayleigh: number; mieCoefficient: number; mieDirectionalG: number;
  cloudCoverage: number; cloudDensity: number;
  sunDir: [number, number, number];       // unit vector, Sky sunPosition
}
export interface EnvironmentLook {          // mutable, preallocated, written by deriveLook
  sunElevationDeg: number; sunAzimuthDeg: number;
  keyDir: [number, number, number];       // unit; sun or moon
  keyIsMoon: boolean; keyIntensity: number; keyColor: Rgb; shadowIntensity: number;
  hemiIntensity: number; hemiSky: Rgb; hemiGround: Rgb;
  fogColor: Rgb; fogDensity: number;
  exposure: number; envIntensity: number; waterEnvIntensity: number;
  sky: SkyParams; cloudTimeRate: number;
  starVisibility: number; fireflyVisibility: number; daylight: number;
  treelineTint: Rgb; rimColor: Rgb;
  rainStreakAlpha: number; rippleStrength: number; wetness: number;
  windAmpGain: number; windRate: number;
}
export const ELEV_MAX_DEG = 62;
export const ELEV_KEYS: readonly number[]; // [-18, -10, -5, 0, 6, 16, 35, 62]
export const KEY_SWITCH_ELEV = -5;
export const MOON_INTENSITY = 0.35, MOON_ELEV_DEG = 38, MOON_AZ_DEG = 35, MOON_COLOR = 0x9fb4d8;
export const EXPOSURE_FINAL_MIN = 0.05, EXPOSURE_FINAL_MAX = 1.0;
export const REBAKE = { sunDeg: 1.0, turbidity: 0.2, rayleigh: 0.05, mie: 0.0005, cloud: 0.03, minIntervalS: 0.5 } as const;
export function sunElevationDeg(hours: number): number;
export function sunAzimuthDeg(hours: number): number;          // wrapped to [0, 360)
export function directionFromAngles(elevDeg: number, azDeg: number): [number, number, number]; // matches Vector3.setFromSphericalCoords(1, 90° - e, az)
export function keyframe(e: number, values: readonly number[]): number;
export function createLook(): EnvironmentLook;
export function deriveLook(s: EnvironmentState, out: EnvironmentLook): EnvironmentLook;
export function composeExposure(envExposure: number, rigExposure: number): number;
export function needsRebake(baked: SkyParams, now: SkyParams, sinceLastS: number, settled: boolean): boolean;
export interface EnvAudio { readonly windFactor: number; readonly rain: number; readonly night: number }
export function environmentAudio(s: EnvironmentState): EnvAudio;
export interface WetMaterialLook { readonly roughnessDelta: number; readonly albedo: number }
export function wetLook(wetness: number, base: number, delta: number, floor: number): number; // roughness
export function makeStars(seed: number, count: number): Float32Array; // xyz unit directions + brightness, elevation >= 5°

// ---------- src/math/motion.ts (additions) ----------
export const WIND_BASE_MAX = 0.23;             // bound of windAt (was named WIND_MAX)
export const WIND_AMP_GAIN_MIN = 0.25, WIND_AMP_GAIN_MAX = 1.75;
export const WIND_MAX = WIND_BASE_MAX * WIND_AMP_GAIN_MAX; // 0.4025, the bound at strength 1
export const WIND_TIP_SPEED_BASE = 0.191;      // max |d windAt / dt| = 0.16*0.5*0.9 + 0.07*1.7
export const WIND_TIP_SPEED_MAX = 0.45;        // comfort cap, units per motion second
export const DEFAULT_WIND_STRENGTH = 0.5;
export function windAmpGain(s: number): number; // 0.25 + 1.5 s, s clamped to [0, 1]
export function windRate(s: number): number;    // 0.8 + 0.4 s
export function reducedWindFactor(motionScale: number): number; // 0.5 + 0.5 m
export function windAtStrength(x: number, z: number, t: number, s: number): readonly [number, number];
export function windTipSpeedBound(s: number, motionScale: number): number;
export function advanceWindPhase(phase: number, motionDt: number, s: number): number; // phase + motionDt * windRate(s)

// ---------- src/math/faunaMotion.ts (additions) ----------
export const LEAF_POOL = 90;                   // FAUNA_COUNTS.leaves becomes 90
export const LEAF_MAX_SPEED_WIND = 1.2;
export function activeLeafCount(s: number): number;         // round(30 + 60 s), in [30, 90]
export function leafSwayGain(s: number): number;            // 0.7 + 0.6 s
export function leafPose(p: LeafParams, t: number, swayGain?: number): { pos: Vec3; spin: number; envelope: number; cycle: number };
export function butterflyTargetCount(s: number, daylight: number, rain: number): number; // in [0, 9]
export const BUTTERFLY_WIND_DROP = 0.1;
export function butterflyDrop(s: number): number;           // 0.1 * smoothstep(0.6, 1, s)
export const FIREFLY_COUNT = 64, FIREFLY_MAX_SPEED = 0.3;
export interface FireflyParams { bx: number; by: number; bz: number; a: number; b: number; c: number; blinkHz: number; blinkPhase: number }
export function makeFireflies(seed?: number): readonly FireflyParams[];
export function fireflyState(p: FireflyParams, t: number): { pos: Vec3; glow: number }; // glow in [0, 1]

// ---------- src/math/audioMath.ts (extension) ----------
export const RAIN_PEAK = 1.0, CRICKET_PEAK = 1.0;
export const RAIN_SHARE_MAX = 0.5, CRICKET_SHARE_MAX = 0.6;
export const RAIN_LEVEL = 0.5, CRICKET_LEVEL = 0.6;          // internal layer levels (no slider)
export const RAIN_BIRD_DUCK = 0.6, RAIN_CRICKET_DUCK = 0.8;
export const DEFAULT_ENV_AUDIO: EnvAudio;                    // { windFactor: 1, rain: 0, night: 0 }
export function windLevelFactor(s: number): number;          // 0.4 + 1.2 s
export function windCutoffBase(s: number): number;           // 485 * (0.8 + 0.4 s): [388, 582] Hz
export interface SafeMix { master: number; wind: number; creek: number; birds: number; rain: number; crickets: number }
export function worstCaseAmplitude(mix: SafeMix): number;    // adds rain * RAIN_PEAK + crickets * CRICKET_PEAK
export function computeSafeMix(levels: LayerLevels, muted: boolean, env?: EnvAudio): SafeMix;

// ---------- src/math/weatherAudio.ts (new, pure) ----------
export const CRICKET_LOOP_S = 8;
export function generateRainLoop(seed: number, sampleRate: number): readonly [Float32Array, Float32Array];
export function generateCricketLoop(seed: number, sampleRate: number): readonly [Float32Array, Float32Array];

// ---------- src/scene/types.ts (additions) ----------
export interface EnvironmentSnapshot {
  readonly hours: number; readonly band: TimeBand; readonly sunElevationDeg: number;
  readonly weather: { readonly overcast: number; readonly mist: number; readonly rain: number; readonly clear: number };
  readonly wind: number; readonly wetness: number;
  readonly targets: EnvironmentTargets; readonly auto: AutoMode;
  readonly transitioning: boolean; readonly birdActivity: 'dawn' | 'day' | 'dusk' | 'night';
}
export type EnvironmentEventType = 'targets-changed' | 'auto-mode-changed' | 'transition-start' | 'transition-end' | 'band-changed';
export interface EnvironmentEvent { readonly type: EnvironmentEventType; readonly band?: TimeBand }
export interface EnvironmentApi {
  getState(): EnvironmentSnapshot;
  subscribe(listener: (e: EnvironmentEvent) => void): () => void;
  setTimeOfDay(t: TimePreset | number): void; // number = hours; sets auto to 'off'
  setWeather(w: WeatherPreset): void;
  setWind(strength: number): void;            // clamped to [0, 1]
  setAutoMode(mode: AutoMode): void;
  applyMood(mood: Mood): void;
}
// AppContract gains: setMood(mood: string): void.   Metrics gains: envBakes: number.
// AmbientRig gains: readonly rigExposure: number (the rig no longer writes renderer.toneMappingExposure).
// SoundscapeApi gains: setEnvironmentAudio(env: EnvAudio): void; getEnvironmentAudio(): EnvAudio.
// WindHandle.uniforms gains uWindAmp; WindHandle gains setStrength(s).
// SkyLighting gains apply(look, camera), rebakeIfNeeded(look, tSec, settled), setQuality(q), readonly bakes.
// WaterHandle gains setLook(rain, rimColor, envIntensity). TerrainHandle, TreesHandle, FaunaHandle gain setWetness(w).
// TreesHandle gains setTreelineTint(rgb). FaunaHandle gains setEnvironment(wind, daylight, fireflies, rain).
```

## Key Functions with Formal Specifications

### `advanceChannel(c, target, dt, lim)` and `advanceHours`

```ts
d = target - c.value                         // advanceHours: d = hoursArc(c.value, target)
vMax = d >= 0 ? lim.vMaxUp : lim.vMaxDown
vDes = sign(d) * min(vMax, sqrt(2 * lim.aMax * |d|))
vel = c.vel + clamp(vDes - c.vel, -lim.aMax * dt, lim.aMax * dt)
vel = clamp(vel, -max(vMaxUp, vMaxDown), max(vMaxUp, vMaxDown))
step = vel * dt
if (|d| <= SNAP_EPS && |vel| <= lim.aMax * dt) or (sign(step) == sign(d) and |step| >= |d|):
    return { value: target, vel: 0 }        // arrival frame
return { value: c.value + step, vel }        // advanceHours wraps value into [0, 24)
```

- Preconditions: `dt` clamped to `[0, MAX_DT]` by the caller (non-finite treated as 0); `target` finite and in range (hours wrapped).
- Postconditions: `dt == 0` returns `c` unchanged; `|Δvalue| <= max(vMaxUp, vMaxDown) * dt + 1e-12`; `|Δvel| <= aMax * dt` on every non-arrival frame; from rest (`vel = 0`) with a fixed target the value moves monotonically toward the target, never passes it, and arrives within `|d| / vMax + vMax / aMax + 1` seconds of frames with `dt` in `[0.004, 0.05]`; pure and deterministic.
- Loop invariant (repeated calls, fixed target, start at rest): `sign(target - value)` never flips and `sign(vel)` is 0 or `sign(target - value)`.
- `SNAP_EPS = 1e-6` (hours: `1e-6` h).

### `advanceEnvironment(m, dt, clockHours)`

1. `dt` clamped to `[0, 0.05]`; non-finite gives 0.
2. If `m.auto === 'real-clock'`, `targets.hours = wrapHours(clockHours)` (non-finite `clockHours` keeps the previous target). If `'day-cycle'`, `cycleElapsedS += dt` and `targets.hours = wrapHours(cycleAnchorHours + 24 * cycleElapsedS / DAY_CYCLE_S)`.
3. hours via `advanceHours`; overcast, mist and rain toward `WEATHER_TARGETS[targets.weather]`; wind toward `targets.wind`; wetness toward the new `rain.value`.
- Postconditions: every channel value in range; deterministic in `(m, dt, clockHours)`; with `auto = 'off'` the targets are unchanged.

### `autoTargetHours` (real clock and day cycle)

- `localClockHours(epochMs, tzOffsetMin) = wrapHours(((epochMs / 3_600_000) - tzOffsetMin / 60) mod 24)`: continuous in `epochMs` except the 24 to 0 wrap, where `hoursArc` across the wrap equals the elapsed time (no jump on the circle).
- Day cycle: `hoursArc(target(t1), target(t2)) = 24 (t2 - t1) / DAY_CYCLE_S` for `0 <= t2 - t1 < DAY_CYCLE_S / 2`, so the target moves forward at 1/60 h per s and wraps without a jump.
- `setAuto(m, 'day-cycle', ...)` anchors at the current `hours.value`; `setAuto(m, 'real-clock', clockHours)` sets the target to the clock, so the channel glides there at the hours limits. `setTargets` with `hours` sets `auto = 'off'`.

### `deriveLook(s, out)`

```ts
e = sunElevationDeg(s.hours.value); az = sunAzimuthDeg(s.hours.value)
o = s.overcast.value; m = s.mist.value; r = s.rain.value; w = s.wetness.value
O = clamp01(o + 0.8 r + 0.3 m); M = clamp01(m + 0.3 r)
sunI  = keyframe(e, [0, 0, 0, 0.35, 1.3, 2.4, 3.0, 3.2]) * (1 - 0.75 O)
moonI = keyframe(e, [0.35, 0.3, 0, 0, 0, 0, 0, 0]) * (1 - 0.7 O)
keyIsMoon = e <= KEY_SWITCH_ELEV
keyDir = keyIsMoon ? MOON_DIR : directionFromAngles(e, az); keyIntensity = keyIsMoon ? moonI : sunI
keyColor = desaturate(keyIsMoon ? MOON_RGB : keyframeRgb(e, SUN_COLORS), 0.5 O)
shadowIntensity = 1 - 0.75 O
hemiIntensity = keyframe(e, [0.14, 0.2, 0.35, 0.55, 0.75, 0.9, 0.95, 1.0]) * (1 + 0.15 O)
hemiSky, hemiGround = desaturate(keyframeRgb(e, ...), 0.55 O)
fogColor = mixToward(desaturate(keyframeRgb(e, FOG_COLORS), 0.5 O), luminanceGray * 1.05, 0.3 M)
fogDensity = 0.0065 * (1 + 0.6 O + 2.8 M)
exposure = clamp(keyframe(e, [0.85, 0.85, 0.82, 0.78, 0.74, 0.72, 0.69, 0.68]) * (1 + 0.08 O), 0.68, 0.85)
envIntensity = keyframe(e, [0.12, 0.15, 0.22, 0.30, 0.33, 0.35, 0.38, 0.40]) * (1 - 0.3 O)
waterEnvIntensity = 0.22 * envIntensity / 0.35
sky = { turbidity: keyframe(e, T) + 6 O, rayleigh: keyframe(e, R) * (1 - 0.4 O), mie: keyframe(e, MIE) * (1 + O),
        mieG: 0.82, cloudCoverage: min(0.95, 0.4 + 0.5 O + 0.1 M), cloudDensity: 0.4 + 0.4 O, sunDir: directionFromAngles(e, az) }
cloudTimeRate = 0.5 + 1.0 * s.wind.value
starVisibility = (1 - smoothstep(-12, -4, e)) * (1 - O) * (1 - M)
fireflyVisibility = (1 - smoothstep(-8, -1, e)) * (1 - r)
daylight = smoothstep(-4, 6, e) * (1 - r)
treelineTint = clampRgb(fogColor / FOG_DEFAULT_RGB, 0, 1.25); rimColor = hemiSky
rainStreakAlpha = 0.32 r; rippleStrength = r; wetness = w
windAmpGain = windAmpGain(s.wind.value); windRate = windRate(s.wind.value)
```

Keyframe tables (sRGB hex, converted once to linear RGB):

| e (deg) | -18 | -10 | -5 | 0 | 6 | 16 | 35 | 62 |
|---|---|---|---|---|---|---|---|---|
| sun color | ff7a45 | ff7a45 | ff7a45 | ff8a50 | ffb070 | ffd9a8 | ffeedd | fff4e6 |
| hemi sky | 1a2540 | 26324f | 4a5a80 | 9aa4c8 | a6bce0 | a9c8f0 | b0d0f4 | b4d4f5 |
| hemi ground | 10160e | 161e12 | 2a3320 | 4a5a32 | 566f38 | 5c7a3c | 5f7f3e | 627f40 |
| fog color | 0f1522 | 182033 | 3a4258 | 8f8a8c | b0b49c | b9c9a8 | c0d0b4 | c4d4bc |
| turbidity | 4 | 4 | 5 | 6 | 5 | 4 | 3 | 2.5 |
| rayleigh | 1.5 | 1.5 | 2.5 | 3.0 | 2.6 | 2.2 | 1.8 | 1.6 |
| mie | 0.006 | 0.006 | 0.008 | 0.009 | 0.007 | 0.006 | 0.005 | 0.004 |

- Preconditions: `s` channel values in range.
- Postconditions (bounds, any state): `keyDir` and `sky.sunDir` unit length within 1e-9; `keyIntensity` in `[0, 3.2]`; `shadowIntensity` in `[0.25, 1]`; `hemiIntensity` in `[0.14, 1.15]`; every color channel in `[0, 1]` except `treelineTint` in `[0, 1.25]`; `fogDensity` in `[0.0065, 0.0286]`; `exposure` in `[0.68, 0.85]`; `envIntensity` in `[0.084, 0.40]`; `turbidity` in `[2.5, 12]`; `rayleigh` in `[0.9, 3.0]`; `mieCoefficient` in `[0.004, 0.018]`; `cloudCoverage` in `[0.4, 0.95]`; `cloudDensity` in `[0.4, 0.8]`; every visibility and alpha in `[0, 1]`; all finite; at `e = KEY_SWITCH_ELEV` both sun and moon intensities are 0; writes only into `out`, no allocation.
- Default: `deriveLook(createEnvironmentModel().state)` equals today's constants within 1e-9 (sun 2.4 `0xffd9a8` at 16° / 215°, hemi 0.9, fog `0xb9c9a8` 0.0065, exposure 0.72, environment 0.35, water 0.22, turbidity 4, rayleigh 2.2, mie 0.006, mieG 0.82, coverage 0.4, density 0.4, wind gain 1, rate 1, treeline tint 1, rim `0xa9c8f0`, shadow intensity 1).

### `composeExposure(env, rig)`

`clamp(env * rig / MB_EXPOSURE_BASELINE, 0.05, 1.0)`; non-finite `rig` uses the baseline, non-finite `env` uses 0.72. Postconditions: monotone non-decreasing in each argument; equals `env` when `rig = 0.72`; in `[0.05, 1.0]`.

### `needsRebake(baked, now, sinceLastS, settled)`

True iff `sinceLastS >= REBAKE.minIntervalS` and (the angle between `baked.sunDir` and `now.sunDir` >= 1.0°, or any of `|Δturbidity| >= 0.2`, `|Δrayleigh| >= 0.05`, `|ΔmieCoefficient| >= 0.0005`, `|ΔcloudCoverage| >= 0.03`, `|ΔcloudDensity| >= 0.03`, or (`settled` and any difference is non-zero)). Postconditions: false whenever `sinceLastS < 0.5`, so at most 2 bakes per second; identical inputs never re-bake; pure.

### `computeSafeMix(levels, muted, env = DEFAULT_ENV_AUDIO)`

```ts
if (muted) return zeros
ρs = RAIN_SHARE_MAX * clamp01(env.rain);  cs = CRICKET_SHARE_MAX * clamp01(env.night)
f  = clamp(env.windFactor, 0.4, 1.6)  (non-finite -> 1)
wind     = min(1, clampLevel(levels.wind) * f) * WIND_BUDGET * (1 - ρs) / WIND_PEAK
creek    = clampLevel(levels.creek) * CREEK_BUDGET * (1 - ρs) / CREEK_PEAK
rain     = RAIN_LEVEL * ρs * (WIND_BUDGET + CREEK_BUDGET) / RAIN_PEAK
birds    = clampLevel(levels.birds) * (1 - RAIN_BIRD_DUCK * rainClamped) * BIRD_BUDGET * (1 - cs) / BIRD_PEAK
crickets = CRICKET_LEVEL * (1 - RAIN_CRICKET_DUCK * rainClamped) * cs * BIRD_BUDGET / CRICKET_PEAK
uniform ulp guard as today
```

- Proof of the ceiling: each term's worst case is its numerator, so the total is at most `(W + C)(1 - ρs) + (W + C) ρs + B (1 - cs) + B cs = W + C + B = 0.85` for any levels, any `ρs` in `[0, 0.5]`, `cs` in `[0, 0.6]`, any `f`.
- Default: `env = DEFAULT_ENV_AUDIO` returns today's `wind`, `creek`, `birds` values exactly and `rain = crickets = 0`.
- Micro-break: `MB_DUCK` gains `rain: 0.4`, `crickets: 0.2`; the wind breathe cap uses `computeSafeMix(FULL_LEVELS, false, env).wind` for the current `env`.

### `environmentAudio(s)`

`windFactor = windLevelFactor(s.wind.value)`, `rain = s.rain.value`, `night = 1 - smoothstep(-12, -2, sunElevationDeg(s.hours.value))`. Dusk (18.4 h) gives `night = 0.42`, night (23 h) gives 1, golden hour gives 0.

### `generateRainLoop(seed, sr)` and `generateCricketLoop(seed, sr)`

- Rain: raw length `seamlessRawLength(sr)`. Per channel (seeds `seed` and `seed ^ 0x52a1`): pink noise through a one-pole highpass at 500 Hz and a one-pole lowpass at 6,000 Hz (both cutoffs through `clampFrequency`), gain 0.7, plus droplets at Poisson rate 35 /s: `a * exp(-t / τ) * sin(2π f t)`, `f` in `[1800, 4800]` Hz clamped by `clampFrequency`, `τ` in `[2, 6]` ms, `a` in `[0.2, 1]`, length `5 τ`, gain 0.5. Then `normalizePeak`, then `buildSeamlessLoop`.
- Crickets: length `round(8 * sr)` per channel. 3 crickets; each has carrier `f` in `[3900, 4700]` Hz (clamped), pulses of `[12, 18]` ms with a raised-cosine envelope, 3 or 4 pulses per chirp at `[30, 40]` ms spacing, chirp period `8 / k` s with integer `k` in `[9, 13]`, amplitude in `[0.5, 1]`, pan in `[-0.6, 0.6]` as channel gains `(cos θ, sin θ)`, `θ = (pan + 1) π / 4`. Samples are written at index `mod L`, so the loop is seamless by construction. Both channels share one peak scale to 0.95.
- Postconditions: two channels of the stated length; every sample finite and `|x| <= 0.95`; deterministic per `(seed, sr)`; wrap step `|x[L-1] - x[0]| <= SEAM_SAMPLE_TOL`; every synthesized frequency in `[FREQ_MIN, maxFrequency(sr)]`; invalid `sr` throws `RangeError` like `buildSeamlessLoop`.

### `parseEnvironmentQuery(search)`

Parses with `URLSearchParams` (a malformed string yields no keys). `mood` first (if `isMood`), then `time` (`isTimePreset`, or a decimal number `0 <= h < 24` matching `/^\d{1,2}(\.\d{1,4})?$/`), `weather` (`isWeatherPreset`), `wind` (decimal in `[0, 1]` matching `/^(0(\.\d{1,4})?|1(\.0{1,4})?)$/`), `auto` (`isAutoMode`). Each invalid key is ignored. Postconditions: total for any string; the result is a valid `EnvironmentQuery`; `''` gives `DEFAULT_TARGETS` with `auto = 'off'`; idempotent for canonical strings (`parse(format(q)) = q`).

### Scene application (`src/scene/environment.ts`)

`createEnvironment(deps)` owns the model, the look, the API, events, and the 4 Hz audio push. `update(dt, tSec, camera)`:

1. `model = advanceEnvironment(model, dt, deps.clockHours())` (`clockHours` injected; `main.ts` passes `localClockHours(Date.now(), new Date().getTimezoneOffset())` evaluated at most once per second).
2. `deriveLook(model.state, look)`.
3. Writes: `sky.apply(look, camera)` (Sky uniforms incl. cloud `time += dt * cloudTimeRate`, key light direction, color, intensity, shadow intensity; hemi; fog; `scene.environmentIntensity`; star opacity, visibility and camera-anchored position); `water.setLook(look.rippleStrength, look.rimColor, look.waterEnvIntensity)`; `wind.setStrength(model.state.wind.value)`; `trees.setTreelineTint(look.treelineTint)`; `terrain/trees/fauna.setWetness(look.wetness)`; `fauna.setEnvironment(wind, daylight, fireflyVisibility, rain)`; `weatherFx.update(tSec, look, camera, wind)`.
4. `sky.rebakeIfNeeded(look, tSec, isSettled(...))`.
5. Audio: when any `EnvAudio` field changed by more than 0.002 and >= 0.25 s passed, `soundscape.setEnvironmentAudio(env)`; when `birdActivityOf(hours)` changed, `soundscape.setBirdActivity(activity)`.
6. Events: `transition-start` when a channel leaves rest, `transition-end` when all channels settle, `band-changed` when `timeBandOf(hours)` changes. API setters emit `targets-changed` and, if auto changed, `auto-mode-changed`.

### Soundscape changes (`src/audio/soundscape.ts`)

- `LoopBuffers` gains `rain` and `crickets` (2 channels each), generated in `createLoopBuffers`.
- `buildAudioGraph` adds `rain: loop -> rain gain -> master` and `crickets: loop -> cricket gain -> master`, both started in `graph.start`, both disconnected in `dispose`.
- `setEnvironmentAudio(env)`: clamps and records `env` (also while locked); while unlocked it re-applies the mix with `ENV_AUDIO_TAU = 1.0` s (95 % settle 3 s >= `MIN_RAMP_S`) and moves both wind filter bases to `clampFrequency(windCutoffBase(s), sr)` with the same tau. The LFO depth stays 265 Hz, so the realized sweep is `[base - 265, base + 265]` within `[123, 847]` Hz.
- `layerTargets` caps the duck-scaled layers at `computeSafeMix(FULL_LEVELS, false, env)`.

## Algorithmic Pseudocode

### Environment frame update

```ts
ALGORITHM environmentUpdate(dt, tSec, camera)
  dt <- isFinite(dt) ? clamp(dt, 0, MAX_DT) : 0
  prev <- model
  model <- advanceEnvironment(model, dt, clockHours())
  deriveLook(model.state, look)                       // writes into the preallocated look
  applyLook(look, camera, dt)                         // uniform and field writes only
  settled <- isSettled(model.state, model.targets)
  IF needsRebake(bakedSky, look.sky, tSec - lastBakeSec, settled) THEN
    sky.bake(look.sky)                                // CubeCamera -> fromCubemap(target) in place
    bakedSky <- copyInto(bakedSky, look.sky); lastBakeSec <- tSec; bakes <- bakes + 1
  END IF
  env <- environmentAudio(model.state)
  IF changedBeyond(env, sentEnv, 0.002) AND tSec - lastAudioSec >= 0.25 THEN
    soundscape.setEnvironmentAudio(env); sentEnv <- env; lastAudioSec <- tSec
  END IF
  activity <- birdActivityOf(model.state.hours.value)
  IF activity != sentActivity THEN soundscape.setBirdActivity(activity); sentActivity <- activity END IF
  emitEvents(prev, model)
```

Precondition: handles built; `look` preallocated. Postcondition: nothing allocated on the frame path except at most one `EnvAudio` per 0.25 s; the scene reflects `model.state`.

### Leaf gating in strong wind

```ts
ALGORITHM writeLeaves(t, s)
  n <- activeLeafCount(s)
  FOR i IN 0 .. LEAF_POOL-1 DO
    pose <- leafPose(params[i], t, gain[i])
    IF pose.cycle != lastCycle[i] THEN                // respawn: envelope is 0 here
      lastCycle[i] <- pose.cycle; active[i] <- i < n; gain[i] <- leafSwayGain(s)
      pose <- leafPose(params[i], t, gain[i])
    END IF
    scale <- active[i] ? pose.envelope : 0
    write instance i
  END FOR
```

Invariant: a leaf's active flag and sway gain change only at a cycle wrap, where its envelope is 0, so no leaf pops or jumps.

## Example Usage

```ts
import { createEnvironmentModel, setTargets, advanceEnvironment, parseEnvironmentQuery } from './math/environment';
import { createLook, deriveLook, composeExposure } from './math/environmentLook';
import { computeSafeMix, DEFAULT_LEVELS } from './math/audioMath';

const q = parseEnvironmentQuery('?time=dusk&weather=rain&wind=0.8&auto=off');
let m = createEnvironmentModel(q.targets, q.auto);          // starts at rest on dusk, rain, 0.8
m = setTargets(m, { weather: 'clear' });                    // rain fades over about 25 s
for (let i = 0; i < 20; i++) m = advanceEnvironment(m, 0.05, 0);
const look = deriveLook(m.state, createLook());
renderer.toneMappingExposure = composeExposure(look.exposure, rig.rigExposure);
const mix = computeSafeMix(DEFAULT_LEVELS, false, { windFactor: 1.36, rain: m.state.rain.value, night: 0.42 });

// spec 07 HUD (later) and the preview
environment.setTimeOfDay('night');
environment.setWind(0.2);
window.__app.setMood('soft-rain');
```

## Correctness Properties

*A property is a characteristic or behavior that should hold true across all valid executions of a system — a formal statement about what the system should do. Properties bridge human-readable specifications and machine-verifiable guarantees.*

Generators: channel states from `fc.record` of finite values in range plus velocities in `[-vMax, vMax]`; `dt` sequences from `fc.double({ min: 0.004, max: 0.05, noNaN: true })` plus `0` and non-finite edge cases; targets and presets from `fc.constantFrom`; arbitrary hours from `fc.double({ min: -1e6, max: 1e6 })`; seeds from `fc.integer({ min: 0, max: 2 ** 32 - 1 })`; sample rates from `[22050, 96000]`. Every property runs at least 100 times and is tagged `Feature: 06-environment-time-weather-wind, Property N: <title>`.

### Property 1: Channels are rate-bounded and acceleration-bounded

For any channel, any target, any limits from `LIMITS` and any `dt` in `[0, 0.05]`, `advanceChannel` (and `advanceHours` with circular distance) changes the value by at most `vMax * dt`, keeps `|vel| <= vMax`, changes the velocity by at most `aMax * dt` except on the arrival frame, keeps the value in range, returns the input unchanged for `dt = 0`, and returns identical output for identical input.

**Validates: Requirements 1.1, 1.2, 1.3, 1.6, 1.8, 1.9**

### Property 2: From rest a channel converges monotonically with no overshoot

For any channel at rest, any fixed target and any `dt` sequence in `[0.004, 0.05]`, the distance to the target never increases, the value never passes the target, and the value equals the target exactly after at most `|d| / vMax + vMax / aMax + 1` seconds of frames.

**Validates: Requirements 1.4**

### Property 3: Interrupted transitions stay smooth

For any start model and any sequence of interleaved frames and API target changes (time presets or hours, weather presets, wind strengths, auto modes), every channel value stays continuous with per-frame change at most `vMax * dt`, every velocity change is at most `aMax * dt` except on arrival frames, every value stays in range, and replaying the same sequence gives the same states.

**Validates: Requirements 1.5, 1.7, 1.9, 3.4**

### Property 4: Derived look parameters are bounded for any state

For any environment state, `deriveLook` produces unit `keyDir` and `sky.sunDir` (within 1e-9), key intensity in `[0, 3.2]`, shadow intensity in `[0.25, 1]`, hemisphere intensity in `[0.14, 1.15]`, every color channel in `[0, 1]` (treeline tint in `[0, 1.25]`), fog density in `[0.0065, 0.0286]`, exposure in `[0.68, 0.85]`, environment intensity in `[0.084, 0.40]`, turbidity in `[2.5, 12]`, rayleigh in `[0.9, 3.0]`, mie in `[0.004, 0.018]`, cloud coverage in `[0.4, 0.95]`, cloud density in `[0.4, 0.8]`, and every visibility and alpha in `[0, 1]`, all finite; and for any wetness in `[0, 1]`, `wetLook` returns a roughness in `[floor, base]` that is non-increasing in wetness and an albedo factor in `[0.88, 1]`.

**Validates: Requirements 4.3, 4.4, 6.1, 6.4, 6.6, 6.9, 8.1, 8.2, 8.3, 8.4, 8.5, 9.5**

### Property 5: Look parameters are continuous in the state and the key light switch is dark

For any hours `h` and any small step `δ` in `(0, 0.01]` h, every scalar look parameter at `h + δ` differs from its value at `h` by at most `L * δ` for its stated Lipschitz bound (keyframe slopes times `dE/dh <= 16.3°/h`), the sun direction is continuous across the 24 h wrap, and at any elevation within 0.01° of `KEY_SWITCH_ELEV` both the sun and moon intensities are at most 1e-3.

**Validates: Requirements 4.1, 4.5, 6.2**

### Property 6: Exposure composition is bounded and neutral at the rig baseline

For any environment exposure in `[0.68, 0.85]` and any rig exposure (including non-finite), `composeExposure` lies in `[0.05, 1.0]`, is monotone non-decreasing in each argument, and equals the environment exposure when the rig exposure is `MB_EXPOSURE_BASELINE`.

**Validates: Requirements 5.1, 5.2, 5.3, 5.4**

### Property 7: Re-bake throttle respects the interval and the thresholds

For any baked and current sky parameters, any elapsed time and any settled flag, `needsRebake` is false when the elapsed time is below 0.5 s, false when the parameters are identical, and true when the elapsed time is at least 0.5 s and the sun moved at least 1° or any sky parameter moved at least its threshold.

**Validates: Requirements 7.2, 7.3, 7.4, 7.5**

### Property 8: Wind gain is bounded by WIND_MAX and the comfort cap

For any strength `s` (including out-of-range and non-finite), any point, any motion time and any motion scale `m` in `[0, 1]`, `windAtStrength` has magnitude at most `WIND_BASE_MAX * windAmpGain(s) <= WIND_MAX = 0.4025`, equals `windAt` at `s = 0.5`, `windAmpGain` and `windRate` are monotone non-decreasing in `s`, `windTipSpeedBound(s, m) <= WIND_TIP_SPEED_MAX`, a finite-difference estimate of the tip speed of `windAtStrength` along an advancing phase never exceeds that bound, and `advanceWindPhase` is continuous (phase change at most `0.05 * 1.2` per frame).

**Validates: Requirements 10.1, 10.2, 10.3, 10.4, 10.5**

### Property 9: Fauna stays within its bounds in any wind

For any strength `s`, any seed and any motion time, `activeLeafCount(s)` is in `[30, 90]` and equals 60 at `s = 0.5`; every leaf with sway gain `leafSwayGain(s)` moves at most `LEAF_MAX_SPEED_WIND` per motion second (at most `LEAF_MAX_SPEED` at `s <= 0.5`); `butterflyTargetCount` is in `[0, 9]`, equals 9 when `s <= 0.6` with full daylight and no rain, and is non-increasing in `s`; butterflies keep a ground clearance of at least 0.1 with `butterflyDrop(s)`; every firefly moves at most `FIREFLY_MAX_SPEED` with glow in `[0, 1]`; and the first 60 leaves of the 90-leaf pool equal today's 60 leaves.

**Validates: Requirements 6.7, 6.8, 10.6, 10.7, 10.8, 10.9, 10.10**

### Property 10: The extended safe mix never exceeds the ceiling

For any layer levels (including non-finite), any mute flag and any `EnvAudio` (including non-finite and out-of-range), `computeSafeMix` returns finite non-negative gains with `worstCaseAmplitude <= 0.85`; with `DEFAULT_ENV_AUDIO` it returns today's wind, creek and bird gains exactly and zero rain and cricket gains; and with the micro-break duck the capped layer gains still give a worst case of at most 0.85.

**Validates: Requirements 11.8, 13.1, 13.2, 13.3, 13.4, 13.5, 13.6, 13.7**

### Property 11: Rain and cricket loops are bounded, deterministic and in band

For any seed and any sample rate in `[22050, 96000]`, `generateRainLoop` and `generateCricketLoop` return two channels of the stated length, every sample finite with absolute value at most 0.95, a wrap step at most `SEAM_SAMPLE_TOL`, identical output for identical input, and every synthesized frequency within `[FREQ_MIN, maxFrequency(sampleRate)]`; `windCutoffBase(s) ± 265` lies within the frequency band for every `s`.

**Validates: Requirements 11.6, 12.1, 12.2, 12.3, 12.4, 12.5, 12.6**

### Property 12: Presets, moods and query parsing are total

For any string, `parseEnvironmentQuery` returns a valid query whose targets are in range and whose auto mode is valid; invalid keys leave the defaults; canonical queries round-trip (`parse(format(q))` equals `q`); and for any JavaScript value, each `is*` guard returns true exactly for its listed literals.

**Validates: Requirements 2.6, 15.2, 15.3, 15.4, 15.5**

### Property 13: Automatic modes are continuous, monotone and wrap without jumps

For any epoch times `t1 <= t2` with `t2 - t1 < 12` hours and any time-zone offset, the circular arc from `localClockHours(t1)` to `localClockHours(t2)` equals `(t2 - t1)` in hours (within 1e-9); for any day-cycle elapsed times `e1 <= e2` with `e2 - e1 < 720` s, the target arc equals `24 (e2 - e1) / 1440` h; and the hours channel following either target never moves backward once it has caught up.

**Validates: Requirements 3.2, 3.3, 3.6**

### Property 14: Time bands and bird activity are total and consistent

For any finite hours, `timeBandOf` returns exactly one band, each time preset's hours fall in the band of the same name, `birdActivityOf` maps dawn to `dawn`, morning, noon and golden hour to `day`, dusk to `dusk` and night to `night`, and the default hours give `day`.

**Validates: Requirements 2.1, 11.1**

## Error Handling

- **Invalid API input:** unknown presets, moods and auto modes are ignored; non-finite hours and wind are ignored; finite out-of-range wind is clamped to `[0, 1]`; hours are wrapped into `[0, 24)`. No warning (spec 07 may pass stored user values).
- **Invalid query:** each key is validated alone; invalid keys are ignored; the boot never throws on a query.
- **Non-finite frame input:** `dt` and `clockHours` non-finite are treated as 0 and "keep the previous target".
- **PMREM bake failure:** `rebakeIfNeeded` wraps the bake in `try`; on an exception it warns once, keeps the previous environment map, and stops re-baking for the session (the scene stays lit by lights and the last map).
- **Lost WebGL context:** the loop halts (spec 01); on restore the next frame re-bakes because the baked sky is marked stale.
- **Audio locked or missing:** `setEnvironmentAudio` and `setBirdActivity` record the values while locked and apply them at unlock; without Web Audio they are no-ops.
- **Flora disabled:** the environment skips the wind, trees, grass and fauna writes when those handles are absent.
- **Reduced motion:** visual wind amplitude scales with `reducedWindFactor(m)`; rain fall speed scales with `0.5 + 0.5 m`; environment transitions keep their rates (they are slow already).
- **Dispose:** `environment.dispose()` is idempotent; it unsubscribes listeners and disposes the rain, stars, fireflies, cube target, cube camera and PMREM target. Each builder's existing `dispose()` frees its own additions.

## Testing Strategy

### Property-based tests (fast-check, at least 100 runs each)

- `tests/pbt/environmentModel.pbt.test.ts`: Properties 1, 2, 3, 12, 13, 14.
- `tests/pbt/environmentLook.pbt.test.ts`: Properties 4, 5, 6, 7.
- `tests/pbt/windStrength.pbt.test.ts`: Property 8; the spec 02 `motion.pbt.test.ts` `windAt` test switches to `WIND_BASE_MAX`.
- `tests/pbt/faunaWind.pbt.test.ts`: Property 9; spec 02 fauna tests updated for the 90-leaf pool.
- `tests/pbt/audioEnvironment.pbt.test.ts`: Properties 10 and 11; the spec 04 safe-mix property keeps running on the default environment.

### Unit tests

- `tests/unit/environmentLook.test.ts`: the default look equals today's constants within 1e-9; preset elevations (3.2°, 43.8°, 62°, 16°, -6.5°, -59.9°); keyframe tables match the design.
- `tests/unit/environment.test.ts` (scene controller with fake handles and a fake soundscape): API setters and validation, events, auto-mode switching on `setTimeOfDay`, `applyMood`, bird activity calls only on change, audio push throttle, re-bake counting, no allocation growth on the frame path (spy counters), dispose.
- `tests/unit/skyLighting.test.ts`, `creekWater.test.ts`, `wind.test.ts`, `treesFoliage.test.ts`, `terrainMesh.test.ts`, `ambientFauna.test.ts`, `weatherFx.test.ts`: uniforms exist and are written; the rain-ripple and `uWindAmp` GLSL is present in the patched shaders; the env texture object is stable across bakes; draw ranges per quality; dispose frees the new resources.
- `tests/unit/ambientRig.test.ts`, `manualCamera.test.ts`: the rig no longer writes `renderer.toneMappingExposure` and `rigExposure` follows the old values.
- `tests/unit/soundscape.test.ts`: rain and cricket nodes exist and are started and disposed; `setEnvironmentAudio` ramps with tau >= `MIN_RAMP_TAU`; wind filter bases follow wind strength; the duck includes rain and crickets.
- `tests/unit/main.test.ts` style checks stay in the verifier (main is not unit-tested today).

### Headless verification

- `verify:webgl`: each time preset and each weather preset through `?time=` and `?weather=` at High (and night and rain also at Low); non-blank, budgets, no GL errors; night mean luma >= 14; rain draws >= 1,000 lines (`renderer.info.render.lines`) and changes the upper-frame pixels between steps; a `setMood('quiet-night')` transition from the default stepped at 50 ms for 40 s with the loop stopped: max frame-to-frame mean luma change <= 2.0 and bake frames within `2 x` the neighboring changes plus 0.5; the default boot keeps exposure 0.72 at the Window_View.
- `verify:audio`: offline renders of the full mix at worst-case environment (rain 1, night 1, wind 1, all sliders 1) and solos of rain and crickets: peak <= 0.87, no NaN, solos non-silent.
- `verify:budget`: the environment section (High preset p95 vs default, transition p95, bake timing).

## Performance Considerations

- Frame path: pure math plus about 45 writes; no allocation; < 0.05 ms per frame (estimate, checked by the unit allocation spies and the budget run).
- PMREM: at most 2 bakes per second, only while the sky changes; a static preset performs no bakes after the settle bake.
- Rain: GPU-only animation (vertex shader), no buffer upload per frame; hidden when dry.
- Audio: two extra looping sources and two gains; environment updates at most 4 per second with `setTargetAtTime`.
- Memory: rain and cricket buffers about 5.4 MB at 48 kHz; cube target 256² x 6 RGBA half float about 3 MB, PMREM target unchanged.

## Security Considerations

- No network requests, no assets, no `eval`. The query parser reads `location.search` through `URLSearchParams` and accepts only enumerated literals and bounded decimal patterns; nothing from the query reaches the DOM, a shader or a selector.
- `EnvironmentApi` is not on `window.__app`; `setMood` accepts only the enumerated moods.

## Dependencies

- Existing: `three@0.187.0` (`Sky` cloud uniforms, `PMREMGenerator.fromCubemap`, `CubeCamera`, `WebGLCubeRenderTarget`, `LineSegments`, `Points`, `LightShadow.intensity`), Web Audio, Vitest, fast-check, Playwright, rolldown (already used by `verify-audio`).
- New files: `src/math/environment.ts`, `src/math/environmentLook.ts`, `src/math/weatherAudio.ts`, `src/scene/environment.ts`, `src/scene/weatherFx.ts`, and the tests listed above.
- Modified: `src/math/{motion,faunaMotion,audioMath}.ts`, `src/scene/{types,skyLighting,creekWater,wind,treesFoliage,terrainMesh,ambientFauna}.ts`, `src/camera/ambientRig.ts`, `src/audio/soundscape.ts`, `src/main.ts`, `scripts/{verify-webgl,verify-audio}.mjs`, and affected spec 01 to 05 tests.
