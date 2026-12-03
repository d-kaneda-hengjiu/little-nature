---
inclusion: always
---

# Little Nature: Technical Stack and Hard Constraints

## Core stack (pinned and minimal)
- TypeScript 5.x (strict) with ES modules.
- `three` pinned to one exact version (0.187.0). Never mix versions between `three` and `three/addons/`.
- `THREE.WebGLRenderer` (WebGL 2) only. No WebGPURenderer or TSL, because we use lightweight GLSL via `onBeforeCompile` and `ShaderMaterial`.
- UI: vanilla HTML5 and minimal inline CSS (< 4 KB). No React, no Tailwind, no external font CDNs. Use a `system-ui, -apple-system, sans-serif` stack.
- Build: Vite + `vite-plugin-singlefile` producing one standalone `dist/index.html`.
- Tests: Vitest + fast-check (property-based tests) on pure math, audio, and camera modules.

## Hard non-functional budgets
- `dist/index.html` must be <= 1,048,576 bytes. Target <= 800 KB uncompressed.
- Zero external runtime requests. No `.glb`, `.png`, `.jpg`, `.mp3`, `.wav`, or font URLs. All geometry, textures, shaders, and audio are synthesized in code.
- `renderer.setPixelRatio(Math.min(window.devicePixelRatio, 1.75))`.
- Clamp frame dt to 0.05 s. Pause the loop on `document.hidden`.
- Provide Auto / High / Low quality modes.

## Banned deprecated or hallucinated Three.js APIs
Never generate:
- `new THREE.Geometry()`, `THREE.Face3` (removed r125). Use `BufferGeometry`.
- `three/examples/js/` scripts (removed r148). Use `three/addons/...js` with the `.js` extension.
- `renderer.outputEncoding`, `THREE.sRGBEncoding`, `texture.encoding` (replaced r152). Use `renderer.outputColorSpace`, `THREE.SRGBColorSpace`, `texture.colorSpace`.
- `renderer.physicallyCorrectLights` (deprecated r155). Calibrate physical light intensities instead.
- `THREE.WebGL1Renderer` (removed r163). Use `WebGLRenderer`.
- `new THREE.Clock()` (deprecated r183). Use `THREE.Timer` or `setAnimationLoop(time)` with delta clamped to 50 ms.

## Headless verification contract
Every build exposes `window.__app`:

```ts
{ scene, camera, renderer, stepFrame(timeMs), stopLoop(), startLoop(), setQuality(mode), setMood(mood), getMetrics(), ready }
```

Add class `ready` to `#loading` once initial geometry generation and one warm-up frame are complete.
