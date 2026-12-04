/**
 * Sky brightness proxy (spec 06, PMREM re-bake): the upward irradiance of the three r187 `Sky`
 * dome (Preetham scattering without clouds or the sun disc), including the spec 06 sky gain and
 * night floor, over a fixed set of directions on the unit sphere.
 *
 * The environment map is re-baked stepwise (at most every 0.5 s). Between bakes the controller
 * scales `scene.environmentIntensity` by proxy(now) / proxy(baked), so the environment term
 * follows the sky continuously and a bake swaps in a map of about the same brightness instead of
 * a visible step. Pure and deterministic: no `three` or DOM imports.
 */
import type { Rgb, SkyParams } from './environmentLook';

// Constants of three r187 examples/jsm/objects/Sky.js.
const TOTAL_RAYLEIGH: Rgb = [5.804542996261093e-6, 1.3562911419845635e-5, 3.0265902468824876e-5];
const MIE_CONST: Rgb = [1.8399918514433978e14, 2.7798023919660528e14, 4.0790479543861094e14];
const CUTOFF_ANGLE = 1.6110731556870734;
const STEEPNESS = 1.5;
const EE = 1000;
const RAYLEIGH_ZENITH_LENGTH = 8.4e3;
const MIE_ZENITH_LENGTH = 1.25e3;
const THREE_OVER_SIXTEENPI = 0.05968310365946075;
const ONE_OVER_FOURPI = 0.07957747154594767;
const SKY_TINT: Rgb = [0, 0.0003, 0.00075];

const SUN_ANGULAR_DIAMETER_COS = 0.999956676946448443553574619906976478926848692873900859324;
/**
 * Share of the ideal sun-disc energy the environment capture keeps (measured: the 256² cube
 * capture of the 0.53° disc kept about 92 % at the default sun). The soft capture disc in
 * `skyLighting.ts` uses the same share, so the default environment is unchanged.
 */
export const SUN_DISC_CAPTURE_ENERGY = 0.92;
const SUN_DISC_GAIN = 760 * SUN_DISC_CAPTURE_ENERGY;
const SUN_DISC_CAP = 80;
/** Solid angle of the lit cap (the shader ramps the edge over 1 / 50000 in cos θ; half of it counted). */
const SUN_DISC_SOLID_ANGLE = 2 * Math.PI * (1 - SUN_ANGULAR_DIAMETER_COS - 1 / 100000);

/**
 * Weight of the whole-sphere mean against the upward irradiance: grass blades, leaves and trunks
 * face sideways and see the horizon glow as much as the zenith.
 */
export const SPHERE_WEIGHT = 1;

/** Number of sample directions (Fibonacci sphere; the lower half only matters through y <= 0 weights of 0). */
export const SKY_PROXY_SAMPLES = 96;

/** Fibonacci-sphere directions, fixed at module load (x, y, z per sample). */
const DIRS: Float64Array = (() => {
  const out = new Float64Array(SKY_PROXY_SAMPLES * 3);
  const golden = Math.PI * (3 - Math.sqrt(5));
  for (let i = 0; i < SKY_PROXY_SAMPLES; i++) {
    const y = 1 - (2 * (i + 0.5)) / SKY_PROXY_SAMPLES;
    const r = Math.sqrt(Math.max(0, 1 - y * y));
    const a = golden * i;
    out[i * 3] = r * Math.cos(a);
    out[i * 3 + 1] = y;
    out[i * 3 + 2] = r * Math.sin(a);
  }
  return out;
})();

const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);

/**
 * Rec. 709 luminance irradiance (over π) on an upward normal from the patched Sky output before
 * tone mapping, i.e. the cosine-weighted mean of
 * `texColor * gain + floor * (1.8 - 0.8 * clamp(dir.y, 0, 1))`. Finite and >= 0 for finite input;
 * non-finite input gives 0.
 */
export function skyBrightness(p: SkyParams, gain: number, floor: Rgb): number {
  const sx = p.sunDir[0];
  const sy = p.sunDir[1];
  const sz = p.sunDir[2];
  const sl = Math.hypot(sx, sy, sz);
  if (!(sl > 0) || !Number.isFinite(sl)) return 0;
  const ux = sx / sl;
  const uy = sy / sl;
  const uz = sz / sl;

  // Vertex stage (per sun direction).
  const zc = clamp(uy, -1, 1);
  const sunE = EE * Math.max(0, 1 - Math.exp(-(CUTOFF_ANGLE - Math.acos(zc)) / STEEPNESS));
  const sunfade = 1 - clamp(1 - Math.exp(sy / 450000), 0, 1);
  const rayleighCoef = p.rayleigh - (1 - sunfade);
  const mieC = 0.434 * (0.2 * p.turbidity * 10e-18);
  const bR0 = TOTAL_RAYLEIGH[0] * rayleighCoef;
  const bR1 = TOTAL_RAYLEIGH[1] * rayleighCoef;
  const bR2 = TOTAL_RAYLEIGH[2] * rayleighCoef;
  const bM0 = mieC * MIE_CONST[0] * p.mieCoefficient;
  const bM1 = mieC * MIE_CONST[1] * p.mieCoefficient;
  const bM2 = mieC * MIE_CONST[2] * p.mieCoefficient;
  const g = p.mieDirectionalG;
  const g2 = g * g;
  const horizonMix = clamp(Math.pow(1 - uy, 5), 0, 1);

  let sum = 0;
  let sumAll = 0;
  for (let i = 0; i < SKY_PROXY_SAMPLES; i++) {
    const dx = DIRS[i * 3]!;
    const dy = DIRS[i * 3 + 1]!;
    const dz = DIRS[i * 3 + 2]!;
    const zenith = Math.acos(Math.max(0, dy));
    const inv = 1 / (Math.cos(zenith) + 0.15 * Math.pow(93.885 - (zenith * 180) / Math.PI, -1.253));
    const sR = RAYLEIGH_ZENITH_LENGTH * inv;
    const sM = MIE_ZENITH_LENGTH * inv;
    const cosT = dx * ux + dy * uy + dz * uz;
    const c = cosT * 0.5 + 0.5;
    const rPhase = THREE_OVER_SIXTEENPI * (1 + c * c);
    const mPhase = (ONE_OVER_FOURPI * (1 - g2)) / Math.pow(1 - 2 * g * cosT + g2, 1.5);
    let y = 0;
    for (let k = 0; k < 3; k++) {
      const bR = k === 0 ? bR0 : k === 1 ? bR1 : bR2;
      const bM = k === 0 ? bM0 : k === 1 ? bM1 : bM2;
      const fex = Math.exp(-(bR * sR + bM * sM));
      const ratio = bR + bM > 0 ? (bR * rPhase + bM * mPhase) / (bR + bM) : 0;
      const base = Math.max(0, sunE * ratio);
      let lin = Math.pow(base * (1 - fex), 1.5);
      lin *= 1 + (Math.pow(base * fex, 0.5) - 1) * horizonMix;
      const tex = (lin + 0.1 * fex) * 0.04 + SKY_TINT[k]!;
      const v = tex * gain + floor[k]! * (1.8 - 0.8 * clamp(dy, 0, 1));
      y += (k === 0 ? 0.2126 : k === 1 ? 0.7152 : 0.0722) * v;
    }
    sum += y * Math.max(0, dy);
    sumAll += y;
  }
  // The sun disc: tiny but up to 760 * 80 bright, so it dominates the map's mean by day. Its
  // share of the sphere is the cap solid angle (minus the soft edge) over 4π, seen through the
  // extinction along the sun direction.
  let disc = 0;
  {
    const zenith = Math.acos(Math.max(0, uy));
    const inv = 1 / (Math.cos(zenith) + 0.15 * Math.pow(93.885 - (zenith * 180) / Math.PI, -1.253));
    const sR = RAYLEIGH_ZENITH_LENGTH * inv;
    const sM = MIE_ZENITH_LENGTH * inv;
    const f0 = Math.exp(-(bR0 * sR + bM0 * sM));
    const f1 = Math.exp(-(bR1 * sR + bM1 * sM));
    const f2 = Math.exp(-(bR2 * sR + bM2 * sM));
    const d = (v: number): number => SUN_DISC_GAIN * Math.min(sunE * v, SUN_DISC_CAP);
    disc = (0.2126 * d(f0) + 0.7152 * d(f1) + 0.0722 * d(f2)) * gain * SUN_DISC_SOLID_ANGLE;
  }
  // Irradiance on an upward normal over π: a uniform sky of luminance L gives L.
  const up = ((4 * Math.PI * sum) / SKY_PROXY_SAMPLES + disc * Math.max(0, uy)) / Math.PI;
  const all = sumAll / SKY_PROXY_SAMPLES + disc / (4 * Math.PI);
  const mean = (1 - SPHERE_WEIGHT) * up + SPHERE_WEIGHT * all;
  return Number.isFinite(mean) && mean > 0 ? mean : 0;
}

/** Bounds of the environment-intensity compensation between two bakes. */
export const ENV_COMP_MIN = 0.2;
export const ENV_COMP_MAX = 5;

/**
 * Compensation factor proxy(now) / proxy(baked), clamped to [0.2, 5]; exactly 1 when both
 * brightnesses are equal, and 1 when the baked brightness is 0 or non-finite.
 */
export function envCompensation(bakedBrightness: number, nowBrightness: number): number {
  if (!(bakedBrightness > 0) || !Number.isFinite(bakedBrightness) || !Number.isFinite(nowBrightness)) return 1;
  if (nowBrightness === bakedBrightness) return 1;
  return clamp(nowBrightness / bakedBrightness, ENV_COMP_MIN, ENV_COMP_MAX);
}
