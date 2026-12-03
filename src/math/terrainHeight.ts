/**
 * Deterministic heightfield for Little Nature.
 * Pure math: no three.js or DOM imports.
 */

export const WORLD_SIZE = 240;
export const CARVE_DEPTH = 1.15;
export const WATER_Y = -0.35;
export const WATER_HALF_WIDTH = 2.2;

// Creek meander (K2/K1 irrational-ish so the path does not repeat)
export const A1 = 9.0;
export const K1 = 0.031;
export const P1 = 1.3;
export const A2 = 3.2;
export const K2 = 0.0773;
export const P2 = 4.1;

// Carve half-width (smooth falloff)
export const CARVE_W = 5.0;

// Bank ridge
export const BANK_SIGMA = 3.2;
export const BANK_OFFSET = 4.6;
export const BANK_AMP = 0.28;

// Flatten ramp near the creek
export const FLAT_R0 = 3.0;
export const FLAT_R1 = 16.0;

// Rolling hills amplitude
export const ROLL_AMP = 3.2;

// Valley walls: ground rises away from the creek
export const VALLEY_AMP = 4.5;
export const VALLEY_R0 = 3.0;
export const VALLEY_R1 = 30.0;

const ROLL_OCTAVES = 4;
const ROLL_BASE_FREQ = 0.018;

export function smoothstep(a: number, b: number, t: number): number {
  const u = Math.min(Math.max((t - a) / (b - a), 0), 1);
  return u * u * (3 - 2 * u);
}

/** Creek centerline x at depth z. */
export function cxOf(z: number): number {
  return A1 * Math.sin(K1 * z + P1) + A2 * Math.sin(K2 * z + P2);
}

/** Normalized 4-octave rolling hills, |result| <= ROLL_AMP. */
function rolling(x: number, z: number): number {
  let sum = 0;
  let amp = 1;
  let freq = ROLL_BASE_FREQ;
  let norm = 0;
  for (let i = 0; i < ROLL_OCTAVES; i++) {
    sum += amp * Math.sin(freq * x * 1.0 + 1.7 * i) * Math.cos(freq * z * 1.13 + 2.3 * i);
    norm += amp;
    amp *= 0.5;
    freq *= 2.03;
  }
  return (ROLL_AMP * sum) / norm;
}

/** Carve depth at lateral distance d: CARVE_DEPTH at d=0, 0 for d >= CARVE_W. */
export function carveOf(d: number): number {
  return CARVE_DEPTH * (1 - smoothstep(0, CARVE_W, d));
}

/** Valley rise at lateral distance d: 0 for d <= VALLEY_R0, VALLEY_AMP for d >= VALLEY_R1. */
export function valleyOf(d: number): number {
  return VALLEY_AMP * smoothstep(VALLEY_R0, VALLEY_R1, d);
}

/** Lateral distance from (x, z) to the creek centerline. */
export function distanceToCreek(x: number, z: number): number {
  return Math.abs(x - cxOf(z));
}

/** Terrain height at (x, z). */
export function terrainH(x: number, z: number): number {
  const d = distanceToCreek(x, z);
  const flat = smoothstep(FLAT_R0, FLAT_R1, d);
  const bank = BANK_AMP * Math.exp(-((d - BANK_OFFSET) ** 2) / (2 * BANK_SIGMA ** 2));
  return rolling(x, z) * flat - carveOf(d) + bank + valleyOf(d);
}

/** True iff (x, z) is inside the world and clear of the water by minClearance. */
export function isVegetationAllowed(x: number, z: number, minClearance: number): boolean {
  const half = WORLD_SIZE / 2;
  if (Math.abs(x) > half || Math.abs(z) > half) return false;
  return distanceToCreek(x, z) >= WATER_HALF_WIDTH + minClearance;
}
