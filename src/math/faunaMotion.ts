/**
 * Seeded ambient fauna motion for Little Nature: butterflies, falling leaves and pollen motes.
 * All poses take motion time `t` (from a MotionClock), so a motion scale of 0 freezes all fauna.
 * Pure math: no three.js or DOM imports.
 */
import { mulberry32 } from './prng';
import { cxOf, terrainH, isVegetationAllowed, smoothstep, WATER_Y, WORLD_SIZE } from './terrainHeight';
import { corridorDistance } from './cameraCorridor';
import {
  placeWithRejection,
  srgbHexToLinear,
  GRASS_CENTER,
  GRASS_RADIUS,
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

export const FAUNA_COUNTS = Object.freeze({ butterflies: 6, leaves: 60, motes: 400 } as const);

/** Upper bounds on speed, in world units per motion-second. */
export const BUTTERFLY_MAX_SPEED = 1.1;
export const LEAF_MAX_SPEED = 1.0;
export const MOTE_MAX_SPEED = 0.2;

export const FAUNA_SEEDS = Object.freeze({
  butterflies: 0xb7e2f1,
  leaves: 0x1eaf05,
  motes: 0x9011e7,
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

/** Pollen motes: speed <= sqrt(0.104^2 + 0.084^2 + 0.088^2) = 0.16. */
export const MOTE = Object.freeze({
  zMin: -60,
  zMax: 30,
  lateral: 14, // |bx - cxOf(bz)| <= 14
  liftMin: 1.0,
  liftMax: 3.5, // by = max(terrainH, WATER_Y) + [1.0, 3.5]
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
const groundOrWater = (x: number, z: number): number => Math.max(terrainH(x, z), WATER_Y);

// ---------------------------------------------------------------------------
// Butterflies
// ---------------------------------------------------------------------------

/** 6 butterflies circling slow figure-8s over the meadow, clear of the creek and the corridor. */
export function makeButterflies(seed: number = FAUNA_SEEDS.butterflies): readonly ButterflyParams[] {
  const rng = mulberry32(seed);
  return placeWithRejection(
    FAUNA_COUNTS.butterflies,
    BUTTERFLY.attemptCap,
    rng,
    (r): ButterflyParams | null => {
      // Fixed draw order: 7 rng() calls per attempt.
      const rad = GRASS_RADIUS * Math.sqrt(r());
      const th = TAU * r();
      const heading = TAU * r();
      const omega = BUTTERFLY.omegaMin + (BUTTERFLY.omegaMax - BUTTERFLY.omegaMin) * r();
      const phase = TAU * r();
      const tintIdx = Math.min(BUTTERFLY_TINTS.length - 1, Math.floor(r() * BUTTERFLY_TINTS.length));
      const jit = 0.9 + 0.1 * r();
      const cx = GRASS_CENTER[0] + rad * Math.cos(th);
      const cz = GRASS_CENTER[1] + rad * Math.sin(th);
      if (!isVegetationAllowed(cx, cz, BUTTERFLY.clearance)) return null;
      if (corridorDistance(cx, cz) < BUTTERFLY.corridorMin) return null;
      const base = srgbHexToLinear(BUTTERFLY_TINTS[tintIdx]!);
      const tint: RGB = [clamp01(base[0] * jit), clamp01(base[1] * jit), clamp01(base[2] * jit)];
      return {
        cx,
        cy: terrainH(cx, cz) + BUTTERFLY.lift,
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
): [number, number] {
  const sway = LEAF.swayAmp * (Math.sin(LEAF.swayFreq * tau + phase) - Math.sin(phase));
  return [driftX * tau + sway * Math.cos(swayAxis), driftZ * tau + sway * Math.sin(swayAxis)];
}

/** 60 leaves that detach from the lower hemisphere of tree clusters and drift down. */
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
 * scale fade, 0 at the wrap point so the respawn never pops.
 */
export function leafPose(p: LeafParams, t: number): { pos: Vec3; spin: number; envelope: number; cycle: number } {
  const f = (t + p.offset) / p.period;
  const cycle = Math.floor(f);
  let u = f - cycle;
  if (!(u >= 0 && u < 1)) u = 0;
  const tau = u * p.period;
  const [hx, hz] = leafHorizontal(p.driftX, p.driftZ, p.swayAxis, p.phase, tau);
  const pos: Vec3 = { x: p.x0 + hx, y: p.y0 - u * (p.y0 - p.yEnd), z: p.z0 + hz };
  const envelope = smoothstep(0, LEAF.fadeIn, u) * (1 - smoothstep(LEAF.fadeOutStart, 1, u));
  return { pos, spin: p.spin * tau + p.phase, envelope, cycle };
}

// ---------------------------------------------------------------------------
// Pollen motes
// ---------------------------------------------------------------------------

/** 400 pollen motes hovering over the creek corridor. */
export function makeMotes(seed: number = FAUNA_SEEDS.motes): readonly MoteParams[] {
  const rng = mulberry32(seed);
  const out: MoteParams[] = [];
  for (let i = 0; i < FAUNA_COUNTS.motes; i++) {
    // Fixed draw order: 6 rng() calls per mote.
    const bz = MOTE.zMin + (MOTE.zMax - MOTE.zMin) * rng();
    const bx = cxOf(bz) + MOTE.lateral * (2 * rng() - 1);
    const by = groundOrWater(bx, bz) + MOTE.liftMin + (MOTE.liftMax - MOTE.liftMin) * rng();
    out.push({ bx, by, bz, a: TAU * rng(), b: TAU * rng(), c: TAU * rng() });
  }
  return out;
}

/** Pollen mote position at motion time t. */
export function motePosition(p: MoteParams, t: number): Vec3 {
  return {
    x: p.bx + MOTE.ampX * Math.sin(MOTE.freqX * t + p.a),
    y: p.by + MOTE.ampY * Math.sin(MOTE.freqY * t + p.b),
    z: p.bz + MOTE.ampZ * Math.cos(MOTE.freqZ * t + p.c),
  };
}
