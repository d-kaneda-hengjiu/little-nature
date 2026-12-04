# Implementation Plan: 01-core-scene-terrain

## Overview

Build the procedural foundation in TypeScript 5 (strict) with three 0.187.0. The order is: project scaffolding, then the pure math modules (`src/math/`) with their property-based tests, then the Three.js scene builders (`src/scene/`), then the orchestrator (`src/main.ts`) that wires everything into `window.__app`, and finally the single-file bundle checker. Pure math never imports `three`, so its tests run in Node without WebGL.

## Tasks

- [x] 1. Scaffold the project and build tooling
  - Create `package.json` with `"type": "module"`, `three` pinned exactly to `0.187.0` and dev dependencies `@types/three@0.187.0`, `typescript` (5.x), `vite`, `vite-plugin-singlefile`, `vitest`, `fast-check`
  - Add npm scripts: `typecheck: tsc --noEmit`, `test:pbt: vitest --run tests/pbt`, `test: vitest --run`, `build: vite build`, `check:size: node scripts/check-bundle-size.mjs`
  - Create `tsconfig.json` with `strict: true`, `noUncheckedIndexedAccess: true`, `module: ESNext`, `moduleResolution: Bundler`, `target: ES2022`, `lib: [ES2022, DOM]`, `types: [vite/client]`, including `src`, `tests`
  - Create `vite.config.ts` with `viteSingleFile()`, `assetsInlineLimit: Infinity`, `cssCodeSplit: false`, `target: 'es2022'`, `chunkSizeWarningLimit: 1024`, `modulePreload: false`, `rollupOptions.output.inlineDynamicImports: true`, and a `test` block (`environment: 'node'`, `include: ['tests/**/*.test.ts']`)
  - Create `index.html` with `<canvas id="stage">`, a `<div id="loading">`, a module script `src/main.ts`, and inline CSS under 4 KB (`html, body, #stage { width: 100%; height: 100%; margin: 0; overflow: hidden; }`, `system-ui, -apple-system, sans-serif` font stack, `#loading.ready` hides the overlay)
  - Create a placeholder `src/main.ts` so `vite build` and `tsc --noEmit` succeed; add `dist/` and `node_modules/` to `.gitignore` if missing
  - _Requirements: 7.1, 7.3, 7.4_

- [x] 2. Implement the pure heightfield math
  - [x] 2.1 Implement the seeded PRNG in `src/math/prng.ts`
    - Export `mulberry32(seed: number): () => number` returning values in `[0, 1)`; no `three` or DOM imports
    - _Requirements: 2.3_

  - [x] 2.2 Implement the heightfield in `src/math/terrainHeight.ts`
    - Export constants `WORLD_SIZE = 240`, `CARVE_DEPTH = 1.15`, `WATER_Y = -0.35`, `WATER_HALF_WIDTH = 2.2`, `BANK_AMP`, `FLAT_R0`, `ROLL_AMP = 3.2`, `VALLEY_AMP = 4.5`, `VALLEY_R0 = 3.0`, `VALLEY_R1 = 30.0`, and keep the meander, bank, and flatten constants from the design
    - Export `smoothstep`, `cxOf(z)`, `carveOf(d)`, `valleyOf(d)` (`VALLEY_AMP * smoothstep(VALLEY_R0, VALLEY_R1, d)`), `terrainH(x, z)` (`rolling * flat - carveOf(d) + bank + valleyOf(d)`, 4-octave normalized rolling bounded by `ROLL_AMP`), `distanceToCreek(x, z) = |x - cxOf(z)|`, and `isVegetationAllowed(x, z, minClearance)` (distance >= `WATER_HALF_WIDTH + minClearance` and inside `±WORLD_SIZE/2`)
    - No `three` or DOM imports
    - _Requirements: 1.1, 1.2, 1.3, 1.4, 1.5, 1.6, 1.7_

  - [x] 2.3 Write unit tests for the PRNG in `tests/pbt/prng.pbt.test.ts`
    - Same seed yields an identical sequence; every value is in `[0, 1)` (fast-check over seeds, 200 runs)
    - _Requirements: 2.3_

  - [x] 2.4 Write property test for finite heights in `tests/pbt/terrain.pbt.test.ts`
    - **Property 1: Finite heights**
    - Coordinates from `fc.double({ min: -120, max: 120, noNaN: true })`, `numRuns: 200`
    - **Validates: Requirements 1.1**

  - [x] 2.5 Write property test for determinism in `tests/pbt/terrain.pbt.test.ts`
    - **Property 2: Determinism**
    - Repeated `terrainH` and `cxOf` calls with the same inputs return identical values (`Object.is`)
    - **Validates: Requirements 1.2**

  - [x] 2.6 Write property test for creek-carve monotonicity in `tests/pbt/terrain.pbt.test.ts`
    - **Property 3: Creek-carve monotonicity**
    - `carveOf(d1) >= carveOf(d2) - 1e-12` for `0 <= d1 <= d2`; also assert `terrainH(cxOf(z), z) <= terrainH(cxOf(z) ± d, z) + BANK_AMP` for `d` in `[1.5, 3]`
    - **Validates: Requirements 1.3**

  - [x] 2.7 Write property test for bounded carve in `tests/pbt/terrain.pbt.test.ts`
    - **Property 4: Carve bounded**
    - For `d` in `[0, 200]`, `0 <= carveOf(d) <= CARVE_DEPTH + 1e-12`
    - **Validates: Requirements 1.4**

  - [x] 2.8 Write property test for channel below shore in `tests/pbt/terrain.pbt.test.ts`
    - **Property 5: Channel below shore**
    - For `z` in `[-120, 120]` and both sides, `terrainH(cxOf(z), z) < terrainH(cxOf(z) ± 20, z) - 0.5`
    - The design's `valleyOf` term guarantees a margin of at least 0.46 at d = 20 (worst sampled margin +2.54). Do not weaken the assertion; a failure means the implementation diverges from the design
    - **Validates: Requirements 1.5**

  - [x] 2.9 Write property test for vegetation clearance in `tests/pbt/terrain.pbt.test.ts`
    - **Property 6: Vegetation clearance**
    - Centerline is never allowed for clearance `c` in `[0, 10]`; allowed at `c` implies allowed at `c / 2`
    - **Validates: Requirements 1.6**

  - [x] 2.10 Write property test for distance consistency in `tests/pbt/terrain.pbt.test.ts`
    - **Property 7: Distance consistency**
    - `distanceToCreek(x, z) >= 0` and equals `Math.abs(x - cxOf(z))`
    - **Validates: Requirements 1.7**

- [x] 3. Checkpoint - Ensure all tests pass
  - Run `npm run typecheck` and `npm run test:pbt`. Ensure all tests pass, ask the user if questions arise.

- [x] 4. Implement the Three.js scene builders
  - [x] 4.1 Define shared types in `src/scene/types.ts`
    - `QualityMode`, `ResolvedQuality`, `Disposable`, `SkyLighting`, `TerrainHandle`, `WaterHandle`, `Metrics`, `AppContract`, and the `Window.__app` global declaration
    - Add a small idempotent `once(fn)` helper for `dispose()` implementations
    - _Requirements: 2.5, 3.6, 4.5, 6.4_

  - [x] 4.2 Implement `src/scene/renderer.ts`
    - `createRenderer(canvas)`: `WebGLRenderer({ canvas, antialias: true })`, `ACESFilmicToneMapping`, exposure `0.72`, `SRGBColorSpace` output, `shadowMap.enabled = true`, `PCFShadowMap` (`PCFSoftShadowMap` was removed in r187), `setPixelRatio(Math.min(devicePixelRatio, 1.75))`
    - `resolveQuality(mode, gl, fpsEma)`: returns `high`/`low` unchanged; for `auto` derives the result from WebGL 2 capabilities (for example `MAX_TEXTURE_SIZE`, `MAX_SAMPLES`) and `fpsEma < 40` forcing `low`
    - Use only named imports from `three`; no deprecated APIs (`outputEncoding`, `WebGL1Renderer`, `Clock`)
    - _Requirements: 5.1, 5.2, 5.3_

  - [x] 4.3 Implement `src/scene/skyLighting.ts`
    - `buildSkyLighting(scene, renderer, q)`: `Sky` from `three/addons/objects/Sky.js` with the design uniforms (sun elevation 16°, azimuth 215°), PMREM environment baked from a scene containing only a sky clone, `environmentIntensity = 0.35` (originally 0.6; lowered during spec 03 visual tuning)
    - Directional sun `0xffd9a8` at intensity 2.4 with shadow casting, shadow map 2048 (`high`) / 1024 (`low`), ortho shadow camera ±70, near 1, far 260, bias -0.0004, normalBias 0.04; hemisphere light `0xa9c8f0`/`0x5c7a3c` at 0.9; `FogExp2(0xb9c9a8, 0.0065)`
    - `resize(q)` disposes the existing shadow map, sets it to `null`, and sets the new map size
    - Idempotent `dispose()` removes the sky, sun, sun target, and hemi light, and frees the sky material and geometry, the env clone, the render target, and the PMREM generator
    - _Requirements: 4.1, 4.2, 4.3, 4.4, 4.5_

  - [x] 4.4 Implement `src/scene/terrainMesh.ts`
    - `buildTerrain(scene)`: `PlaneGeometry(240, 240, 180, 180)` rotated `-PI/2`, set each vertex Y to `terrainH(x, z)`, compute riverbed/sand/meadow vertex colors in linear space using `distanceToCreek` and `mulberry32(0x7E44A1)` tint noise, clamp channels to `[0, 1]`
    - `computeVertexNormals()`, `MeshStandardMaterial({ vertexColors: true, roughness: 0.95, metalness: 0 })`, `receiveShadow = true`, `castShadow = false`
    - Idempotent `dispose()` removes the mesh and frees geometry and material
    - _Requirements: 2.1, 2.2, 2.3, 2.4, 2.5_

  - [x] 4.5 Implement `src/scene/creekWater.ts`
    - Build the ribbon geometry: 241 rows over `z` in `[-120, 120]`, 7 vertices across a half-width of 3.0, centered on `cxOf(z)`, at `WATER_Y`; keep a `Float32Array` copy of rest positions
    - Materials: `high` uses `MeshPhysicalMaterial` with transmission 0.9, ior 1.33, and the design attenuation values; `low` uses a transparent `MeshStandardMaterial` (opacity 0.72) with an `onBeforeCompile` Fresnel rim tint toward the sky color; `renderOrder = 1`
    - `update(tSec)`: three-sine ripple with amplitudes 0.020 + 0.014 + 0.008, so `|y - WATER_Y| <= 0.042`; set `needsUpdate` and recompute normals every 4th call
    - `setQuality(q)`: no-op if unchanged, otherwise swap the material and dispose the old one while keeping the geometry
    - Idempotent `dispose()` removes the mesh and frees geometry and the current material
    - _Requirements: 3.1, 3.2, 3.3, 3.4, 3.5, 3.6_

  - [x] 4.6 Write unit tests for `resolveQuality` in `tests/unit/renderer.test.ts`
    - `high` and `low` pass through; `auto` returns `low` for a stub context with weak capabilities or `fpsEma < 40`, and `high` for strong capabilities at 60 fps
    - _Requirements: 5.2, 5.3_

  - [x] 4.7 Write unit tests for the terrain mesh in `tests/unit/terrainMesh.test.ts`
    - Runs in Node with a plain `Scene` (no renderer): 32,761 vertices, every vertex Y equals `terrainH`, all color channels in `[0, 1]`, `receiveShadow` true, normals present, mesh added to the scene, two `dispose()` calls do not throw and remove the mesh
    - _Requirements: 2.1, 2.2, 2.3, 2.4, 2.5_

  - [x] 4.8 Write unit tests for the creek water in `tests/unit/creekWater.test.ts`
    - Row midpoints have X equal to `cxOf(z)`; after `update(t)` for sampled `t`, every vertex Y is within 0.042 of `WATER_Y`; `high` yields `MeshPhysicalMaterial` and `low` yields `MeshStandardMaterial`; `setQuality` keeps the same geometry and disposes the old material (spy on `dispose`); two `dispose()` calls do not throw
    - _Requirements: 3.1, 3.2, 3.3, 3.4, 3.5, 3.6_

- [x] 5. Checkpoint - Ensure all tests pass
  - Run `npm run typecheck` and `npm test`. Ensure all tests pass, ask the user if questions arise.

- [x] 6. Wire the orchestrator in `src/main.ts`
  - [x] 6.1 Implement boot, the animation loop, and the `window.__app` contract
    - Check `canvas.getContext('webgl2')`; if unavailable, write a plain text fallback into `#loading` and return without creating `window.__app`
    - Create the renderer, scene, and `PerspectiveCamera(55, 1, 0.1, 600)` positioned above `cxOf(0)` and looking down the creek; resolve quality from `auto`; build sky lighting, terrain, and water
    - `resize()` clamps width and height to at least 1, reapplies the pixel ratio cap, updates `camera.aspect`; attach a `ResizeObserver`
    - `stepFrame(timeMs)` clamps dt to 0.05 s, updates the fps EMA, calls `water.update(timeMs / 1000)`, renders, and increments `frame`; `startLoop`/`stopLoop` use `renderer.setAnimationLoop`; after `stopLoop`, one `stepFrame` renders exactly one frame
    - `getMetrics()` reads `renderer.info.render.calls`/`triangles` and `renderer.info.memory`, and returns quality, pixel ratio, fps, and frame; `setQuality(mode)` resolves the mode, calls `water.setQuality` and `sky.resize` only when the resolved value changes
    - `visibilitychange` stops the loop while hidden and restarts it when visible if the user has not stopped it
    - Run one warm-up `stepFrame(0)`, then set `ready = true`, add class `ready` to `#loading`, assign `window.__app`, and start the loop
    - _Requirements: 6.1, 6.2, 6.3, 6.4, 6.5, 6.6, 8.1, 8.3_

  - [x] 6.2 Add context-loss handling and the one-way auto downgrade
    - `webglcontextlost`: `preventDefault()` and `stopLoop()`; `webglcontextrestored`: `startLoop()`
    - While the requested mode is `auto`, track time with `fpsEma < 40`; after 3 continuous seconds switch to `low` through `setQuality` and never switch back automatically
    - _Requirements: 8.2, 8.4_

  - [x] 6.3 Write the headless smoke test `scripts/verify-webgl.mjs`
    - Add `playwright` as a dev dependency; serve `dist/index.html` locally, launch headless Chromium (SwiftShader fallback), wait for `#loading.ready`
    - Fail on any `console.error`, `pageerror`, or WebGL/GLSL warning; in one `page.evaluate()` call `stopLoop()`, step 3 viewpoints with `stepFrame(t)`, capture `toDataURL('image/jpeg')`, and fail on near-zero pixel variance; log draw calls and triangles
    - _Requirements: 6.1, 6.2, 6.3, 6.4_

- [x] 7. Implement the single-file bundle checker
  - [x] 7.1 Implement `scripts/check-bundle-size.mjs`
    - Export a pure `checkBundle(html, bytes)` that returns `{ errors, warnings }`: error above 1,048,576 bytes, warning above 819,200 bytes, error on `http(s)://` in `src`/`href`/`poster`/`srcset`/`data`/`action` attributes, `url(...)`, `@import`, and `fetch`/`import`/`XMLHttpRequest.open` calls, error on any `<script src=` or `<link rel="stylesheet" href=`
    - When run directly, read `dist/index.html`, print bytes, KB, and percent of the cap, and exit with code 1 on errors
    - _Requirements: 7.1, 7.2, 7.3, 7.4_

  - [x] 7.2 Write unit tests for `checkBundle` in `tests/unit/checkBundleSize.test.ts`
    - Cases: 1,048,577 bytes fails; 900,000 bytes warns without failing; `<img src="https://...">`, `url(https://...)`, `<script src="app.js">`, and `<link rel="stylesheet" href="a.css">` fail; inline SVG namespace strings such as `xmlns="http://www.w3.org/2000/svg"` pass
    - _Requirements: 7.1, 7.2, 7.3, 7.4_

- [x] 8. Final checkpoint - Ensure all tests pass
  - Run `npm run typecheck`, `npm test`, `npm run build`, and `npm run check:size`. Ensure all tests pass, ask the user if questions arise.

## Notes

- Tasks marked with `*` are optional and can be skipped for a faster MVP.
- Property tests (2.4 to 2.10) map one-to-one to design Properties 1 to 7 and share `tests/pbt/terrain.pbt.test.ts`, so they run in separate waves.
- Property 5 is guaranteed by the design's `valleyOf` term (analytic margin of at least 0.46). If task 2.8 fails, fix the implementation to match the design; do not weaken the test.
- Unit tests live in `tests/unit/` and run with `npm test`; `npm run test:pbt` runs only `tests/pbt/`.
- Sky lighting needs a live WebGL renderer for PMREM, so it is covered by the headless smoke test (6.3) instead of a Node unit test.

## Task Dependency Graph

```json
{
  "waves": [
    { "id": 0, "tasks": ["1"] },
    { "id": 1, "tasks": ["2.1", "2.2"] },
    { "id": 2, "tasks": ["2.3", "2.4"] },
    { "id": 3, "tasks": ["2.5"] },
    { "id": 4, "tasks": ["2.6"] },
    { "id": 5, "tasks": ["2.7"] },
    { "id": 6, "tasks": ["2.8"] },
    { "id": 7, "tasks": ["2.9"] },
    { "id": 8, "tasks": ["2.10"] },
    { "id": 9, "tasks": ["3"] },
    { "id": 10, "tasks": ["4.1"] },
    { "id": 11, "tasks": ["4.2", "4.3", "4.4", "4.5"] },
    { "id": 12, "tasks": ["4.6", "4.7", "4.8"] },
    { "id": 13, "tasks": ["5"] },
    { "id": 14, "tasks": ["6.1", "7.1"] },
    { "id": 15, "tasks": ["6.2", "7.2"] },
    { "id": 16, "tasks": ["6.3"] },
    { "id": 17, "tasks": ["8"] }
  ]
}
```
