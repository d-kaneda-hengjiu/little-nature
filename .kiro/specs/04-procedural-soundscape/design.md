# Design Document: 04-procedural-soundscape

## Overview

This spec adds the zero-asset Web Audio soundscape of Little Nature: a calm-focus biophilic mix synthesized entirely in code with no audio files. Three layers play continuously: a steady 1/f pink-noise breeze and foliage bed, a soft low-passed creek murmur whose level and stereo pan follow the camera's distance to the creek, and sparse stochastic birdsong. The mix is calibrated for cognitive work, so continuous water never dominates and nothing startles.

All DSP math (noise generation, seamless loop construction, the safe-mix solver, frequency clamps, LFO cutoff mapping, the bird event planner, creek proximity and pan mapping, and ramp helpers) is pure TypeScript in `src/math/audioMath.ts` with no Web Audio, `three`, or DOM imports, so it is fully property-tested without a browser. The Web Audio graph and lifecycle live in `src/audio/soundscape.ts`, which builds a node graph from any `BaseAudioContext` (so the same builder renders into an `OfflineAudioContext` for headless verification) and exposes a small `SoundscapeApi` handed to spec 05 from `boot()`. The `window.__app` `AppContract` shape is unchanged.

Notation: TypeScript 5 (strict), Web Audio API, no `AudioWorklet` and no `ScriptProcessorNode` (both would introduce module URLs or deprecated nodes in the single-file build).

### Facts from specs 01-03 (verified against the committed code)

| Fact | Source |
|---|---|
| `cxOf(z)` returns the creek centerline x at depth z; pure, import-free | `src/math/terrainHeight.ts` |
| `WATER_Y = -0.35`, `WATER_HALF_WIDTH = 2.2` | `src/math/terrainHeight.ts` |
| `mulberry32(seed)` returns a deterministic `() => number` in `[0, 1)` | `src/math/prng.ts` |
| `ExperienceApi` (`setGlidePaused`, `isGlidePaused`, `startMicroBreak`, `cancelMicroBreak`, `getState`, `subscribe`) and `ExperienceEvent` types; `subscribe` returns an unsubscribe closure and delivers events synchronously during the frame update | `src/scene/types.ts`, `src/camera/ambientRig.ts` |
| `ExperienceEventType` = `glide-paused` \| `reduced-motion` \| `microbreak-start` \| `microbreak-phase` \| `microbreak-complete` \| `microbreak-cancel`; `microbreak-phase` carries a `phase` field | `src/scene/types.ts` |
| `ExperienceState` includes `paused`, `reduced`, `speed`, `arcFraction`, `exposure`, and `microBreak { active, phase, elapsed, remaining }` | `src/scene/types.ts` |
| `main.ts` keeps the rig's `ExperienceApi` in a module-scope `experience` variable, built in `boot()` after the camera and before the warm-up frame; disposes layers on `pagehide` when `!event.persisted`; `stepFrame(timeMs)` clamps `dt` to `MAX_DT = 0.05` and runs per-frame updates before `renderer.render` | `src/main.ts` |
| `main.ts` already listens for `visibilitychange` (halts/resumes the render loop) and `pagehide`; the `#loading` element shows a WebGL-2 fallback string | `src/main.ts` |
| `camera` is a `PerspectiveCamera`; its world position and yaw are available every frame | `src/main.ts`, `src/camera/ambientRig.ts` |
| `verify-webgl.mjs` serves `dist/index.html`, waits for `#loading.ready`, drives `window.__app`, and fails on any `console.error`, `pageerror`, or external request | `scripts/verify-webgl.mjs` |
| Build is Vite + `vite-plugin-singlefile`; `dist/index.html` <= 1,048,576 bytes (currently ~608 KB) | `vite.config.ts`, `scripts/check-bundle-size.mjs` |

### Resolved decisions

| # | Decision | Value / consequence |
|---|---|---|
| D1 | **Peak normalization.** Kellet pink noise (0.11 scaling) and brown noise (leaky integrator) can exceed +/-1. Generate the whole buffer, measure the absolute peak, then scale so the peak equals `NORM_TARGET`. | `NORM_TARGET = 0.95`. Every generated sample is finite and within [-0.95, 0.95] by construction. |
| D2 | **Seamless loops via equal-power crossfade.** Generate `loopLen + overlap` seconds of noise, then crossfade the trailing `overlap` onto the leading `overlap` with a cos/sin pair so the summed power is flat (the two halves are uncorrelated noise, so powers add, not amplitudes); the result is a `loopLen`-second buffer with no click at the seam and no mid-loop level dip. | `LOOP_LEN_S = 6`, `CROSSFADE_S = 0.75`. Wind bed is mono; creek is stereo (two independent noise channels for width). Sample rate is always `ctx.sampleRate`. |
| D3 | **Provable master ceiling.** `computeSafeMix(sliders, muted)` returns per-layer node gains whose worst-case amplitude sum, including each layer's peak bound, the bird voice peak, and the delay's steady-state gain `1/(1-fb)`, times the master gain, is `<= MASTER_CEILING`. A fixed per-layer budget that sums to the ceiling makes it provable. | `MASTER_CEILING = 0.85`, budgets `WIND_BUDGET = 0.34`, `CREEK_BUDGET = 0.26`, `BIRD_BUDGET = 0.25` (sum 0.85). The `DynamicsCompressorNode` is a second, independent safety stage. |
| D4 | **Feedback stability.** The bird feedback-delay gain is clamped strictly below 1, and its steady-state amplification `1/(1-fb)` is folded into the bird peak bound used by D3. | `DELAY_FEEDBACK_MAX = 0.45` -> `1/(1-0.45) = 1.8182`. |
| D5 | **Frequency bounds.** Every `BiquadFilterNode` frequency and every `OscillatorNode` frequency is clamped strictly within `[FREQ_MIN, FREQ_MAX] = [40, 18000]` Hz and additionally below `0.45 * ctx.sampleRate` (a Nyquist margin), in the math, before it reaches any node. | At 22,050 Hz, `0.45 * sr = 9922.5` Hz caps the high birds; all clamped values stay valid. |
| D6 | **Smooth transitions.** Every mute, master, layer, and micro-break gain change uses `setTargetAtTime` with time constant `RAMP_TAU = 0.25` s (reaches ~95% in ~0.75 s, well over the 0.5 s floor) after `cancelAndHoldAtTime(now)` to avoid a jump when a ramp is interrupted. Creek per-frame proximity and pan updates are throttled to `PARAM_UPDATE_HZ = 10` and also use `setTargetAtTime`. | No `setValueAtTime` step jumps on any control param; the product no-sudden-spike rule holds. |
| D7 | **Autoplay-safe lifecycle.** No `AudioContext` is constructed before a user gesture. `unlock()` (called by the spec 05 HUD on the first `pointerdown`/`keydown`/`touchend`) builds the context, generates buffers, wires the graph, and resumes. States: `locked` -> `starting` -> `running`; `suspended` on `document.hidden`; back to `running` on visible only if previously running and not muted; `muted` is tracked independently of suspend. iOS interruption and `statechange` are handled. `dispose()` is idempotent. | Avoids Chrome autoplay console warnings that would also fail `verify-webgl.mjs`. |
| D8 | **Experience reaction.** The soundscape consumes the spec 03 `ExperienceApi` passed from `boot()` (it never imports `main.ts`). On `microbreak-phase` `still`/`swell` it eases the creek and bird budgets down (creek to 0.4x, birds to 0.2x) and lets the breeze breathe slightly fuller, all with long `MB_DUCK_TAU = 2.0` s ramps; on `microbreak-complete`/`microbreak-cancel` it restores with the same long ramp and adds one very soft, slow bird phrase as a gentle completion cue. `reduced-motion` has no audio effect (stated). | Non-alarming; no new events of its own. |
| D9 | **Spec 05 API off `window`.** A `SoundscapeApi` (`getState`, `subscribe`, `unlock`, `setMuted`, `setLayerLevel`, `getLayerLevels`, `update`, `dispose`) is returned by `createSoundscape(...)` and handed to spec 05 from `boot()`. It is **not** added to `AppContract`. Level persistence (localStorage) is out of scope for this spec. | `AppContract` shape unchanged. |
| D10 | **Context-agnostic graph builder.** `buildAudioGraph(ctx, buffers, config)` accepts any `BaseAudioContext`, so headless verification renders the identical graph into an `OfflineAudioContext` and asserts the peak and non-silence. | Enables `scripts/verify-audio.mjs`. |

### Budgets (D11)

- **Bundle:** code-only; estimated minified increase 6-9 KB (no assets).
- **Buffer memory at 48 kHz:** wind bed mono 6 s = 288,000 Float32 = ~1.15 MB; creek stereo 6 s = ~2.3 MB; total ~3.5 MB of decoded `AudioBuffer` RAM, freed on `dispose()`.
- **Generation time:** pink/brown generation plus normalization and crossfade is O(samples); ~2-6 ms per buffer on a laptop. Generation runs inside `unlock()` (already a user gesture, after first paint), so it never blocks the initial render. If measured cost is a concern, buffers may be generated in a `queueMicrotask` chain; the design treats one synchronous pass as acceptable because it happens post-gesture.

## Architecture

```mermaid
graph TD
    main[src/main.ts boot] -->|experience, camera| ss[audio/soundscape.ts]
    hud[spec 05 HUD] -->|unlock, setMuted, setLayerLevel| ss
    ss --> am[math/audioMath.ts]
    ss -->|buildAudioGraph| ctx[BaseAudioContext]
    am --> prng[math/prng.ts]
    am --> th[math/terrainHeight.ts cxOf]
    verify[scripts/verify-audio.mjs] -->|OfflineAudioContext| ss
```

```mermaid
graph LR
    windBuf[pink AudioBufferSource loop] --> bp[Biquad bandpass]
    bp --> lp1[Biquad lowpass]
    lp1 --> windGain[GainNode wind]
    lfoA[Osc LFO] --> lfoAdepth[Gain depth] --> bpFreq[(bandpass.frequency)]
    lfoB[Osc LFO] --> lfoBdepth[Gain depth] --> lpFreq[(lowpass.frequency)]
    creekBuf[brown/pink stereo loop] --> creekLP[Biquad lowpass] --> creekPan[StereoPanner] --> creekGain[GainNode creek]
    birdOsc[Osc bird voices] --> birdEnv[Gain envelope] --> birdPan[StereoPanner] --> birdGain[GainNode birds]
    birdGain --> delay[DelayNode] --> fb[Gain feedback <=0.45] --> delay
    birdGain --> birdBus[GainNode bird bus]
    delay --> birdBus
    windGain --> master[GainNode master]
    creekGain --> master
    birdBus --> master
    master --> comp[DynamicsCompressor] --> dest[ctx.destination]
```

## Components and Interfaces

### Component 1: `src/math/audioMath.ts` (pure)

**Purpose**: All testable DSP math. No Web Audio, `three`, or DOM. Imports only `src/math/prng.ts` and `src/math/terrainHeight.ts`.

**Responsibilities**: generate pink and brown noise; normalize to a peak; build seamless equal-power loop buffers (as `Float32Array`s, not `AudioBuffer`s); clamp frequencies; map an LFO phase to a filter cutoff; plan bird phrases deterministically from a seed; map camera-to-creek geometry to a creek gain factor and pan; compute the safe mix; provide ramp-duration helpers.

### Component 2: `src/audio/soundscape.ts` (Web Audio + lifecycle)

**Purpose**: Own the `AudioContext`, build the node graph from generated buffers, run the lifecycle state machine, react to Experience events, apply per-frame creek updates, and expose `SoundscapeApi`.

**Responsibilities**: construct the context only in `unlock()`; call the pure math to build buffers and parameters; wire the graph with `buildAudioGraph`; schedule birds with `AudioContext.currentTime` look-ahead; ramp all control params; subscribe to the `ExperienceApi`; suspend/resume on visibility; dispose idempotently.

### Component 3: `src/main.ts` (orchestrator wiring)

**Purpose**: Create the soundscape in `boot()` as `locked`, pass it the `ExperienceApi` and a camera-pose accessor, call `soundscape.update(dt, pose)` in `stepFrame`, and dispose it on `pagehide`. Hand the `SoundscapeApi` to spec 05 via a module-scope handle (mirroring `experience`).

### Component 4: `scripts/verify-audio.mjs` (headless verification)

**Purpose**: Assert no `AudioContext` and no console warnings before a gesture; after a synthetic gesture the context runs; render the graph builder into an `OfflineAudioContext` and assert peak `<= 0.85 + margin`, no NaN, and per-layer non-silence.

## Data Models

```typescript
export type SoundLayer = 'wind' | 'creek' | 'birds';
export type SoundscapeStatus = 'locked' | 'starting' | 'running' | 'suspended' | 'muted';

/** Per-layer slider levels in [0, 1]. */
export interface LayerLevels {
  readonly wind: number;
  readonly creek: number;
  readonly birds: number;
}

/** Output of the safe-mix solver: linear node gains, all finite and >= 0. */
export interface SafeMix {
  readonly master: number; // <= 1
  readonly wind: number;
  readonly creek: number;
  readonly birds: number;
}

/** One bird note within a phrase. */
export interface BirdNote {
  readonly startSec: number;   // offset from the phrase onset
  readonly durationSec: number;
  readonly freqHz: number;     // in [BIRD_FREQ_MIN, BIRD_FREQ_MAX], clamped to the Nyquist margin
  readonly peakGain: number;   // in (0, 1]; the envelope starts and ends at 0
}

/** One scheduled bird phrase. */
export interface BirdPhrase {
  readonly onsetSec: number;   // absolute offset from planning start; inter-onset in [5, 14] s
  readonly pan: number;        // in [-1, 1]
  readonly notes: readonly BirdNote[]; // 2 or 3 notes
}

/** Creek geometry mapped to audio controls. */
export interface CreekControl {
  readonly gainFactor: number; // in [0, 1]
  readonly pan: number;        // in [-1, 1]
}

export interface SoundscapeState {
  readonly status: SoundscapeStatus;
  readonly muted: boolean;
  readonly levels: LayerLevels;
  readonly sampleRate: number; // 0 while locked
}

/** Handed to spec 05 from boot(); NOT on AppContract. */
export interface SoundscapeApi {
  getState(): SoundscapeState;
  subscribe(listener: (s: SoundscapeState) => void): () => void;
  unlock(): void;
  setMuted(muted: boolean): void;
  setLayerLevel(layer: SoundLayer, level: number): void;
  getLayerLevels(): LayerLevels;
}

export interface Soundscape extends SoundscapeApi {
  /** Per-frame creek proximity/pan update from stepFrame; a no-op while locked. */
  update(dt: number, pose: CameraPose): void;
  dispose(): void;
}

export interface CameraPose {
  readonly x: number;
  readonly z: number;
  readonly yaw: number; // radians about world Y
}
```

**Validation rules**:
- `setLayerLevel` clamps non-finite or out-of-range input into `[0, 1]`.
- `getState().sampleRate` is 0 until the context exists.
- `SafeMix` fields are always finite and non-negative.

## Core Interfaces/Types

```typescript
// ---- src/math/audioMath.ts constants ----
export const NORM_TARGET = 0.95;
export const LOOP_LEN_S = 6;
export const CROSSFADE_S = 0.75;
export const FREQ_MIN = 40;
export const FREQ_MAX = 18_000;
export const NYQUIST_MARGIN = 0.45;          // usable band is below 0.45 * sampleRate
export const MASTER_CEILING = 0.85;
export const WIND_BUDGET = 0.34;
export const CREEK_BUDGET = 0.26;
export const BIRD_BUDGET = 0.25;              // WIND + CREEK + BIRD = 0.85
export const DELAY_FEEDBACK_MAX = 0.45;       // 1/(1-0.45) = 1.8182
export const RAMP_TAU = 0.25;                 // setTargetAtTime time constant, seconds
export const MIN_RAMP_S = 0.5;                // floor for every control ramp
export const PARAM_UPDATE_HZ = 10;
export const MB_DUCK_TAU = 2.0;               // long micro-break duck/restore time constant

// Bird planner
export const BIRD_IOI_MIN_S = 5;
export const BIRD_IOI_MAX_S = 14;
export const BIRD_FREQ_MIN = 2_200;
export const BIRD_FREQ_MAX = 4_200;
export const BIRD_NOTES_MIN = 2;
export const BIRD_NOTES_MAX = 3;
export const BIRD_ATTACK_S = 0.02;
export const BIRD_RELEASE_S = 0.35;

// Wind LFO cutoff breathing
export const WIND_CUTOFF_MIN = 220;
export const WIND_CUTOFF_MAX = 750;
export const WIND_LFO_MIN_S = 12;
export const WIND_LFO_MAX_S = 20;

// Default layer levels (biophilic-audio steering)
export const DEFAULT_LEVELS: LayerLevels = { wind: 0.35, creek: 0.22, birds: 0.18 };

// Per-layer peak bounds used by computeSafeMix (D3).
export const WIND_PEAK = 1.0;                                  // >= NORM_TARGET after unity-gain filters
export const CREEK_PAN_MAX = 0.8;                              // creek |pan| limit
// StereoPannerNode on stereo input folds one channel into the other (equal-power law), so one
// output channel can reach (1 + sin(|pan| * π/2)) x the per-channel peak.
export const CREEK_PEAK = 1 + Math.sin(CREEK_PAN_MAX * Math.PI / 2); // ≈ 1.951
export const BIRD_VOICE_PEAK = 1.0;
export const BIRD_PEAK = BIRD_VOICE_PEAK / (1 - DELAY_FEEDBACK_MAX); // 1.8182, folds in the delay (D4)
```

## Key Functions with Formal Specifications

### `generatePinkNoise(seed: number, length: number): Float32Array`

Paul Kellet's 7-state (b0..b6) refined pink filter with the standard 0.11 scaling, driven by white noise from `mulberry32(seed)`, then peak-normalized to `NORM_TARGET`.

- **Preconditions**: `length >= 1` integer; `seed` any 32-bit-coercible number.
- **Postconditions**: returns a `Float32Array` of exactly `length`; every sample is finite and in `[-NORM_TARGET, NORM_TARGET]`; the exact absolute peak equals `NORM_TARGET` unless the raw signal is all zeros (then all zeros); deterministic per `seed`.
- **Loop invariants**: the 7 filter states remain finite across every sample (bounded IIR with coefficients < 1).

### `generateBrownNoise(seed: number, length: number): Float32Array`

Leaky integrator of white noise with a one-pole DC-removal high-pass, then peak-normalized to `NORM_TARGET`.

- **Preconditions/Postconditions**: as `generatePinkNoise`; additionally the mean of the output is within `1e-3` of 0 (DC removed).

### `buildSeamlessLoop(raw: Float32Array, sampleRate: number): Float32Array`

Builds a click-free loop from raw noise of length `(LOOP_LEN_S + CROSSFADE_S) * sampleRate` using an equal-power cos/sin crossfade of the trailing `CROSSFADE_S` onto the leading `CROSSFADE_S`.

- **Preconditions**: `raw.length === Math.round((LOOP_LEN_S + CROSSFADE_S) * sampleRate)`; `sampleRate` finite > 0.
- **Postconditions**: returns a `Float32Array` of `Math.round(LOOP_LEN_S * sampleRate)` samples; all finite and in `[-1, 1]`; the first and last samples differ by at most `SEAM_SAMPLE_TOL`; the short-window RMS measured across the wrap seam differs from the loop-interior RMS by at most `SEAM_RMS_TOL` (no dip/bump). Equal power is used because the overlapped halves are uncorrelated noise, so their powers (`cos^2 + sin^2 = 1`) add to a flat envelope; a linear fade would dip at the midpoint.

### `clampFrequency(hz: number, sampleRate: number): number`

- **Postconditions**: returns a finite value in `[FREQ_MIN, min(FREQ_MAX, NYQUIST_MARGIN * sampleRate)]`; a non-finite input returns `FREQ_MIN`; monotonic non-decreasing in `hz`.

### `windCutoff(phase: number, which: 'bandpass' | 'lowpass'): number`

Maps an LFO phase (radians) to a cutoff via a base offset plus a scaled sine, so the realized cutoff sweeps exactly `[WIND_CUTOFF_MIN, WIND_CUTOFF_MAX]`. The Web Audio wiring is `OscillatorNode (sine, 1/period Hz, amplitude 1)` -> `GainNode (depth = (max-min)/2)` -> connected to `filter.frequency`, whose base `value` is set to `(max+min)/2`. The realized frequency is therefore `base +/- depth`, i.e. exactly `[min, max]`.

- **Postconditions**: result is `clampFrequency(base + depth * sin(phase), sampleRate)` and lies within `[WIND_CUTOFF_MIN, WIND_CUTOFF_MAX]` (both inside `[FREQ_MIN, FREQ_MAX]`).

### `planBirdPhrases(seed: number, horizonSec: number): BirdPhrase[]`

Deterministic planner using `mulberry32(seed)`.

- **Preconditions**: `horizonSec >= 0`.
- **Postconditions**: phrases are ordered by `onsetSec`; the first onset is in `[BIRD_IOI_MIN_S, BIRD_IOI_MAX_S]` and each successive inter-onset interval is in `[BIRD_IOI_MIN_S, BIRD_IOI_MAX_S]`; `onsetSec <= horizonSec` for every returned phrase; each phrase has 2 or 3 notes; every `note.freqHz` is in `[BIRD_FREQ_MIN, BIRD_FREQ_MAX]` and below the Nyquist margin after `clampFrequency`; every note envelope starts and ends at gain 0 (`BIRD_ATTACK_S` rise, `BIRD_RELEASE_S` fall, `peakGain in (0, 1]`); identical output for identical `seed` and `horizonSec`.

### `creekControl(pose: CameraPose): CreekControl`

Maps the camera's horizontal distance to the creek centerline `cxOf(pose.z)` and the creek side relative to `pose.yaw` to a gain factor and a stereo pan.

- **Postconditions**: `gainFactor` is in `[0, 1]`, equals 1 at distance 0 and decreases monotonically to a floor by a stated far distance (`CREEK_FAR = 60`); `pan` is in `[-1, 1]`; both are continuous (Lipschitz) in `pose.x`, `pose.z`, `pose.yaw`; non-finite inputs yield the last-valid-style safe defaults (`gainFactor` finite in `[0,1]`, `pan` 0).

### `computeSafeMix(levels: LayerLevels, muted: boolean): SafeMix`

- **Preconditions**: none (inputs may be non-finite or out of range).
- **Postconditions**: every field is finite and `>= 0`; when `muted`, all fields are 0; otherwise node gains are `wind = clamp01(levels.wind) * WIND_BUDGET / WIND_PEAK`, `creek = clamp01(levels.creek) * CREEK_BUDGET / CREEK_PEAK`, `birds = clamp01(levels.birds) * BIRD_BUDGET / BIRD_PEAK`, `master = 1`; the worst-case amplitude sum `master * (wind*WIND_PEAK + creek*CREEK_PEAK + birds*BIRD_PEAK)` is `<= MASTER_CEILING`, with equality only when every slider is 1.

### `rampDurationOk(targetDeltaAbs: number, elapsedSec: number): boolean`

Helper asserting a control change never moves faster than `MIN_RAMP_S` allows.

- **Postconditions**: returns true iff `elapsedSec >= MIN_RAMP_S` or `targetDeltaAbs === 0`; used by tests over ramp helpers so no helper produces a change faster than the stated minimum.

### `buildAudioGraph(ctx: BaseAudioContext, buffers: LoopBuffers, config: GraphConfig): AudioGraph`

Context-agnostic graph builder (D10). Wires the node graph of the architecture diagram, returning the control handles (`master`, per-layer gains, filter params, panners, delay, feedback, compressor) so both the live soundscape and the offline verifier share one implementation. Uses only `AudioBufferSourceNode`, `BiquadFilterNode`, `GainNode`, `StereoPannerNode`, `DelayNode`, `OscillatorNode`, `DynamicsCompressorNode`.

- **Postconditions**: no `ScriptProcessorNode` or `AudioWorklet`; the feedback gain value is `<= DELAY_FEEDBACK_MAX`; the compressor is configured as `{ threshold: -18, knee: 12, ratio: 4, attack: 0.08, release: 0.4, makeupGain: 0 }` (explicit `makeupGain: 0` so the compressor never boosts level); the master gain starts at the `computeSafeMix(DEFAULT_LEVELS, false)` master; every filter/oscillator frequency is a `clampFrequency` result.

## Algorithmic detail

```typescript
// Lifecycle state machine (soundscape.ts)
// locked --unlock()--> starting --(ctx.resume + buffers ready + graph wired)--> running
// running --document.hidden--> suspended --visible & wasRunning & !muted--> running
// any running/suspended --setMuted(true)--> muted (gain ramped to 0, sources kept)
// muted --setMuted(false)--> running/suspended (gain ramped back to the safe mix)
// any --dispose()--> sources stopped, ctx.close(), state frozen; a second dispose() is a no-op

function applyGain(param: AudioParam, target: number, ctx: BaseAudioContext): void {
  const now = ctx.currentTime;
  param.cancelAndHoldAtTime?.(now);          // cancel-and-hold avoids a jump mid-ramp (D6)
  param.setTargetAtTime(target, now, RAMP_TAU);
}

// Bird scheduler look-ahead (running only): every SCHED_TICK seconds, pull phrases whose
// onset is within [currentTime, currentTime + SCHED_LOOKAHEAD] and schedule their oscillator
// start/stop and gain envelope with absolute AudioContext times. Planned once per seed via
// planBirdPhrases; the scheduler only advances a cursor, so it stays deterministic in content.
```

## Example Usage

```typescript
// src/main.ts (boot)
import { createSoundscape } from './audio/soundscape';
export let soundscape: SoundscapeApi | null = null;

const sound = createSoundscape({
  experience: rig.api,                         // spec 03 ExperienceApi (D8)
  getPose: () => ({ x: camera.position.x, z: camera.position.z, yaw: readYaw(camera) }),
});
soundscape = sound;                            // handed to spec 05, not on __app

// in stepFrame, after rig.update:
sound.update(dt, { x: camera.position.x, z: camera.position.z, yaw: readYaw(camera) });

// in the pagehide (!persisted) disposer:
sound.dispose();

// spec 05 HUD, on the first gesture:
window.addEventListener('pointerdown', () => soundscape?.unlock(), { once: true });
```

## Prework

*(The `prework` tool analysis of every acceptance criterion is recorded in context during the design-first property-mapping phase, just before the Correctness Properties below are finalized.)*

## Correctness Properties

*A property is a characteristic that should hold across all valid executions. These bridge the EARS requirements and the fast-check tests.*

### Property 1: Safe mix is bounded and well formed

For any `levels` in `R^3` (including non-finite and out-of-range) and any `muted`, `computeSafeMix` returns finite, non-negative fields, returns all zeros when muted, and the defined worst-case amplitude sum is `<= MASTER_CEILING (0.85)`.

**Validates: Requirements 3.1, 3.2, 3.3**

### Property 2: All synthesized frequencies are in band

For any sample rate in `[22050, 96000]`, every frequency produced by the math (`clampFrequency`, the wind LFO cutoff over its full phase and its exact `[220, 750]` span, every bird note, the creek filter) lies strictly within `[FREQ_MIN, FREQ_MAX]` and below `NYQUIST_MARGIN * sampleRate`.

**Validates: Requirements 4.1, 4.2, 4.3, 4.4**

### Property 3: Noise buffers are finite and bounded

For any seed and any supported sample rate (reduced length for test speed), `generatePinkNoise` and `generateBrownNoise` are deterministic per seed, contain no NaN or Infinity, lie within `[-NORM_TARGET, NORM_TARGET]` with the non-zero peak normalized to `NORM_TARGET`, and the brown mean is within `1e-3` of 0.

**Validates: Requirements 1.1, 1.2, 1.3, 1.4, 1.5, 1.6**

### Property 4: Loops are seamless

For any generated raw buffer, `buildSeamlessLoop` returns the loop length, stays finite within `[-1, 1]`, matches first/last samples within `SEAM_SAMPLE_TOL`, and holds the cross-seam short-window RMS within `SEAM_RMS_TOL` of the interior RMS.

**Validates: Requirements 2.1, 2.2, 2.3, 2.4**

### Property 5: Bird planner is deterministic and in spec

For any seed and horizon, `planBirdPhrases` is deterministic per seed and horizon, orders phrases by onset with every inter-onset interval in `[5, 14]` s, gives every phrase 2 or 3 notes, every note frequency in `[2200, 4200]` Hz with an envelope that starts and ends at 0, and every pan in `[-1, 1]`.

**Validates: Requirements 5.1, 5.2, 5.3, 5.4, 5.5**

### Property 6: Feedback is stable and folded into the bound

The delay feedback gain is strictly `< 1` (`<= DELAY_FEEDBACK_MAX`), and the bird peak bound used by `computeSafeMix` equals `BIRD_VOICE_PEAK / (1 - DELAY_FEEDBACK_MAX)`.

**Validates: Requirements 6.1, 6.2**

### Property 7: Ramp helpers never exceed the rate floor

For any target change, the ramp helpers never produce a change faster than `MIN_RAMP_S` would allow.

**Validates: Requirements 7.1, 7.2**

### Property 8: Creek mapping is bounded and continuous

For any camera pose (including non-finite components handled safely), `creekControl` returns `gainFactor` in `[0, 1]` (1 at distance 0, monotonically decreasing to a floor) and `pan` in `[-1, 1]`, both continuous in the pose.

**Validates: Requirements 8.1, 8.2, 8.3, 8.4**

### Property 9: Layer level clamping is total

For any real `level`, `setLayerLevel` stores a value clamped to `[0, 1]`, and `getLayerLevels` reflects it.

**Validates: Requirements 9.3**

## Error Handling

### Web Audio unavailable

**Condition**: `window.AudioContext` is undefined or its constructor throws.
**Response**: `unlock()` logs one `console.warn`, leaves the state `locked`, and `update`/`setMuted`/`setLayerLevel` remain safe no-ops.
**Recovery**: the visual scene is unaffected; the HUD may hide the audio hint.

### Context suspended / interrupted (iOS)

**Condition**: the context enters `suspended` or `interrupted` via `statechange` or `document.hidden`.
**Response**: the soundscape tracks the state and, on visible, resumes only if it was `running` before and not `muted`.
**Recovery**: a failed `resume()` leaves the state `suspended` and logs one warning.

### Non-finite inputs

**Condition**: non-finite pose, level, or dt.
**Response**: math clamps or substitutes safe defaults; `update` with `dt <= 0` or non-finite is a no-op for scheduling.

## Testing Strategy

### Property-based tests (fast-check, >= 100 runs each)

`tests/pbt/audio.pbt.test.ts` and siblings cover Properties 1-9 against `src/math/audioMath.ts`. Each test is tagged `Feature: 04-procedural-soundscape, Property N: <title>`. Sample-rate generators draw from `[22050, 96000]`; seeds from 32-bit integers; levels include non-finite and out-of-range values; poses include non-finite components.

### Unit tests

`tests/unit/soundscape.test.ts` exercises `src/audio/soundscape.ts` with a minimal fake `BaseAudioContext` (records created nodes and `AudioParam` calls): the graph has no `ScriptProcessorNode`; control changes call `setTargetAtTime`/`cancelAndHoldAtTime`, never `setValueAtTime` step jumps; the lifecycle transitions `locked -> starting -> running -> suspended -> running` and `muted`; `update` is a no-op while `locked`; `dispose()` twice stops sources and closes the context once; the feedback gain value is `<= 0.45`; the compressor settings match D3.

### Headless audio verification

`scripts/verify-audio.mjs` (new npm script `verify:audio`): before any gesture, assert no `AudioContext` exists and no console warnings fired; dispatch a synthetic `pointerdown`, call `unlock()`, assert `getState().status === 'running'`; then render `buildAudioGraph` into an `OfflineAudioContext` for ~3 s and assert the rendered peak is `<= 0.85 + 0.02` margin, no NaN, and each layer is non-silent when soloed.

## Performance Considerations

Buffers are generated once per `unlock()` (post-gesture, after first paint). Creek param updates are throttled to 10 Hz with `setTargetAtTime` (no per-sample work on the main thread; all DSP runs on the audio thread). Memory ~3.5 MB of `AudioBuffer`, freed on dispose.

## Security Considerations

No network, no external assets, no user-content evaluation. The only inputs are numeric pose/level values, all clamped. Nothing is added to `window.__app`.

## Dependencies

- Web Audio API (browser built-in).
- `src/math/prng.ts` (`mulberry32`) and `src/math/terrainHeight.ts` (`cxOf`, `WATER_Y`) from specs 01-02.
- The spec 03 `ExperienceApi` / `ExperienceEvent` types from `src/scene/types.ts`.
- fast-check and Vitest (dev, already present).
- No new runtime dependency.
