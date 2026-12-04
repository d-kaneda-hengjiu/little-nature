# Requirements Document

## Introduction

Procedural Flora and Fauna adds the living layers of Little Nature on top of spec 01-core-scene-terrain: a camera corridor for the future passive camera, seeded deterministic placement of trees, canopy leaf cards, low bank shrubs that share the canopy mesh, a distant treeline, grass, wildflowers, pebbles and shoreline rocks, procedural canvas textures, shared wind, and slow ambient fauna. Placement and motion math is pure and property-tested; scene builders only convert plain arrays into instanced meshes. Every requirement below is derived from the approved design in `design.md`.

## Glossary

- **Corridor**: The pure module `src/math/cameraCorridor.ts` that defines the closed-loop camera control points and distance queries.
- **Corridor_Polyline**: The closed polyline through the 20 corridor control points, with the last point connected to the first.
- **Placement**: The pure module `src/math/floraPlacement.ts` that generates tree specifications and instance records.
- **Motion_Clock**: The pure state functions in `src/math/motion.ts` that advance motion time from frame time and a motion scale.
- **Wind_Field**: The pure function `windAt` in `src/math/motion.ts` and its GLSL mirror in `src/scene/wind.ts`.
- **Fauna_Motion**: The pure module `src/math/faunaMotion.ts` that computes butterfly, falling leaf and pollen mote poses.
- **Texture_Factory**: The module `src/scene/proceduralTextures.ts` that draws the bark, leaf, petal and glow canvas textures.
- **Wind_Handle**: The object returned by `createWind()` in `src/scene/wind.ts`, holding a Motion_Clock and the shared `uWindTime` uniform.
- **Trees_Builder**: The module `src/scene/treesFoliage.ts` that builds trunks, the canopy and the treeline.
- **Grass_Builder**: The module `src/scene/instancedGrass.ts` that builds grass blades and wildflowers.
- **Fauna_Builder**: The module `src/scene/ambientFauna.ts` that builds pebbles, rocks, butterflies, falling leaves and pollen motes.
- **Orchestrator**: The module `src/main.ts` that owns `stepFrame`, quality switching and `window.__app`.
- **Verifier**: The headless script `scripts/verify-webgl.mjs`.
- **Grounded_Instance**: A grass, wildflower, rock, pebble, tree or treeline instance whose base rests on the terrain.
- **Max_Sink**: The documented per-kind maximum depth below `terrainH` for a Grounded_Instance: grass 0.04, wildflower 0.03, rock 0.15, pebble 0.06, tree 0.6, treeline 2.4.
- **Clearance**: The per-kind `minClearance` argument of `isVegetationAllowed`: tree 2.0, treeline 1.0 plus footprint radius, grass 2.4, wildflower 2.8, rock 0.4.
- **High_Set**: The full ordered instance array generated for `high` quality.
- **Low_Set**: The instances drawn in `low` quality, which are the first N entries of the High_Set.
- **Motion_Scale**: A value in [0, 1] that scales the rate of motion time; 0 freezes motion.
- **Motion_Time**: The accumulated time produced by a Motion_Clock, in motion seconds.
- **Resolved_Quality**: One of `high` or `low` (defined in spec 01).
- **Tree_Cluster**: A spherical foliage cluster of a tree crown, produced by `placeTrees`.
- **Shrub**: A low, roughly hemispherical bank plant produced by `placeShrubs`, with a ground base, a horizontal radius r and one Shrub_Cluster.
- **Shrub_Cluster**: The foliage cluster of a Shrub, centered 0.2 r above the shrub base with radius r and a vertical squash of 0.7.
- **Canopy_Card**: An instance in the canopy instanced mesh; either a Tree_Card or a Shrub_Card.
- **Tree_Card**: A Canopy_Card placed on a Tree_Cluster.
- **Shrub_Card**: A Canopy_Card placed on a Shrub_Cluster.
- **Shrub_Envelope**: The vertical cylinder around a Shrub center with horizontal radius r + 0.9 and top at the shrub base y + 0.9 r + 0.9, which contains every Shrub_Card including card size, Low leaf scale and wind sway.
- **Envelope_Gap**: The xz corridor distance of a Shrub center minus the Shrub_Envelope radius r + 0.9.

## Requirements

### Requirement 1: Camera Corridor

**User Story:** As the author of the passive camera (spec 03), I want a closed-loop corridor that follows the creek, so that the camera path and all tall objects agree on where the camera travels.

#### Acceptance Criteria

1. THE Corridor SHALL export 20 control points with absolute x, y and z coordinates, each with an absolute value of x and z of at most 100.
2. THE Corridor SHALL treat the control points as a closed loop in which the last point connects to the first and every segment has an xz length between 5 and 30 units.
3. THE Corridor SHALL include the spec 01 boot camera position `(cxOf(0), terrainH(cxOf(0), 0) + 3.2, 14)` as control point index 2 and export the boot look target `(cxOf(-20), 0.5, -20)`.
4. THE Corridor SHALL keep every point on the Corridor_Polyline at least 2.5 units above `terrainH` and at least 2.0 units above `WATER_Y`.
5. THE Corridor SHALL mark at least one control point as sheltered and at least one control point as open.
6. WHEN `corridorDistance(x, z)` is called with finite inputs, THE Corridor SHALL return the minimum xz distance to the Corridor_Polyline, which is zero at every control point and non-negative everywhere.
7. WHEN `corridorDistance` is evaluated at two finite points, THE Corridor SHALL return values whose difference is at most the xz distance between the points.
8. WHEN `sampleCorridor(u)` is called with a finite u, THE Corridor SHALL return the point at arc-length fraction u modulo 1, with `sampleCorridor(0)` equal to `sampleCorridor(1)`.

### Requirement 2: Deterministic Placement and Quality Prefixes

**User Story:** As a scene author, I want placement to be a pure function of a seed with Low sets as prefixes of High sets, so that the scene is reproducible and quality switching needs no rebuild.

#### Acceptance Criteria

1. WHEN a placement function is called twice with the same seed, THE Placement SHALL return deeply equal results.
2. THE Placement SHALL generate 9 trees, 24 shrubs, 23,600 Canopy_Cards (20,000 Tree_Cards and 3,600 Shrub_Cards), 90 treeline silhouettes, 25,000 grass blades, 800 wildflowers, 160 pebbles and 70 rocks for the High_Set.
3. THE Placement SHALL define the Low_Set as the first 8,260 Canopy_Cards, the first 8,000 grass blades and the first 300 wildflowers of the corresponding High_Set.
4. WHEN Canopy_Cards are generated, THE Placement SHALL order the cards so that every prefix assigns each Tree_Cluster and each Shrub_Cluster a card count within one card of the cluster's proportional quota.
5. THE Placement SHALL produce finite values for every position, rotation, scale and color field of every instance, tree specification and shrub specification.
6. THE Placement SHALL produce linear color channels between 0 and 1 inclusive and scales within the per-kind ranges stated in the design.
7. THE Placement SHALL produce grass and wildflower instances with yaw-only rotation and equal x and z scale, and Canopy_Cards with equal x, y and z scale.
8. IF a placement generator exceeds its attempt cap, THEN THE Placement SHALL throw an error that names the instance kind.

### Requirement 3: Land Exclusion and Grounding

**User Story:** As a scene author, I want every land object to respect the creek through one shared rule and sit on the terrain, so that nothing grows in the water or floats above the ground.

#### Acceptance Criteria

1. THE Placement SHALL place every grass, wildflower, rock, tree and treeline instance at a position where `isVegetationAllowed(x, z, c)` is true for that kind's Clearance c.
2. THE Placement SHALL set the y coordinate of every Grounded_Instance between `terrainH(x, z) - Max_Sink` and `terrainH(x, z)` inclusive for that kind.
3. THE Placement SHALL place every grass blade and wildflower inside the disk of radius 58 centered at (-10, -12).
4. THE Placement SHALL place every wildflower at least 2.0 units and every rock at least the trunk flare radius plus 0.8 units from every tree trunk base in the xz plane.
5. THE Placement SHALL place every rock at a creek distance of at most 5.5 units.

### Requirement 4: Corridor Clearance for Tall Objects

**User Story:** As a viewer, I want trees and tall silhouettes to stay clear of the camera path, so that the passive camera never clips through trunks or foliage.

#### Acceptance Criteria

1. THE Placement SHALL keep every sampled trunk point at an xz corridor distance of at least 3.5 units plus the trunk radius at that point.
2. THE Placement SHALL keep every Tree_Card, Tree_Cluster center and sampled branch point that lies within 1.5 xz units of the Corridor_Polyline at least 1.5 units above the corridor height at the nearest polyline point.
3. THE Placement SHALL keep every treeline silhouette at an xz corridor distance of at least 6.0 units plus its footprint radius.
4. IF a jittered tree violates a corridor or land clearance, THEN THE Placement SHALL use the unjittered anchor position for that tree.
5. THE Placement SHALL place at least one Tree_Cluster center within 6 xz units of every sheltered control point and above that point, counting Tree_Clusters only.

### Requirement 5: Submerged Pebbles

**User Story:** As a viewer, I want pebbles to lie on the creek bed under the water, so that the channel reads as a real streambed.

#### Acceptance Criteria

1. THE Placement SHALL place every pebble at a creek distance of at most 1.8 units.
2. THE Placement SHALL place the top of every pebble (y plus its y scale) at or below `WATER_Y - 0.045`.

### Requirement 6: Procedural Textures

**User Story:** As a release engineer, I want all foliage and fauna textures drawn in code, so that the bundle has zero external assets.

#### Acceptance Criteria

1. WHEN `createProceduralTextures` is called, THE Texture_Factory SHALL return a 256 by 256 bark texture, a 128 by 128 leaf alpha texture, a 64 by 64 petal texture and a 64 by 64 glow texture, each drawn on a canvas.
2. THE Texture_Factory SHALL set the color space of every returned texture to `SRGBColorSpace`.
3. WHEN `dispose` is called on the texture set more than once, THE Texture_Factory SHALL dispose each texture exactly once.
4. IF the 2D canvas context is unavailable, THEN THE Texture_Factory SHALL throw an error.

### Requirement 7: Trees, Canopy and Treeline

**User Story:** As a viewer, I want a hero tree and framing trees whose canopy shelters the creek and a hazy treeline at the horizon, so that the scene offers refuge overhead and depth beyond.

#### Acceptance Criteria

1. WHEN `buildTreesFoliage` is called, THE Trees_Builder SHALL add one merged trunk mesh for 9 trees, one canopy instanced mesh with capacity 23,600 and one treeline instanced mesh with 90 instances to the scene.
2. THE Trees_Builder SHALL render canopy cards with an alpha test of 0.45, double-sided faces and transparency disabled.
3. THE Trees_Builder SHALL enable shadow casting on the trunk and canopy meshes and assign the canopy a custom depth material with an alpha test of 0.45 and the same wind displacement as the canopy material.
4. THE Trees_Builder SHALL render the treeline with an unlit, fog-enabled material with tone mapping disabled and instance colors mixed 55 percent toward the fog color 0xb9c9a8.
5. WHEN `dispose` is called on the trees handle more than once, THE Trees_Builder SHALL remove the three meshes and free their geometries and materials without throwing.

### Requirement 8: Grass and Wildflowers

**User Story:** As a viewer, I want dense swaying grass and clumped wildflowers, so that the meadow feels lush and alive.

#### Acceptance Criteria

1. WHEN `buildInstancedGrass` is called, THE Grass_Builder SHALL add a grass instanced mesh with capacity 25,000 built from a curved, tapered `PlaneGeometry(0.085, 1.05, 1, 3)` blade with a vertex color gradient from 0.35 at the base to 1.0 at the tip.
2. THE Grass_Builder SHALL disable shadow casting and enable shadow receiving on the grass mesh.
3. WHEN `buildInstancedGrass` is called, THE Grass_Builder SHALL add a wildflower instanced mesh with capacity 800 that uses the same Wind_Field and `uWindTime` uniform as the grass.
4. WHEN `dispose` is called on the grass handle more than once, THE Grass_Builder SHALL remove both meshes and free their geometries and materials without throwing.

### Requirement 9: Wind and Motion Clock

**User Story:** As a viewer sensitive to motion, I want all wind and fauna motion driven by a scalable clock, so that motion can be slowed or frozen without sudden jumps.

#### Acceptance Criteria

1. WHEN `advanceMotionClock` is called with a finite time, THE Motion_Clock SHALL advance Motion_Time by the frame delta clamped to [0, 0.05] seconds multiplied by the current Motion_Scale.
2. WHILE the Motion_Scale differs from its target, THE Motion_Clock SHALL move the Motion_Scale toward the target by at most 0.5 per second of clamped frame delta.
3. WHEN `setMotionTarget` is called with a finite value, THE Motion_Clock SHALL clamp the target to [0, 1], and WHERE the immediate flag is set THE Motion_Clock SHALL set the Motion_Scale to the target at once.
4. IF `advanceMotionClock` receives a non-finite time or `setMotionTarget` receives a non-finite value, THEN THE Motion_Clock SHALL leave the Motion_Time, Motion_Scale and target unchanged.
5. WHEN `windAt` is called with finite inputs, THE Wind_Field SHALL return a finite horizontal vector with a magnitude of at most 0.23.
6. WHEN `update(tSec)` is called on the Wind_Handle, THE Wind_Handle SHALL write the Motion_Time into the single shared `uWindTime` uniform used by every wind material.
7. WHEN `setMotionScale` is called on the Wind_Handle or the Fauna_Builder handle, THE receiving handle SHALL set the target of its Motion_Clock.

### Requirement 10: Ambient Fauna Motion

**User Story:** As a viewer, I want butterflies, falling leaves and pollen motes that drift slowly and stay in place, so that the scene has soft fascination without sudden motion.

#### Acceptance Criteria

1. THE Fauna_Motion SHALL generate 6 butterflies, 60 falling leaves and 400 pollen motes from seeded parameters.
2. THE Fauna_Motion SHALL keep every butterfly within 2.89 xz units of its center, within its vertical amplitude of its center height, and at least 0.2 units above `terrainH` for any finite Motion_Time.
3. THE Fauna_Motion SHALL keep every falling leaf inside the world bounds and at least 0.05 units above the greater of `terrainH` and `WATER_Y` for any finite Motion_Time.
4. THE Fauna_Motion SHALL keep every pollen mote at least 0.1 units above the greater of `terrainH` and `WATER_Y` and within offsets of 0.8, 0.4 and 0.8 units of its base on the x, y and z axes.
5. THE Fauna_Motion SHALL limit the displacement over any Motion_Time step h in (0, 0.05] to the maximum speed times h, with maximum speeds of 1.1 for butterflies, 1.0 for falling leaves within one cycle, and 0.2 for pollen motes.
6. WHEN a falling leaf cycle wraps, THE Fauna_Motion SHALL report a leaf scale envelope of zero at the wrap point.
7. WHEN `buildAmbientFauna` is called, THE Fauna_Builder SHALL add one pebble instanced mesh with 160 instances, one rock instanced mesh with 70 instances, one butterfly wing instanced mesh with 12 instances, one falling leaf instanced mesh with 60 instances and one point cloud with 400 points.
8. WHEN `update(tSec)` is called on the fauna handle, THE Fauna_Builder SHALL write the butterfly, leaf and mote poses computed by Fauna_Motion at the handle's Motion_Time.
9. WHEN `dispose` is called on the fauna handle more than once, THE Fauna_Builder SHALL remove all five objects and free their geometries and materials without throwing.

### Requirement 11: Quality Switching Without Rebuild

**User Story:** As a user on varied hardware, I want quality switches to be instant, so that the auto downgrade does not stall the frame.

#### Acceptance Criteria

1. WHEN `setQuality` is called on the trees handle, THE Trees_Builder SHALL set the canopy instance count to 23,600 for `high` and 8,260 for `low` and set the leaf scale uniform to 1.0 for `high` and 1.3 for `low`.
2. WHEN `setQuality` is called on the grass handle, THE Grass_Builder SHALL set the grass instance count to 25,000 for `high` and 8,000 for `low`, the wildflower instance count to 800 for `high` and 300 for `low`, and the blade width uniform to 1.0 for `high` and 1.35 for `low`.
3. WHEN `setQuality` is called on the fauna handle, THE Fauna_Builder SHALL enable rock shadow casting for `high` and disable it for `low`.
4. WHEN any builder `setQuality` is called, THE builder SHALL keep the same geometry, instance matrix buffer, instance color buffer and texture objects.

### Requirement 12: Orchestrator Integration

**User Story:** As a verification tool, I want the new layers driven by the existing frame loop and quality controls, so that headless runs stay deterministic and the contract stays stable.

#### Acceptance Criteria

1. WHEN the Orchestrator boots, THE Orchestrator SHALL create the textures, the Wind_Handle and the trees, grass and fauna handles before the warm-up frame and position the camera at the Corridor boot pose.
2. WHEN `stepFrame(timeMs)` is called, THE Orchestrator SHALL call `update(timeMs / 1000)` on the Wind_Handle and on the trees, grass and fauna handles before rendering.
3. WHEN the Resolved_Quality changes, THE Orchestrator SHALL call `setQuality` on the trees, grass and fauna handles in addition to the spec 01 water and sky updates.
4. THE Orchestrator SHALL keep the `AppContract` fields and the `getMetrics` result fields identical to spec 01.
5. WHEN the page is hidden without being persisted, THE Orchestrator SHALL dispose the fauna, grass and trees handles and then the texture set.
6. IF texture creation throws during boot, THEN THE Orchestrator SHALL log one warning and boot the spec 01 scene without the flora and fauna layers.

### Requirement 13: Performance Budget and Headless Verification

**User Story:** As a release engineer, I want draw call and triangle budgets enforced headlessly, so that the added layers stay within the frame budget.

#### Acceptance Criteria

1. WHEN the Verifier captures a frame in `high` quality, THE Verifier SHALL fail IF the draw call count exceeds 32 or the triangle count exceeds 800,000.
2. WHEN the Verifier captures a frame in `low` quality, THE Verifier SHALL fail IF the draw call count exceeds 20 or the triangle count exceeds 260,000.
3. THE Verifier SHALL capture an additional `refuge` viewpoint at position (6.8, 2.0, -26) looking at (14.9, 7.0, -22) and log the draw calls and triangles of every capture.
4. THE Verifier SHALL log a box-counting fractal dimension estimate for every capture without adding a failure.


### Requirement 14: Bank Shrubs

**User Story:** As a viewer, I want low shrubs on the creek banks beside the shoreline rocks, so that the scene has a mid-story layer between the groundcover and the canopy without crowding the camera path.

#### Acceptance Criteria

1. THE Placement SHALL generate 24 Shrubs with horizontal radii between 0.6 and 1.0 units, each with one Shrub_Cluster, as one shared Shrub set for both the High_Set and the Low_Set.
2. WHEN `placeShrubs` is called with a count n between 0 and 24, THE Placement SHALL return the first n Shrubs of the 24-Shrub result for the same seed, trees and rocks.
3. THE Placement SHALL place every Shrub center at a position where `isVegetationAllowed(x, z, 1.0)` is true, at a creek distance of at most 7.0 units and with z between -80 and 50.
4. THE Placement SHALL place every Shrub center at least the trunk flare radius plus the shrub radius plus 0.5 units from every tree trunk base and at least the sum of both radii from every other Shrub center in the xz plane.
5. THE Placement SHALL set the base y of every Shrub between `terrainH(x, z) - 0.35` and `terrainH(x, z) - 0.05` inclusive.
6. THE Placement SHALL keep the Envelope_Gap of every Shrub at 0.6 units or more.
7. IF the Envelope_Gap of a Shrub is less than 2.0 units, THEN THE Placement SHALL keep the Shrub_Envelope top at least 0.6 units below the corridor height at the nearest Corridor_Polyline point.
8. THE Placement SHALL assign every Shrub_Cluster a quota of 150 Shrub_Cards and place every Shrub_Card within the shrub radius of the Shrub center in the xz plane and at most 0.7 times the shrub radius above the Shrub_Cluster center.
9. THE Placement SHALL give every Shrub_Card a uniform scale between 0.35 and 0.55 and linear color channels between 0.85 times `srgbHexToLinear(0x34503a)` and 1.05 times `srgbHexToLinear(0x5a7550)`.
10. THE Trees_Builder SHALL draw every Shrub_Card in the canopy instanced mesh with the canopy material, leaf texture, wind displacement and custom depth material, adding no mesh to the scene beyond the three meshes of Requirement 7.1.
