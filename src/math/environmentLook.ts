/**
 * Environment look (spec 06): the pure map from the environment state to the visual parameters
 * the scene applies (lights, sky, fog, exposure, night and weather elements, wind gains), plus the
 * exposure compositor, the PMREM re-bake throttle, the environment audio inputs, the wet-material
 * map and the star field. Pure and deterministic: no `three` or DOM imports.
 *
 * Colors are linear RGB, converted from sRGB hex with the same transfer function as three r187
 * `ColorManagement`, so the default look reproduces `new Color(hex)` exactly.
 */
import { H_GOLDEN, createEnvironmentModel, wrapHours, type EnvironmentState } from './environment';
import type { EnvAudio } from './audioMath';
import { windLevelFactor } from './audioMath';
import { windAmpGain, windRate } from './motion';
import { MB_EXPOSURE_BASELINE } from './microBreak';
import { mulberry32 } from './prng';

export type { EnvAudio } from './audioMath';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Linear RGB, each channel in [0, 1] (treeline tint in [0, 1.25]). */
export type Rgb = [number, number, number];
export type Vec3 = [number, number, number];

export interface SkyParams {
  turbidity: number;
  rayleigh: number;
  mieCoefficient: number;
  mieDirectionalG: number;
  cloudCoverage: number;
  cloudDensity: number;
  /** Unit vector, the Sky `sunPosition`. */
  sunDir: Vec3;
}

/** Mutable, preallocated, written in place by `deriveLook`. */
export interface EnvironmentLook {
  sunElevationDeg: number;
  sunAzimuthDeg: number;
  /** Unit; sun or moon. */
  keyDir: Vec3;
  keyIsMoon: boolean;
  keyIntensity: number;
  keyColor: Rgb;
  shadowIntensity: number;
  hemiIntensity: number;
  hemiSky: Rgb;
  hemiGround: Rgb;
  fogColor: Rgb;
  fogDensity: number;
  exposure: number;
  envIntensity: number;
  waterEnvIntensity: number;
  sky: SkyParams;
  /** Multiplier on the Sky dome radiance (before tone mapping); 1 by clear day. */
  skyGain: number;
  /** Additive linear night and twilight glow on the Sky dome (before tone mapping); 0 by day. */
  skyFloor: Rgb;
  cloudTimeRate: number;
  starVisibility: number;
  fireflyVisibility: number;
  daylight: number;
  treelineTint: Rgb;
  rimColor: Rgb;
  rainStreakAlpha: number;
  rippleStrength: number;
  wetness: number;
  windAmpGain: number;
  windRate: number;
}

/** Wet-look parameters of one material class: roughness drop at wetness 1 and its floor. */
export interface WetMaterialLook {
  readonly roughnessDelta: number;
  readonly albedo: number;
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const DEG2RAD = Math.PI / 180; // same as three MathUtils.DEG2RAD
const RAD2DEG = 180 / Math.PI;

export const ELEV_MAX_DEG = 62;
/** Keyframe elevations in degrees. */
export const ELEV_KEYS: readonly number[] = Object.freeze([-18, -10, -5, 0, 6, 16, 35, 62]);
/** At or below this sun elevation the moon is the key light. */
export const KEY_SWITCH_ELEV = -5;

export const SUN_AZ_GOLDEN_DEG = 215;
export const SUN_AZ_RATE_DEG_PER_H = 15;

export const MOON_INTENSITY = 0.35;
export const MOON_ELEV_DEG = 38;
export const MOON_AZ_DEG = 35;
export const MOON_COLOR = 0x9fb4d8;

export const EXPOSURE_FINAL_MIN = 0.05;
export const EXPOSURE_FINAL_MAX = 1.0;
export const EXPOSURE_ENV_MIN = 0.68;
export const EXPOSURE_ENV_MAX = 0.85;

export const FOG_DENSITY_BASE = 0.0065;
export const ENV_INTENSITY_DEFAULT = 0.35;
export const WATER_ENV_INTENSITY_DEFAULT = 0.22;
export const MIE_DIRECTIONAL_G = 0.82;
export const RAIN_STREAK_ALPHA_MAX = 0.32;
export const TREELINE_TINT_MAX = 1.25;

export const REBAKE = Object.freeze({
  sunDeg: 1.0,
  turbidity: 0.2,
  rayleigh: 0.05,
  mie: 0.0005,
  cloud: 0.03,
  minIntervalS: 0.5,
} as const);

/** Albedo darkening at wetness 1 (12 %). */
export const WET_ALBEDO_DARKEN = 0.12;
/** Wet-look roughness parameters per material class (Requirement 9.5). */
export const WET_ROUGHNESS = Object.freeze({
  terrain: Object.freeze({ base: 0.95, delta: 0.25, floor: 0.7 }),
  rock: Object.freeze({ delta: 0.3, floor: 0.35 }),
  bark: Object.freeze({ delta: 0.2, floor: 0 }),
} as const);

/**
 * Keyframe tables over `ELEV_KEYS` (design E4). Colors are sRGB hex; scalars are used as is.
 * The 16° column equals today's constants.
 */
export const KEYFRAMES = Object.freeze({
  sunIntensity: Object.freeze([0, 0, 0, 0.75, 0.9, 2.4, 3.0, 3.2]),
  moonIntensity: Object.freeze([0.35, 0.3, 0, 0, 0, 0, 0, 0]),
  hemiIntensity: Object.freeze([0.95, 0.95, 1.0, 1.0, 0.8, 0.9, 0.95, 1.0]),
  exposure: Object.freeze([0.85, 0.85, 0.85, 0.83, 0.74, 0.72, 0.69, 0.68]),
  envIntensity: Object.freeze([0.17, 0.18, 0.2, 0.17, 0.24, 0.35, 0.38, 0.4]),
  turbidity: Object.freeze([4, 4, 5, 6, 5, 4, 3, 2.5]),
  rayleigh: Object.freeze([1.5, 1.5, 2.5, 3.0, 2.6, 2.2, 1.8, 1.6]),
  mie: Object.freeze([0.006, 0.006, 0.008, 0.009, 0.007, 0.006, 0.005, 0.004]),
  sunColor: Object.freeze([0xff7a45, 0xff7a45, 0xff7a45, 0xff8a50, 0xffb070, 0xffd9a8, 0xffeedd, 0xfff4e6]),
  hemiSky: Object.freeze([0x6680b0, 0x6a80ae, 0x7a88b8, 0x9aa4c8, 0xa6bce0, 0xa9c8f0, 0xb0d0f4, 0xb4d4f5]),
  hemiGround: Object.freeze([0x283040, 0x2a3238, 0x323a2c, 0x4a5a32, 0x566f38, 0x5c7a3c, 0x5f7f3e, 0x627f40]),
  fogColor: Object.freeze([0x1c2640, 0x343e5c, 0x525a78, 0x8f8a8c, 0xb0b49c, 0xb9c9a8, 0xc0d0b4, 0xc4d4bc]),
  /**
   * Night and twilight sky glow, linear RGB added to the Sky dome before tone mapping (the
   * Preetham sky is black once the sun is 2.3° below the horizon). 0 from 6° up, so the default
   * look is unchanged.
   */
  skyFloorR: Object.freeze([0.017, 0.05, 0.11, 0.12, 0, 0, 0, 0]),
  skyFloorG: Object.freeze([0.028, 0.06, 0.115, 0.12, 0, 0, 0, 0]),
  skyFloorB: Object.freeze([0.07, 0.115, 0.18, 0.17, 0, 0, 0, 0]),
});

/** Weight of the mix of the fog color toward gray at full mist factor. */
export const MIST_FOG_MIX = 0.8;
/** Mist gray as a multiple of the fog luminance (below 1: mist reads soft gray, not white). */
export const MIST_FOG_GRAY = 0.55;
/** Fog color dimming at full overcast factor (an overcast or rainy day reads dimmer than clear). */
export const FOG_OVERCAST_DIM = 0.25;
/** Sky dome gain lost at full overcast factor (rain and overcast read dimmer than a clear day). */
export const SKY_GAIN_OVERCAST = 0.55;
/** Sky dome gain lost at full mist factor. */
export const SKY_GAIN_MIST = 0.35;
/** Lowest sky dome gain. */
export const SKY_GAIN_MIN = 0.3;
/** Exposure change per unit overcast factor (multiplier 1 + k O). */
export const EXPOSURE_OVERCAST_K = 0;
/** Environment intensity lost per unit overcast factor (multiplier 1 - k O). */
export const ENV_INTENSITY_OVERCAST_K = 0.5;

/** Today's fog color (the treeline tint reference). */
export const FOG_DEFAULT_HEX = 0xb9c9a8;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);
const clamp01 = (v: number): number => (Number.isFinite(v) ? clamp(v, 0, 1) : 0);

/** Hermite smoothstep of x between edges a < b. */
function smoothstep(a: number, b: number, x: number): number {
  const t = clamp((x - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
}

/** sRGB channel to linear, identical to three r187 `SRGBToLinear`. */
function srgbToLinear(c: number): number {
  return c < 0.04045 ? c * 0.0773993808 : Math.pow(c * 0.9478672986 + 0.0521327014, 2.4);
}

/** sRGB hex to linear RGB, matching `new Color(hex)` under three's default color management. */
export function srgbHexToLinear(hex: number): Rgb {
  return [
    srgbToLinear(((hex >> 16) & 255) / 255),
    srgbToLinear(((hex >> 8) & 255) / 255),
    srgbToLinear((hex & 255) / 255),
  ];
}

/** Per-channel linear tables: [r[], g[], b[]]. */
type ChannelTables = readonly [readonly number[], readonly number[], readonly number[]];
function linearTables(hexes: readonly number[]): ChannelTables {
  const lin = hexes.map(srgbHexToLinear);
  return [lin.map((c) => c[0]), lin.map((c) => c[1]), lin.map((c) => c[2])];
}

const SUN_LIN = linearTables(KEYFRAMES.sunColor);
const HEMI_SKY_LIN = linearTables(KEYFRAMES.hemiSky);
const HEMI_GROUND_LIN = linearTables(KEYFRAMES.hemiGround);
const FOG_LIN = linearTables(KEYFRAMES.fogColor);
const MOON_LIN: Rgb = srgbHexToLinear(MOON_COLOR);
const FOG_DEFAULT_LIN: Rgb = srgbHexToLinear(FOG_DEFAULT_HEX);

function setDirection(out: Vec3, elevDeg: number, azDeg: number): Vec3 {
  // Vector3.setFromSphericalCoords(1, phi = 90° - e, theta = az).
  const phi = (90 - elevDeg) * DEG2RAD;
  const theta = azDeg * DEG2RAD;
  const s = Math.sin(phi);
  out[0] = s * Math.sin(theta);
  out[1] = Math.cos(phi);
  out[2] = s * Math.cos(theta);
  return out;
}

const MOON_DIR: Vec3 = setDirection([0, 0, 0], MOON_ELEV_DEG, MOON_AZ_DEG);

function keyframeRgbInto(out: Rgb, e: number, t: ChannelTables): Rgb {
  out[0] = keyframe(e, t[0]);
  out[1] = keyframe(e, t[1]);
  out[2] = keyframe(e, t[2]);
  return out;
}

/** Rec. 709 luminance of a linear color. */
const luminance = (c: Rgb): number => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];

/** Mixes each channel toward the color's luminance by k in [0, 1]; k = 0 leaves it unchanged. */
function desaturateInPlace(c: Rgb, k: number): Rgb {
  if (k <= 0) return c;
  const y = luminance(c);
  for (let i = 0; i < 3; i++) c[i] = clamp(c[i]! + (y - c[i]!) * k, 0, 1);
  return c;
}

function copyRgb(out: Rgb, src: Rgb): Rgb {
  out[0] = src[0];
  out[1] = src[1];
  out[2] = src[2];
  return out;
}

// ---------------------------------------------------------------------------
// Sun path and keyframes
// ---------------------------------------------------------------------------

/** Sun elevation 62° sin(π (h - 6) / 12); non-finite hours use the golden hour. */
export function sunElevationDeg(hours: number): number {
  const w = wrapHours(hours);
  const h = Number.isFinite(w) ? w : H_GOLDEN;
  return ELEV_MAX_DEG * Math.sin((Math.PI * (h - 6)) / 12);
}

/** Sun azimuth 215° + 15° (h - H_GOLDEN), wrapped to [0, 360). Continuous across the 24 h wrap. */
export function sunAzimuthDeg(hours: number): number {
  const w = wrapHours(hours);
  const h = Number.isFinite(w) ? w : H_GOLDEN;
  let a = (SUN_AZ_GOLDEN_DEG + SUN_AZ_RATE_DEG_PER_H * (h - H_GOLDEN)) % 360;
  if (a < 0) a += 360;
  return a >= 360 ? 0 : a;
}

/** Unit direction for an elevation and azimuth; matches `Vector3.setFromSphericalCoords(1, 90° - e, az)`. */
export function directionFromAngles(elevDeg: number, azDeg: number, out?: Vec3): Vec3 {
  return setDirection(out ?? [0, 0, 0], elevDeg, azDeg);
}

/**
 * Smoothstep interpolation of `values` (one per `ELEV_KEYS` entry) at elevation `e`, clamped to
 * the key range. Returns each key value exactly at its elevation.
 */
export function keyframe(e: number, values: readonly number[]): number {
  const keys = ELEV_KEYS;
  const n = keys.length;
  if (!(e > keys[0]!)) return values[0]!; // also catches NaN
  if (e >= keys[n - 1]!) return values[n - 1]!;
  let i = 0;
  while (i < n - 2 && e >= keys[i + 1]!) i++;
  const a = values[i]!;
  const b = values[i + 1]!;
  const k0 = keys[i]!;
  const t = (e - k0) / (keys[i + 1]! - k0);
  if (t <= 0) return a;
  if (t >= 1) return b;
  return a + (b - a) * (t * t * (3 - 2 * t));
}

// ---------------------------------------------------------------------------
// Look
// ---------------------------------------------------------------------------

const rgb0 = (): Rgb => [0, 0, 0];

/** A preallocated look initialized to the default environment. */
export function createLook(): EnvironmentLook {
  const look: EnvironmentLook = {
    sunElevationDeg: 0,
    sunAzimuthDeg: 0,
    keyDir: [0, 1, 0],
    keyIsMoon: false,
    keyIntensity: 0,
    keyColor: rgb0(),
    shadowIntensity: 1,
    hemiIntensity: 0,
    hemiSky: rgb0(),
    hemiGround: rgb0(),
    fogColor: rgb0(),
    fogDensity: FOG_DENSITY_BASE,
    exposure: MB_EXPOSURE_BASELINE,
    envIntensity: ENV_INTENSITY_DEFAULT,
    waterEnvIntensity: WATER_ENV_INTENSITY_DEFAULT,
    sky: {
      turbidity: 4,
      rayleigh: 2.2,
      mieCoefficient: 0.006,
      mieDirectionalG: MIE_DIRECTIONAL_G,
      cloudCoverage: 0.4,
      cloudDensity: 0.4,
      sunDir: [0, 1, 0],
    },
    skyGain: 1,
    skyFloor: rgb0(),
    cloudTimeRate: 1,
    starVisibility: 0,
    fireflyVisibility: 0,
    daylight: 1,
    treelineTint: [1, 1, 1],
    rimColor: rgb0(),
    rainStreakAlpha: 0,
    rippleStrength: 0,
    wetness: 0,
    windAmpGain: 1,
    windRate: 1,
  };
  return deriveLook(createEnvironmentModel().state, look);
}

/**
 * Derives the look of a state into `out` (no allocation). Channel values are clamped to their
 * ranges and non-finite values are treated as 0 (hours: golden hour) so every output is finite and
 * inside the documented bounds.
 */
export function deriveLook(s: EnvironmentState, out: EnvironmentLook): EnvironmentLook {
  const hours = s.hours.value;
  const e = sunElevationDeg(hours);
  const az = sunAzimuthDeg(hours);
  const o = clamp01(s.overcast.value);
  const m = clamp01(s.mist.value);
  const r = clamp01(s.rain.value);
  const w = clamp01(s.wetness.value);
  const wind = clamp01(s.wind.value);
  const O = clamp01(o + 0.8 * r + 0.3 * m);
  const M = clamp01(m + 0.3 * r);

  out.sunElevationDeg = e;
  out.sunAzimuthDeg = az;

  // Sky sun direction (always the sun) and key light (sun or moon).
  const sunDir = setDirection(out.sky.sunDir, e, az);
  const keyIsMoon = e <= KEY_SWITCH_ELEV;
  out.keyIsMoon = keyIsMoon;
  if (keyIsMoon) {
    copyRgb(out.keyDir, MOON_DIR);
    out.keyIntensity = keyframe(e, KEYFRAMES.moonIntensity) * (1 - 0.7 * O);
    copyRgb(out.keyColor, MOON_LIN);
  } else {
    copyRgb(out.keyDir, sunDir);
    out.keyIntensity = keyframe(e, KEYFRAMES.sunIntensity) * (1 - 0.75 * O);
    keyframeRgbInto(out.keyColor, e, SUN_LIN);
  }
  desaturateInPlace(out.keyColor, 0.5 * O);
  out.shadowIntensity = 1 - 0.75 * O;

  // Hemisphere.
  out.hemiIntensity = keyframe(e, KEYFRAMES.hemiIntensity) * (1 + 0.15 * O);
  desaturateInPlace(keyframeRgbInto(out.hemiSky, e, HEMI_SKY_LIN), 0.55 * O);
  desaturateInPlace(keyframeRgbInto(out.hemiGround, e, HEMI_GROUND_LIN), 0.55 * O);

  // Fog: desaturate and dim with overcast, then mix toward a soft gray with mist.
  const fog = desaturateInPlace(keyframeRgbInto(out.fogColor, e, FOG_LIN), 0.5 * O);
  const fogDim = 1 - FOG_OVERCAST_DIM * O;
  for (let i = 0; i < 3; i++) fog[i] = fog[i]! * fogDim;
  const mk = MIST_FOG_MIX * M;
  if (mk > 0) {
    const g = Math.min(1, luminance(fog) * MIST_FOG_GRAY);
    for (let i = 0; i < 3; i++) fog[i] = clamp(fog[i]! + (g - fog[i]!) * mk, 0, 1);
  }
  out.fogDensity = FOG_DENSITY_BASE * (1 + 0.6 * O + 2.8 * M);

  // Exposure and environment.
  out.exposure = clamp(
    keyframe(e, KEYFRAMES.exposure) * (1 + EXPOSURE_OVERCAST_K * O),
    EXPOSURE_ENV_MIN,
    EXPOSURE_ENV_MAX,
  );
  out.envIntensity = keyframe(e, KEYFRAMES.envIntensity) * (1 - ENV_INTENSITY_OVERCAST_K * O);
  out.waterEnvIntensity = WATER_ENV_INTENSITY_DEFAULT * (out.envIntensity / ENV_INTENSITY_DEFAULT);

  // Sky uniforms.
  const sky = out.sky;
  sky.turbidity = keyframe(e, KEYFRAMES.turbidity) + 6 * O;
  sky.rayleigh = keyframe(e, KEYFRAMES.rayleigh) * (1 - 0.4 * O);
  sky.mieCoefficient = keyframe(e, KEYFRAMES.mie) * (1 + O);
  sky.mieDirectionalG = MIE_DIRECTIONAL_G;
  sky.cloudCoverage = Math.min(0.95, 0.4 + 0.5 * O + 0.1 * M);
  sky.cloudDensity = 0.4 + 0.4 * O;
  out.skyGain = Math.max(SKY_GAIN_MIN, 1 - SKY_GAIN_OVERCAST * O - SKY_GAIN_MIST * M);
  out.skyFloor[0] = keyframe(e, KEYFRAMES.skyFloorR);
  out.skyFloor[1] = keyframe(e, KEYFRAMES.skyFloorG);
  out.skyFloor[2] = keyframe(e, KEYFRAMES.skyFloorB);
  out.cloudTimeRate = 0.5 + 1.0 * wind;

  // Night and daylight elements.
  out.starVisibility = (1 - smoothstep(-12, -4, e)) * (1 - O) * (1 - M);
  out.fireflyVisibility = (1 - smoothstep(-8, -1, e)) * (1 - r);
  out.daylight = smoothstep(-4, 6, e) * (1 - r);

  // Unlit treeline tint and Low water rim.
  for (let i = 0; i < 3; i++) out.treelineTint[i] = clamp(fog[i]! / FOG_DEFAULT_LIN[i]!, 0, TREELINE_TINT_MAX);
  copyRgb(out.rimColor, out.hemiSky);

  // Weather.
  out.rainStreakAlpha = RAIN_STREAK_ALPHA_MAX * r;
  out.rippleStrength = r;
  out.wetness = w;

  // Wind.
  out.windAmpGain = windAmpGain(wind);
  out.windRate = windRate(wind);
  return out;
}

// ---------------------------------------------------------------------------
// Exposure, re-bake, audio, wet look, stars
// ---------------------------------------------------------------------------

/**
 * Final renderer exposure: clamp(env * rig / 0.72, 0.05, 1.0). Non-finite `rig` uses the rig
 * baseline 0.72 and non-finite `env` uses 0.72. Equals `env` exactly when `rig` is 0.72.
 */
export function composeExposure(envExposure: number, rigExposure: number): number {
  const env = Number.isFinite(envExposure) ? envExposure : MB_EXPOSURE_BASELINE;
  const rig = Number.isFinite(rigExposure) ? rigExposure : MB_EXPOSURE_BASELINE;
  return clamp(env * (rig / MB_EXPOSURE_BASELINE), EXPOSURE_FINAL_MIN, EXPOSURE_FINAL_MAX);
}

/** Angle in degrees between two (not necessarily unit) vectors; 0 for degenerate input. */
function angleDeg(a: Vec3, b: Vec3): number {
  const cx = a[1] * b[2] - a[2] * b[1];
  const cy = a[2] * b[0] - a[0] * b[2];
  const cz = a[0] * b[1] - a[1] * b[0];
  const dot = a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const ang = Math.atan2(Math.hypot(cx, cy, cz), dot) * RAD2DEG;
  return Number.isFinite(ang) ? ang : 0;
}

/**
 * True iff at least `REBAKE.minIntervalS` passed since the last bake and the sky moved past a
 * threshold, or the environment is settled and the baked sky differs from the current one at all.
 */
export function needsRebake(baked: SkyParams, now: SkyParams, sinceLastS: number, settled: boolean): boolean {
  if (!(sinceLastS >= REBAKE.minIntervalS)) return false; // also rejects NaN
  const ang = angleDeg(baked.sunDir, now.sunDir);
  const dT = Math.abs(now.turbidity - baked.turbidity);
  const dR = Math.abs(now.rayleigh - baked.rayleigh);
  const dM = Math.abs(now.mieCoefficient - baked.mieCoefficient);
  const dC = Math.abs(now.cloudCoverage - baked.cloudCoverage);
  const dD = Math.abs(now.cloudDensity - baked.cloudDensity);
  if (
    ang >= REBAKE.sunDeg ||
    dT >= REBAKE.turbidity ||
    dR >= REBAKE.rayleigh ||
    dM >= REBAKE.mie ||
    dC >= REBAKE.cloud ||
    dD >= REBAKE.cloud
  ) {
    return true;
  }
  if (!settled) return false;
  const dG = Math.abs(now.mieDirectionalG - baked.mieDirectionalG);
  const dirDiff =
    now.sunDir[0] !== baked.sunDir[0] || now.sunDir[1] !== baked.sunDir[1] || now.sunDir[2] !== baked.sunDir[2];
  return dirDiff || dT > 0 || dR > 0 || dM > 0 || dC > 0 || dD > 0 || dG > 0;
}

/** Mutable EnvAudio for callers that reuse one object per frame. */
export type MutableEnvAudio = { -readonly [K in keyof EnvAudio]: EnvAudio[K] };

/**
 * Environment audio inputs: windFactor 0.4 + 1.2 wind, rain, and night
 * 1 - smoothstep(-12°, -2°, sun elevation). Writes into `out` when given (no allocation).
 */
export function environmentAudio(s: EnvironmentState, out?: MutableEnvAudio): EnvAudio {
  const windFactor = windLevelFactor(clamp01(s.wind.value));
  const rain = clamp01(s.rain.value);
  const night = 1 - smoothstep(-12, -2, sunElevationDeg(s.hours.value));
  if (out) {
    out.windFactor = windFactor;
    out.rain = rain;
    out.night = night;
    return out;
  }
  return { windFactor, rain, night };
}

/**
 * Wet roughness: base lowered by `delta * wetness`, never below `floor` (and never above `base`).
 * Non-increasing in wetness; wetness is clamped to [0, 1].
 */
export function wetLook(wetness: number, base: number, delta: number, floor: number): number {
  const w = clamp01(wetness);
  const d = Number.isFinite(delta) ? Math.max(0, delta) : 0;
  const lo = Math.min(floor, base);
  return clamp(base - d * w, lo, base);
}

/** Albedo factor at a wetness: 1 - 0.12 wetness, in [0.88, 1]. */
export function wetAlbedo(wetness: number): number {
  return 1 - WET_ALBEDO_DARKEN * clamp01(wetness);
}

/** Minimum star elevation above the horizon. */
export const STAR_MIN_ELEV_DEG = 5;

/**
 * Deterministic star field: `count` records of (x, y, z, brightness), directions uniform over the
 * unit-sphere cap above 5° elevation, brightness in [0.25, 1] weighted toward faint stars.
 * Invalid counts give an empty array.
 */
export function makeStars(seed: number, count: number): Float32Array {
  const n = Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 0;
  const out = new Float32Array(n * 4);
  const rng = mulberry32(Number.isFinite(seed) ? seed : 0);
  const yMin = Math.sin(STAR_MIN_ELEV_DEG * DEG2RAD);
  for (let i = 0; i < n; i++) {
    const y = yMin + rng() * (1 - yMin);
    const phi = rng() * 2 * Math.PI;
    const rxz = Math.sqrt(Math.max(0, 1 - y * y));
    const u = rng();
    out[i * 4] = rxz * Math.cos(phi);
    out[i * 4 + 1] = y;
    out[i * 4 + 2] = rxz * Math.sin(phi);
    out[i * 4 + 3] = 0.25 + 0.75 * u * u * u;
  }
  return out;
}
