---
inclusion: always
---

# Little Nature: Project Structure and Testability Rules

## Why this separation
Pure math and state logic are kept apart from Three.js and DOM bindings. This keeps Kiro's context small, lets property-based tests run without WebGL, and still allows a single-file `dist/index.html` build.

## Layout
- `src/math/`: pure deterministic functions. No Three.js or DOM imports.
  - `prng.ts`: seeded Mulberry32 PRNG.
  - `terrainHeight.ts`: single source of truth. `cxOf(z)`, `terrainH(x, z)`, `distanceToCreek(x, z)`, `isVegetationAllowed(x, z, minClearance)`.
  - `cameraMath.ts`: spline sampling, curvature smoothing, clearance and angular-velocity guards.
  - `audioMath.ts`: 7-state pink-noise filter, safe gain mixer clamping, frequency bounds.
- `src/scene/`: Three.js procedural builders (renderer, sky and lighting, terrain mesh, creek water, trees and foliage, instanced grass, ambient fauna, post grading). Every builder returns `dispose()`.
- `src/camera/`: `ambientRig.ts` (passive spline camera, subtle pointer parallax, reduced-motion mode).
- `src/audio/`: `soundscape.ts` (zero-asset Web Audio synthesizer).
- `src/ui/`: `hud.ts` (auto-hiding overlay, quality and mood toggles, WebGL2 fallback).
- `src/main.ts`: orchestrator, `window.__app` contract, visibility pausing.
- `tests/pbt/`: Vitest + fast-check tests mapped to EARS requirements.
- `scripts/`: `check-bundle-size.mjs`, `verify-webgl.mjs` (headless Playwright smoke test).
- `tmp/`: scratch output such as `tmp/shots/`. Not committed.
