# Little Nature

A procedural creek and meadow you can leave open in a browser tab: one 714,722-byte HTML file, no external assets, WebGL 2 graphics and a Web Audio soundscape both generated in code.

**Live demo: https://d-kaneda-hengjiu.github.io/little-nature/**

![Golden hour over the creek and meadow](docs/media/golden-hour.jpg)

| | | |
| --- | --- | --- |
| ![Morning](docs/media/morning.jpg) | ![Soft rain](docs/media/rain.jpg) | ![Misty dawn](docs/media/misty-dawn.jpg) |
| Morning | Soft rain | Misty dawn |
| ![Dusk](docs/media/dusk.jpg) | ![Quiet night](docs/media/night.jpg) | ![Meadow close-up](docs/media/meadow.jpg) |
| Dusk | Quiet night | Meadow close-up |

![Settings panel open](docs/media/hud.jpg)

## Why

Little Nature is an entry for Kiroween 2026 in the **Frankenstein** category. It joins two things that rarely meet: demoscene-style procedural WebGL and DSP under a hard size budget, and findings from environmental psychology about restorative scenes.

- **Soft fascination** (Attention Restoration Theory): slow water, swaying grass and sparse birdsong hold attention lightly. There are no scores, timers or pop-ups.
- **Prospect-refuge framing**: the camera glides at 0.65 units/s through open views and slows to 0.5 units/s in sheltered stretches.
- **Mid-range fractal complexity**: the scene aims for a fractal dimension D of 1.3 to 1.5. The headless verifier prints a box-counting estimate for every screenshot.
- **1/f sound**: a pink-noise breeze and foliage bed, a low-passed creek murmur and synthesized birdsong.

On load you are already gliding along the creek. Nothing needs to be clicked.

## Controls

| Input | Effect |
| --- | --- |
| No input | Passive glide along a closed loop around the creek and meadow |
| Mouse drag (left button) or one-finger touch drag | Look around |
| W A S D or arrow keys, two-finger vertical touch drag | Walk (up to 1.2 units/s) |
| Idle for 20 s after manual control | Camera eases back to the glide |
| "Settings" chip | Opens the panel: mood, time of day, auto mode, weather, wind, glide, micro-break, quality, sound |
| Space | Pause or resume the glide |
| M | Mute or unmute |
| Q | Cycle quality: Auto, High, Low |
| 1 / 2 / 3 | Quality Auto / High / Low |
| B | Start or stop a 90-second micro-break (a still view with a soft exposure swell) |
| Esc | Close the settings panel |

The HUD shows the "Settings" chip for 6 s after load, then hides after 4 s without activity. Moving the pointer or pressing a key (other than a walk key) brings it back. Shortcuts are ignored with Ctrl, Meta or Alt held, on auto-repeat, and while a form control has focus (Esc still works there).

## URL parameters

The scene starts from the query string, for example `?mood=soft-rain` or `?time=dusk&weather=mist&wind=0.2`. Invalid values are ignored. `mood` is applied first and explicit keys override it. The HUD writes the current environment back to the URL.

| Key | Values |
| --- | --- |
| `time` | `dawn`, `morning`, `noon`, `golden-hour`, `dusk`, `night`, or hours `0` to `23.9999` (up to 4 decimals) |
| `weather` | `clear`, `overcast`, `mist`, `rain` |
| `wind` | `0` to `1` (up to 4 decimals) |
| `auto` | `off`, `day-cycle` (24 h in 24 minutes), `real-clock` |
| `mood` | see below |

| Mood | Time | Weather | Wind | Auto |
| --- | --- | --- | --- | --- |
| `golden-calm` (default) | golden-hour | clear | 0.5 | off |
| `fresh-morning` | morning | clear | 0.35 | off |
| `misty-dawn` | dawn | mist | 0.15 | off |
| `soft-rain` | morning | rain | 0.3 | off |
| `quiet-night` | night | clear | 0.2 | off |
| `living-day` | current hours | clear | 0.5 | day-cycle |

Changes of time, weather and wind ease in over seconds to tens of seconds, with no jumps.

## Accessibility

- With `prefers-reduced-motion: reduce`, the camera holds a stationary window view and the foliage sways more gently (motion scale 0.35). After manual control it returns to that view.
- The passive camera never rolls. Its turn rate is capped at 20°/s.
- Every HUD control is a native button, radio button or slider with a label. Toggles expose `aria-pressed`, the chip exposes `aria-expanded`, sliders expose `aria-valuetext`, and the audio prompt is an `aria-live="polite"` status.
- Audio never starts on its own. If the browser keeps Web Audio locked or suspended, one small prompt appears in the HUD and can be dismissed.
- Without WebGL 2 the page shows a short text message instead of the scene.

## Tech highlights and budgets

- TypeScript (strict), `three` 0.187.0 with `WebGLRenderer` (WebGL 2), GLSL through `onBeforeCompile` and `ShaderMaterial`, ACES filmic tone mapping.
- Vite with `vite-plugin-singlefile` builds a single `dist/index.html`. Terrain, water, trees, grass, flowers, textures, sky and audio are all generated at runtime from seeded PRNGs.
- Grass: one `InstancedMesh` of 25,000 blades on High and 8,000 on Low, grouped into tussocks with per-blade shape and colour. Wildflowers: 800 on High and 300 on Low, in five species (daisy, buttercup, yarrow, clover, dandelion puff) from one procedural atlas.
- Environment: six time presets, four weather presets, wind strength, moon, stars, fireflies, clouds, mist, rain streaks, creek ripples and wet surfaces.
- Audio: wind, creek and bird layers synthesized with Web Audio, plus rain and crickets driven by the environment.
- Pixel ratio capped at 1.75, frame delta clamped to 0.05 s, loop paused while the tab is hidden. Auto quality switches to Low after 3 continuous seconds below 40 fps and stays there.

| Budget | Limit | Source |
| --- | --- | --- |
| Bundle size | 1,048,576 bytes (target 819,200); current build 714,722 bytes | `scripts/check-bundle-size.mjs` |
| Inline CSS | 4,096 bytes; current build 1,956 bytes | `scripts/check-bundle-size.mjs` |
| External runtime requests | 0 | `scripts/check-bundle-size.mjs` |
| Triangles | 800,000 High / 260,000 Low | `scripts/verify-webgl.mjs` |
| Draw calls | 32 High / 20 Low | `scripts/verify-webgl.mjs` |
| Audio peak | master ceiling 0.85 (wind 0.34 + creek 0.26 + birds 0.25) | `src/math/audioMath.ts` |

Current `npm run check:size` output:

```
dist/index.html: 714722 bytes (698.0 KB, 68.2% of 1048576-byte cap)
inline CSS: 1956 bytes (cap 4096 bytes)
check-bundle-size: OK
```

## Project structure

```
src/
  math/      pure, deterministic logic (no three or DOM): terrain, PRNG, camera, audio, environment, HUD
  scene/     Three.js builders: renderer, sky and lighting, terrain, creek, trees, grass, fauna, weather
  camera/    ambientRig.ts: passive glide, parallax, reduced-motion view, manual look and walk
  audio/     soundscape.ts: zero-asset Web Audio synthesizer
  ui/        hud.ts: auto-hiding overlay and WebGL 2 fallback
  main.ts    orchestrator, window.__app contract, visibility pausing
tests/
  pbt/       Vitest + fast-check property tests mapped to EARS requirements
  unit/      unit tests
scripts/     bundle size check, headless WebGL and audio verifiers, screenshot capture
docs/media/  README screenshots
.kiro/       steering files and specs
```

## Build and verify

Requires Node.js (LTS) and npm.

```sh
npm ci
npm run build          # then open dist/index.html in a browser
```

| Command | What it does |
| --- | --- |
| `npm run typecheck` | `tsc --noEmit` |
| `npm run test` | Vitest suite: 661 tests in 66 files |
| `npm run test:pbt` | property-based tests only (`tests/pbt`) |
| `npm run build` | builds `dist/index.html` |
| `npm run check:size` | size cap, inline CSS cap and external-reference check |
| `npm run verify:webgl` | build, then headless Chromium smoke test through `window.__app` (budgets, presets, glide, reduced motion, HUD, meadow) |
| `npm run verify:audio` | build, then headless audio checks (no audio before a gesture, peak at most 0.87 in worst-case offline renders) |
| `npm run verify:budget` | build, then measure sustainable triangle load and frame times |
| `npm run capture:media` | build, then write the screenshots in `docs/media/` |

The Playwright scripts need a Chromium browser (`npx playwright install chromium`). Every push to `main` runs typecheck, tests, build and the size check in GitHub Actions and deploys `dist/` to GitHub Pages (`.github/workflows/pages.yml`).

## Built with Kiro

The project was built spec-first with Kiro. Each spec in `.kiro/specs/` has `requirements.md` (EARS acceptance criteria), `design.md` and `tasks.md`, and the property-based tests in `tests/pbt/` name the requirements they validate.

Steering files in `.kiro/steering/`:

| File | Covers |
| --- | --- |
| `product.md` | mission, passive-first UX, comfort and accessibility |
| `tech.md` | pinned stack, size and runtime budgets, banned Three.js APIs, `window.__app` contract |
| `structure.md` | module layout and the pure-math / rendering split |
| `threejs-shaders.md` | lighting baseline, colour management, instancing rules |
| `biophilic-audio.md` | soundscape rules |
| `verify-scene.md` | headless verification |

Specs, 10 specs (01–09 including 04b):

| Spec | Scope |
| --- | --- |
| `01-core-scene-terrain` | heightfield, terrain mesh, creek water, sky and lighting, `window.__app`, single-file build |
| `02-procedural-flora-fauna` | camera corridor, seeded trees, canopy, shrubs, treeline, grass, wildflowers, rocks, wind, fauna |
| `03-ambient-camera-biophilia` | passive spline glide, parallax, reduced-motion window view, 90-second micro-break |
| `04-procedural-soundscape` | zero-asset Web Audio: pink-noise breeze, creek murmur, birds, safe-mix ceiling |
| `04b-natural-birdsong` | short syllables, trills, song templates, per-bird distance and reverb |
| `05-loop-coverage-and-manual-camera` | vegetation around the whole loop, manual look and walk with idle return |
| `06-environment-time-weather-wind` | time of day, weather, wind, moods, auto modes, URL query |
| `07-hud-controls` | auto-hiding HUD, keyboard shortcuts, audio prompt, URL sync |
| `08-meadow-variety` | grass tussocks and density field, colour patches, five flower species |
| `09-release` | screenshots, GitHub Pages deployment, README and submission draft |

## License

[MIT](LICENSE)
