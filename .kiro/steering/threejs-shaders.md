---
inclusion: fileMatch
fileMatchPattern: ["src/scene/**/*", "src/camera/**/*"]
---

# Three.js Procedural Rendering and Anti-Black-Screen Rules

- **Lighting baseline.** Always add a `HemisphereLight`, a warm `DirectionalLight` aligned with the sky sun (intensity >= 2.0 for r155+ physical units), and a `PMREMGenerator` environment baked from the sky.
- **Zero-size canvas prevention.** Set `html, body, #stage { width: 100%; height: 100%; margin: 0; overflow: hidden; }`. Use `ResizeObserver` to update `renderer.setSize` and `camera.aspect`.
- **Color management.** Use `ACESFilmicToneMapping` with exposure about 0.68 to 0.85. Set `tex.colorSpace = THREE.SRGBColorSpace` on procedural color `CanvasTexture`s (bark, leaf, wildflower). Leave data and roughness maps linear.
- **Instancing discipline.**
  - Grass: one `InstancedMesh` (25,000 High / 8,000 Low), curved tapered `PlaneGeometry(0.085, 1.05, 1, 3)`, vertex-color AO gradient, 2-octave wind sway via `onBeforeCompile`.
  - Tree canopies: one `InstancedMesh` of alpha-tested leaf cards (`alphaTest: 0.45`, `side: THREE.DoubleSide`). Do not set `transparent: true`, to avoid depth-sort glitches.
  - Background treeline, pebbles, bank rocks, falling leaves: each in its own single `InstancedMesh`.
- **Resource hygiene.** Every scene builder returns `dispose()` that frees geometries, materials, and `CanvasTexture`s. It must be idempotent and safe on quality switch.
- **Ground truth.** Place every grounded object using `terrainH(x, z)` and `isVegetationAllowed(x, z, minClearance)` from `src/math/terrainHeight.ts`.
