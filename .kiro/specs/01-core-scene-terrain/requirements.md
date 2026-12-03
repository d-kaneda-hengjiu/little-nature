# Requirements Document

## Introduction

The Core Scene and Terrain feature establishes the procedural foundation of Little Nature: a deterministic heightfield, a displaced terrain mesh with vertex colors, an animated creek water ribbon, a golden-hour Sky-based atmosphere with lighting, and a headless verification contract exposed as `window.__app`. The entire scene is synthesized in code and built into a single standalone `dist/index.html` with no external runtime assets. This document derives the functional requirements from the approved design so that each design decision and correctness property is traceable to a stated requirement.

## Glossary

- **Heightfield**: The pure math module (`src/math/terrainHeight.ts`) that computes terrain height, creek centerline, creek distance, carve depth, and vegetation eligibility without importing Three.js.
- **Terrain_Builder**: The scene component (`src/scene/terrainMesh.ts`) that constructs the displaced, vertex-colored terrain mesh.
- **Water_Builder**: The scene component (`src/scene/creekWater.ts`) that constructs and animates the creek water ribbon.
- **Sky_Lighting_Builder**: The scene component (`src/scene/skyLighting.ts`) that constructs the Sky dome, environment map, directional sun, hemisphere light, and fog.
- **Renderer_Factory**: The module (`src/scene/renderer.ts`) that creates the WebGL renderer and resolves the quality mode.
- **Orchestrator**: The module (`src/main.ts`) that boots the scene, runs the animation loop, and exposes the `window.__app` contract.
- **Bundle_Size_Checker**: The script (`scripts/check-bundle-size.mjs`) that enforces the single-file size cap and the zero-external-request rule.
- **CARVE_DEPTH**: The maximum depth, 1.15, that the creek carve term subtracts from terrain height.
- **WATER_Y**: The constant rest level, -0.35, of the creek water surface.
- **Quality_Mode**: One of `auto`, `high`, or `low` requested by a caller.
- **Resolved_Quality**: One of `high` or `low` after resolution against hardware and frame rate.

## Requirements

### Requirement 1: Deterministic Heightfield

**User Story:** As a scene author, I want a deterministic heightfield with a carved creek channel, so that terrain, water, and vegetation placement derive from one consistent source of geometry.

#### Acceptance Criteria

1. WHEN `terrainH` or `cxOf` is called with finite inputs, THE Heightfield SHALL return a finite value.
2. WHEN `terrainH` or `cxOf` is called more than once with identical inputs, THE Heightfield SHALL return identical values for each call.
3. WHILE the lateral distance to the creek increases, THE Heightfield SHALL return a `carveOf` value that is non-increasing in that distance.
4. WHERE the lateral distance to the creek is at least zero, THE Heightfield SHALL return a `carveOf` value between 0 and CARVE_DEPTH inclusive.
5. THE Heightfield SHALL compute the creek centerline height as lower than the terrain height 20 units to either side by more than 0.5 units.
6. THE Heightfield SHALL report the creek centerline as not vegetation-allowed, and WHEN a position is vegetation-allowed at a clearance, THE Heightfield SHALL report that position as vegetation-allowed at half that clearance.
7. THE Heightfield SHALL return a `distanceToCreek` value that is greater than or equal to zero and equal to the absolute lateral offset from the creek centerline.

### Requirement 2: Terrain Mesh Generation

**User Story:** As a scene author, I want a vertex-colored terrain mesh displaced by the heightfield, so that the ground reads as a riverbed grading into sand and meadow.

#### Acceptance Criteria

1. WHEN `buildTerrain` is called, THE Terrain_Builder SHALL create a 180-by-180 segment plane mesh with 32,761 vertices and add it to the scene.
2. WHEN the terrain mesh is built, THE Terrain_Builder SHALL set every vertex Y coordinate equal to `terrainH` evaluated at that vertex X and Z.
3. WHEN the terrain mesh is built, THE Terrain_Builder SHALL assign every vertex color channel a value between 0 and 1 inclusive in linear color space.
4. WHEN the terrain mesh is built, THE Terrain_Builder SHALL enable shadow receiving on the mesh and compute vertex normals.
5. WHEN `dispose` is called on the terrain handle more than once, THE Terrain_Builder SHALL remove the mesh and free its geometry and material without throwing.

### Requirement 3: Creek Water Ribbon

**User Story:** As a scene author, I want an animated creek water ribbon aligned to the carved channel, so that the water follows the terrain and shimmers over time.

#### Acceptance Criteria

1. WHEN `buildCreekWater` is called, THE Water_Builder SHALL create a ribbon mesh whose centerline X equals `cxOf(z)` at each sampled row and add it to the scene.
2. WHEN `update` is called with a time value, THE Water_Builder SHALL set each water vertex Y within 0.042 units of WATER_Y.
3. WHERE Resolved_Quality is `high`, THE Water_Builder SHALL use a transmission-based physical water material.
4. WHERE Resolved_Quality is `low`, THE Water_Builder SHALL use a transparent standard material with a Fresnel rim tint.
5. WHEN `setQuality` is called with a different Resolved_Quality, THE Water_Builder SHALL swap the material and dispose the previous material without rebuilding the geometry.
6. WHEN `dispose` is called on the water handle more than once, THE Water_Builder SHALL remove the mesh and free its geometry and material without throwing.

### Requirement 4: Sky, Lighting, and Environment

**User Story:** As a scene author, I want a golden-hour sky with matching lighting and environment, so that the scene has a warm, coherent atmosphere.

#### Acceptance Criteria

1. WHEN `buildSkyLighting` is called, THE Sky_Lighting_Builder SHALL add a Sky dome, a directional sun light, a hemisphere light, and exponential fog to the scene.
2. WHEN `buildSkyLighting` is called, THE Sky_Lighting_Builder SHALL generate a prefiltered environment map from the sky alone and assign it as the scene environment.
3. WHEN the sun light is created, THE Sky_Lighting_Builder SHALL enable shadow casting with a shadow map size of 2048 for `high` and 1024 for `low` Resolved_Quality.
4. WHEN `resize` is called with a Resolved_Quality, THE Sky_Lighting_Builder SHALL set the sun shadow map size to match that quality.
5. WHEN `dispose` is called on the sky lighting handle more than once, THE Sky_Lighting_Builder SHALL remove the added objects and free the sky material, geometry, environment render target, and prefilter generator without throwing.

### Requirement 5: Renderer Configuration and Quality

**User Story:** As a user, I want the renderer configured for quality and performance, so that the scene renders with correct color and tone within the frame budget.

#### Acceptance Criteria

1. WHEN `createRenderer` is called, THE Renderer_Factory SHALL return a renderer with antialiasing enabled, ACES filmic tone mapping, tone mapping exposure 0.72, sRGB output color space, soft shadow mapping enabled, and pixel ratio equal to the minimum of device pixel ratio and 1.75.
2. WHEN `resolveQuality` is called with mode `high` or `low`, THE Renderer_Factory SHALL return that mode as the Resolved_Quality.
3. WHEN `resolveQuality` is called with mode `auto`, THE Renderer_Factory SHALL return a Resolved_Quality derived from the WebGL 2 context capabilities and the frame rate estimate.

### Requirement 6: Headless Application Contract

**User Story:** As a verification tool, I want a headless application contract, so that I can drive the scene deterministically and read metrics without a display.

#### Acceptance Criteria

1. WHEN initial geometry generation and one warm-up frame complete, THE Orchestrator SHALL set `window.__app.ready` to true and add the class `ready` to the loading element.
2. WHEN `stepFrame` is called with a time value, THE Orchestrator SHALL clamp the frame delta to a maximum of 0.05 seconds, update the water animation, render one frame, and increment the frame count.
3. WHEN `stopLoop` is called and then `stepFrame` is called, THE Orchestrator SHALL render exactly one frame.
4. WHEN `getMetrics` is called, THE Orchestrator SHALL return the current draw calls, triangle count, geometry count, texture count, Resolved_Quality, pixel ratio, and frame number.
5. WHEN `setQuality` is called with a Quality_Mode, THE Orchestrator SHALL resolve the mode and apply water and shadow quality, and WHERE the Resolved_Quality is unchanged THE Orchestrator SHALL make no change.
6. WHEN the document becomes hidden, THE Orchestrator SHALL stop the animation loop.

### Requirement 7: Single-File Build and Size Budget

**User Story:** As a release engineer, I want the build to produce one self-contained file within budget, so that the experience loads with zero external requests.

#### Acceptance Criteria

1. WHEN the build output is checked, THE Bundle_Size_Checker SHALL fail IF `dist/index.html` exceeds 1,048,576 bytes.
2. WHEN the build output is checked, THE Bundle_Size_Checker SHALL warn IF `dist/index.html` exceeds 819,200 bytes without failing.
3. IF the build output contains any external HTTP or HTTPS asset reference, THEN THE Bundle_Size_Checker SHALL fail.
4. IF the build output contains an external script `src` attribute or an external stylesheet link, THEN THE Bundle_Size_Checker SHALL fail.

### Requirement 8: Robustness and Environment Handling

**User Story:** As a user on varied hardware, I want graceful handling of failures and environment changes, so that the scene stays stable instead of crashing.

#### Acceptance Criteria

1. IF WebGL 2 is unavailable, THEN THE Orchestrator SHALL display a plain text fallback in the loading element and exit without creating `window.__app`.
2. WHEN the WebGL context is lost, THE Orchestrator SHALL prevent the default event and stop the animation loop, and WHEN the context is restored THE Orchestrator SHALL start the animation loop.
3. WHEN the scene container reports a width or height below one pixel, THE Orchestrator SHALL clamp the render width and height to at least one pixel.
4. WHILE the Quality_Mode is `auto` and the frame rate stays below 40 for 3 seconds, THE Orchestrator SHALL switch to `low` quality without switching back.
