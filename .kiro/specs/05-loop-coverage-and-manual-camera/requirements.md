# Requirements Document

## Introduction

Spec 05 extends the implemented and committed Little Nature (specs 01–04) so the whole 323.6-unit
closed camera loop feels alive and the viewer can optionally take manual control while the
experience stays passive-first. Today vegetation is confined to one grass disk and creek leg A; the
west meadow and turns are bare, the grass disk has a hard edge, and the distant treeline reads as
flat blobs near the path. This spec distributes vegetation and groves around the whole loop, fixes
the treeline, and adds a manual look/walk camera that eases back to the automatic glide after idle,
all within the existing ±120 world, the closed loop, and the triangle and draw-call budgets.

These requirements are derived from `design.md`. The 20 corridor control-point coordinates are
unchanged, so the spec 03 spline and corridor proofs remain valid; only the per-point `sheltered`
flag changes.

## Glossary

- **Camera_Loop**: the closed camera corridor polyline through the 20 corridor control points.
- **Corridor_Distance**: the minimum xz distance from a point to the Camera_Loop polyline.
- **Vegetation_Band**: the region where grass and wildflowers are placed, defined by a smooth
  density that falls from full within `BAND_INNER` (10 units of Corridor_Distance) to zero at
  `BAND_OUTER` (22 units), intersected with the land rule `isVegetationAllowed`.
- **Band_Density**: the function `bandDensity(x, z) = 1 - smoothstep(BAND_INNER, BAND_OUTER,
  Corridor_Distance(x, z))`, valued in `[0, 1]`.
- **Land_Rule**: `isVegetationAllowed(x, z, clearance)` from `src/math/terrainHeight.ts`.
- **High_Set** / **Low_Set**: the full and reduced instance sets per quality; the Low_Set is an
  exact prefix of the High_Set.
- **Sheltered_Point**: a corridor control point flagged `sheltered` (indices 3,4,5,6,11,12,13,15,16,17).
- **Refuge_Run**: a maximal run of consecutive Sheltered_Points; its arc interval slows the glide.
- **Prospect_Segment**: any arc not inside a Refuge_Run.
- **Shelter_Radius**: the 6-unit xz radius within which a Sheltered_Point must have a tree cluster
  overhead.
- **Treeline**: the distant silhouette ring on the Chebyshev square of radius 104–116.
- **Manual_Camera**: the viewer-controlled look/walk camera.
- **Camera_Mode**: one of `auto`, `manual`, `returning`.
- **Walkable_Band**: the region where the Manual_Camera may move, bounded by
  `Corridor_Distance <= MANUAL_BAND_LIMIT` (16 units).
- **Trunk_Obstacle**: a per-tree xz disc of radius `flareRadius + MANUAL_TRUNK_CLEARANCE` (0.8) that
  pushes the Manual_Camera out.
- **Idle_Timeout**: `MANUAL_IDLE_S` (20 s) of no manual input before the Manual_Camera rejoins the
  auto glide.
- **Experience_API**: the controller interface exposed by `src/camera/ambientRig.ts`.
- **Transmission_Pass**: the three r187 render pass that re-renders opaque objects so the creek
  water can refract them.
- **Triangle_Budget** / **Draw_Call_Budget**: the per-frame limits enforced by
  `scripts/verify-webgl.mjs` (High 800,000 / 32, Low 260,000 / 20 until re-derived).

## Requirements

### Requirement 1: Bounded world and closed loop

**User Story:** As a visitor, I want the sanctuary to stay a coherent bounded place with a single
continuous path, so that the glide never leaves the world or breaks the loop.

#### Acceptance Criteria

1. THE System SHALL keep all geometry and camera motion within the world bounds (|x| <= 120 and
   |z| <= 120).
2. THE System SHALL keep the Camera_Loop a single closed loop through the 20 existing corridor
   control points.
3. THE System SHALL leave the 20 corridor control-point coordinates unchanged from spec 03.

### Requirement 2: Triangle and draw-call budgets

**User Story:** As a performance-conscious user, I want the scene to render within a measured budget,
so that it stays smooth on modest hardware.

#### Acceptance Criteria

1. WHILE quality is High, THE System SHALL keep per-frame triangles at or below the High
   Triangle_Budget and draw calls at or below the High Draw_Call_Budget at every verifier viewpoint
   and corridor coverage point.
2. WHILE quality is Low, THE System SHALL keep per-frame triangles at or below the Low
   Triangle_Budget and draw calls at or below the Low Draw_Call_Budget at every verifier viewpoint
   and corridor coverage point.
3. THE Budget_Measurement_Mode SHALL measure frame time at High and Low under an escalating
   synthetic triangle load and report the triangle count that sustains 60 frames per second with at
   least 40 percent headroom on the stated development machine.
4. THE Budget_Measurement_Mode SHALL report a proposed shipped budget equal to the measured
   sustainable load divided by a stated conservative factor for weaker devices.
5. WHILE no budget measurement has been applied, THE System SHALL use the High budgets 800,000
   triangles and 32 draw calls and the Low budgets 260,000 triangles and 20 draw calls.
6. WHILE quality is High, THE System SHALL keep the Transmission_Pass enabled for the creek water.

### Requirement 3: Vegetation band along the whole loop

**User Story:** As a visitor, I want grass and wildflowers along the entire path, so that no part of
the loop is bare and the meadow has no hard edge.

#### Acceptance Criteria

1. THE Band_Density SHALL return a value in the range 0 to 1 for every finite (x, z).
2. WHERE Corridor_Distance is at most `BAND_INNER`, THE Band_Density SHALL equal 1; WHERE
   Corridor_Distance is at least `BAND_OUTER`, THE Band_Density SHALL equal 0.
3. THE Band_Density SHALL be non-increasing in Corridor_Distance and SHALL change by at most
   `1.5 / (BAND_OUTER - BAND_INNER)` per unit of Corridor_Distance, so the band has no hard edge.
4. WHEN placing grass or wildflowers, THE System SHALL accept a candidate only when the Land_Rule
   holds for its clearance and SHALL accept it with probability equal to the Band_Density (grass) or
   the Band_Density times the meadow-patch factor (wildflowers).
5. THE System SHALL place every grass blade and wildflower within `BAND_OUTER` units of the
   Camera_Loop.
6. THE System SHALL keep the near-path grass areal density (within `BAND_INNER`) at least 2.6 blades
   per square unit.
7. THE System SHALL ground every grass blade and wildflower within its maximum sink below
   `terrainH(x, z)`, with grass and wildflowers using yaw-only rotation and `sx = sz`.
8. THE System SHALL return the Low_Set of grass (8,000) and wildflowers (300) as an exact prefix of
   the corresponding High_Set (25,000 and 800).

### Requirement 4: Groves and fauna around the loop

**User Story:** As a visitor, I want trees, shrubs, rocks and small fauna along leg B and the turns,
so that Refuge and Prospect alternate around the whole loop.

#### Acceptance Criteria

1. THE System SHALL place 18 trees whose clusters give every Sheltered_Point at least one tree
   cluster center within Shelter_Radius whose height is above the point.
2. THE System SHALL keep every trunk and root sample at Corridor_Distance at least `3.5` plus its
   radius, and every branch sample and cluster center satisfying the canopy clearance rule.
3. THE System SHALL ground every tree within its maximum sink below `terrainH(x, z)` and satisfy the
   Land_Rule for the tree clearance.
4. THE System SHALL flag corridor control points 3, 4, 5, 6, 11, 12, 13, 15, 16 and 17 as
   Sheltered_Points and all others as not sheltered.
5. THE System SHALL keep every Sheltered_Point covered by tree canopy within Shelter_Radius for
   every placement seed.
6. WHEN an unjittered tree anchor is built, THE System SHALL produce a tree that passes every land,
   grounding and corridor clearance rule.
7. THE System SHALL distribute butterflies and pollen motes across the Vegetation_Band and keep the
   falling-leaf, butterfly and mote speed and height bounds from spec 02.

### Requirement 5: Loop-wide cruise speed

**User Story:** As a visitor, I want the glide to slow under every refuge and open up on every
prospect, so that the pacing matches the scenery around the whole loop.

#### Acceptance Criteria

1. THE Cruise_Speed SHALL return a value in the range `CRUISE_REFUGE` (0.50) to `CRUISE_PROSPECT`
   (0.65) for every arc length.
2. WHILE the arc is more than half the blend width inside a Refuge_Run, THE Cruise_Speed SHALL equal
   `CRUISE_REFUGE`; WHILE the arc is more than half the blend width outside every Refuge_Run, THE
   Cruise_Speed SHALL equal `CRUISE_PROSPECT`.
3. THE System SHALL derive the Refuge_Runs as the disjoint, non-empty arc intervals of the maximal
   sheltered runs of the corridor.

### Requirement 6: Distant treeline without flat blobs

**User Story:** As a visitor, I want the distant treeline to read as hazy depth, so that it never
looks like flat cut-outs where the path turns near it.

#### Acceptance Criteria

1. THE System SHALL place every treeline silhouette at Corridor_Distance at least `TREELINE_MIN_GAP`
   (20) plus its footprint radius, pushing a near candidate to the outer ring and rejecting it if it
   still violates the gap.
2. THE System SHALL pre-mix every treeline silhouette color toward the fog color by a fraction in
   the range 0.35 to 0.6 that is non-increasing in the silhouette's corridor gap (lowered from
   0.55 to 0.85 after visual review: the paler mix made silhouettes read as ghostly blobs).
3. THE System SHALL keep every treeline silhouette on the Chebyshev ring with radius in the range
   104 to 116.
4. THE System SHALL shape every treeline silhouette wider than it is tall, with footprint radius
   in 6 to 9 and height in 6 to 10, so neighbouring silhouettes (about 10 units apart along the
   ring) overlap into one continuous forest band, and SHALL sink each base by at most 4.3 below
   `terrainH` (maximum slope 0.441 times footprint 9, plus 0.30).

### Requirement 7: Manual camera motion bounds

**User Story:** As a visitor, I want to look around and walk within the vegetated band comfortably,
so that manual control stays gentle and never tips, spins or leaves the band.

#### Acceptance Criteria

1. WHEN the Manual_Camera advances, THE System SHALL keep the ground speed at or below
   `MANUAL_WALK_SPEED` (1.2 units per second).
2. WHEN the Manual_Camera advances, THE System SHALL change each walk-speed component by at most
   `MANUAL_WALK_ACCEL` (2.4 units per second squared) times the frame delta.
3. WHEN the Manual_Camera applies a look change, THE System SHALL limit each axis change to at most
   `MANUAL_LOOK_RATE_MAX` times the frame delta and SHALL never produce roll.
4. WHEN the Manual_Camera advances, THE System SHALL keep the pitch within `MANUAL_PITCH_MIN` and
   `MANUAL_PITCH_MAX`.
5. WHEN the Manual_Camera advances, THE System SHALL keep the eye height at least
   `terrainH(x, z) + MANUAL_EYE_MIN` and at least `WATER_Y + 2.0`, and at most
   `max(terrainH(x, z) + MANUAL_EYE_MAX, WATER_Y + 2.0)` (over the creek bed the water headroom
   wins, because both bounds cannot hold where `terrainH < -0.55`).
6. WHEN the Manual_Camera would leave the Walkable_Band, THE System SHALL push the viewer back so
   that Corridor_Distance stays at or below `MANUAL_BAND_LIMIT` plus `MANUAL_BAND_TOL`.
7. WHEN the Manual_Camera overlaps a Trunk_Obstacle, THE System SHALL push the viewer out so that
   the distance to every Trunk_Obstacle center is at least its radius.

### Requirement 8: Passive-first mode machine

**User Story:** As a visitor, I want the camera to glide on its own unless I take over, and to ease
back to the glide when I stop, so that the experience stays biophilic rather than a game.

#### Acceptance Criteria

1. WHILE there is no manual input, THE System SHALL keep gliding automatically.
2. WHEN manual input arrives while in `auto`, THE System SHALL switch to `manual` and emit a
   `mode-changed` event.
3. IF a micro-break is active WHEN manual input first arrives, THEN THE System SHALL cancel the
   micro-break.
4. WHILE the glide is paused, THE System SHALL still allow manual look and walk, and on returning to
   `auto` SHALL restore the paused state.
5. WHEN `Idle_Timeout` seconds pass without manual input in `manual`, THE System SHALL switch to
   `returning`.
6. WHILE in `returning`, THE System SHALL ease the camera to the nearest spline point within the
   spec 03 view-rate cap, never produce roll, and start exactly from the manual pose.
7. WHEN the rejoin completes, THE System SHALL switch to `auto` with no position jump and resume the
   automatic glide from the rejoined arc.
8. WHILE prefers-reduced-motion is set, THE System SHALL not glide automatically, SHALL hold the
   Window_View in `auto`, SHALL still allow manual look and walk, and SHALL return to the Window_View
   arc on idle.
9. WHEN the Camera_Mode changes from `auto` to `manual`, THE System SHALL ease the eye height from
   the glide height into the manual eye band at no more than 1.0 unit per second instead of
   dropping it in one frame; the eye-height bound of criterion 7.5 applies once this entry settle
   completes.
10. IF the planned rejoin to the Window_View under prefers-reduced-motion would take longer than
   10 seconds, THEN THE System SHALL use the spec 03 Fade_Cut (exposure down, cut, exposure up)
   instead of a long ease.

### Requirement 9: Experience API, input ownership and integration

**User Story:** As a developer of specs 06 and 07, I want a stable controller interface and clear
input ownership, so that the HUD and moods can build on this spec without conflicts.

#### Acceptance Criteria

1. THE Experience_API SHALL report the current Camera_Mode in its state and SHALL emit a
   `mode-changed` event on every mode transition.
2. THE System SHALL keep the `AppContract` shape and the soundscape camera-pose interface unchanged.
3. THE Manual_Camera SHALL own the movement and look input: W, A, S, D, the arrow keys, mouse drag,
   touch drag, and a stated touch gesture for walking forward and back.
4. THE Manual_Camera SHALL not bind the keys reserved for the spec 06 HUD (Space, M, 1, 2, 3, B, Q)
   and SHALL not act on movement or look keys WHILE focus is in a form control.
5. WHILE parallax is enabled, THE System SHALL apply pointer parallax only in `auto` mode.

### Requirement 10: Determinism, migration and verification

**User Story:** As a maintainer, I want the changes migrated in place with updated tests and headless
checks, so that the codebase stays clean and every changed behavior is verified.

#### Acceptance Criteria

1. THE System SHALL update the spec 02 and spec 03 modules and their tests in place, leaving no dead
   code or dead tests, and SHALL update every changed property with its property test.
2. THE System SHALL rename the `TODO(spec 05)` comment in `src/main.ts` to `TODO(spec 06)`.
3. THE Manual_Camera and the rejoin SHALL be deterministic: identical inputs produce identical
   outputs, and a zero frame delta produces no change.
4. WHEN the loop is stopped, THE System SHALL not write the camera, so manual verifier poses survive
   `stopLoop()`.
5. THE Verifier SHALL assert that screenshots at the sampled corridor points show vegetation above
   the stated green-detail threshold with no hard grass edge, and SHALL assert the budgets at every
   such point.
6. THE Verifier SHALL run a scripted manual-walk check that confirms forward motion, drag look with
   zero roll, trunk collision push-out, the band boundary, and the idle return to `auto` within the
   view-rate cap with no position jump.
