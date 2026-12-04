/**
 * Seeded, deterministic flora placement for Little Nature.
 * Every generator is a pure function of its seed (one mulberry32 stream, consumed in a fixed order).
 * Low quality sets are exact prefixes of the High sets.
 * Pure math: no three.js or DOM imports.
 */
import { mulberry32 } from './prng';
import { cxOf, terrainH, isVegetationAllowed, distanceToCreek, WATER_Y } from './terrainHeight';
import { CORRIDOR_POINTS, corridorDistance, corridorNearest } from './cameraCorridor';
import {
  ARCHETYPES,
  CLUMP,
  SPECIES,
  bladeShape,
  bladeYaw,
  clumpTransform,
  densityPatch,
  flowerSpeciesFor,
  meadowGrassColor,
  strawBlend,
  type BladeShape,
  type FlowerSpecies,
} from './meadowField';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Linear RGB, each channel in [0, 1]. */
export type RGB = readonly [number, number, number];

/** Generic instance record. Euler order is 'YXZ' (yaw, then pitch, then roll). */
export interface Instance {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly yaw: number;
  readonly pitch: number;
  readonly roll: number;
  readonly sx: number;
  readonly sy: number;
  readonly sz: number;
  readonly color: RGB;
}

/** Grass blade: a spec 02 Instance plus its spec 08 Blade_Shape (widthK, lean, bend, tipDry). */
export interface GrassBlade extends Instance {
  readonly shape: BladeShape;
}

/**
 * Wildflower: a spec 02 Instance plus its spec 08 Flower_Species, Atlas_Cell (the species cell)
 * and head tilt in radians (inside the species tilt range).
 */
export interface Wildflower extends Instance {
  readonly species: FlowerSpecies;
  readonly cell: number;
  readonly tilt: number;
}

export interface Segment {
  readonly a: readonly [number, number, number];
  readonly b: readonly [number, number, number];
  readonly r0: number;
  readonly r1: number;
}

export interface Cluster {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly r: number;
}

export interface TreeSpec {
  readonly id: string; // 'hero' | 'f1'..'f8'
  readonly x: number;
  readonly y: number;
  readonly z: number; // trunk base (sunk, see SINK table)
  readonly height: number;
  readonly baseRadius: number;
  readonly flareRadius: number;
  readonly trunk: readonly Segment[]; // tapered, leaning polyline from base to crown
  readonly roots: readonly Segment[]; // flared root wedges
  readonly branches: readonly Segment[]; // one per cluster, upward from the trunk
  readonly clusters: readonly Cluster[];
}

/** Low, roughly hemispherical bank shrub. Its cards live in the canopy InstancedMesh. */
export interface ShrubSpec {
  readonly id: string; // 's0'..'s23'
  readonly x: number;
  readonly y: number;
  readonly z: number; // ground base (sunk, see SINK table)
  readonly r: number; // horizontal radius in [0.6, 1.0]
  readonly cluster: Cluster; // center (x, y + 0.2 r, z), radius r; cards use a vertical squash of 0.7
  readonly top: number; // envelope top: y + 0.9 r + SHRUB.cardExtent
}

export interface PlacementCounts {
  readonly high: number;
  readonly low: number;
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const SHRUB = Object.freeze({
  rMin: 0.6,
  rMax: 1.0,
  zMin: -80,
  zMax: 50,
  maxCreekDistance: 7.0,
  rockAnchorChance: 0.7, // share of candidates drawn beside a shoreline rock
  rockOffsetMin: 1.0,
  rockOffsetMax: 2.2,
  centerLift: 0.2, // cluster center y = base + 0.2 r
  squash: 0.7, // shell height 0.7 r
  cardsPerShrub: 150,
  cardScaleMin: 0.35,
  cardScaleMax: 0.55,
  cardExtent: 0.9, // 1.118 * 0.55 * 1.3 (Low leaf scale) + 0.10 wind sway, rounded up
  trunkMargin: 0.5, // center distance to a trunk base >= flareRadius + r + 0.5
  attemptCap: 80,
  lowHex: 0x34503a,
  topHex: 0x5a7550, // darker, slightly cooler than the tree canopy
} as const);

const TREE_CARDS = 20000;
const SHRUB_COUNT = 24;
const SHRUB_CARDS = SHRUB_COUNT * SHRUB.cardsPerShrub; // 3,600
const CANOPY_HIGH = TREE_CARDS + SHRUB_CARDS; // 23,600

export const COUNTS = Object.freeze({
  trees: 18,
  shrubs: SHRUB_COUNT, // same shrubs in High and Low; Low draws fewer cards per shrub
  treeCards: TREE_CARDS,
  shrubCards: SHRUB_CARDS,
  canopy: Object.freeze({ high: CANOPY_HIGH, low: Math.round(0.35 * CANOPY_HIGH) }) as PlacementCounts, // 23,600 / 8,260
  treeline: 90,
  grass: Object.freeze({ high: 25000, low: 8000 }) as PlacementCounts,
  wildflowers: Object.freeze({ high: 800, low: 300 }) as PlacementCounts,
  pebbles: 160,
  rocks: 90,
} as const);

export const SEEDS = Object.freeze({
  trees: 0x7a3e51,
  shrubs: 0x5b2c17,
  canopy: 0xc4a09f,
  treeline: 0x71e3b2,
  grass: 0x9a55e1,
  wildflowers: 0xf10a3d,
  pebbles: 0x3eb61c,
  rocks: 0x0c7d4a,
} as const);

/** `minClearance` argument of `isVegetationAllowed` per kind. Treeline adds its footprint radius. */
export const CLEARANCE = Object.freeze({
  tree: 2.0,
  treeline: 1.0,
  grass: 2.4,
  wildflower: 2.8,
  rock: 0.4,
  shrub: 1.0, // shrub center creek distance >= 3.2
} as const);

/** Rule for low objects near the corridor, see `placeShrubs`. */
export const SHRUB_CORRIDOR = Object.freeze({
  minGap: 0.6, // corridorDistance(center) - (r + cardExtent) >= 0.6, always
  tallGap: 2.0, // when the gap is below 2.0 ...
  eyeGap: 0.6, // ... the envelope top must be at least 0.6 below the corridor eye height
} as const);

export const CORRIDOR_CLEARANCE = Object.freeze({
  trunk: 3.5, // horizontal, from trunk axis surface: distance >= 3.5 + radius
  canopyHorizontal: 1.5, // cards/clusters/branches closer than this ...
  canopyVertical: 1.5, // ... must be at least this far above the corridor y
  treeline: 6.0, // horizontal, plus footprint radius
} as const);

/** Grounded y in [terrainH - MAX_SINK, terrainH]. */
export const MAX_SINK = Object.freeze({
  grass: 0.04,
  wildflower: 0.03,
  rock: 0.15,
  pebble: 0.06,
  shrub: 0.35, // footprint rule; minimum sink 0.05
  tree: 0.6, // flare rule; minimum sink 0.10
  treeline: 4.3, // footprint rule; minimum sink 0.30. Bound: max slope 0.441 x max footprint 9 + 0.30 = 4.27
} as const);

/** Minimum sinks applied by the footprint rules (tree, treeline, shrub). */
const MIN_SINK = Object.freeze({ tree: 0.1, treeline: 0.3, shrub: 0.05 } as const);

export const PEBBLE_MAX_D = 1.8; // distanceToCreek of every pebble (inside WATER_HALF_WIDTH 2.2)
export const PEBBLE_TOP_MAX = WATER_Y - 0.045; // top below the lowest ripple trough
export const TREELINE_FOG_TINT = 0.35; // minimum mix fraction toward the fog color (far silhouettes)
export const TREELINE_FOG_TINT_NEAR = 0.25; // extra fog mix added for the nearest silhouettes (max 0.85)
/**
 * Minimum treeline corridor gap, measured from the footprint EDGE: corridorDistance(x, z) - sx >= 20.
 * It supersedes CORRIDOR_CLEARANCE.treeline (6 + sx), which it strictly implies.
 */
export const TREELINE_MIN_GAP = 20;
/**
 * Silhouette footprint radius and height ranges. Wider than tall and overlapping along the ring
 * (perimeter spacing ~10 units for 90 instances), so the distant forest reads as one continuous,
 * uneven band instead of separate egg-shaped blobs.
 */
export const TREELINE_FOOTPRINT: readonly [number, number] = Object.freeze([6.0, 9.0]) as readonly [number, number];
export const TREELINE_HEIGHT: readonly [number, number] = Object.freeze([6.0, 10.0]) as readonly [number, number];
export const TREELINE_OUTER_RHO = 116; // ring a near candidate is pushed to (outer edge of [104, 116])
export const TREELINE_HAZE_NEAR = 20; // gap at or below which the fog mix is maximal
export const TREELINE_HAZE_FAR = 70; // gap at or beyond which the fog mix is TREELINE_FOG_TINT

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

const TAU = Math.PI * 2;
const DEG = Math.PI / 180;

const clamp01 = (v: number): number => Math.min(1, Math.max(0, v));
const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;

/** Convert an sRGB hex color (0xRRGGBB) to linear RGB with the sRGB transfer function. */
export function srgbHexToLinear(hex: number): RGB {
  const h = Math.floor(hex) & 0xffffff;
  const ch = (v: number): number => {
    const c = v / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return [ch((h >> 16) & 0xff), ch((h >> 8) & 0xff), ch(h & 0xff)];
}

/** Minimum terrain height over the center and 8 samples on the circle of radius `radius`. */
export function footprintMinHeight(x: number, z: number, radius: number): number {
  let m = terrainH(x, z);
  for (let k = 0; k < 8; k++) {
    const a = (k / 8) * TAU;
    m = Math.min(m, terrainH(x + radius * Math.cos(a), z + radius * Math.sin(a)));
  }
  return m;
}

/**
 * Shared rejection-sampling skeleton. `draw` must consume a fixed number of rng() calls per
 * attempt, so the output for a smaller count is a prefix of the output for a larger one.
 * Throws `placement: <kind> attempt cap` after `cap * count` attempts.
 */
export function placeWithRejection<T>(
  count: number,
  cap: number,
  rng: () => number,
  draw: (rng: () => number) => T | null,
  kind = 'instance',
): T[] {
  const out: T[] = [];
  const maxAttempts = Math.max(1, cap) * count;
  let attempts = 0;
  while (out.length < count) {
    // Invariant: every element of out satisfies the acceptance predicate of draw.
    if (++attempts > maxAttempts) throw new Error(`placement: ${kind} attempt cap`);
    const c = draw(rng);
    if (c !== null) out.push(c);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Trees
// ---------------------------------------------------------------------------

export interface TreeAnchor {
  readonly id: string;
  readonly z: number;
  readonly side: 1 | -1; // +1 east of the creek, -1 west
  readonly offset: number; // creek offset of the trunk base
  readonly height: number;
  readonly crownR: number;
}

/** Hand-authored Prospect-Refuge composition (design table). */
export const TREE_ANCHORS: readonly TreeAnchor[] = Object.freeze([
  { id: 'hero', z: -22, side: 1, offset: 7.5, height: 15.0, crownR: 6.5 },
  { id: 'f1', z: 6, side: -1, offset: 6.5, height: 12.0, crownR: 4.5 },
  { id: 'f2', z: -4, side: 1, offset: 7.0, height: 12.5, crownR: 4.8 },
  { id: 'f3', z: -12, side: -1, offset: 6.0, height: 11.5, crownR: 4.4 },
  { id: 'f4', z: -34, side: -1, offset: 6.5, height: 13.0, crownR: 5.0 },
  { id: 'f5', z: -40, side: 1, offset: 8.0, height: 12.0, crownR: 4.6 },
  { id: 'f6', z: -50, side: -1, offset: 7.0, height: 11.0, crownR: 4.2 },
  { id: 'f7', z: 22, side: 1, offset: 9.0, height: 11.0, crownR: 4.0 },
  { id: 'f8', z: -64, side: 1, offset: 8.5, height: 12.0, crownR: 4.4 },
  // Leg B refuge over corridor points 11-13, plus a creek-side framing tree.
  { id: 'b1', z: -78, side: -1, offset: 32.0, height: 13.0, crownR: 5.0 },
  { id: 'b2', z: -61, side: -1, offset: 36.0, height: 13.5, crownR: 5.2 },
  { id: 'b3', z: -40, side: -1, offset: 38.0, height: 13.0, crownR: 5.0 },
  { id: 'b4', z: -51, side: -1, offset: 25.0, height: 11.5, crownR: 4.4 },
  // Leg B refuge over corridor points 15-17, plus a creek-side framing tree.
  { id: 'c1', z: 4, side: -1, offset: 38.0, height: 13.0, crownR: 5.0 },
  { id: 'c2', z: 26, side: -1, offset: 36.0, height: 13.5, crownR: 5.2 },
  { id: 'c3', z: 46, side: -1, offset: 32.0, height: 12.5, crownR: 4.8 },
  { id: 'c4', z: 15, side: -1, offset: 25.0, height: 11.5, crownR: 4.4 },
  // Open-meadow prospect accent near corridor point 14.
  { id: 'm1', z: -20, side: -1, offset: 18.0, height: 12.0, crownR: 4.8 },
] as const satisfies readonly TreeAnchor[]);

/** Bounded per-tree jitter (multiplied by rnd() - 0.5, so the neutral rnd 0.5 gives the exact anchor). */
const TREE_JITTER = Object.freeze({ z: 1.0, offset: 0.6, height: 0.1 } as const);
const TRUNK_TOP_FRACTION = 0.78; // trunk polyline ends at 0.78 H, inside the crown
const CROWN_FRACTION = 0.72; // crown center height above y0
const OVERHANG = 0.3; // crown shift toward the creek, in crown radii

/**
 * Build one tree from its anchor. `rnd` supplies every random choice in a fixed order;
 * passing `() => 0.5` yields the exact, unjittered anchor tree.
 */
export function buildTree(anchor: TreeAnchor, rnd: () => number): TreeSpec {
  const hero = anchor.id === 'hero';
  // Position and size jitter (fixed draw order).
  const dz = (rnd() - 0.5) * TREE_JITTER.z;
  const doff = (rnd() - 0.5) * TREE_JITTER.offset;
  const hScale = 1 + (rnd() - 0.5) * TREE_JITTER.height;
  const z0 = anchor.z + dz;
  const x0 = cxOf(z0) + anchor.side * (anchor.offset + doff);
  const height = anchor.height * hScale;
  const R = anchor.crownR * hScale;

  const baseRadius = 0.034 * height; // 0.37 .. 0.51
  const flareRadius = 1.9 * baseRadius; // <= 0.97
  const y0 = footprintMinHeight(x0, z0, flareRadius) - MIN_SINK.tree;

  // Lean toward the creek (refuge overhang), 2 to 4 degrees.
  const ldx = -anchor.side;
  const lean = Math.tan((2 + 2 * rnd()) * DEG);
  const sAmp = (rnd() - 0.5) * 0.5; // slight S-curve across the lean plane (along z)

  // Trunk polyline.
  const nSeg = hero ? 8 : 6;
  const trunkH = TRUNK_TOP_FRACTION * height;
  const trunkAt = (t: number): [number, number, number] => {
    const h = t * trunkH;
    return [x0 + ldx * lean * h, y0 + h, z0 + sAmp * Math.sin(TAU * t)];
  };
  const trunkR = (t: number): number => baseRadius * (1 - 0.65 * t);
  const trunk: Segment[] = [];
  for (let i = 0; i < nSeg; i++) {
    const t0 = i / nSeg;
    const t1 = (i + 1) / nSeg;
    trunk.push({ a: trunkAt(t0), b: trunkAt(t1), r0: trunkR(t0), r1: trunkR(t1) });
  }

  // Crown: center shifted toward the creek by the lean plus an overhang.
  const crownY = y0 + CROWN_FRACTION * height;
  const crownX = x0 + ldx * (lean * CROWN_FRACTION * height + OVERHANG * R);
  const crownZ = z0 + sAmp * Math.sin(TAU * CROWN_FRACTION / TRUNK_TOP_FRACTION);

  // Clusters: a ring evenly spaced in azimuth (the first one faces the creek) plus one top cluster.
  const nRing = hero ? 8 : 5;
  const az0 = Math.atan2(0, ldx);
  const clusters: Cluster[] = [];
  for (let k = 0; k < nRing; k++) {
    // The creek-facing cluster (k = 0) keeps a low elevation and small azimuth jitter so the
    // crown reliably overhangs the creek (sheltered corridor points, Property 9).
    const azJ = k === 0 ? 0.15 : 0.5;
    const az = az0 + (k / nRing) * TAU + (rnd() - 0.5) * azJ * (TAU / nRing);
    const elev = (k === 0 ? lerp(-20, 0, rnd()) : lerp(-20, 45, rnd())) * DEG;
    const r = lerp(0.32, 0.45, rnd()) * R;
    const d = 0.55 * R;
    clusters.push({
      x: crownX + d * Math.cos(elev) * Math.cos(az),
      y: crownY + d * Math.sin(elev),
      z: crownZ + d * Math.cos(elev) * Math.sin(az),
      r,
    });
  }
  {
    const az = rnd() * TAU;
    const elev = 70 * DEG;
    const r = lerp(0.32, 0.45, rnd()) * R;
    const d = 0.55 * R;
    clusters.push({
      x: crownX + d * Math.cos(elev) * Math.cos(az),
      y: crownY + d * Math.sin(elev),
      z: crownZ + d * Math.cos(elev) * Math.sin(az),
      r,
    });
  }

  // Branches: one per cluster, from the trunk at height fraction [0.45, 0.85] to the cluster center.
  const branches: Segment[] = clusters.map((c) => {
    const f = lerp(0.45, 0.85, rnd());
    return { a: trunkAt(f), b: [c.x, c.y, c.z], r0: 0.32 * trunkR(f), r1: 0.04 };
  });

  // Roots: flared wedges from y0 + 0.5 down to y0 - 0.25, splayed to the flare radius.
  const nRoots = hero ? 4 : 3;
  const rootAz0 = rnd() * TAU;
  const roots: Segment[] = [];
  for (let k = 0; k < nRoots; k++) {
    const a = rootAz0 + (k / nRoots) * TAU;
    roots.push({
      a: [x0, y0 + 0.5, z0],
      b: [x0 + flareRadius * Math.cos(a), y0 - 0.25, z0 + flareRadius * Math.sin(a)],
      r0: 0.6 * baseRadius,
      r1: 0.08,
    });
  }

  return { id: anchor.id, x: x0, y: y0, z: z0, height, baseRadius, flareRadius, trunk, roots, branches, clusters };
}

const SEG_SAMPLES = 8; // intervals per segment (9 sample points)
const EPS = 1e-9;

const finite3 = (p: readonly [number, number, number]): boolean =>
  Number.isFinite(p[0]) && Number.isFinite(p[1]) && Number.isFinite(p[2]);

/** Canopy rule: a point of radius r within 1.5 + r (xz) of the corridor must clear it by 1.5 + r. */
function canopyPointClear(x: number, y: number, z: number, r: number): boolean {
  const n = corridorNearest(x, z);
  if (n.distance >= CORRIDOR_CLEARANCE.canopyHorizontal + r) return true;
  return y - r >= n.y + CORRIDOR_CLEARANCE.canopyVertical;
}

/** True iff the tree satisfies every land, grounding and corridor clearance rule. */
export function treeClearanceOk(t: TreeSpec): boolean {
  const scalars = [t.x, t.y, t.z, t.height, t.baseRadius, t.flareRadius];
  if (!scalars.every(Number.isFinite)) return false;
  if (!isVegetationAllowed(t.x, t.z, CLEARANCE.tree)) return false;
  const g = terrainH(t.x, t.z);
  if (t.y > g - MIN_SINK.tree + EPS || t.y < g - MAX_SINK.tree - EPS) return false;

  // Trunk and root samples: horizontal corridor distance >= 3.5 + radius.
  for (const s of [...t.trunk, ...t.roots]) {
    if (!finite3(s.a) || !finite3(s.b) || !Number.isFinite(s.r0) || !Number.isFinite(s.r1)) return false;
    for (let i = 0; i <= SEG_SAMPLES; i++) {
      const u = i / SEG_SAMPLES;
      const x = lerp(s.a[0], s.b[0], u);
      const z = lerp(s.a[2], s.b[2], u);
      if (corridorDistance(x, z) < CORRIDOR_CLEARANCE.trunk + lerp(s.r0, s.r1, u)) return false;
    }
  }
  // Branch samples and cluster centers: canopy rule.
  for (const s of t.branches) {
    if (!finite3(s.a) || !finite3(s.b) || !Number.isFinite(s.r0) || !Number.isFinite(s.r1)) return false;
    for (let i = 0; i <= SEG_SAMPLES; i++) {
      const u = i / SEG_SAMPLES;
      if (!canopyPointClear(lerp(s.a[0], s.b[0], u), lerp(s.a[1], s.b[1], u), lerp(s.a[2], s.b[2], u), lerp(s.r0, s.r1, u))) {
        return false;
      }
    }
  }
  for (const c of t.clusters) {
    if (![c.x, c.y, c.z, c.r].every(Number.isFinite)) return false;
    if (!canopyPointClear(c.x, c.y, c.z, c.r)) return false;
  }
  return true;
}

const NEUTRAL = (): number => 0.5;

/**
 * The 18 trees in anchor order (hero, f1..f8, b1..b4, c1..c4, m1). Each tree draws one sub-seed from the main stream;
 * a jittered tree that fails any clearance falls back to its exact anchor.
 */
export function placeTrees(seed: number = SEEDS.trees): readonly TreeSpec[] {
  const rng = mulberry32(seed);
  const trees = TREE_ANCHORS.map((anchor) => {
    const sub = Math.floor(rng() * 4294967296) >>> 0;
    const jittered = buildTree(anchor, mulberry32(sub));
    return treeClearanceOk(jittered) ? jittered : buildTree(anchor, NEUTRAL);
  });
  // Shelter is a property of the whole set: if jitter moved the crowns away from a sheltered
  // corridor point, fall back trees to their anchors in anchor order until every sheltered
  // point is covered again. The anchor set is verified to satisfy it, so this terminates.
  for (let i = 0; i < trees.length && !shelterOk(trees); i++) {
    trees[i] = buildTree(TREE_ANCHORS[i]!, NEUTRAL);
  }
  return trees;
}

/** Horizontal radius within which a sheltered corridor point needs a tree cluster above it. */
export const SHELTER_RADIUS = 6;

/** True iff every sheltered corridor point has a tree cluster center within 6 xz units above it. */
export function shelterOk(trees: readonly TreeSpec[]): boolean {
  return CORRIDOR_POINTS.every(
    (p) =>
      !p.sheltered ||
      trees.some((t) => t.clusters.some((c) => c.y > p.y && Math.hypot(c.x - p.x, c.z - p.z) <= SHELTER_RADIUS)),
  );
}

// ---------------------------------------------------------------------------
// Ground layers: grass, wildflowers, pebbles, rocks
// ---------------------------------------------------------------------------

/**
 * Attempt caps (multiples of the requested count). Grass acceptance (land, bandDensity x
 * densityPatch) over the candidate rectangle measures ~0.20 (expected ~5 attempts per blade,
 * cap 12 = ~2.4x margin); wildflowers ~0.059 (expected ~17 attempts per flower, cap 60 = 3.5x margin).
 */
export const CAP = Object.freeze({ grass: 12, wildflowers: 60, pebbles: 20, rocks: 40 } as const);

/** Fixed grounding sinks (see SINK table). Rocks and pebbles derive theirs from sy. */
const SINK = Object.freeze({ grass: 0.04, wildflower: 0.03 } as const);

const GRASS_DRY = srgbHexToLinear(0x9aa35e);
const GRASS_LUSH = srgbHexToLinear(0x4e7a36);
const PEBBLE_PALETTE: readonly RGB[] = Object.freeze([0x5e5a52, 0x6f6a5f, 0x4d4b46, 0x7a7265].map(srgbHexToLinear));
const ROCK_PALETTE: readonly RGB[] = Object.freeze([0x6d7064, 0x5f6657, 0x7a7a6c, 0x58604f].map(srgbHexToLinear));

const smooth = (a: number, b: number, t: number): number => {
  const u = Math.min(Math.max((t - a) / (b - a), 0), 1);
  return u * u * (3 - 2 * u);
};
const clampRange = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));
const scaleRGB = (c: RGB, k: number, lo = 0, hi = 1): RGB => [
  clampRange(c[0] * k, lo, hi),
  clampRange(c[1] * k, lo, hi),
  clampRange(c[2] * k, lo, hi),
];
const mixRGB = (a: RGB, b: RGB, t: number): RGB => [lerp(a[0], b[0], t), lerp(a[1], b[1], t), lerp(a[2], b[2], t)];

/** Smooth dry-to-lush grass mix in [0, 1]. */
const grassLushness = (x: number, z: number): number =>
  clamp01(0.5 + 0.35 * Math.sin(0.13 * x + 0.7) * Math.cos(0.11 * z - 1.1) + 0.15 * Math.sin(0.041 * (x + z) + 2.3));

/** Clumped meadow patch acceptance probability for wildflowers, in [0, 1]. */
export function wildflowerPatch(x: number, z: number): number {
  return smooth(0.55, 0.85, 0.5 + 0.5 * Math.sin(0.21 * x + 1.3) * Math.cos(0.17 * z - 0.4));
}

/** True iff (x, z) is at least `minDist(t)` (xz) from the trunk base of every tree t. */
const clearOfTrunks = (trees: readonly TreeSpec[], x: number, z: number, minDist: (t: TreeSpec) => number): boolean =>
  trees.every((t) => Math.hypot(x - t.x, z - t.z) >= minDist(t));

// ---------------------------------------------------------------------------
// Corridor vegetation band (grass, wildflowers)
// ---------------------------------------------------------------------------

/** Full density within BAND_INNER units of the corridor polyline. */
export const BAND_INNER = 10;
/** Density reaches 0 by BAND_OUTER units from the corridor; smooth falloff, no hard edge. */
export const BAND_OUTER = 22;
/** Candidate z range spans the whole loop (inside the ±120 world with margin). */
export const BAND_Z_MIN = -118;
export const BAND_Z_MAX = 118;
/** Candidate x half-range about the creek centerline cxOf(z), per z row. */
export const BAND_X_HALF = 70;

/** Corridor-band weight in [0, 1]: 1 - smoothstep(BAND_INNER, BAND_OUTER, corridorDistance). */
export function bandDensity(x: number, z: number): number {
  return 1 - smooth(BAND_INNER, BAND_OUTER, corridorDistance(x, z));
}

/** xz bounding box of the corridor vertices (the closed polyline lies inside it). */
const CORRIDOR_BOX = Object.freeze({
  xMin: Math.min(...CORRIDOR_POINTS.map((p) => p.x)),
  xMax: Math.max(...CORRIDOR_POINTS.map((p) => p.x)),
  zMin: Math.min(...CORRIDOR_POINTS.map((p) => p.z)),
  zMax: Math.max(...CORRIDOR_POINTS.map((p) => p.z)),
});

/**
 * Exact fast reject: the distance to the corridor box is a lower bound of corridorDistance, so a
 * candidate at least BAND_OUTER from the box has bandDensity 0. Skips the polyline scan only;
 * placement output is identical to testing bandDensity directly.
 */
const outsideBand = (x: number, z: number): boolean => {
  const dx = Math.max(CORRIDOR_BOX.xMin - x, 0, x - CORRIDOR_BOX.xMax);
  const dz = Math.max(CORRIDOR_BOX.zMin - z, 0, z - CORRIDOR_BOX.zMax);
  return dx * dx + dz * dz >= BAND_OUTER * BAND_OUTER;
};

/** Band candidate from two uniforms: z across the loop, x about the creek centerline. */
const bandPoint = (uz: number, ux: number): [number, number] => {
  const z = lerp(BAND_Z_MIN, BAND_Z_MAX, uz);
  return [cxOf(z) + (2 * ux - 1) * BAND_X_HALF, z];
};

/**
 * Grass blades (25,000 High; Low draws the first 8,000) in the corridor band around the whole
 * loop, gathered into tussocks (spec 08). Every attempt consumes exactly 11 rng() calls before any
 * rejection (z, x, yaw, width, height, acceptance, loose, archetype, bend, lean, tip; design M16),
 * so Low is an exact prefix of High. The candidate is contracted toward its Clump_Center by
 * `clumpTransform` (identity for Loose_Blades and Open_Cells, mass-preserving per Clump_Cell), then
 * the band, land rule `isVegetationAllowed(x, z, 2.4)` and acceptance bandDensity x densityPatch run
 * on the transformed point. Yaw-only rotation, sx = sz = 0.8 + 0.5 uw, sy from the archetype range
 * shortened toward 0.7 near the path. Contracted blades face outward from the tussock center. The
 * color jitter reuses the acceptance uniform as uc = ua / acceptance, uniform in [0, 1) given
 * acceptance, and the Today_Grass_Color it gives is tinted by `meadowGrassColor`.
 */
export function placeGrass(seed: number = SEEDS.grass, count: number = COUNTS.grass.high): readonly GrassBlade[] {
  const rng = mulberry32(seed);
  return placeWithRejection<GrassBlade>(
    count,
    CAP.grass,
    rng,
    (r) => {
      // Fixed draw order (design M16): all 11 draws happen before any rejection test.
      const [x0, z0] = bandPoint(r(), r());
      const yawU = r();
      const uw = r();
      const uh = r();
      const ua = r();
      const uLoose = r();
      const uArch = r();
      const uBend = r();
      const uLean = r();
      const uTip = r();
      const t = clumpTransform(x0, z0, uLoose < CLUMP.looseShare);
      const x = t.x;
      const z = t.z;
      if (outsideBand(x, z)) return null;
      if (!isVegetationAllowed(x, z, CLEARANCE.grass)) return null;
      const d = corridorDistance(x, z);
      const acceptance = (1 - smooth(BAND_INNER, BAND_OUTER, d)) * densityPatch(x, z);
      if (!(ua < acceptance)) return null;
      const uc = ua / acceptance;
      const dx = x - t.cx;
      const dz = z - t.cz;
      const contracted = t.k < 1 && Math.hypot(dx, dz) > CLUMP.minRadius;
      const yaw = bladeYaw(contracted, dx, dz, yawU);
      const shape = bladeShape(uArch, uBend, uLean, contracted ? t.radial : null, strawBlend(x, z), uTip);
      const syRange = ARCHETYPES[shape.archetype].sy;
      const sy0 = lerp(syRange[0], syRange[1], uh);
      const sy = 0.7 + (sy0 - 0.7) * (0.6 + 0.4 * smooth(2, 10, d)); // shorter near the path
      const w = 0.8 + 0.5 * uw;
      const today = scaleRGB(mixRGB(GRASS_DRY, GRASS_LUSH, grassLushness(x, z)), 0.9 + 0.2 * uc);
      const color = meadowGrassColor(x, z, uc, today);
      return { x, y: terrainH(x, z) - SINK.grass, z, yaw, pitch: 0, roll: 0, sx: w, sy, sz: w, color, shape };
    },
    'grass',
  );
}

/**
 * Wildflowers (800 High; Low draws the first 300). Same band candidates as grass, clearance 2.8,
 * at least 2.0 from every trunk base, accepted with bandDensity(x, z) * wildflowerPatch(x, z)
 * (clumped). Every attempt consumes exactly 10 rng() calls before any rejection (z, x, patch,
 * stem, head, yaw, mix, pick, variant, tilt; design M16), so Low is an exact prefix of High.
 * The species comes from `flowerSpeciesFor` (Drift_Field, or a share pick for 12 % of flowers);
 * sy, sx = sz and the head tilt lie in the species ranges, `cell` is the species Atlas_Cell, and
 * the colour is a species palette variant times a brightness in [0.92, 1.0] (spec 08 Req. 9, 10).
 */
export function placeWildflowers(
  trees: readonly TreeSpec[],
  seed: number = SEEDS.wildflowers,
  count: number = COUNTS.wildflowers.high,
): readonly Wildflower[] {
  const rng = mulberry32(seed);
  return placeWithRejection<Wildflower>(
    count,
    CAP.wildflowers,
    rng,
    (r) => {
      // Fixed draw order (design M16): all 10 draws happen before any rejection test.
      const [x, z] = bandPoint(r(), r());
      const up = r();
      const us = r();
      const uh = r();
      const yawU = r();
      const uMix = r();
      const uPick = r();
      const uVar = r();
      const uTilt = r();
      if (outsideBand(x, z)) return null;
      if (!isVegetationAllowed(x, z, CLEARANCE.wildflower)) return null;
      if (!clearOfTrunks(trees, x, z, () => 2.0)) return null;
      if (!(up < wildflowerPatch(x, z))) return null; // cheap patch test before the corridor scan
      if (!(up < wildflowerPatch(x, z) * bandDensity(x, z))) return null;
      const species = flowerSpeciesFor(x, z, uMix, uPick);
      const S = SPECIES[species];
      const sy = lerp(S.stem[0], S.stem[1], us);
      const head = lerp(S.head[0], S.head[1], uh);
      const tilt = lerp(S.tilt[0], S.tilt[1], uTilt);
      const n = S.palette.length;
      const vi = Math.min(n - 1, Math.floor(uVar * n));
      const bright = 0.92 + 0.08 * Math.min(1, Math.max(0, uVar * n - vi));
      const color = scaleRGB(S.palette[vi]!, bright);
      return {
        x,
        y: terrainH(x, z) - SINK.wildflower,
        z,
        yaw: TAU * yawU,
        pitch: 0,
        roll: 0,
        sx: head,
        sy,
        sz: head,
        color,
        species,
        cell: S.cell,
        tilt,
      };
    },
    'wildflower',
  );
}

/**
 * Pebbles (160) bedded in the channel floor: creek distance <= 1.8, top <= WATER_Y - 0.045,
 * sink 0.3 * sy. Every attempt consumes exactly 6 rng() calls.
 */
export function placePebbles(seed: number = SEEDS.pebbles): readonly Instance[] {
  const rng = mulberry32(seed);
  return placeWithRejection<Instance>(
    COUNTS.pebbles,
    CAP.pebbles,
    rng,
    (r) => {
      const z = lerp(-80, 50, r());
      const t = lerp(-PEBBLE_MAX_D, PEBBLE_MAX_D, r());
      const sx = lerp(0.06, 0.18, r());
      const sz = lerp(0.06, 0.18, r());
      const yaw = TAU * r();
      const uc = r();
      const x = cxOf(z) + t;
      if (distanceToCreek(x, z) > PEBBLE_MAX_D) return null;
      const sy = 0.55 * Math.max(sx, sz);
      const y = terrainH(x, z) - 0.3 * sy;
      if (y + sy > PEBBLE_TOP_MAX) return null;
      const pick = Math.min(PEBBLE_PALETTE.length - 1, Math.floor(uc * PEBBLE_PALETTE.length));
      const color = scaleRGB(PEBBLE_PALETTE[pick]!, 0.85 + 0.3 * ((uc * 7) % 1));
      return { x, y, z, yaw, pitch: 0, roll: 0, sx, sy, sz, color };
    },
    'pebble',
  );
}

/**
 * Shoreline rocks (90): creek distance in [2.6, 5.5], clearance 0.4, at least flareRadius + 0.8
 * from every trunk base, sink min(0.15, 0.35 * sy). Every attempt consumes exactly 10 rng() calls.
 */
export function placeRocks(trees: readonly TreeSpec[], seed: number = SEEDS.rocks): readonly Instance[] {
  const rng = mulberry32(seed);
  return placeWithRejection<Instance>(
    COUNTS.rocks,
    CAP.rocks,
    rng,
    (r) => {
      const z = lerp(-80, 50, r());
      const side = r() < 0.5 ? -1 : 1;
      const d = lerp(2.6, 5.5, r());
      const sx = lerp(0.25, 0.75, r());
      const sz = lerp(0.25, 0.75, r());
      const syf = 0.45 + 0.3 * r();
      const yaw = TAU * r();
      const pitch = (r() - 0.5) * 0.4;
      const roll = (r() - 0.5) * 0.4;
      const uc = r();
      const x = cxOf(z) + side * d;
      if (!isVegetationAllowed(x, z, CLEARANCE.rock)) return null;
      if (distanceToCreek(x, z) > 5.5) return null;
      if (!clearOfTrunks(trees, x, z, (t) => t.flareRadius + 0.8)) return null;
      const sy = syf * Math.max(sx, sz);
      const y = terrainH(x, z) - Math.min(MAX_SINK.rock, 0.35 * sy);
      const pick = Math.min(ROCK_PALETTE.length - 1, Math.floor(uc * ROCK_PALETTE.length));
      const color = scaleRGB(ROCK_PALETTE[pick]!, 0.85 + 0.3 * ((uc * 7) % 1));
      return { x, y, z, yaw, pitch, roll, sx, sy, sz, color };
    },
    'rock',
  );
}

// ---------------------------------------------------------------------------
// Bank shrubs
// ---------------------------------------------------------------------------

/**
 * Corridor rule for low objects. With `env = r + SHRUB.cardExtent` and
 * `gap = corridorDistance(x, z) - env`: the gap is always >= 0.6, and when it is below 2.0 the
 * envelope top must be at least 0.6 below the corridor height at the nearest polyline point.
 */
export function shrubCorridorClear(x: number, z: number, r: number, top: number): boolean {
  const n = corridorNearest(x, z);
  const gap = n.distance - (r + SHRUB.cardExtent);
  if (!(gap >= SHRUB_CORRIDOR.minGap)) return false;
  if (gap < SHRUB_CORRIDOR.tallGap) return top <= n.y - SHRUB_CORRIDOR.eyeGap;
  return true;
}

/**
 * Bank shrubs (24, shared by High and Low). 70 % of candidates start 1.0 to 2.2 units from a
 * seeded shoreline rock; the rest lie on the bank band (creek offset 3.2 to 7.0, z in [-80, 50]).
 * Every attempt consumes exactly 8 rng() calls and attempts run sequentially, so the result for a
 * smaller `count` is a prefix of the result for 24 (spacing only depends on earlier shrubs).
 */
export function placeShrubs(
  trees: readonly TreeSpec[],
  rocks: readonly Instance[],
  seed: number = SEEDS.shrubs,
  count: number = COUNTS.shrubs,
): readonly ShrubSpec[] {
  const rng = mulberry32(seed);
  const accepted: ShrubSpec[] = [];
  return placeWithRejection<ShrubSpec>(
    count,
    SHRUB.attemptCap,
    rng,
    (rr) => {
      const mode = rr();
      const k = Math.floor(rr() * rocks.length);
      const ang = TAU * rr();
      const off = rr();
      const zr = rr();
      const side = rr() < 0.5 ? -1 : 1;
      const dr = rr();
      const r = lerp(SHRUB.rMin, SHRUB.rMax, rr());

      let x: number;
      let z: number;
      const rock = rocks[Math.min(k, rocks.length - 1)];
      if (mode < SHRUB.rockAnchorChance && rock !== undefined) {
        const rad = lerp(SHRUB.rockOffsetMin, SHRUB.rockOffsetMax, off);
        x = rock.x + rad * Math.cos(ang);
        z = rock.z + rad * Math.sin(ang);
      } else {
        z = lerp(SHRUB.zMin, SHRUB.zMax, zr);
        x = cxOf(z) + side * (3.2 + 3.8 * dr);
      }

      if (!isVegetationAllowed(x, z, CLEARANCE.shrub)) return null;
      if (distanceToCreek(x, z) > SHRUB.maxCreekDistance) return null;
      if (z < SHRUB.zMin || z > SHRUB.zMax) return null;
      if (!clearOfTrunks(trees, x, z, (t) => t.flareRadius + r + SHRUB.trunkMargin)) return null;
      if (!accepted.every((s) => Math.hypot(x - s.x, z - s.z) >= r + s.r)) return null;

      const y = footprintMinHeight(x, z, 0.6 * r) - MIN_SINK.shrub;
      const top = y + 0.9 * r + SHRUB.cardExtent;
      if (!shrubCorridorClear(x, z, r, top)) return null;

      const shrub: ShrubSpec = {
        id: `s${accepted.length}`,
        x,
        y,
        z,
        r,
        cluster: { x, y: y + SHRUB.centerLift * r, z, r },
        top,
      };
      accepted.push(shrub);
      return shrub;
    },
    'shrub',
  );
}

// ---------------------------------------------------------------------------
// Canopy cards (tree clusters + shrub clusters, one InstancedMesh)
// ---------------------------------------------------------------------------

export interface CanopyQuota {
  readonly cluster: Cluster;
  readonly quota: number;
  readonly kind: 'tree' | 'shrub';
}

/**
 * Combined cluster list used by the canopy: all tree clusters in tree order (then cluster order)
 * with integer quotas proportional to r^2 (largest-remainder rounding, sum COUNTS.treeCards),
 * then one cluster per shrub with quota SHRUB.cardsPerShrub.
 */
export function canopyQuotas(trees: readonly TreeSpec[], shrubs: readonly ShrubSpec[]): readonly CanopyQuota[] {
  const treeClusters = trees.flatMap((t) => t.clusters);
  const weights = treeClusters.map((c) => c.r * c.r);
  const wSum = weights.reduce((a, b) => a + b, 0);
  const quotas = new Array<number>(treeClusters.length).fill(0);
  if (treeClusters.length > 0 && wSum > 0) {
    const exact = weights.map((w) => (COUNTS.treeCards * w) / wSum);
    let assigned = 0;
    for (let i = 0; i < exact.length; i++) {
      quotas[i] = Math.floor(exact[i]!);
      assigned += quotas[i]!;
    }
    // Largest remainder; ties go to the lowest index (stable sort).
    const order = exact.map((e, i) => ({ i, rem: e - Math.floor(e) })).sort((a, b) => b.rem - a.rem);
    for (let j = 0; assigned < COUNTS.treeCards; j = (j + 1) % order.length) {
      quotas[order[j]!.i]! += 1;
      assigned++;
    }
  }
  const out: CanopyQuota[] = treeClusters.map((cluster, i) => ({ cluster, quota: quotas[i]!, kind: 'tree' }));
  for (const s of shrubs) out.push({ cluster: s.cluster, quota: SHRUB.cardsPerShrub, kind: 'shrub' });
  return out;
}

/** Canopy rule for tree cards: away from the corridor, or at least 1.5 above its height. */
export function canopyClear(x: number, y: number, z: number): boolean {
  const n = corridorNearest(x, z);
  return n.distance >= CORRIDOR_CLEARANCE.canopyHorizontal || y >= n.y + CORRIDOR_CLEARANCE.canopyVertical;
}

const WARM_TOP = srgbHexToLinear(0x86a05a);
const COOL_UNDERSIDE = srgbHexToLinear(0x41604a);
const SHRUB_LOW = srgbHexToLinear(SHRUB.lowHex);
const SHRUB_TOP = srgbHexToLinear(SHRUB.topHex);

/** Shell-point tries per card. Every try is drawn up front, so each card uses a fixed rng budget. */
const CARD_TRIES = 8;

/**
 * Marsaglia (1972) unit vector from two uniforms in [0, 1), or null when the pair is rejected.
 * Rejection is reported instead of redrawn, so the caller controls the rng budget.
 */
function marsaglia(u1: number, u2: number): [number, number, number] | null {
  const a = 2 * u1 - 1;
  const b = 2 * u2 - 1;
  const s = a * a + b * b;
  if (!(s < 1) || s === 0) return null;
  const k = 2 * Math.sqrt(1 - s);
  return [a * k, b * k, 1 - 2 * s]; // (x, z, y): the third component is used as "up"
}

/** Cluster index per card, recorded at generation time (diagnostic, see `cardCluster`). */
const CARD_CLUSTERS = new WeakMap<readonly Instance[], readonly number[]>();

/**
 * Canopy cards (23,600 High: 20,000 on tree clusters, 3,600 on shrub clusters; Low draws the
 * first 8,260). Stride scheduling over `canopyQuotas` with N = the High total, so every prefix is
 * proportional and the output for a smaller `count` is an exact prefix. Rng budget per card is
 * fixed: tree cards 8 x 3 + 5 = 29 calls, shrub cards 8 x 2 + 6 = 22 calls.
 */
export function placeCanopyCards(
  trees: readonly TreeSpec[],
  shrubs: readonly ShrubSpec[],
  seed: number = SEEDS.canopy,
  count: number = COUNTS.canopy.high,
): readonly Instance[] {
  const quotas = canopyQuotas(trees, shrubs);
  const N = quotas.reduce((a, q) => a + q.quota, 0);
  const total = Math.max(0, Math.min(N, Math.floor(count)));
  const rng = mulberry32(seed);
  const emitted = new Array<number>(quotas.length).fill(0);
  const cards: Instance[] = [];
  const clusterOf: number[] = [];
  const tries = new Array<number>(CARD_TRIES * 3);

  for (let k = 0; k < total; k++) {
    // Stride scheduling: largest deficit, ties to the lowest index.
    let c = 0;
    let best = -Infinity;
    for (let i = 0; i < quotas.length; i++) {
      const d = (quotas[i]!.quota * (k + 1)) / N - emitted[i]!;
      if (d > best) {
        best = d;
        c = i;
      }
    }
    const q = quotas[c]!;
    const cl = q.cluster;
    let ux: number;
    let uy: number;
    let uz: number;
    let px: number;
    let py: number;
    let pz: number;
    let s: number;
    let color: RGB;

    if (q.kind === 'tree') {
      for (let j = 0; j < tries.length; j++) tries[j] = rng();
      // Fallback: straight up from the cluster center at the full radius. The cluster center
      // already satisfies the canopy rule with its radius, so this point does too.
      ux = 0;
      uy = 1;
      uz = 0;
      px = cl.x;
      py = cl.y + cl.r;
      pz = cl.z;
      for (let t = 0; t < CARD_TRIES; t++) {
        const u = marsaglia(tries[3 * t]!, tries[3 * t + 1]!);
        if (u === null) continue;
        const rad = cl.r * (0.75 + 0.25 * tries[3 * t + 2]!);
        const x = cl.x + u[0] * rad;
        const y = cl.y + u[2] * rad;
        const z = cl.z + u[1] * rad;
        if (!canopyClear(x, y, z)) continue;
        ux = u[0];
        uy = u[2];
        uz = u[1];
        px = x;
        py = y;
        pz = z;
        break;
      }
      s = 0.75 + 0.5 * rng();
      const warm = smooth(-0.6, 0.8, uy);
      color = scaleRGB(mixRGB(COOL_UNDERSIDE, WARM_TOP, warm), 0.88 + 0.24 * rng());
    } else {
      for (let j = 0; j < CARD_TRIES * 2; j++) tries[j] = rng();
      ux = 0;
      uy = 1;
      uz = 0;
      for (let t = 0; t < CARD_TRIES; t++) {
        const u = marsaglia(tries[2 * t]!, tries[2 * t + 1]!);
        if (u === null) continue;
        ux = u[0];
        uy = u[2];
        uz = u[1];
        break;
      }
      if (uy < -0.2) uy = -uy; // upper shell only
      const shell = 0.8 + 0.2 * rng();
      px = cl.x + ux * cl.r * shell;
      py = cl.y + SHRUB.squash * uy * cl.r * shell;
      pz = cl.z + uz * cl.r * shell;
      s = SHRUB.cardScaleMin + (SHRUB.cardScaleMax - SHRUB.cardScaleMin) * rng();
      const t = smooth(-0.2, 0.9, uy);
      color = scaleRGB(mixRGB(SHRUB_LOW, SHRUB_TOP, t), 0.85 + 0.2 * rng());
    }

    const yaw = Math.atan2(ux, uz) + (rng() - 0.5) * 0.8;
    const pitch = (rng() - 0.5) * 1.2;
    const roll = rng() * TAU;
    cards.push({ x: px, y: py, z: pz, yaw, pitch, roll, sx: s, sy: s, sz: s, color });
    clusterOf.push(c);
    emitted[c]! += 1;
  }
  CARD_CLUSTERS.set(cards, Object.freeze(clusterOf));
  return cards;
}

/**
 * Index into `canopyQuotas(trees, shrubs)` for every card of an array returned by
 * `placeCanopyCards` (diagnostic). Throws for arrays that did not come from `placeCanopyCards`.
 */
export function cardCluster(cards: readonly Instance[]): readonly number[] {
  const idx = CARD_CLUSTERS.get(cards);
  if (idx === undefined) throw new Error('cardCluster: cards were not produced by placeCanopyCards');
  return idx;
}

// ---------------------------------------------------------------------------
// Distant treeline
// ---------------------------------------------------------------------------

const FOG_COLOR = srgbHexToLinear(0xb9c9a8);
const SAGE_FAR: readonly RGB[] = Object.freeze([0x55684e, 0x5f7257, 0x4c5f4a].map(srgbHexToLinear));
const TREELINE_CAP = 20;

/** Point on the square of Chebyshev radius rho at perimeter fraction p in [0, 1). */
function squareRingPoint(p: number, rho: number): [number, number] {
  const t = (p - Math.floor(p)) * 4; // edge index + fraction
  const e = Math.min(3, Math.floor(t));
  const f = -rho + 2 * rho * (t - e);
  switch (e) {
    case 0:
      return [f, -rho]; // south edge, west to east
    case 1:
      return [rho, f]; // east edge, south to north
    case 2:
      return [-f, rho]; // north edge, east to west
    default:
      return [-rho, -f]; // west edge, north to south
  }
}

/**
 * Fog-mix fraction of a treeline silhouette with corridor gap `gap` (= corridorDistance - sx):
 * 0.55 + 0.30 (1 - smoothstep(20, 70, gap)). In [0.55, 0.85], non-increasing in the gap, so nearer
 * silhouettes dissolve further into the haze.
 */
export function treelineFogMix(gap: number): number {
  return TREELINE_FOG_TINT + TREELINE_FOG_TINT_NEAR * (1 - smooth(TREELINE_HAZE_NEAR, TREELINE_HAZE_FAR, gap));
}

/**
 * Distant treeline (90 silhouettes) on the square ring with Chebyshev radius in [104, 116].
 * The perimeter slot advances with every attempt (rejected slots near the creek are skipped and the
 * ring wraps), footprint sx = sz in [3, 5], height in [8, 14], yaw-only. Grounding uses the
 * footprint rule minus 0.30.
 * Push-and-haze rule: a candidate whose footprint edge is closer than TREELINE_MIN_GAP to the
 * corridor is moved outward to TREELINE_OUTER_RHO on the same perimeter fraction and rejected if it
 * still violates the gap. The color is mixed toward the fog by treelineFogMix(gap).
 * Every attempt consumes exactly 6 rng() calls.
 */
export function placeTreeline(seed: number = SEEDS.treeline): readonly Instance[] {
  const rng = mulberry32(seed);
  const n = COUNTS.treeline;
  let attempt = 0;
  let accepted = 0;
  return placeWithRejection<Instance>(
    n,
    TREELINE_CAP,
    rng,
    (r) => {
      const a = attempt++;
      const p = (a + 0.5 + 0.8 * (r() - 0.5)) / n;
      const rho = lerp(104, 116, r());
      const sx = lerp(TREELINE_FOOTPRINT[0], TREELINE_FOOTPRINT[1], r());
      const sy = lerp(TREELINE_HEIGHT[0], TREELINE_HEIGHT[1], r());
      const yaw = TAU * r();
      const uc = r();
      let [x, z] = squareRingPoint(p, rho);
      if (corridorDistance(x, z) - sx < TREELINE_MIN_GAP) [x, z] = squareRingPoint(p, TREELINE_OUTER_RHO);
      if (!isVegetationAllowed(x, z, CLEARANCE.treeline + sx)) return null;
      const gap = corridorDistance(x, z) - sx;
      if (gap < TREELINE_MIN_GAP) return null; // hard guard after the push
      const y = footprintMinHeight(x, z, sx) - MIN_SINK.treeline;
      const base = mixRGB(SAGE_FAR[accepted % SAGE_FAR.length]!, FOG_COLOR, treelineFogMix(gap));
      const color = scaleRGB(base, 0.94 + 0.12 * uc);
      accepted++;
      return { x, y, z, yaw, pitch: 0, roll: 0, sx, sy, sz: sx, color };
    },
    'treeline',
  );
}
