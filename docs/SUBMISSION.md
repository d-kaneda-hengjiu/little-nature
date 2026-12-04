# Little Nature: Kiroween 2026 Submission

- Live demo: https://d-kaneda-hengjiu.github.io/little-nature/
- Repository: https://github.com/d-kaneda-hengjiu/little-nature

## Category: Frankenstein

Little Nature stitches together two things that rarely meet. One is demoscene-style engineering: a sub-1 MB single HTML file in which every mesh, texture, shader and sound is generated in code. The other is environmental psychology: Attention Restoration Theory's soft fascination, prospect-refuge framing, mid-range fractal complexity (D 1.3 to 1.5) and gentle 1/f sound.

## What it is

Little Nature is a small 3D creek-and-meadow sanctuary that runs offline in any WebGL 2 browser. On load you are already gliding slowly along a looping path past trees, wildflowers, grass and a refracting creek. Nothing has to be clicked, and there are no scores, timers or pop-ups.

- Time of day, weather, wind and 6 moods, set from an auto-hiding HUD or URL parameters.
- Optional drag-to-look and WASD walking.
- A Web Audio soundscape of wind, creek, rain and birdsong.
- A stationary window view under `prefers-reduced-motion`.
- Auto, High and Low quality modes.

Stack: TypeScript, three.js 0.187.0 (WebGLRenderer), Vite and `vite-plugin-singlefile`. No frameworks, fonts or asset files.

## How Kiro was used

**Steering.** Six files in `.kiro/steering/` set the rules for every session: the product mission and UX principles, the pinned stack and banned deprecated three.js APIs, the project layout (pure math in `src/math/`, apart from Three.js and DOM code), shader conventions, audio guidance and the headless `window.__app` contract.

**Spec-driven development.** The project grew through 10 specs (01–09 including 04b): terrain, flora and fauna, ambient camera, soundscape, birdsong (04b), loop coverage and manual camera, time/weather/wind, HUD, meadow variety and release. Each has EARS requirements, a design with numbered decisions and measured facts, and a task plan.

**Property tests mapped to EARS.** Each design lists correctness properties. Each property is a fast-check test in `tests/pbt/` tagged with the acceptance criteria it validates, running on the pure math modules without WebGL. The suite has 661 tests.

**Sub-agent orchestration.** Each task plan ends with a dependency graph of parallel waves. Independent tasks in a wave went to separate sub-agents, and checkpoint tasks gated each phase.

**Headless verifiers.** Playwright loads the built file in headless Chromium. `verify:webgl` checks draw calls, triangles, GL errors, blank frames, external requests, luma and fractal dimension per shot. `verify:audio` checks the soundscape, `verify:budget` checks frame-time p95, and `check:size` gates the bundle.

## Technical challenges

**A provable 0.85 audio ceiling.** Wind, creek and birds get fixed budgets of 0.34, 0.26 and 0.25, which sum to `MASTER_CEILING = 0.85`. Each node gain is the slider level times the budget divided by the layer's peak bound, so the worst case cannot exceed the ceiling. Rounding could still overshoot by one ulp, so the mixer scales gains down until the computed worst case is at or below 0.85. A property test checks this for any input, including non-finite values. A `DynamicsCompressorNode` is a second safety stage.

**PMREM re-bake luma pops.** The environment map is re-baked in place as the sky changes. A two-map crossfade would have meant patching every lit material's shader, so re-bakes are stepwise and throttled (sun moved at least 1°, at least 0.5 s apart) with a final settle bake. The verifier fails if a bake frame's luma change exceeds 2 times the largest change of its four neighboring frames plus 0.5. A 256-sample GGX bake took about 4.8 ms, so re-bakes use 64 samples with a matching mip bias.

**Triangles and the transmission pass.** The creek's refraction uses three's transmission pass, which re-renders every opaque object. r187 has no per-object opt-out, so High pays for opaque geometry twice, plus shadows: spec 05 measured about 331k main, 331k transmission and 100k shadow triangles. Each canopy card costs 12 triangles, so total cards stayed flat while trees went from 9 to 18. `transmissionResolutionScale = 0.67` cuts fill cost only. Low has no transmission pass.

**A same-run p95 comparison.** A fixed 6.50 ms p95 baseline failed under machine load (7.10 to 7.20 ms against a 7.02 ms limit) while the unmodified build measured 6.90 ms right afterwards. `verify:budget` now builds the spec 07 reference commit, serves it next to the current bundle and times both in 5 interleaved rounds. It fails only when the median p95 exceeds the reference by more than max(0.5 ms, 8 %).

## Budgets met

| Budget | Limit | Measured |
| --- | --- | --- |
| `dist/index.html` | 1,048,576 bytes | 714,722 bytes |
| High triangles | 800,000 | 777,392 |
| High draw calls | 32 | 27 |
| Low triangles | 260,000 | 209,112 |
| Audio ceiling | 0.85 | proven by construction and tests |
| External runtime requests | 0 | 0 |
