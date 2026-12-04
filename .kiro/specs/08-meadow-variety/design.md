# Design Document: 08-meadow-variety

## Overview

Spec 08 adds variety to the grass and wildflowers inside today's GPU budget ("plan A"): no new draw call, no new mesh, no triangle change. Four changes share one new pure module, `src/math/meadowField.ts`:

1. **Tussocks and density patches.** Grass candidates are contracted toward hashed centers of 2 x 2 unit Clump_Cells, so blades gather into tussocks with gaps between them. A two-octave Density_Patch (wavelengths 16 and 7 units) makes some stretches lush and others thinner. The vegetation band, land rule, creek clearance, seeded determinism and the Low-prefix rule stay as they are.
2. **Blade shapes.** Each blade gets a Blade_Shape (archetype, width factor, lean, bend, tip dryness) stored in one per-instance attribute. The grass vertex shader rebuilds each blade from its `uv` as a constant-curvature arc, so thin upright, broad and drooping blades share the one 6-triangle geometry. Lean direction comes from the instance yaw, so the instance matrices stay yaw-only, which the spec 02 wind chunk requires.
3. **Colour.** Large, low-frequency blue-green, yellow-green and straw patches are mixed into the instance colour and rescaled to today's luminance. Tips are lightened and yellowed per blade in the vertex colour. Spec 06 lights, fog, exposure and the Environment_Look still act on these albedo colours as before.
4. **Flower species.** A procedural 256 x 128 Flower_Atlas holds five heads (daisy, buttercup, yarrow, clover, dandelion puff) plus a white stem cell. Each flower carries its Atlas_Cell and head tilt in one per-instance attribute. Species come from a Drift_Field, so they grow in drifts, and each species has its own palette, stem height, head scale and tilt.

Notation: TypeScript 5 (strict), three 0.187.0, WebGL 2, GLSL through `onBeforeCompile`. All numbers below are design values; where a number is an estimate it is marked as such and the task that checks it is named.

### Facts measured against the committed code

| Fact | Value | Source |
|---|---|---|
| Budgets in use | High 777,392 / 800,000 triangles, 27 / 32 draw calls on the Standard_Shots (27 to 28 on other views); Low 209,112 / 260,000, 15 / 20 (15 to 16) | `tmp/checkpoint7/verify-webgl.log` |
| Frame time | High default p95 6.50 ms (median 5.70 ms), presets up to 6.80 ms, transition 6.70 ms | `tmp/budget.log` |
| Bundle | 701,889 bytes | task brief |
| Boot_Luma | High 124.0, Low 134.0 (JPEG mean via `lumaStats`) | `tmp/checkpoint7/verify-webgl.log` |
| Fractal_D before | High boot 1.58, overview 1.50, upstream 1.57, refuge 1.55; Low boot 1.60, overview 1.49, upstream 1.55, refuge 1.54 | same |
| Coverage | High green-detail 0.153 to 0.420 against 0.12 (p05 lowest at 0.153); 0 hard edges at High and Low | same |
| Grass | one `InstancedMesh` `grass`, 25,000 / 8,000, `PlaneGeometry(0.085, 1.05, 1, 3)` = 8 vertices, 6 triangles, taper 0.85 and curve `0.12 v^2` baked into the geometry, `MeshLambertMaterial` with vertex colours, `uBladeWidth` 1.0 / 1.35, `castShadow` false | `instancedGrass.ts` |
| Grass placement | 6 PRNG draws per attempt, acceptance `bandDensity`, cap 8 (acceptance about 0.25), colour `mix(0x9aa35e, 0x4e7a36, grassLushness) x (0.9 + 0.2 uc)` | `floraPlacement.ts` |
| Flowers | one `InstancedMesh` `wildflowers`, 800 / 300, stem quad plus horizontal head quad = 4 triangles, `petal` 64 x 64 texture shared with the butterflies, 8 draws per attempt, 4 pastel colours with channels in [0.5, 1] | `instancedGrass.ts`, `proceduralTextures.ts`, `ambientFauna.ts` |
| Wind chunk | inserted after `begin_vertex`; offset in instance-local space valid only for yaw-only rotation with sx = sz; height factor `uv.y` (grass) or `position.y` (flowers); shared `uWindTime` and `uWindAmp` | `wind.ts` |
| Grass and wetness | spec 06 wetness touches terrain, rocks, pebbles and bark only; the grass has no wet response | spec 06 Requirement 9.5 |
| Tests that pin grass and flowers | spec 05 Property 2 (count, prefix, land, band, sink 0.04, yaw-only, near density >= 2.6), band-distribution test (bins within 15 %), spec 02 Property 5 (grass sx in [0.8, 1.3], sy in [0.7, 1.3]; flowers sy in [0.35, 0.6], sx in [0.8, 1.2], channels in [0.5, 1]), `instancedGrass.test.ts` (geometry, flags, `map === petal`) | `tests/` |

### Resolved decisions

| # | Decision | Value or consequence |
|---|---|---|
| M1 | **Plan A only.** Variety inside the existing grass and wildflower meshes. Reeds, ferns and seed-head grass are plan B and out of scope. | 0 new draw calls, 0 new meshes, triangles unchanged exactly (6 per blade, 4 per flower, same counts). |
| M2 | **Tussocks by contraction, not by rejection.** Each candidate is mapped by `p' = c + k (p - c)` toward the hashed Clump_Center `c` of its 2 x 2 unit Clump_Cell with a per-cell Clump_Factor `k` in [0.28, 0.60]. 15 % of cells are Open_Cells (`k = 1`) and 30 % of candidates are Loose_Blades (`k = 1`). Because `c` lies inside the cell and the cell is convex, `p'` stays in the cell, so the blade mass of every cell is preserved. | Large-scale distribution unchanged (spec 05 band tests keep holding); about 7 blades per cell at High contract into tussocks of radius `k` (0.28 to 0.60 units). Rejection-based clumping was rejected because it lowers acceptance near the path and would break the 2.6 near-path density floor (shipped 2.61). |
| M3 | **Density_Patch as acceptance.** Acceptance becomes `bandDensity x densityPatch` with `densityPatch = 0.6 + 0.4 fbm` (wavelengths 16 and 7, weights 0.65 and 0.35). The floor 0.6 keeps every stretch covered, so the spec 05 hard-edge check (adjacent dense > 0.3 and bare < 0.03 bands) cannot trip on a sparse patch. | Mean acceptance drops from about 0.25 to about 0.20 (estimate); the attempt cap rises from 8 to 12 (still about 2.4x margin). |
| M4 | **Shape in the shader, data in an attribute.** One `InstancedBufferAttribute` `aBlade` (vec4: widthK, lean, bend, tipDry) computed by the pure placer. A hash in the shader was rejected because it cannot be property-tested without WebGL and would decouple lean from the tussock geometry. | 25,000 x 16 bytes = 400 KB of GPU memory, 0 bundle bytes. Lambert instanced attributes: 9 in use + 1 = 10 of 16. |
| M5 | **Blade rebuilt from `uv`.** The shader ignores the baked blade position and computes `x = (uv.x - 0.5) * 0.085 * widthK * uBladeWidth * (1 - taper(widthK) v)` and `(y, z) = 1.05 * spine(v)` with the constant-curvature arc `spine(v) = ((sin(lean + bend v) - sin lean) / bend, (cos lean - cos(lean + bend v)) / bend)`. `buildBladeGeometry` stays as it is (its baked shape still defines the bounds and its unit test stays valid). Normals use the same 0.6 up / 0.4 face blend as today. | Arc length is exact, so a blade never stretches; lean `a` and bend `b` keep `2a + b <= 2.2 < π`, so the spine never dips below its base. Today's blade corresponds to lean 0, bend 0.2255, taper 0.85, widthK 1. |
| M6 | **Lean direction from yaw.** A contracted blade's yaw is the outward direction from its Clump_Center plus a jitter in [-0.5, 0.5] rad; the spine bends along local +z. Lean magnitude grows with the distance from the center (`min(1, |p - c|)`, since `|p' - c| / k = |p - c|`). Loose blades keep a random yaw and their archetype lean. | Tussocks splay outward like real bunchgrass; instance matrices stay yaw-only with sx = sz, as the wind chunk requires. |
| M7 | **Archetypes.** `upright` 0.45 (widthK [0.70, 0.95], sy [1.00, 1.30], bend [0.10, 0.30], lean [0, 0.20]); `broad` 0.30 (widthK [1.10, 1.55], sy [0.70, 0.95], bend [0.20, 0.45], lean [0, 0.25]); `drooping` 0.25 (widthK [0.85, 1.15], sy [0.95, 1.30], bend [0.70, 1.10], lean [0, 0.25]). Amended after the visual review of `tmp/shots/compare-meadow-drift-after.jpg`: with the first drooping ranges (bend [0.90, 1.50], lean [0, 0.35]) the Tip_Angle `lean + bend` reached 1.85 rad, past horizontal, so some blades lay flat and read as thin lines, and the per-segment angle change of up to 0.5 rad showed as kinks at the 3 height-segment joints. The new ranges cap the Tip_Angle at 1.35 rad (about 77°, below the 1.40 rad bound of Requirement 5.12) and the per-segment change at about 0.37 rad. The widthK and sy ranges are unchanged. Taper `0.92 - 0.14 (widthK - 0.7) / 0.9`. sy keeps the spec 02 path shortening and stays in [0.7, 1.3]; sx = sz keep `0.8 + 0.5 uw`. | Expected mean widthK 1.019 (requirement window [0.97, 1.03]), so the screen coverage of the grass is unchanged on average. Lowest tip at lean 0.25 and bend 1.10: 0.662 of the blade length (0.412 before the amendment). Largest Tip_Angle over all archetypes: 1.35 rad (drooping), then 0.70 (broad) and 0.50 (upright); `2 lean + bend` is at most 1.60, inside the 2.2 limit of M5. Drooping blades still bend about 4 times more than upright ones on average (mean bend 0.90 against 0.20), so the three archetypes stay distinct. |
| M8 | **Wind stays coherent.** The shape chunk is inserted after the wind chunk in source order of injection, so it lands directly after `begin_vertex` and runs first (the existing `uBladeWidth` pattern). The wind offset depends only on `instPos`, `uv.y`, `uWindTime` and `uWindAmp`, so all blades of a tussock sway in phase, and the spec 06 tip-speed comfort bound (`hf = uv.y <= 1`) still holds. | No change to `wind.ts`; spec 06 Property 8 is untouched. |
| M9 | **Colour patches preserve luminance.** `meadowGrassColor` mixes today's colour 45 % with a patch hue 55 % (blue-green `0x467a52` to yellow-green `0x86a040` by a 38-unit noise, then toward straw `0xb0a466` by up to 0.55 on a 24-unit noise sharpened by `smoothstep(0.55, 0.8, n)`), then rescales the result to today's Relative_Luminance times a gain `0.98 + 0.08 (straw / 0.55)`. | Mean luminance moves by about -0.4 % (estimate; checked in task 2.4, gate 3 %). The patches change hue, not brightness, so Boot_Luma stays near 124 / 134. |
| M10 | **Dry tips in the vertex colour.** The vertex shader multiplies `vColor` after `color_vertex` by `mix(1, (1.22, 1.12, 0.80), 0.6 tipDry smoothstep(0.5, 1, uv.y))`, clamped to 1. No fragment work. | Tip luminance up to +7 % at Tip_Dry 1; whole-blade average about +1 % (estimate). |
| M11 | **No grass wetness.** Spec 06 does not wet the grass; this spec keeps that. Compatibility means: the new colour is albedo only (instance and vertex colour), so time-of-day lights, fog, exposure, the PMREM environment and rain apply exactly as today. | Spec 06 tests and verifier checks unchanged. |
| M12 | **Flower_Atlas as a fifth texture.** The butterflies keep the 64 x 64 `petal` texture; `ProceduralTextures` gains `flowerAtlas` (256 x 128, 4 x 2 cells of 64 px, 4 px transparent margin, mipmaps on, `SRGBColorSpace`). Cell 5 is opaque white for stems. | One extra 128 KB texture in GPU memory, about 2 KB of drawing code in the bundle (estimate). |
| M13 | **Species table.** See the table below. Atlas motifs are drawn light and mostly neutral; the instance colour gives the hue. Palette rule: Relative_Luminance >= 0.45 and saturation <= 0.75 (linear), which replaces the spec 02 "channels in [0.5, 1]" rule so that soft yellow and clover pink are possible without neon. | Spec 02 Property 5 flower ranges are updated to the per-species ranges. |
| M14 | **Drifts.** `driftSpecies(x, z) = argmax_k (noise_k(x / 9, z / 9) + w_k)` with one seed per species and offsets `w` = daisy +0.07, buttercup +0.05, yarrow -0.06, clover 0, dandelion -0.06 (tuned in task 3.2 from the initial +0.04 / +0.03 / -0.02 / 0 / -0.06, which shipped daisy at 19.9 %, 6.1 points below the table; shipped shares now 26.5 / 24.6 / 17.4 / 19.5 / 12.0 %, same-species neighbour share 0.737). 12 % of flowers ignore the drift and pick by share, so drift edges are soft. | Same-species share of neighbour pairs under 2 units: about 0.7 expected (estimate), gate 0.55 shipped and 0.45 for any seed. |
| M15 | **Head tilt in the shader.** `aFlower` (vec2: cell, tilt) per instance and `aHead` (0 or 1) per vertex. Head vertices rotate about local x through the stem top by `tilt`; the vertical part of the rotated offset is multiplied by `length(instanceMatrix[0]) / length(instanceMatrix[1])` so the non-uniform instance scale does not squash the head. UVs map into the cell after `uv_vertex`. | Instance matrices stay yaw-only; the flower wind uses `position.y`, which tilt does not change, so the stem and head sway together. |
| M16 | **PRNG draws.** Grass 11 per attempt in this order: z, x, yaw, uw, uh, ua (acceptance), uLoose, uArch, uBend, uLean, uTip. Flowers 10: z, x, up (patch acceptance), us (stem), uh (head), yaw, uMix, uPick, uVar (palette variant and brightness), uTilt. All draws happen before any rejection test. | Low remains an exact prefix of High for both sets. |
| M17 | **Bounds pad.** A drooping blade tip can move about 0.93 units sideways (0.68 x 1.05 x 1.3; about 1.1 units with the first drooping ranges, see M7). `computePaddedBounds` gains an optional `pad` argument; grass passes 1.5, which keeps the margin after the M7 amendment. | Culling never clips a leaning blade; no effect on the counts. |
| M18 | **Baseline before change.** Task 1 adds the meadow section to the WebGL_Verifier and runs it on the unmodified code; the measured numbers become the Baseline_Table constants. Later runs compare against them: draw calls equal, triangles within +0.5 %, Boot_Luma within 4.0, Green_Share within 0.02. The default p95 is gated relative to the spec 07 reference build measured in the same run (M21). | Before and after numbers are recorded in the script and in `tmp/meadow-report.log`. |
| M19 | **Luma tolerance.** ±4.0 of 255 on the `boot` shot (3.2 % at High, 3.0 % at Low). Rationale: the colour design keeps luminance within about 1 % (M9, M10); grass covers about half of the boot frame, so a 3 % colour error moves the frame mean by about 2; JPEG and driver noise between runs is under 0.5. | Plus a Green_Share check (±0.02) so the hue stays recognisably the same. |
| M20 | **Fractal_D is report only.** Clumping and patches move edge energy from the finest box sizes to the 4 to 16 px sizes, which lowers the box-counting slope (expected direction, not guaranteed). The verifier prints before, after and delta, and a `D regression` note above +0.02; it never fails. If a regression note appears at the final checkpoint, the tuning knobs are `CLUMP.kMax`, `CLUMP.looseShare` and `DENSITY_PATCH.min`. | Matches spec 02 Requirement 13.4 (non-blocking). |
| M21 | **Same-run p95 reference.** `--budget` builds the last committed spec 07 build (commit `630b88f`) with `git archive` into a scratch directory under `tmp/budget-ref/` (node_modules symlinked, `npm run build`, scratch removed), caches `tmp/budget-ref/<hash>/index.html` by commit hash, and serves it at `/ref/` next to the current bundle. It times both default High pages in 5 interleaved rounds on fresh pages (order alternating per round) and compares the medians of the per-round p95 values: fail when current > reference + max(0.5 ms, 8 %). Without a reference build (no git checkout, build failure) it warns and gates against the fixed 6.50 ms spec 06 baseline, which is otherwise printed for information only. | A fixed absolute baseline failed under machine load (7.10 to 7.20 ms against 7.02 ms while the unmodified spec 07 build measured 6.90 ms right afterwards); a same-run comparison cancels the load. The user's working tree, branches and worktrees are never touched. |

### Flower species table

| Species | Cell | Share | Stem sy | Head sx = sz | Tilt (rad) | Palette (sRGB) | Atlas motif |
|---|---|---|---|---|---|---|---|
| `daisy` | 0 | 0.26 | [0.42, 0.62] | [1.00, 1.25] | [0.15, 0.50] | `0xffffff`, `0xf7f3ea`, `0xf2efe4` | 14 to 16 narrow white petals, yellow `#f0c75a` center |
| `buttercup` | 1 | 0.24 | [0.36, 0.56] | [0.80, 1.00] | [0.20, 0.55] | `0xf2df85`, `0xf4e59a`, `0xefd98a` | 5 broad rounded petals in `#fff6d8`, gold `#e0b44a` center |
| `yarrow` | 2 | 0.18 | [0.50, 0.70] | [1.10, 1.35] | [0.00, 0.20] | `0xf1ece0`, `0xf0dde0`, `0xe8e4d2` | 18 to 24 florets of radius 3 to 4 px in a dome, `#f4f1e8` |
| `clover` | 3 | 0.20 | [0.18, 0.30] | [0.75, 0.95] | [0.35, 0.70] | `0xe3b5cc`, `0xf0ece4`, `0xd8a9c4` | about 30 radial teardrop florets, light with soft shading |
| `dandelion` | 4 | 0.12 | [0.40, 0.58] | [0.95, 1.15] | [0.35, 0.70] | `0xf2f1ea`, `0xe9eae2` | about 40 radial 2 px seed strokes with 2.5 px tips, `#f6f6f0` |

All palette entries satisfy luminance >= 0.45 and saturation <= 0.75 in linear RGB (lowest luminance `0xd8a9c4` at 0.47; highest saturation `0xf2df85` at 0.735).

### Budgets

- **Draw calls:** unchanged (same two meshes, same materials, same passes).
- **Triangles:** unchanged exactly: 25,000 x 6 and 800 x 4 at High, 8,000 x 6 and 300 x 4 at Low, in the main and transmission passes as today. The +0.5 % allowance of Requirement 12.2 is unused.
- **Vertex cost:** per grass vertex about 2 `sin`, 2 `cos`, one division and a normalize more than today; 200,000 grass vertices per pass, 2 passes at High (main and transmission). Expected under 0.1 ms on the dev GPU (estimate; checked by `verify:budget`, gate max(0.5 ms, 8 %) on the default p95 relative to the spec 07 reference build measured in the same run).
- **Fragment cost:** unchanged (tips are coloured per vertex; the atlas is one fetch as before).
- **CPU:** placement runs once at build; expected +30 % placement time for grass (more draws and attempts, estimate). No per-frame work.
- **Bundle:** `meadowField.ts`, the atlas drawing and the shader chunks, about +6 to +9 KB minified (estimate); `dist/index.html` stays near 710 KB, below the 800 KB target.

## Architecture

```mermaid
graph TD
    main[src/main.ts] --> tex[scene/proceduralTextures.ts]
    main --> ig[scene/instancedGrass.ts]
    ig --> fp[math/floraPlacement.ts]
    ig --> mf[math/meadowField.ts]
    ig --> wind[scene/wind.ts]
    ig --> tf[scene/treesFoliage.ts writeInstances, computePaddedBounds]
    fp --> mf
    fp --> th[math/terrainHeight.ts]
    fp --> cc[math/cameraCorridor.ts]
    fp --> prng[math/prng.ts]
    mf --> prng
    tex -->|flowerAtlas| ig
    tex -->|petal| fauna[scene/ambientFauna.ts]
    vw[scripts/verify-webgl.mjs] -.->|window.__app, __lnMath| main
```

Data flow at build time:

```mermaid
sequenceDiagram
    participant B as buildInstancedGrass
    participant P as placeGrass / placeWildflowers
    participant F as meadowField
    participant G as GPU buffers
    B->>P: placeGrass(seed, 25000)
    loop each attempt (11 draws)
        P->>F: clumpTransform(x, z, loose)
        P->>F: densityPatch(x', z')
        P->>F: bladeShape(arch, uBend, uLean, radial, straw, uTip)
        P->>F: meadowGrassColor(x', z', uc)
    end
    P-->>B: GrassBlade[] (Instance + shape)
    B->>G: instanceMatrix, instanceColor, aBlade (vec4)
    B->>P: placeWildflowers(trees, seed, 800)
    loop each attempt (10 draws)
        P->>F: driftSpecies(x, z), SPECIES[s]
    end
    P-->>B: Wildflower[] (Instance + species, cell, tilt)
    B->>G: instanceMatrix, instanceColor, aFlower (vec2)
```

Pure modules (`src/math/*`) import nothing from `three` or the DOM. `instancedGrass.ts` turns the placement records into buffers and patches the two materials; it performs no per-frame work. The GLSL constants (blade size, archetype-independent tip tint, atlas grid, stem UV) are generated from the TypeScript constants with `glslFloat`, as `WIND_GLSL` is, so CPU and GPU use the same numbers.

## Components and Interfaces

| Component | File | Change | Pure |
|---|---|---|---|
| Meadow field | `src/math/meadowField.ts` (new) | hash, value noise, fbm, Clump_Transform, Density_Patch, Meadow_Tint, Blade_Shape, Blade_Taper, Blade_Centerline, Species_Table, Drift_Field, atlas cell UVs | yes |
| Flora placement | `src/math/floraPlacement.ts` | `placeGrass` (11 draws, clumping, patch, shape, tint), `placeWildflowers` (10 draws, species, drifts, tilt), `CAP.grass` 12, new `GrassBlade` and `Wildflower` types | yes |
| Procedural textures | `src/scene/proceduralTextures.ts` | `drawFlowerAtlas`, `flowerAtlas` field, dispose five | DOM canvas |
| Scene types | `src/scene/types.ts` | `ProceduralTextures.flowerAtlas` | types |
| Grass and flowers | `src/scene/instancedGrass.ts` | `aBlade` and `aFlower` attributes, `aHead` vertex attribute, blade shape, tip tint and flower atlas chunks, cache keys, grass bounds pad | three |
| Foliage helpers | `src/scene/treesFoliage.ts` | `computePaddedBounds(mesh, capacity, pad = BOUNDS_PAD)` | three |
| Orchestrator | `src/main.ts` | passes `textures` unchanged (the builder picks `flowerAtlas`) | DOM |
| WebGL_Verifier | `scripts/verify-webgl.mjs` | Baseline_Table, meadow section, boot luma and green-share gates, D report, mesh census, wind-motion check, budget p95 gate | Node |

## Data Models

- `BladeArchetype = 'upright' | 'broad' | 'drooping'`.
- `BladeShape { archetype, widthK, lean, bend, tipDry }`: `widthK` in [0.70, 1.55]; `lean` in [0, 0.25]; `bend` in [0.10, 1.10]; `2 lean + bend <= 2.2`; `lean + bend <= 1.40` (Tip_Angle); `tipDry` in [0, 1]; all finite.
- `GrassBlade = Instance & { shape: BladeShape }`: Instance fields as spec 02 (yaw-only, `sx = sz` in [0.8, 1.3], `sy` in [0.7, 1.3], colour in [0, 1]).
- `FlowerSpecies = 'daisy' | 'buttercup' | 'yarrow' | 'clover' | 'dandelion'`.
- `SpeciesSpec { cell, share, stem: [lo, hi], head: [lo, hi], tilt: [lo, hi], palette: RGB[] }`: frozen; shares sum to 1.
- `Wildflower = Instance & { species: FlowerSpecies; cell: number; tilt: number }`: `cell` = `SPECIES[species].cell`; `tilt`, `sy`, `sx = sz` inside the species ranges.
- `ClumpCell { cx, cz, k, open }`: `cx`, `cz` inside the inner 60 % of the cell; `k` in [0.28, 0.60] or 1 when `open`.
- `AtlasRect { u0, v0, du, dv }`: `du = 0.25`, `dv = 0.5`, inside [0, 1]^2.

```ts
// ---------- src/math/meadowField.ts (new, pure) ----------
export const CLUMP = Object.freeze({
  cell: 2.0, centerInset: 0.2, kMin: 0.28, kMax: 0.60, openShare: 0.15, looseShare: 0.30,
  yawJitter: 0.5, minRadius: 0.05,
} as const);
export const DENSITY_PATCH = Object.freeze({ min: 0.6, wavelengths: [16, 7], weights: [0.65, 0.35] } as const);
export const ARCHETYPES: Readonly<Record<BladeArchetype, ArchetypeSpec>>; // M7 values, shares 0.45 / 0.30 / 0.25
export const TIP_TINT: readonly [number, number, number]; // [1.22, 1.12, 0.80]
export const TIP_STRENGTH = 0.6;
export const MEADOW_TINT = Object.freeze({
  blueGreen: 0x467a52, yellowGreen: 0x86a040, straw: 0xb0a466, patchMix: 0.55,
  hueWavelength: 38, strawWavelength: 24, strawMax: 0.55, gainMin: 0.98, gainMax: 1.06,
} as const);
export const SPECIES_ORDER: readonly FlowerSpecies[]; // daisy, buttercup, yarrow, clover, dandelion
export const SPECIES: Readonly<Record<FlowerSpecies, SpeciesSpec>>; // species table
export const DRIFT = Object.freeze({ wavelength: 9, mixShare: 0.12 } as const);
export const ATLAS = Object.freeze({ cols: 4, rows: 2, cellPx: 64, marginPx: 4, stemCell: 5 } as const);

export function hash2(i: number, j: number, seed: number): number;          // [0, 1)
export function valueNoise2(x: number, z: number, seed: number): number;    // [0, 1], Lipschitz 1.5 per lattice unit
export function fbm2(x: number, z: number, seed: number, wavelengths: readonly number[], weights: readonly number[]): number;
export function clumpCell(i: number, j: number): ClumpCell;
export function clumpTransform(x: number, z: number, loose: boolean): { x: number; z: number; cx: number; cz: number; k: number; radial: number };
export function densityPatch(x: number, z: number): number;                 // [0.6, 1]
export function strawBlend(x: number, z: number): number;                   // [0, 0.55]
export function meadowGrassColor(x: number, z: number, uc: number, today: RGB): RGB;
export function bladeArchetype(u: number): BladeArchetype;
export function bladeShape(uArch: number, uBend: number, uLean: number, radial: number | null, straw: number, uTip: number): BladeShape;
export function bladeTaper(widthK: number): number;                         // [0.78, 0.92]
export function bladeCenterline(v: number, lean: number, bend: number): readonly [number, number, number]; // (0, y, z)
export function bladeYaw(contracted: boolean, dx: number, dz: number, yawU: number): number; // outward + jitter, or 2π yawU
export function driftSpecies(x: number, z: number): FlowerSpecies;
export function speciesByShare(u: number): FlowerSpecies;
export function flowerSpeciesFor(x: number, z: number, uMix: number, uPick: number): FlowerSpecies; // drift or share pick
export function atlasCellRect(cell: number): AtlasRect;
export function atlasCellOf(u: number, v: number): number;                  // inverse for points inside a cell

// ---------- src/math/floraPlacement.ts (changed) ----------
export interface GrassBlade extends Instance { readonly shape: BladeShape }
export interface Wildflower extends Instance { readonly species: FlowerSpecies; readonly cell: number; readonly tilt: number }
export function placeGrass(seed?: number, count?: number): readonly GrassBlade[];
export function placeWildflowers(trees: readonly TreeSpec[], seed?: number, count?: number): readonly Wildflower[];

// ---------- src/scene/types.ts (changed) ----------
export interface ProceduralTextures extends Disposable { bark: Texture; leaf: Texture; petal: Texture; glow: Texture; flowerAtlas: Texture }

// ---------- src/scene/instancedGrass.ts (changed) ----------
export const BLADE_SHAPE_GLSL: string;   // spine(), taper(), generated constants
export function patchGrassShader(shader, wind: WindHandle, uBladeWidth: { value: number }): void; // shape + width + tip tint + unflip
export function patchFlowerShader(shader, wind: WindHandle): void;   // tilt + atlas uv + unflip
export function buildFlowerGeometry(): BufferGeometry;               // + aHead (0 stem, 1 head)
export function buildInstancedGrass(scene, tex: Pick<ProceduralTextures, 'flowerAtlas'>, wind, q): GrassHandle;
```

## Key Functions with Formal Specifications

### `hash2`, `valueNoise2`, `fbm2`

`hash2(i, j, seed)` mixes the integer lattice index and the seed with `Math.imul` steps (a mulberry32-style finalizer) and returns an unsigned 32-bit value over 2^32, so it lies in [0, 1). `valueNoise2` reads the four corner hashes of the unit lattice cell, interpolates with smoothstep weights `s(t) = t^2 (3 - 2t)` and returns a value in [0, 1]. Its partial derivative along x is `s'(fx) * (lerp of corner differences)`, bounded by `1.5 * 1`, so it is 1.5-Lipschitz per lattice unit along each axis. `fbm2` sums `valueNoise2(x / λ_i, z / λ_i, seed + i)` with weights summing to 1, so it stays in [0, 1] with a Lipschitz bound of `Σ w_i * 1.5 / λ_i` per world unit. Non-finite coordinates are replaced by 0 before evaluation.

### `clumpCell(i, j)` and `clumpTransform(x, z, loose)`

```
clumpCell(i, j):
  h0, h1, h2, h3 = hash2(i, j, CLUMP_SEED + 0..3)
  cx = (i + 0.2 + 0.6 h0) * 2.0 ; cz = (j + 0.2 + 0.6 h1) * 2.0
  open = h2 < 0.15
  k = open ? 1 : 0.28 + 0.32 h3
clumpTransform(x, z, loose):
  (i, j) = (floor(x / 2), floor(z / 2)) ; cell = clumpCell(i, j)
  k = (loose or cell.open) ? 1 : cell.k
  x' = cx + k (x - cx) ; z' = cz + k (z - cz)
  radial = |(x, z) - (cx, cz)|  // = |p' - c| / k, the lean factor input
```

Pre: finite x, z. Post: `(x', z')` lies in the same Clump_Cell as `(x, z)` (convex combination of two points of the convex cell); `|p' - c| = k |p - c|`; identity when `k = 1`. The cell's hash depends only on `(i, j)`, so the transform is a pure function of the point and the loose flag.

### `placeGrass(seed, count)`

```
attempt(r):
  [x0, z0] = bandPoint(r(), r()) ; yawU = r() ; uw = r() ; uh = r() ; ua = r()
  uLoose = r() ; uArch = r() ; uBend = r() ; uLean = r() ; uTip = r()     // 11 draws, always
  t = clumpTransform(x0, z0, uLoose < CLUMP.looseShare)
  (x, z) = (t.x, t.z)
  if outsideBand(x, z) or not isVegetationAllowed(x, z, 2.4): reject
  d = corridorDistance(x, z) ; acc = bandDensity(d) * densityPatch(x, z)
  if not (ua < acc): reject
  contracted = t.k < 1 and |p' - c| > 0.05
  yaw = contracted ? atan2(x - cx, z - cz) + (2 yawU - 1) * 0.5 : 2π yawU
  straw = strawBlend(x, z)
  shape = bladeShape(uArch, uBend, uLean, contracted ? t.radial : null, straw, uTip)
  sy0 = lerp(arch.sy, uh) ; sy = 0.7 + (sy0 - 0.7) (0.6 + 0.4 smoothstep(2, 10, d))
  sx = sz = 0.8 + 0.5 uw
  uc = ua / acc
  color = meadowGrassColor(x, z, uc, todayGrassColor(x, z, uc))
  return { x, y: terrainH(x, z) - 0.04, z, yaw, pitch 0, roll 0, sx, sy, sz, color, shape }
```

`bladeShape` maps `uArch` to the archetype by cumulative share and rescales the remainder to a uniform value in [0, 1) for widthK inside the archetype range; `bend = lerp(bend range, uBend)`; `lean = leanMax * (radial === null ? uLean : min(1, radial) * (0.5 + 0.5 uLean))`; `tipDry = clamp01(0.25 + 0.6 straw + 0.3 (uTip - 0.5) + 0.15 [drooping])`, with `straw` the blend value in [0, 0.55]. The yaw formula uses `atan2(dx, dz)` because local +z maps to `(sin yaw, 0, cos yaw)` under a yaw rotation.

### `meadowGrassColor(x, z, uc, today)`

```
h = smoothstep(0.25, 0.75, valueNoise2(x / 38, z / 38, HUE_SEED))
s = strawBlend(x, z) = 0.55 * smoothstep(0.55, 0.8, valueNoise2(x / 24, z / 24, STRAW_SEED))
hue = mix(mix(lin(0x467a52), lin(0x86a040), h), lin(0xb0a466), s)
c = mix(today, hue, 0.55)
target = lum(today) * (0.98 + 0.08 * s / 0.55)
out = clamp01(c * target / lum(c))     // lum(c) > 0 for these palettes
```

Post: channels in [0, 1]; before the clamp, `lum(out) / lum(today)` equals the gain in [0.98, 1.06]. All palette channels are at most 0.44 linear and the gain is at most 1.06 against luminance ratios of at most about 1.5, so the clamp does not bind for the shipped colours (checked in task 2.4).

### `bladeCenterline(v, lean, bend)`

```
a1 = lean + bend * v
if |bend| < 1e-4: y = v cos(lean + bend v / 2) ; z = v sin(lean + bend v / 2)
else:            y = (sin a1 - sin lean) / bend ; z = (cos lean - cos a1) / bend
return (0, y, z)
```

Post: `|d(y, z)/dv| = 1` (arc length = v); `y(v) >= 0` on [0, 1] whenever `2 lean + bend <= π`; `y(1) >= 0.35` for every shape the placer returns (minimum 0.662 at lean 0.25, bend 1.10); continuous at `bend -> 0`. The GLSL `bladeSpine` uses the same formulas and the same 1e-4 switch.

### Grass_Shader patch (`patchGrassShader`)

1. `injectWind(shader, wind.uniforms, GRASS_WIND)` (unchanged).
2. Declare `attribute vec4 aBlade; uniform float uBladeWidth;` plus `BLADE_SHAPE_GLSL` (generated `BLADE_W = 0.085`, `BLADE_H = 1.05`, taper constants, `bladeSpine`).
3. After `#include <beginnormal_vertex>`: compute `a1 = aBlade.y + aBlade.z * uv.y` and set `objectNormal = normalize(0.6 * vec3(0, 1, 0) + 0.4 * vec3(0, -sin(a1), cos(a1)))`.
4. Directly after `#include <begin_vertex>` (inserted last, so it runs before the wind chunk): `vec3 sp = bladeSpine(uv.y, aBlade.y, aBlade.z); transformed = vec3((uv.x - 0.5) * BLADE_W * aBlade.x * uBladeWidth * (1.0 - bladeTaper(aBlade.x) * uv.y), BLADE_H * sp.y, BLADE_H * sp.z);`
5. After `#include <color_vertex>`: `vColor.rgb = min(vColor.rgb * mix(vec3(1.0), TIP_TINT, TIP_STRENGTH * aBlade.w * smoothstep(0.5, 1.0, uv.y)), vec3(1.0));`
6. Fragment: `UNFLIP_BACK_NORMAL` after `normal_fragment_begin` (unchanged).

Cache key `grass:shape1:${windCacheKey(GRASS_WIND)}`.

### Flower_Shader patch (`patchFlowerShader`)

1. `injectWind(shader, wind.uniforms, FLOWER_WIND)` (unchanged).
2. Declare `attribute vec2 aFlower; attribute float aHead;` and the generated atlas constants.
3. After `beginnormal_vertex`: rotate `objectNormal` of head vertices by `aFlower.y` about x.
4. After `begin_vertex` (before the wind): for `aHead > 0.5`, `vec3 o = transformed - vec3(0, 1, 0)`; rotate `o` about x by `aFlower.y`; `o.y *= length(instanceMatrix[0].xyz) / length(instanceMatrix[1].xyz)`; `transformed = vec3(0, 1, 0) + o`.
5. After `uv_vertex`: `vMapUv = aHead > 0.5 ? cellOrigin(aFlower.x) + uv * vec2(0.25, 0.5) : STEM_UV`, with `cellOrigin(k) = vec2(mod(k, 4) / 4, 1 - (floor(k / 4) + 1) / 2)` and `STEM_UV = (0.375, 0.25)`, the center of cell 5.
6. Fragment: `UNFLIP_BACK_NORMAL` (unchanged).

Cache key `flowers:atlas1:${windCacheKey(FLOWER_WIND)}`.

### `placeWildflowers(trees, seed, count)`

```
attempt(r):
  [x, z] = bandPoint(r(), r()) ; up = r() ; us = r() ; uh = r() ; yawU = r()
  uMix = r() ; uPick = r() ; uVar = r() ; uTilt = r()                    // 10 draws, always
  land, trunk, patch and band tests exactly as today (patch acceptance up < wildflowerPatch * bandDensity)
  species = uMix >= 0.12 ? driftSpecies(x, z) : speciesByShare(uPick)
  S = SPECIES[species]
  sy = lerp(S.stem, us) ; head = lerp(S.head, uh) ; tilt = lerp(S.tilt, uTilt)
  n = S.palette.length ; vi = min(n - 1, floor(uVar n)) ; bright = 0.92 + 0.08 frac(uVar n)
  color = scaleRGB(S.palette[vi], bright, 0, 1)
  return { x, y: terrainH - 0.03, z, yaw: 2π yawU, sx: head, sy, sz: head, color, species, cell: S.cell, tilt }
```

### `drawFlowerAtlas(ctx, rng)`

Clears the 256 x 128 canvas, then for each cell `k` translates to the cell center `(64 (k mod 4) + 32, 64 floor(k / 4) + 32)` and draws the motif inside a radius of 28 px (4 px margin): daisy, buttercup, yarrow, clover and dandelion as in the species table, cell 5 as a filled white 64 x 64 square, cells 6 and 7 left transparent. A seeded `mulberry32(ATLAS_SEED)` supplies the petal counts and jitters, so the atlas is identical on every load.

## Correctness Properties

*A property is a characteristic or behavior that should hold true across all valid executions of a system — a formal statement about what the system should do. Properties bridge human-readable specifications and machine-verifiable guarantees.*

Generators: points from `fc.double({ min: -1e4, max: 1e4, noNaN: true })` plus `NaN`, `±Infinity` for the edge cases; seeds from `fc.integer({ min: 0, max: 2 ** 32 - 1 })`; uniforms from `fc.double({ min: 0, max: 1, maxExcluded: true, noNaN: true })`; small steps from `fc.double({ min: 1e-6, max: 0.1 })`; `lean` and `bend` from the archetype ranges plus 0; Atlas_Cells from `fc.integer({ min: 0, max: 7 })`. Every property runs at least 100 times and is tagged `Feature: 08-meadow-variety, Property N: <title>`. The placement properties (3, 7, 8, 9) memoize one generated set per seed and use the spec 05 heavy timeout.

### Property 1: Meadow noise fields are bounded, deterministic and Lipschitz

For any point (including non-finite coordinates) and any seed, `valueNoise2`, `fbm2`, `densityPatch` and `strawBlend` return finite values in [0, 1], [0, 1], [0.6, 1] and [0, 0.55]; two calls return identical values; a non-finite coordinate gives the value at (0, 0); `densityPatch` equals `0.6 + 0.4 fbm2` with wavelengths 16 and 7 and weights 0.65 and 0.35; and for any step δ along x or z, `|valueNoise2(p + δ) - valueNoise2(p)| <= 1.5 |δ| + 1e-12`.

**Validates: Requirements 1.2, 1.3, 1.4, 1.5, 3.1, 3.3**

### Property 2: The clump transform stays in its cell and contracts toward the hashed center

For any finite point and loose flag, `clumpTransform` returns `c + k (p - c)` within 1e-9, where `c` and `k` come from `clumpCell` of the point's cell; the result lies in the same Clump_Cell; `c` lies in the inner 60 % of the cell on each axis; `k` is in [0.28, 0.60] or exactly 1 for an Open_Cell; the result equals the input when the flag is set or the cell is open; and any two points of the same cell get the same `c` and `k`.

**Validates: Requirements 2.1, 2.2, 2.3, 2.4**

### Property 3: Clumped grass keeps the placement invariants

For any seed, `placeGrass` returns exactly 25,000 blades, deeply equal on two calls, with the Low call (8,000) an exact prefix; every blade lies on land allowed with clearance 2.4, within 22 units of the corridor, sunk by exactly 0.04, yaw-only with `sx = sz` in [0.8, 1.3] and `sy` in [0.7, 1.3], with a finite colour in [0, 1]; `bandDensity * densityPatch > 0` at every blade position; and every blade's shape lies in the ranges of its archetype with `sy <= 0.7 + (syMax - 0.7)(0.6 + 0.4 smoothstep(2, 10, d))`.

**Validates: Requirements 2.5, 3.2, 4.1, 4.2, 4.3, 4.4, 4.5, 5.6**

### Property 4: Blade shapes follow their archetype and tussock

For any uniforms, radial distance (or none), straw blend in [0, 0.55] and yaw inputs: `bladeArchetype(u)` returns `upright` for u < 0.45, `broad` for u < 0.75 and `drooping` otherwise; `bladeShape` returns widthK, bend and lean inside that archetype's ranges with `2 lean + bend <= 2.2` and Tip_Angle `lean + bend <= 1.40`; with a radial distance r the lean is at most `leanMax * min(1, r)`, and without one it equals `leanMax * uLean`; `tipDry` equals `clamp01(0.25 + 0.6 straw + 0.3 (uTip - 0.5) + 0.15 [drooping])`; `bladeTaper(w)` equals `0.92 - 0.14 (clamp(w, 0.7, 1.6) - 0.7) / 0.9` and lies in [0.78, 0.92]; and `bladeYaw(true, dx, dz, u)` differs from `atan2(dx, dz)` by at most 0.5 rad (circular), while `bladeYaw(false, ., ., u)` equals `2π u`.

**Validates: Requirements 2.6, 5.1, 5.2, 5.3, 5.4, 5.5, 5.8, 5.12, 7.5**

### Property 5: The blade centerline preserves length and stays above ground

For any lean and bend with `2 lean + bend <= 2.2` (including 0) and any v in [0, 1], `bladeCenterline` returns a finite point with x = 0 and y >= 0; a finite-difference speed `|C(v + h) - C(v)| / h` is within 1e-3 of 1; the chord `|C(v)|` is at most v; for every shape `bladeShape` can return, `y(1) >= 0.35`; with lean = bend = 0 it returns `(0, v, 0)`; and the values at bend = 1e-4 and bend = 1.0001e-4 differ by at most 1e-6 (continuity at the switch).

**Validates: Requirements 5.9, 5.10, 5.11**

### Property 6: Meadow colour is bounded and keeps today's luminance

For any finite point and any `uc` in [0, 1), `meadowGrassColor` equals the reference mix of Requirement 7.1 rescaled as in Requirement 7.2 within 1e-12; every channel lies in [0, 1]; and when no channel clamps, the Relative_Luminance ratio to Today_Grass_Color lies in [0.98, 1.06] and rises with `strawBlend`.

**Validates: Requirements 7.1, 7.2, 7.3**

### Property 7: Tussocks make the grass measurably clumped

For any seed, binning the blades within 8 units of the corridor into 0.5 x 0.5 cells (only cells whose center is on land allowed with clearance 2.4) gives an index of dispersion of at least 1.5.

**Validates: Requirements 2.7**

### Property 8: Flower species follow the species table and keep the placement invariants

For any tree seed and flower seed, `placeWildflowers` returns exactly 800 flowers, deeply equal on two calls, with the Low call (300) an exact prefix; every flower lies on land allowed with clearance 2.8, within 22 units of the corridor, at least 2.0 from every trunk base, sunk by exactly 0.03, yaw-only with `sx = sz`; `wildflowerPatch * bandDensity > 0` at its position; its `cell` equals its species cell; its `sy`, `sx` and `tilt` lie in its species ranges; its colour equals one of its species palette entries times a factor in [0.92, 1.0]; and for any point and uniforms, `flowerSpeciesFor` returns `driftSpecies` when `uMix >= 0.12` and `speciesByShare(uPick)` otherwise.

**Validates: Requirements 9.2, 9.4, 9.5, 9.6, 9.7, 10.2, 10.3**

### Property 9: Drifts are coherent

For any point, `driftSpecies` equals the reference argmax of `noise_k + w_k` over the Flower_Species list with ties resolved by list order; and for any tree seed and flower seed, at least 45 % of the flower pairs closer than 2.0 units share a species.

**Validates: Requirements 10.1, 10.4**

### Property 10: Atlas cells tile the texture without overlap

For any Atlas_Cell k in [0, 7] and any (s, t) in [0, 1)^2, `atlasCellRect(k)` has size (0.25, 0.5), lies inside [0, 1]^2 with the origin of Requirement 8.7, and `atlasCellOf(u0 + s du, v0 + t dv)` returns k; the stem UV (0.375, 0.25) maps to cell 5.

**Validates: Requirements 8.7**

## Error Handling

- **Non-finite inputs to the Meadow_Field:** coordinates are replaced by 0; uniforms are clamped to [0, 1) before use; `bladeTaper` clamps widthK. No function throws.
- **Placement attempt cap:** `placeWithRejection` throws `placement: grass attempt cap` after 12 x count attempts (wildflowers keep 60). The shipped seed and the property generators exercise the cap with about 2.4x margin; the build would fail loudly instead of shipping a short set.
- **Missing 2D canvas context:** `createProceduralTextures` throws as today; `main.ts` already treats a texture failure as "flora disabled", so the scene still boots without grass and flowers.
- **Shader patch anchor missing:** each chunk injection checks its anchor (`begin_vertex`, `beginnormal_vertex`, `color_vertex`, `uv_vertex`, `normal_fragment_begin`); if an anchor is absent the patch logs one warning and leaves that part out, so the material still compiles (blades fall back to the baked geometry shape).
- **Shader compile error:** caught by the WebGL_Verifier GL error and GLSL warning checks; the runtime keeps three's default error path.
- **Dispose:** `buildInstancedGrass().dispose()` stays idempotent through `once`; the instanced attributes live on the geometries and are freed with them. `ProceduralTextures.dispose()` frees five textures once.
- **Quality switch:** only `mesh.count` and `uBladeWidth` change; attributes are written once at build for the full High capacity, so Low and High read the same buffers.

## Testing Strategy

### Property-based tests (fast-check, at least 100 runs each)

- `tests/pbt/meadowField.pbt.test.ts`: Properties 1, 2, 4, 5, 6, 10.
- `tests/pbt/grassVariety.pbt.test.ts`: Properties 3 and 7 (heavy, memoized per seed).
- `tests/pbt/flowerSpecies.pbt.test.ts`: Properties 8 and 9.
- Existing tests kept: spec 05 Property 2 (`floraBand.pbt.test.ts`, grass and wildflowers) and the shipped band-distribution test run unchanged against the new placers. Spec 02 Property 5 (`floraPlacement.pbt.test.ts`) keeps the grass ranges and replaces the wildflower ranges and the `[0.5, 1]` colour rule with the per-species ranges and the palette rule.

### Unit tests

- `tests/unit/meadowField.test.ts`: source scan (no `three`, no DOM); constants equal the design tables (archetypes, tint hexes, species table, shares summing to 1, drift offsets); every palette entry meets luminance >= 0.45 and saturation <= 0.75; the today-equivalent blade (lean 0, bend 0.2255) stays within 0.01 units of today's baked tip `(0, 1.05, 0.12)` (arc tip about `(0, 1.041, 0.118)`).
- `tests/unit/floraPlacement.test.ts` (shipped seeds): mean widthK in [0.97, 1.03]; archetype shares within 3 points of the table; mean Relative_Luminance within 3 % of Today_Grass_Color over the same blades; no clamped colour channel; density binned by `densityPatch` quintile increases; every species share at least 8 %; same-species neighbour share at least 55 %; the attempt cap is 12 and a rejecting draw throws `placement: grass attempt cap`.
- `tests/unit/instancedGrass.test.ts`: grass `aBlade` (itemSize 4, count 25,000, values equal the placed shapes); flower `aFlower` (itemSize 2, count 800) and `aHead` (0 for the 4 stem vertices, 1 for the 4 head vertices); triangles 6 and 4; the material map is `flowerAtlas`, alpha test 0.45, double-sided; the patched grass vertex shader contains `bladeSpine`, the shape chunk before the wind chunk, the normal chunk after `beginnormal_vertex` and the tip tint after `color_vertex`; the flower shader contains the tilt chunk before the wind chunk and the atlas UV after `uv_vertex`; the shader uniforms `uWindTime` and `uWindAmp` are the wind handle's objects; stable cache keys; `setQuality` keeps the same attribute objects; `update` writes nothing; dispose frees geometries, materials and attributes once and leaves textures alone; the existing `buildBladeGeometry` tests stay as they are.
- `tests/unit/proceduralTextures.test.ts` (new, with a recording stub canvas and 2D context): five textures, atlas canvas 256 x 128, `SRGBColorSpace`, `petal` still 64 x 64, every atlas drawing call of cells 0 to 4 stays within its cell minus a 4 px margin, cell 5 filled, dispose frees five textures once.
- `tests/unit/treesFoliage.test.ts`: `computePaddedBounds` with an explicit pad.

### Headless verification

- `verify:webgl` meadow section: Baseline_Table check of the Standard_Shots (draw calls equal, triangles within +0.5 %, Boot_Luma within 4.0, Green_Share within 0.02); the Meadow_Shots `meadow-path` (corridor point 2, eye 0.9 above terrain, looking 12° down along the corridor), `meadow-tussock` (corridor point 14, eye 0.9, looking 30° down at the ground 2 to 4 units ahead) and `meadow-drift` (corridor point 16, eye 1.2, looking across the band 8° down) at High and Low into `tmp/shots/meadow-<name>-<quality>.jpg`; GL errors, near-uniform frames and budgets; a mesh census (`grass` 25,000 and `wildflowers` 800, one each); the 500 ms wind-motion check on `meadow-tussock` at High; the Fractal_D before, after and delta for every shot with `D regression` notes, appended to `tmp/meadow-report.log`.
- `meadow-path` eye offset: corridor point 2 lies over the creek bed, so the verifier moves the eye along the corridor normal in 0.05-unit steps (nearer side first, at most 15 units) to the first point where `isVegetationAllowed(x, z, 2.4)` holds; the view direction is unchanged.
- `verify:budget`: the default High p95 relative to the spec 07 reference build measured in the same run (M21: medians of 5 interleaved per-round p95 values, limit reference + max(0.5 ms, 8 %); fallback to the fixed 6.50 ms with a warning); both values and the delta printed and appended to `tmp/budget.log`; the spec 06 environment section unchanged.
- `verify:audio`: unchanged; it runs in the final checkpoint to confirm nothing else regressed.

## Performance Considerations

- Placement: grass draws 11 numbers per attempt and about 5 attempts per blade (estimate) instead of 6 and 4, plus one noise and one clump evaluation per attempt: expected about +30 % of today's grass placement time at boot (estimate; logged by the boot timing in `verify:webgl`). The near-path corridor scan still runs only for candidates inside the corridor box.
- GPU: about +6 transcendental operations per grass vertex and +2 per flower head vertex; no extra texture fetch; no extra pass. The atlas is one 256 x 128 RGBA texture (128 KB plus mipmaps).
- Memory: `aBlade` 400 KB and `aFlower` 6.4 KB of vertex buffers.
- No per-frame CPU work and no buffer upload after build.

## Security Considerations

- No network requests, assets or `eval`. The atlas is drawn on a local canvas; nothing from the URL or the DOM reaches a shader or a texture.

## Dependencies

- Existing: `three@0.187.0` (`InstancedBufferAttribute`, `CanvasTexture`, `MeshLambertMaterial` shader chunks `beginnormal_vertex`, `begin_vertex`, `color_vertex`, `uv_vertex`), Vitest, fast-check, Playwright.
- New files: `src/math/meadowField.ts`, `tests/pbt/meadowField.pbt.test.ts`, `tests/pbt/grassVariety.pbt.test.ts`, `tests/pbt/flowerSpecies.pbt.test.ts`, `tests/unit/meadowField.test.ts`, `tests/unit/floraPlacement.test.ts` extensions, `tests/unit/proceduralTextures.test.ts`.
- Modified: `src/math/floraPlacement.ts`, `src/scene/{instancedGrass,proceduralTextures,types,treesFoliage}.ts`, `scripts/verify-webgl.mjs`, `tests/pbt/floraPlacement.pbt.test.ts`, `tests/unit/{instancedGrass,treesFoliage}.test.ts`.
