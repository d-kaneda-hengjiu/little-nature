# Requirements Document

## Introduction

Spec 08 makes the Little Nature meadow less monotonous without spending GPU budget ("plan A"). Grass blades gather into tussocks with gaps and dense spots, and a large, slow density field makes some stretches of the meadow lush and others sparse. Each blade gets its own width, height, lean, bend and taper inside the existing single grass `InstancedMesh`, so thin upright, broad and drooping blades mix. Large, low-frequency colour patches (blue-green, yellow-green, straw) and lighter, drier tips break up the uniform green. The wildflowers become five species (daisy, buttercup, yarrow, clover, dandelion puff) drawn from one procedural Flower_Atlas, each with its own palette, height range and head tilt, and grouped into drifts. Grass and flowers keep their draw calls, their triangle counts, their seeded determinism, the vegetation band, the land rules and the rule that Low is a prefix of High. The default boot keeps the same golden-hour meadow within a stated luma tolerance, spec 05 coverage and spec 06 environment behaviour keep passing, and the WebGL_Verifier gains a meadow section with close-up screenshots and a before/after fractal report. New layers that cost draw calls (reeds, ferns, seed-head grass, "plan B") are out of scope.

## Glossary

- **Meadow_Field**: the pure module `src/math/meadowField.ts` (no Three.js, no DOM): lattice hash, value noise, Clump_Transform, Density_Patch, Meadow_Tint, Blade_Shape, Blade_Centerline, Drift_Field and Species_Table.
- **Value_Noise**: `valueNoise2(x, z, seed)` in the Meadow_Field: smoothly interpolated hashed lattice noise in [0, 1].
- **Clump_Cell**: a 2.0 x 2.0 unit square of the world-aligned xz grid, indexed by `(floor(x / 2), floor(z / 2))`.
- **Clump_Center**: the point of a Clump_Cell given by the lattice hash, inside the inner 60 % of the cell on each axis.
- **Open_Cell**: a Clump_Cell whose hash marks it as unclumped (15 % of cells).
- **Tussock**: the dense group of blades a Clump_Cell contracts toward its Clump_Center.
- **Clump_Factor**: the per-cell contraction factor in [0.28, 0.60], or 1 for an Open_Cell.
- **Loose_Blade**: a grass candidate that is not contracted (30 % of candidates).
- **Clump_Transform**: `clumpTransform(x, z, loose)` in the Meadow_Field: the map from a candidate point to `c + k (p - c)`, with `c` the Clump_Center and `k` the Clump_Factor (1 for a Loose_Blade).
- **Density_Patch**: `densityPatch(x, z)` in the Meadow_Field: the large-scale grass acceptance factor in [0.6, 1.0].
- **Band_Density**: the spec 05 `bandDensity(x, z) = 1 - smoothstep(10, 22, corridorDistance(x, z))`.
- **Blade_Archetype**: one of `upright` (thin upright), `broad` and `drooping`.
- **Blade_Shape**: the per-blade record `{ archetype, widthK, lean, bend, tipDry }`.
- **Tip_Angle**: `lean + bend` of a Blade_Shape, the angle in rad of the blade tip from vertical; π/2 means the tip lies flat on the ground.
- **Blade_Taper**: `bladeTaper(widthK)`, the tip width reduction in [0.78, 0.92] derived from `widthK`.
- **Blade_Centerline**: `bladeCenterline(v, lean, bend)` in the Meadow_Field: the bent blade spine at arc parameter v in [0, 1], per unit blade length.
- **Meadow_Tint**: `meadowGrassColor(x, z, uc)` in the Meadow_Field: the grass instance colour with blue-green, yellow-green and straw patches.
- **Today_Grass_Color**: the spec 02 grass colour `scaleRGB(mix(lin(0x9aa35e), lin(0x4e7a36), grassLushness(x, z)), 0.9 + 0.2 uc)`.
- **Relative_Luminance**: `0.2126 r + 0.7152 g + 0.0722 b` of a linear RGB colour.
- **Tip_Dry**: the per-blade dryness in [0, 1] that lightens and yellows the upper part of a blade.
- **Grass_Placer**: `placeGrass(seed, count)` in `src/math/floraPlacement.ts`.
- **Flower_Placer**: `placeWildflowers(trees, seed, count)` in `src/math/floraPlacement.ts`.
- **Flower_Species**: one of `daisy`, `buttercup`, `yarrow`, `clover`, `dandelion`.
- **Species_Table**: the per-Flower_Species constants in the Meadow_Field: Atlas_Cell, palette, stem height range, head scale range, head tilt range and share.
- **Drift_Field**: `driftSpecies(x, z)` in the Meadow_Field: the Flower_Species with the highest weighted Value_Noise at a point.
- **Flower_Atlas**: the 256 x 128 procedural `CanvasTexture` of 4 x 2 cells of 64 x 64 px, drawn in code by the Texture_Builder.
- **Atlas_Cell**: one 64 x 64 cell of the Flower_Atlas: cells 0 to 4 hold the Flower_Species heads in the order of the Flower_Species list, cell 5 is opaque white for stems, cells 6 and 7 are transparent.
- **Texture_Builder**: `createProceduralTextures` in `src/scene/proceduralTextures.ts`.
- **Grass_Builder**: `buildInstancedGrass` in `src/scene/instancedGrass.ts`, which builds the grass and wildflower meshes and returns the GrassHandle.
- **Grass_Shader**: the `onBeforeCompile` patch of the grass material in the Grass_Builder.
- **Flower_Shader**: the `onBeforeCompile` patch of the wildflower material in the Grass_Builder.
- **Wind_Field**: the spec 02 and 06 shared wind (`windAt`, `uWindTime`, `uWindAmp`, `injectWind` in `src/scene/wind.ts`).
- **Standard_Shots**: the WebGL_Verifier `boot`, `overview`, `upstream` and `refuge` captures at High and Low.
- **Meadow_Shots**: the WebGL_Verifier close-up captures `meadow-path`, `meadow-tussock` and `meadow-drift` at High and Low.
- **Baseline_Table**: the constants in the WebGL_Verifier holding the draw calls, triangles, mean luma, green share and fractal D of every Standard_Shot and Meadow_Shot measured on the code before this spec.
- **Boot_Luma**: the mean luma (0 to 255) of the `boot` Standard_Shot JPEG: 124.0 at High and 134.0 at Low before this spec.
- **Green_Share**: the mean of G / (R + G + B) over the pixels of a shot.
- **Fractal_D**: the box-counting fractal dimension estimate the WebGL_Verifier prints per shot (spec 02 Requirement 13.4, report only).
- **WebGL_Verifier**: `scripts/verify-webgl.mjs` (default run and `--budget` run).
- **Test_Suite**: `npm run test` (Vitest and fast-check, unit and property tests).
- **Build**: `npm run build`, which produces the single-file `dist/index.html`.
- **Orchestrator**: `src/main.ts`.

## Requirements

### Requirement 1: Pure meadow fields

**User Story:** As a maintainer, I want every new variation to come from pure, seeded functions, so that the meadow is deterministic and testable without WebGL.

#### Acceptance Criteria

1. THE Meadow_Field SHALL import nothing from `three` or the DOM.
2. THE Value_Noise SHALL return a finite value in [0, 1] for any finite point and any seed.
3. THE Value_Noise SHALL return identical results for identical inputs.
4. THE Value_Noise SHALL be continuous with a Lipschitz bound of 1.5 per lattice unit along each axis.
5. IF a Meadow_Field function receives a non-finite coordinate, THEN THE Meadow_Field SHALL return the value it returns for the point (0, 0).

### Requirement 2: Grass tussocks

**User Story:** As a viewer, I want the grass to grow in tussocks with gaps between them, so that the meadow looks natural instead of evenly sprinkled.

#### Acceptance Criteria

1. THE Clump_Transform SHALL map every point to `c + k (p - c)`, where `c` is the Clump_Center of the Clump_Cell containing the point and `k` is the Clump_Factor.
2. THE Clump_Transform SHALL keep every transformed point inside the Clump_Cell of the original point.
3. THE Meadow_Field SHALL derive the Clump_Center and the Clump_Factor of a Clump_Cell from the lattice hash of the cell index only.
4. WHEN a candidate is a Loose_Blade or lies in an Open_Cell, THE Clump_Transform SHALL return the candidate point unchanged.
5. THE Grass_Placer SHALL apply the Clump_Transform to every candidate before running the land, band and Density_Patch tests on the transformed point.
6. WHEN a contracted blade lies more than 0.05 units from its Clump_Center, THE Grass_Placer SHALL set the blade yaw to the outward direction from the Clump_Center plus a jitter in [-0.5, 0.5] rad, so that the blade bends away from the Tussock center.
7. WHEN the grass set of any seed is binned into 0.5 x 0.5 unit cells within 8 units of the corridor, THE Grass_Placer SHALL produce an index of dispersion (variance over mean of the bin counts) of at least 1.5.

### Requirement 3: Large-scale density patches

**User Story:** As a viewer, I want some stretches of the meadow to be lush and others thinner, so that the variation reads at a calm, large scale.

#### Acceptance Criteria

1. THE Density_Patch SHALL return 0.6 + 0.4 times a two-octave Value_Noise with wavelengths of 16 and 7 units and weights 0.65 and 0.35.
2. THE Grass_Placer SHALL accept a candidate with probability Band_Density times Density_Patch at the transformed point.
3. THE Density_Patch SHALL return a value in [0.6, 1.0] for any point.

### Requirement 4: Grass placement invariants

**User Story:** As a maintainer, I want the clumped grass to keep every rule specs 02 and 05 rely on, so that coverage, budgets and Low quality are unaffected.

#### Acceptance Criteria

1. THE Grass_Placer SHALL return exactly 25,000 blades for High and SHALL return the first 8,000 of them for the Low count.
2. THE Grass_Placer SHALL consume exactly 11 PRNG draws per attempt, so that the Low set is an exact prefix of the High set.
3. THE Grass_Placer SHALL return identical blades for identical seeds.
4. THE Grass_Placer SHALL place every blade on land allowed by `isVegetationAllowed(x, z, 2.4)`, within 22 units of the corridor, sunk by exactly 0.04 below `terrainH`, with yaw-only rotation and sx equal to sz.
5. THE Grass_Placer SHALL keep sx and sz in [0.8, 1.3] and sy in [0.7, 1.3].
6. THE Grass_Placer SHALL keep a near-path areal density of at least 2.6 blades per square unit within 10 units of the corridor for any seed.
7. THE Grass_Placer SHALL keep the binned blade density by corridor distance within 15 % of the Band_Density weight in every bin with at least 200 expected blades.
8. THE Grass_Placer SHALL use an attempt cap of 12 times the requested count.
9. IF the attempt cap is reached, THEN THE Grass_Placer SHALL throw `placement: grass attempt cap`.

### Requirement 5: Blade shape variety

**User Story:** As a viewer, I want a mix of thin upright, broad and drooping blades, so that the grass has texture without new geometry.

#### Acceptance Criteria

1. THE Grass_Placer SHALL assign each blade one Blade_Archetype with shares 0.45 `upright`, 0.30 `broad` and 0.25 `drooping`.
2. THE Grass_Placer SHALL draw the Blade_Shape of an `upright` blade with widthK in [0.70, 0.95], sy before path shortening in [1.00, 1.30], bend in [0.10, 0.30] rad and lean in [0, 0.20] rad.
3. THE Grass_Placer SHALL draw the Blade_Shape of a `broad` blade with widthK in [1.10, 1.55], sy before path shortening in [0.70, 0.95], bend in [0.20, 0.45] rad and lean in [0, 0.25] rad.
4. THE Grass_Placer SHALL draw the Blade_Shape of a `drooping` blade with widthK in [0.85, 1.15], sy before path shortening in [0.95, 1.30], bend in [0.70, 1.10] rad and lean in [0, 0.25] rad.
5. THE Grass_Placer SHALL scale the lean of a contracted blade by its distance from the Clump_Center over the Tussock radius, capped at 1, and SHALL use the archetype lean range directly for a Loose_Blade.
6. THE Grass_Placer SHALL shorten sy toward 0.7 near the path as `0.7 + (sy - 0.7) (0.6 + 0.4 smoothstep(2, 10, corridorDistance))`.
7. THE Grass_Placer SHALL keep the mean widthK of the shipped grass set in [0.97, 1.03].
8. THE Blade_Taper SHALL return `0.92 - 0.14 (clamp(widthK, 0.7, 1.6) - 0.7) / 0.9`.
9. THE Blade_Centerline SHALL integrate a spine whose angle from vertical is `lean + bend v`, so that the spine arc length from the base to v equals v.
10. THE Blade_Centerline SHALL keep the spine height non-negative for every v in [0, 1] and the tip height at or above 0.35 for every Blade_Shape the Grass_Placer produces.
11. WHEN lean and bend are both 0, THE Blade_Centerline SHALL return the straight spine (0, v, 0).
12. THE Grass_Placer SHALL keep the Tip_Angle of every Blade_Shape at or below 1.40 rad, so that every blade tip stays above horizontal.

### Requirement 6: Blade rendering in the existing mesh

**User Story:** As a viewer on modest hardware, I want the new blade shapes to cost no draw calls or triangles, so that the frame rate stays as it is.

#### Acceptance Criteria

1. THE Grass_Builder SHALL draw all blades with the existing single grass `InstancedMesh` of 25,000 instances and the existing 6-triangle blade geometry.
2. THE Grass_Builder SHALL store widthK, lean, bend and Tip_Dry of every blade in one per-instance `InstancedBufferAttribute` of 4 floats.
3. THE Grass_Shader SHALL rebuild each blade vertex from `uv` as the Blade_Centerline at `v = uv.y` scaled by the blade length, offset across the blade by `(uv.x - 0.5)` times the blade width times `widthK` times `uBladeWidth` times `(1 - Blade_Taper v)`.
4. THE Grass_Shader SHALL set the vertex normal to `normalize(0.6 (0, 1, 0) + 0.4 N)`, where N is the face normal of the bent spine at `v`.
5. THE Grass_Shader SHALL apply the blade shape before the Wind_Field displacement, so that the wind offset of a blade depends only on its instance position, `uv.y`, `uWindTime` and `uWindAmp`.
6. WHEN quality changes, THE Grass_Builder SHALL change only the instance count and `uBladeWidth`, without reallocating any buffer.
7. THE Grass_Builder SHALL keep `castShadow` false and `receiveShadow` true on the grass and wildflower meshes.

### Requirement 7: Meadow colour patches and dry tips

**User Story:** As a viewer, I want soft blue-green, yellow-green and straw patches and lighter tips, so that the meadow colour varies like a real field at golden hour.

#### Acceptance Criteria

1. THE Meadow_Tint SHALL mix Today_Grass_Color 45 % with a patch hue 55 %, where the patch hue blends blue-green `0x467a52` and yellow-green `0x86a040` by a Value_Noise of 38-unit wavelength and then blends toward straw `0xb0a466` by a sharpened Value_Noise of 24-unit wavelength, at most 0.55.
2. THE Meadow_Tint SHALL rescale the mixed colour to a Relative_Luminance of the Today_Grass_Color luminance times a gain in [0.98, 1.06] that rises with the straw blend.
3. THE Meadow_Tint SHALL return colour channels in [0, 1].
4. WHEN the shipped grass set is coloured, THE Grass_Placer SHALL keep the mean Relative_Luminance within 3 % of the mean Relative_Luminance of Today_Grass_Color over the same blades.
5. THE Grass_Placer SHALL set Tip_Dry to `clamp01(0.25 + 0.6 straw + 0.3 (u - 0.5) + 0.15 [drooping])`, where `straw` is the Meadow_Tint straw blend, `u` is the blade's Tip_Dry draw and `[drooping]` is 1 for a `drooping` blade and 0 otherwise.
6. THE Grass_Shader SHALL multiply the vertex colour by `mix(vec3(1), (1.22, 1.12, 0.80), 0.6 Tip_Dry smoothstep(0.5, 1, uv.y))` and clamp each channel to 1.
7. THE Grass_Builder SHALL write the grass colour only as instance colour and vertex colour, so that the spec 06 lights, fog, exposure and Environment_Look apply to the grass unchanged.

### Requirement 8: Procedural flower atlas

**User Story:** As a viewer, I want several flower shapes, so that the flowers look like a real wildflower meadow, while the app stays asset-free.

#### Acceptance Criteria

1. THE Texture_Builder SHALL draw the Flower_Atlas in code on a 256 x 128 canvas with 4 x 2 Atlas_Cells of 64 x 64 px and no image asset.
2. THE Texture_Builder SHALL draw cell 0 as a daisy (14 to 16 narrow petals and a yellow center), cell 1 as a buttercup (5 broad rounded petals and a gold center), cell 2 as a yarrow umbel (18 to 24 small florets), cell 3 as a clover head (about 30 radial florets) and cell 4 as a dandelion puff (about 40 radial seed strokes with tips).
3. THE Texture_Builder SHALL draw cell 5 opaque white and leave cells 6 and 7 transparent.
4. THE Texture_Builder SHALL keep every head motif inside its cell with a transparent margin of at least 4 px.
5. THE Texture_Builder SHALL set the Flower_Atlas color space to `SRGBColorSpace` and SHALL keep the existing `petal` texture for the butterflies.
6. WHEN the Texture_Builder is disposed, THE Texture_Builder SHALL dispose all five textures once, and repeated calls SHALL have no effect.
7. THE Meadow_Field SHALL map an Atlas_Cell index k to the UV rectangle with origin `((k mod 4) / 4, 1 - (floor(k / 4) + 1) / 2)` and size (0.25, 0.5).

### Requirement 9: Flower species

**User Story:** As a viewer, I want each flower species to have its own colours and height, so that the flowers read as distinct plants.

#### Acceptance Criteria

1. THE Species_Table SHALL define for each Flower_Species the Atlas_Cell, the palette, the stem height range, the head scale range, the head tilt range and the share of the design table.
2. THE Flower_Placer SHALL set each flower's sy inside its species stem height range, sx and sz inside its species head scale range, its head tilt inside its species tilt range and its colour from its species palette times a brightness in [0.92, 1.0].
3. THE Species_Table SHALL keep every palette colour at a Relative_Luminance of at least 0.45 and a saturation (max channel - min channel) / max channel of at most 0.75 in linear RGB.
4. THE Flower_Placer SHALL return exactly 800 flowers for High and SHALL return the first 300 of them for the Low count.
5. THE Flower_Placer SHALL consume exactly 10 PRNG draws per attempt, so that the Low set is an exact prefix of the High set.
6. THE Flower_Placer SHALL return identical flowers for identical tree sets and seeds.
7. THE Flower_Placer SHALL place every flower on land allowed by `isVegetationAllowed(x, z, 2.8)`, within 22 units of the corridor, at least 2.0 units from every trunk base, sunk by exactly 0.03, with yaw-only rotation and sx equal to sz.
8. WHEN the shipped flower set is counted by species, THE Flower_Placer SHALL give every Flower_Species a share of at least 8 %.

### Requirement 10: Flower drifts

**User Story:** As a viewer, I want each species to grow in its own drifts, so that the colour changes come in calm patches instead of confetti.

#### Acceptance Criteria

1. THE Drift_Field SHALL return the Flower_Species with the highest sum of its own Value_Noise at a 9-unit wavelength and its species weight offset, breaking ties by the Flower_Species list order.
2. THE Flower_Placer SHALL assign the Drift_Field species to a flower whose mixing draw is at least 0.12, and a species picked by share from its species draw otherwise.
3. THE Flower_Placer SHALL keep the existing patch acceptance Band_Density times `wildflowerPatch(x, z)`.
4. WHEN all pairs of flowers closer than 2.0 units are counted, THE Flower_Placer SHALL give at least 45 % same-species pairs for any seed and at least 55 % for the shipped seed.

### Requirement 11: Flower rendering in the existing mesh

**User Story:** As a viewer on modest hardware, I want the new flowers to cost the same as today, so that the budgets hold.

#### Acceptance Criteria

1. THE Grass_Builder SHALL draw all flowers with the existing single wildflower `InstancedMesh` of 800 instances and the existing 4-triangle flower geometry.
2. THE Grass_Builder SHALL use the Flower_Atlas as the wildflower material map with an alpha test of 0.45 and double-sided rendering.
3. THE Grass_Builder SHALL store the Atlas_Cell index and the head tilt of every flower in one per-instance `InstancedBufferAttribute` of 2 floats and mark head vertices with a per-vertex attribute.
4. THE Flower_Shader SHALL map head vertex UVs into the flower's Atlas_Cell and stem vertex UVs to the center of cell 5.
5. THE Flower_Shader SHALL rotate head vertices about the local x axis through the stem top by the head tilt, scale the vertical component of the rotated head offset by the instance head scale over the instance stem height so that the head keeps its shape, and do both before the Wind_Field displacement.

### Requirement 12: Budgets and performance

**User Story:** As a viewer on modest hardware, I want the variety to be free, so that frame time, draw calls and triangles stay as they are.

#### Acceptance Criteria

1. THE Orchestrator SHALL keep the draw calls of every Standard_Shot and Meadow_Shot equal to the Baseline_Table value of the same shot.
2. THE Orchestrator SHALL keep the triangles of every Standard_Shot and Meadow_Shot within 0.5 % above the Baseline_Table value, at or below 800,000 at High and at or below 260,000 at Low.
3. WHEN the WebGL_Verifier runs in `--budget` mode, THE WebGL_Verifier SHALL fail if the default High p95 frame time exceeds the default High p95 of the spec 07 reference build measured in the same run by more than max(0.5 ms, 8 %), and SHALL fall back to the fixed spec 06 default p95 (6.50 ms) with a printed warning when the reference build cannot be created.
4. THE Grass_Builder SHALL perform no per-frame CPU work and no per-frame buffer upload for the grass and flowers.
5. THE Build SHALL keep `dist/index.html` at or below 800 KB and SHALL make zero external requests.

### Requirement 13: Look preservation and environment compatibility

**User Story:** As a returning viewer, I want the same golden-hour meadow on boot, so that the variety refines the scene without changing its character.

#### Acceptance Criteria

1. WHEN the WebGL_Verifier captures the `boot` Standard_Shot, THE WebGL_Verifier SHALL fail if the Boot_Luma differs from the Baseline_Table value by more than 4.0 at High or at Low.
2. WHEN the WebGL_Verifier captures the `boot` Standard_Shot, THE WebGL_Verifier SHALL fail if the Green_Share differs from the Baseline_Table value by more than 0.02 at High or at Low.
3. WHEN the Test_Suite and the WebGL_Verifier run, THE Test_Suite and the WebGL_Verifier SHALL pass the spec 06 property tests, unit tests and environment checks (presets, night luma, rain, wetness, quiet-night transition, wind strength) with their existing assertions.
4. WHEN the WebGL_Verifier runs the spec 05 coverage checks, THE WebGL_Verifier SHALL pass the green-detail ratio and hard grass edge checks with their existing thresholds.
5. THE Grass_Shader and the Flower_Shader SHALL keep the shared `uWindTime` and `uWindAmp` uniform objects, so that the spec 06 Wind_Strength changes reach the grass and flowers.

### Requirement 14: Fractal guidance report

**User Story:** As the designer, I want to see how the variety moves the fractal dimension, so that the meadow stays in the soft-fascination band.

#### Acceptance Criteria

1. WHEN the WebGL_Verifier runs, THE WebGL_Verifier SHALL print, for every Standard_Shot and Meadow_Shot, the Fractal_D, the Baseline_Table Fractal_D and the difference.
2. WHEN a shot's Fractal_D exceeds its Baseline_Table Fractal_D by more than 0.02, THE WebGL_Verifier SHALL print a `D regression` note for that shot without failing the run.
3. WHEN the WebGL_Verifier runs, THE WebGL_Verifier SHALL append the before and after Fractal_D table to `tmp/meadow-report.log`.

### Requirement 15: Structure and resource hygiene

**User Story:** As a maintainer, I want the new code to follow the project layout, so that the pure logic stays testable and nothing leaks.

#### Acceptance Criteria

1. THE Grass_Placer and the Flower_Placer SHALL take every new variation from the Meadow_Field.
2. WHEN the Grass_Builder is disposed, THE Grass_Builder SHALL remove both meshes from the scene and dispose their geometries, materials and instanced attributes, and repeated calls SHALL have no effect.
3. THE Grass_Builder SHALL leave the textures to the Texture_Builder `dispose()`.
4. THE Grass_Builder SHALL keep a stable program cache key per material, so that the grass and flower shaders compile once per quality-independent variant.

### Requirement 16: Verification

**User Story:** As a maintainer, I want headless checks for the meadow, so that regressions in looks, budgets and wind are caught automatically.

#### Acceptance Criteria

1. WHEN the WebGL_Verifier runs, THE WebGL_Verifier SHALL render the Meadow_Shots at High and Low with the loop stopped and save them to `tmp/shots/meadow-<name>-<quality>.jpg`.
2. WHEN the WebGL_Verifier renders a Meadow_Shot, THE WebGL_Verifier SHALL fail on any WebGL or GLSL error or warning, a near-uniform frame, or a draw-call or triangle check of Requirement 12.
3. WHEN the WebGL_Verifier renders the `meadow-tussock` shot at High twice 500 ms apart, THE WebGL_Verifier SHALL fail if fewer than 2 % of the pixels in the lower 55 % of the frame change luma by at least 2, so that wind motion on the grass is confirmed.
4. WHEN the WebGL_Verifier runs, THE WebGL_Verifier SHALL check that the scene holds exactly one mesh named `grass` and one named `wildflowers`, with instance capacities 25,000 and 800.
5. THE Test_Suite SHALL cover Requirements 1, 2, 3, 4, 5, 7, 8.7, 9 and 10 without WebGL.
