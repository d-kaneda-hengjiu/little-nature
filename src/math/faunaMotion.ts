/**
 * Seeded ambient fauna motion for Little Nature: butterflies, falling leaves and pollen motes.
 * All poses take motion time `t` (from a MotionClock), so a motion scale of 0 freezes all fauna.
 * Pure math: no three.js or DOM imports.
 */
import { mulberry32 } from './prng';
import { cxOf, terrainH, isVegetationAllowed, smoothstep, WATER_Y, WORLD_SIZE } from './terrainHeight';
import { corridorDistance } from './cameraCorridor';
import { DEFAULT_WIND_STRENGTH } from './motion';
import {
  BAND_X_HALF,
  BAND_Z_MAX,
  BAND_Z_MIN,
  bandDensity,
  placeWithRejection,
  srgbHexToLinear,
  type RGB,
  type TreeSpec,
  type Cluster,
} from './floraPlacement';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface Vec3 {
  x: number;
  y: number;
  z: number;
}

export interface ButterflyParams {
  cx: number;
  cy: number;
  cz: number;
  heading: number; // rotation of the local figure-8 about +y
  ax: number; // local x amplitude
  ay: number; // vertical bob amplitude
  az: number; // local z extent (the 2w term uses az / 2)
  omega: number; // rad per motion-second
  phase: number;
  tint: RGB;
}

export interface LeafParams {
  x0: number;
  y0: number;
  z0: number; // spawn point on the lower hemisphere of a tree cluster
  yEnd: number; // landing height (path maximum of ground or water + 0.2)
  period: number; // fall duration of one cycle, motion-seconds
  offset: number; // cycle time offset, in [0, period)
  driftX: number;
  driftZ: number; // horizontal drift velocity, |drift| <= 0.12
  swayAxis: number; // angle (rad) of the horizontal sway direction
  phase: number; // sway phase (the sway is 0 at the start of every cycle)
  spin: number; // spin rate, rad per motion-second
}

export interface MoteParams {
  bx: number;
  by: number;
  bz: number; // base position
  a: number;
  b: number;
  c: number; // phases of the x, y, z oscillations
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/**
 * Falling-leaf pool size. `placeWithRejection` draws a fixed number of rng() calls per attempt,
 * so the first 60 leaves of the pool are exactly the 60 leaves of the spec 02 draw.
 */
export const LEAF_POOL = 90;

export const FAUNA_COUNTS = Object.freeze({ butterflies: 9, leaves: LEAF_POOL, motes: 500 } as const);

/** Upper bounds on speed, in world units per motion-second. */
export const BUTTERFLY_MAX_SPEED = 1.1;
/** Leaf bound at sway gain <= 1 (Wind_Strength <= 0.5). */
export const LEAF_MAX_SPEED = 1.0;
/**
 * Leaf bound at any Wind_Strength: sway gain <= 1.3 gives vertical <= 0.55 / 0.9 = 0.611 and
 * horizontal <= 0.12 + 0.6 * 1.1 * 1.3 = 0.978, total <= 1.153.
 */
export const LEAF_MAX_SPEED_WIND = 1.2;
export const MOTE_MAX_SPEED = 0.2;

export const FAUNA_SEEDS = Object.freeze({
  butterflies: 0xb7e2f1,
  leaves: 0x1eaf05,
  motes: 0x9011e7,
  fireflies: 0xf1ef1e,
} as const);

/** Butterfly figure-8: speed <= OMEGA_MAX * sqrt(AX^2 + AZ^2 + (3 AY)^2) = 1.043. */
export const BUTTERFLY = Object.freeze({
  ax: 2.4,
  az: 1.6,
  ay: 0.25,
  omegaMin: 0.3,
  omegaMax: 0.35,
  lift: 1.4, // cy = terrainH(cx, cz) + 1.4
  clearance: 3.0, // isVegetationAllowed(cx, cz, 3.0)
  corridorMin: 4.4, // corridorDistance(cx, cz) >= ax + 2
  flapAmp: 0.7,
  flapHz: 1.6,
  attemptCap: 400,
  /**
   * Guaranteed ground clearance: reject centers where terrainH at any of `pathSamples` points of
   * the xz figure-8 exceeds cy - ay - groundClear - groundMargin. The xz path moves at most
   * sqrt(ax^2 + az^2) = 2.88 units per radian of phase, so every path point is within
   * 2.88 * PI / 64 = 0.141 of a sample; with the terrain slope <= 0.5 (measured max 0.441) the
   * height between samples exceeds the sampled max by at most 0.071 < groundMargin.
   */
  pathSamples: 64,
  groundClear: 0.2,
  groundMargin: 0.08,
} as const);

/** Falling leaf: vertical speed <= 0.55 / 0.9, horizontal <= 0.12 + 0.6 * 1.1, total <= 0.991. */
export const LEAF = Object.freeze({
  fallSpeed: 0.55,
  periodJitterMin: 0.9,
  periodJitterMax: 1.1,
  driftMax: 0.12,
  swayAmp: 0.6,
  swayFreq: 1.1,
  spinMax: 1.2,
  endLift: 0.2, // yEnd = path maximum of max(terrainH, WATER_Y) + 0.2
  pathSamples: 16,
  spawnRadius: 0.9, // spawn at 0.9 r on the cluster's lower hemisphere
  minFall: 1.0, // reject spawns that would fall less than this
  fadeIn: 0.08,
  fadeOutStart: 0.9,
  attemptCap: 40,
} as const);

/**
 * Pollen motes: speed <= sqrt(0.104^2 + 0.084^2 + 0.088^2) = 0.16.
 * Base points are corridor-band candidates (bandDensity acceptance, inside the world); over the
 * creek is allowed. `by` lifts from the max of ground or water over a 3x3 grid spanning the
 * +/-0.8 xz motion box, so every reachable xz point is within 0.566 of a grid sample: with slope
 * <= 0.5 the clearance is at least 1.0 - 0.4 - 0.283 = 0.317 >= 0.1 on any terrain.
 */
export const MOTE = Object.freeze({
  liftMin: 1.0,
  liftMax: 3.5, // by = max over the motion box of max(terrainH, WATER_Y) + [1.0, 3.5]
  attemptCap: 40,
  ampX: 0.8,
  ampY: 0.4,
  ampZ: 0.8,
  freqX: 0.13,
  freqY: 0.21,
  freqZ: 0.11,
} as const);

const BUTTERFLY_TINTS = [0xf4efe6, 0xf2e2a0, 0xd9c8ec, 0xf1cdd2] as const;

const TAU = Math.PI * 2;
const HALF_WORLD = WORLD_SIZE / 2;
const clamp01 = (v: number): number => Math.min(1, Math.max(0, v));
/** Wind_Strength clamped to [0, 1]; non-finite gives the default strength. */
const strengthOf = (s: number): number => (Number.isFinite(s) ? clamp01(s) : DEFAULT_WIND_STRENGTH);
const groundOrWater = (x: number, z: number): number => Math.max(terrainH(x, z), WATER_Y);

// ---------------------------------------------------------------------------
// Butterflies
// ---------------------------------------------------------------------------

/** Corridor-band candidate: z over the whole loop, x about the creek centerline. 2 rng() calls. */
function bandCandidate(r: () => number): [number, number] {
  const z = BAND_Z_MIN + (BAND_Z_MAX - BAND_Z_MIN) * r();
  const x = cxOf(z) + BAND_X_HALF * (2 * r() - 1);
  return [x, z];
}

/** True iff the whole xz figure-8 of a butterfly centered at (cx, cz) stays clear of the ground. */
function butterflyPathClear(cx: number, cz: number, cy: number, heading: number): boolean {
  const ceiling = cy - BUTTERFLY.ay - BUTTERFLY.groundClear - BUTTERFLY.groundMargin;
  const ch = Math.cos(heading);
  const sh = Math.sin(heading);
  for (let j = 0; j < BUTTERFLY.pathSamples; j++) {
    const w = (TAU * j) / BUTTERFLY.pathSamples;
    const lx = BUTTERFLY.ax * Math.sin(w);
    const lz = (BUTTERFLY.az / 2) * Math.sin(2 * w);
    const x = cx + lx * ch + lz * sh;
    const z = cz - lx * sh + lz * ch;
    if (Math.abs(x) > HALF_WORLD || Math.abs(z) > HALF_WORLD) return false;
    if (terrainH(x, z) > ceiling) return false;
  }
  return true;
}

/**
 * 9 butterflies circling slow figure-8s along the corridor band, clear of the creek and the
 * corridor, with the whole figure-8 guaranteed at least 0.2 above the terrain.
 */
export function makeButterflies(seed: number = FAUNA_SEEDS.butterflies): readonly ButterflyParams[] {
  const rng = mulberry32(seed);
  return placeWithRejection(
    FAUNA_COUNTS.butterflies,
    BUTTERFLY.attemptCap,
    rng,
    (r): ButterflyParams | null => {
      // Fixed draw order: 8 rng() calls per attempt.
      const [cx, cz] = bandCandidate(r);
      const ua = r();
      const heading = TAU * r();
      const omega = BUTTERFLY.omegaMin + (BUTTERFLY.omegaMax - BUTTERFLY.omegaMin) * r();
      const phase = TAU * r();
      const tintIdx = Math.min(BUTTERFLY_TINTS.length - 1, Math.floor(r() * BUTTERFLY_TINTS.length));
      const jit = 0.9 + 0.1 * r();
      if (!isVegetationAllowed(cx, cz, BUTTERFLY.clearance)) return null;
      if (!(ua < bandDensity(cx, cz))) return null;
      if (corridorDistance(cx, cz) < BUTTERFLY.corridorMin) return null;
      const cy = terrainH(cx, cz) + BUTTERFLY.lift;
      if (!butterflyPathClear(cx, cz, cy, heading)) return null;
      const base = srgbHexToLinear(BUTTERFLY_TINTS[tintIdx]!);
      const tint: RGB = [clamp01(base[0] * jit), clamp01(base[1] * jit), clamp01(base[2] * jit)];
      return {
        cx,
        cy,
        cz,
        heading,
        ax: BUTTERFLY.ax,
        ay: BUTTERFLY.ay,
        az: BUTTERFLY.az,
        omega,
        phase,
        tint,
      };
    },
    'butterfly',
  );
}

/** Butterfly pose at motion time t: Lissajous 1:2 figure-8 with a small vertical bob. */
export function butterflyPose(p: ButterflyParams, t: number): { pos: Vec3; yaw: number; flap: number } {
  const w = p.omega * t + p.phase;
  const lx = p.ax * Math.sin(w);
  const lz = (p.az / 2) * Math.sin(2 * w);
  const ly = p.ay * Math.sin(3 * w + 0.7);
  // Local velocity direction (unscaled by omega) for the heading of the body.
  const vlx = p.ax * Math.cos(w);
  const vlz = p.az * Math.cos(2 * w);
  const ch = Math.cos(p.heading);
  const sh = Math.sin(p.heading);
  const pos: Vec3 = {
    x: p.cx + lx * ch + lz * sh,
    y: p.cy + ly,
    z: p.cz - lx * sh + lz * ch,
  };
  const vx = vlx * ch + vlz * sh;
  const vz = -vlx * sh + vlz * ch;
  const yaw = Math.atan2(vx, vz);
  const flap = BUTTERFLY.flapAmp * Math.sin(TAU * BUTTERFLY.flapHz * t + p.phase);
  return { pos, yaw, flap };
}

/** Butterflies visible in strong wind: 9 for s <= 0.6, easing down to 3 at s = 1. */
const BUTTERFLY_WIND_MIN = 3;

/**
 * Target count of visible butterflies, in [0, 9]: the wind count
 * 9 - 6 * smoothstep(0.6, 1, s), scaled by daylight and (1 - rain), rounded.
 * Non-increasing in s. Non-finite daylight gives 1, non-finite rain gives 0.
 */
export function butterflyTargetCount(s: number, daylight: number, rain: number): number {
  const n = FAUNA_COUNTS.butterflies;
  const windCount = n - (n - BUTTERFLY_WIND_MIN) * smoothstep(0.6, 1, strengthOf(s));
  const d = Number.isFinite(daylight) ? clamp01(daylight) : 1;
  const r = Number.isFinite(rain) ? clamp01(rain) : 0;
  return Math.min(n, Math.max(0, Math.round(windCount * d * (1 - r))));
}

/**
 * Maximum butterfly drop in strong wind. `makeButterflies` guarantees the figure-8 stays at least
 * groundClear + groundMargin - (between-sample error) >= 0.2 above the terrain, so a drop of 0.1
 * keeps a ground clearance of at least 0.1.
 */
export const BUTTERFLY_WIND_DROP = 0.1;

/** Butterfly drop 0.1 * smoothstep(0.6, 1, s), in [0, 0.1]; 0 at the default strength. */
export function butterflyDrop(s: number): number {
  return BUTTERFLY_WIND_DROP * smoothstep(0.6, 1, strengthOf(s));
}

// ---------------------------------------------------------------------------
// Falling leaves
// ---------------------------------------------------------------------------

/** Horizontal leaf offset from the spawn point at cycle-local time tau. */
function leafHorizontal(
  driftX: number,
  driftZ: number,
  swayAxis: number,
  phase: number,
  tau: number,
  swayGain = 1,
): [number, number] {
  const sway = swayGain * LEAF.swayAmp * (Math.sin(LEAF.swayFreq * tau + phase) - Math.sin(phase));
  return [driftX * tau + sway * Math.cos(swayAxis), driftZ * tau + sway * Math.sin(swayAxis)];
}

/** LEAF_POOL (90) leaves that detach from the lower hemisphere of tree clusters and drift down. */
export function makeLeaves(trees: readonly TreeSpec[], seed: number = FAUNA_SEEDS.leaves): readonly LeafParams[] {
  const clusters: Cluster[] = [];
  for (const t of trees) for (const c of t.clusters) clusters.push(c);
  if (clusters.length === 0) throw new Error('placement: leaf needs at least one tree cluster');
  const rng = mulberry32(seed);
  return placeWithRejection(
    FAUNA_COUNTS.leaves,
    LEAF.attemptCap,
    rng,
    (r): LeafParams | null => {
      // Fixed draw order: 10 rng() calls per attempt.
      const ci = Math.min(clusters.length - 1, Math.floor(r() * clusters.length));
      const az = TAU * r();
      const uy = -r(); // lower hemisphere, area-uniform
      const driftAng = TAU * r();
      const driftMag = LEAF.driftMax * r();
      const k = LEAF.periodJitterMin + (LEAF.periodJitterMax - LEAF.periodJitterMin) * r();
      const offsetF = r();
      const swayAxis = TAU * r();
      const phase = TAU * r();
      const spin = LEAF.spinMax * (2 * r() - 1);

      const c = clusters[ci]!;
      const rh = Math.sqrt(Math.max(0, 1 - uy * uy));
      const x0 = c.x + LEAF.spawnRadius * c.r * rh * Math.cos(az);
      const y0 = c.y + LEAF.spawnRadius * c.r * uy;
      const z0 = c.z + LEAF.spawnRadius * c.r * rh * Math.sin(az);
      const driftX = driftMag * Math.cos(driftAng);
      const driftZ = driftMag * Math.sin(driftAng);

      // Period from the fall to the spawn ground. The final yEnd is at least this high,
      // so the vertical speed stays <= fallSpeed / periodJitterMin.
      const yEnd0 = groundOrWater(x0, z0) + LEAF.endLift;
      const fall0 = y0 - yEnd0;
      if (!(fall0 >= LEAF.minFall)) return null;
      const period = (fall0 / LEAF.fallSpeed) * k;

      // yEnd: maximum of ground or water over 16 samples of the full cycle path, plus 0.2.
      let yEnd = -Infinity;
      for (let j = 0; j < LEAF.pathSamples; j++) {
        const tau = (j / (LEAF.pathSamples - 1)) * period;
        const [hx, hz] = leafHorizontal(driftX, driftZ, swayAxis, phase, tau);
        const x = x0 + hx;
        const z = z0 + hz;
        if (Math.abs(x) > HALF_WORLD || Math.abs(z) > HALF_WORLD) return null;
        yEnd = Math.max(yEnd, groundOrWater(x, z) + LEAF.endLift);
      }
      if (!(y0 - yEnd >= LEAF.minFall)) return null;

      return { x0, y0, z0, yEnd, period, offset: offsetF * period, driftX, driftZ, swayAxis, phase, spin };
    },
    'leaf',
  );
}

/**
 * Falling leaf pose at motion time t. `cycle` is the integer cycle index; `envelope` is the
 * scale fade, 0 at the wrap point so the respawn never pops. `swayGain` scales the sway term
 * (1 = today's sway; `leafSwayGain(s)` in [0.7, 1.3]); the sway is 0 at the start of every cycle,
 * so a gain change at a respawn never moves the leaf.
 */
export function leafPose(
  p: LeafParams,
  t: number,
  swayGain = 1,
): { pos: Vec3; spin: number; envelope: number; cycle: number } {
  const f = (t + p.offset) / p.period;
  const cycle = Math.floor(f);
  let u = f - cycle;
  if (!(u >= 0 && u < 1)) u = 0;
  const tau = u * p.period;
  const g = Number.isFinite(swayGain) ? swayGain : 1;
  const [hx, hz] = leafHorizontal(p.driftX, p.driftZ, p.swayAxis, p.phase, tau, g);
  const pos: Vec3 = { x: p.x0 + hx, y: p.y0 - u * (p.y0 - p.yEnd), z: p.z0 + hz };
  const envelope = smoothstep(0, LEAF.fadeIn, u) * (1 - smoothstep(LEAF.fadeOutStart, 1, u));
  return { pos, spin: p.spin * tau + p.phase, envelope, cycle };
}

/** Active falling leaves: round(30 + 60 s), in [30, 90]; 60 at the default strength. */
export function activeLeafCount(s: number): number {
  return Math.round(30 + 60 * strengthOf(s));
}

/** Per-leaf sway gain frozen at each respawn: 0.7 + 0.6 s, in [0.7, 1.3]; 1 at the default. */
export function leafSwayGain(s: number): number {
  return 0.7 + 0.6 * strengthOf(s);
}

// ---------------------------------------------------------------------------
// Pollen motes
// ---------------------------------------------------------------------------

/** Max of ground or water over a 3x3 grid spanning the mote's xz motion box. */
function moteGroundMax(bx: number, bz: number): number {
  let h = -Infinity;
  for (let i = -1; i <= 1; i++) {
    for (let j = -1; j <= 1; j++) h = Math.max(h, groundOrWater(bx + i * MOTE.ampX, bz + j * MOTE.ampZ));
  }
  return h;
}

/** 500 pollen motes hovering along the corridor band (over land or the creek). */
export function makeMotes(seed: number = FAUNA_SEEDS.motes): readonly MoteParams[] {
  const rng = mulberry32(seed);
  return placeWithRejection(
    FAUNA_COUNTS.motes,
    MOTE.attemptCap,
    rng,
    (r): MoteParams | null => {
      // Fixed draw order: 7 rng() calls per attempt.
      const [bx, bz] = bandCandidate(r);
      const ua = r();
      const lift = MOTE.liftMin + (MOTE.liftMax - MOTE.liftMin) * r();
      const a = TAU * r();
      const b = TAU * r();
      const c = TAU * r();
      if (Math.abs(bx) > HALF_WORLD - MOTE.ampX || Math.abs(bz) > HALF_WORLD - MOTE.ampZ) return null;
      if (!(ua < bandDensity(bx, bz))) return null;
      return { bx, by: moteGroundMax(bx, bz) + lift, bz, a, b, c };
    },
    'mote',
  );
}

/** Pollen mote position at motion time t. */
export function motePosition(p: MoteParams, t: number): Vec3 {
  return {
    x: p.bx + MOTE.ampX * Math.sin(MOTE.freqX * t + p.a),
    y: p.by + MOTE.ampY * Math.sin(MOTE.freqY * t + p.b),
    z: p.bz + MOTE.ampZ * Math.cos(MOTE.freqZ * t + p.c),
  };
}

// ---------------------------------------------------------------------------
// Fireflies
// ---------------------------------------------------------------------------

export const FIREFLY_COUNT = 64;
/** Upper bound on firefly speed, world units per motion-second. */
export const FIREFLY_MAX_SPEED = 0.3;

export interface FireflyParams {
  bx: number;
  by: number;
  bz: number; // base position
  a: number;
  b: number;
  c: number; // phases of the x, y, z oscillations
  blinkHz: number; // blink frequency, per motion-second
  blinkPhase: number;
}

/**
 * Fireflies: low hovering points along the corridor band (over land or the creek).
 * Speed <= sqrt((0.9 * 0.19)^2 + (0.3 * 0.31)^2 + (0.9 * 0.17)^2) = 0.248 <= FIREFLY_MAX_SPEED.
 * `by` lifts from the max of ground or water over a 3x3 grid spanning the +/-0.9 xz motion box,
 * so every reachable xz point is within 0.636 of a grid sample: with slope <= 0.5 the clearance
 * is at least 0.8 - 0.3 - 0.318 = 0.18 on any terrain.
 */
export const FIREFLY = Object.freeze({
  liftMin: 0.8,
  liftMax: 2.0,
  attemptCap: 40,
  ampX: 0.9,
  ampY: 0.3,
  ampZ: 0.9,
  freqX: 0.19,
  freqY: 0.31,
  freqZ: 0.17,
  blinkHzMin: 0.15,
  blinkHzMax: 0.4,
  /** Raw blink 0.5 + 0.5 sin is shaped by smoothstep(glowLow, 1, raw): dark most of the cycle. */
  glowLow: 0.4,
} as const);

function fireflyGroundMax(bx: number, bz: number): number {
  let h = -Infinity;
  for (let i = -1; i <= 1; i++) {
    for (let j = -1; j <= 1; j++) h = Math.max(h, groundOrWater(bx + i * FIREFLY.ampX, bz + j * FIREFLY.ampZ));
  }
  return h;
}

/** 64 fireflies along the corridor band, deterministic per seed. */
export function makeFireflies(seed: number = FAUNA_SEEDS.fireflies): readonly FireflyParams[] {
  const rng = mulberry32(seed);
  return placeWithRejection(
    FIREFLY_COUNT,
    FIREFLY.attemptCap,
    rng,
    (r): FireflyParams | null => {
      // Fixed draw order: 9 rng() calls per attempt.
      const [bx, bz] = bandCandidate(r);
      const ua = r();
      const lift = FIREFLY.liftMin + (FIREFLY.liftMax - FIREFLY.liftMin) * r();
      const a = TAU * r();
      const b = TAU * r();
      const c = TAU * r();
      const blinkHz = FIREFLY.blinkHzMin + (FIREFLY.blinkHzMax - FIREFLY.blinkHzMin) * r();
      const blinkPhase = TAU * r();
      if (Math.abs(bx) > HALF_WORLD - FIREFLY.ampX || Math.abs(bz) > HALF_WORLD - FIREFLY.ampZ) return null;
      if (!(ua < bandDensity(bx, bz))) return null;
      return { bx, by: fireflyGroundMax(bx, bz) + lift, bz, a, b, c, blinkHz, blinkPhase };
    },
    'firefly',
  );
}

/** Firefly position and glow (in [0, 1]) at motion time t. */
export function fireflyState(p: FireflyParams, t: number): { pos: Vec3; glow: number } {
  const pos: Vec3 = {
    x: p.bx + FIREFLY.ampX * Math.sin(FIREFLY.freqX * t + p.a),
    y: p.by + FIREFLY.ampY * Math.sin(FIREFLY.freqY * t + p.b),
    z: p.bz + FIREFLY.ampZ * Math.cos(FIREFLY.freqZ * t + p.c),
  };
  const raw = 0.5 + 0.5 * Math.sin(TAU * p.blinkHz * t + p.blinkPhase);
  const glow = Number.isFinite(raw) ? clamp01(smoothstep(FIREFLY.glowLow, 1, raw)) : 0;
  return { pos, glow };
}
