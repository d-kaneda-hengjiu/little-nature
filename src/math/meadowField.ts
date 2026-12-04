/**
 * Meadow variety fields for Little Nature (spec 08): lattice hash, value noise, tussock clumping,
 * large-scale density patches, meadow tint, blade shapes, flower species, drifts and atlas cells.
 * Pure math: no three.js or DOM imports, and no import from floraPlacement.ts (which imports this
 * module). Every function is deterministic; non-finite coordinates are replaced by 0 and uniforms
 * are clamped to [0, 1], so no function throws.
 */

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Linear RGB, each channel in [0, 1]. Structurally identical to `RGB` in floraPlacement.ts. */
type RGB = readonly [number, number, number];
type Range = readonly [number, number];

export type BladeArchetype = 'upright' | 'broad' | 'drooping';

export interface ArchetypeSpec {
  readonly share: number;
  readonly widthK: Range;
  readonly sy: Range; // before path shortening
  readonly bend: Range; // rad
  readonly lean: Range; // rad, lower bound 0
}

export interface BladeShape {
  readonly archetype: BladeArchetype;
  readonly widthK: number;
  readonly lean: number;
  readonly bend: number;
  readonly tipDry: number;
}

export type FlowerSpecies = 'daisy' | 'buttercup' | 'yarrow' | 'clover' | 'dandelion';

export interface SpeciesSpec {
  readonly cell: number;
  readonly share: number;
  readonly stem: Range; // sy
  readonly head: Range; // sx = sz
  readonly tilt: Range; // rad
  readonly palette: readonly RGB[]; // linear RGB
}

export interface ClumpCell {
  readonly cx: number;
  readonly cz: number;
  readonly k: number;
  readonly open: boolean;
}

export interface AtlasRect {
  readonly u0: number;
  readonly v0: number;
  readonly du: number;
  readonly dv: number;
}

// ---------------------------------------------------------------------------
// Private helpers
// ---------------------------------------------------------------------------

const TAU = Math.PI * 2;

const fin = (v: number): number => (Number.isFinite(v) ? v : 0);
const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));
const clamp01 = (v: number): number => clamp(v, 0, 1);
/** Uniform sanitizer: non-finite to 0, then clamp to [0, 1]. */
const unit = (u: number): number => clamp01(fin(u));
const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;
const lerpRange = (r: Range, t: number): number => lerp(r[0], r[1], t);
const smooth = (a: number, b: number, t: number): number => {
  const u = clamp01((t - a) / (b - a));
  return u * u * (3 - 2 * u);
};
const mixRGB = (a: RGB, b: RGB, t: number): RGB => [lerp(a[0], b[0], t), lerp(a[1], b[1], t), lerp(a[2], b[2], t)];
const lum = (c: RGB): number => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];

/** sRGB hex (0xRRGGBB) to linear RGB. Private copy; floraPlacement.ts cannot be imported here. */
function hexToLinear(hex: number): RGB {
  const h = Math.floor(hex) & 0xffffff;
  const ch = (v: number): number => {
    const c = v / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return Object.freeze([ch((h >> 16) & 0xff), ch((h >> 8) & 0xff), ch(h & 0xff)]) as RGB;
}

const range = (lo: number, hi: number): Range => Object.freeze([lo, hi]) as Range;

/** Private noise seeds, one per field. */
const SEED = Object.freeze({
  clump: 0x2c1b7e41, // + 0..3 for cx, cz, open, k
  density: 0x51d3a9c7, // + 0..1 for the two octaves
  hue: 0x6e4f0b13,
  straw: 0x93a7c25d,
  drift: 0xd71f4a69, // + species index
} as const);

/** Smoothstep edges of the hue and straw noises (design M9). */
const HUE_EDGE = range(0.25, 0.75);
const STRAW_EDGE = range(0.55, 0.8);

// ---------------------------------------------------------------------------
// Constants (design M2, M3, M7, M9, M10, M12, M13, M14)
// ---------------------------------------------------------------------------

export const CLUMP = Object.freeze({
  cell: 2.0,
  centerInset: 0.2,
  kMin: 0.28,
  kMax: 0.6,
  openShare: 0.15,
  looseShare: 0.3,
  yawJitter: 0.5,
  minRadius: 0.05,
} as const);

export const DENSITY_PATCH = Object.freeze({
  min: 0.6,
  wavelengths: Object.freeze([16, 7] as const),
  weights: Object.freeze([0.65, 0.35] as const),
} as const);

/** Archetype order for the cumulative share pick. */
const ARCHETYPE_ORDER: readonly BladeArchetype[] = Object.freeze(['upright', 'broad', 'drooping'] as const);

export const ARCHETYPES: Readonly<Record<BladeArchetype, ArchetypeSpec>> = Object.freeze({
  upright: Object.freeze({
    share: 0.45,
    widthK: range(0.7, 0.95),
    sy: range(1.0, 1.3),
    bend: range(0.1, 0.3),
    lean: range(0, 0.2),
  }),
  broad: Object.freeze({
    share: 0.3,
    widthK: range(1.1, 1.55),
    sy: range(0.7, 0.95),
    bend: range(0.2, 0.45),
    lean: range(0, 0.25),
  }),
  drooping: Object.freeze({
    share: 0.25,
    widthK: range(0.85, 1.15),
    sy: range(0.95, 1.3),
    bend: range(0.7, 1.1),
    lean: range(0, 0.25),
  }),
});

export const TIP_TINT: readonly [number, number, number] = Object.freeze([1.22, 1.12, 0.8] as const);
export const TIP_STRENGTH = 0.6;

export const MEADOW_TINT = Object.freeze({
  blueGreen: 0x467a52,
  yellowGreen: 0x86a040,
  straw: 0xb0a466,
  patchMix: 0.55,
  hueWavelength: 38,
  strawWavelength: 24,
  strawMax: 0.55,
  gainMin: 0.98,
  gainMax: 1.06,
} as const);

const TINT_LIN = Object.freeze({
  blueGreen: hexToLinear(MEADOW_TINT.blueGreen),
  yellowGreen: hexToLinear(MEADOW_TINT.yellowGreen),
  straw: hexToLinear(MEADOW_TINT.straw),
});

export const SPECIES_ORDER: readonly FlowerSpecies[] = Object.freeze([
  'daisy',
  'buttercup',
  'yarrow',
  'clover',
  'dandelion',
] as const);

const palette = (...hex: number[]): readonly RGB[] => Object.freeze(hex.map(hexToLinear));

export const SPECIES: Readonly<Record<FlowerSpecies, SpeciesSpec>> = Object.freeze({
  daisy: Object.freeze({
    cell: 0,
    share: 0.26,
    stem: range(0.42, 0.62),
    head: range(1.0, 1.25),
    tilt: range(0.15, 0.5),
    palette: palette(0xffffff, 0xf7f3ea, 0xf2efe4),
  }),
  buttercup: Object.freeze({
    cell: 1,
    share: 0.24,
    stem: range(0.36, 0.56),
    head: range(0.8, 1.0),
    tilt: range(0.2, 0.55),
    palette: palette(0xf2df85, 0xf4e59a, 0xefd98a),
  }),
  yarrow: Object.freeze({
    cell: 2,
    share: 0.18,
    stem: range(0.5, 0.7),
    head: range(1.1, 1.35),
    tilt: range(0.0, 0.2),
    palette: palette(0xf1ece0, 0xf0dde0, 0xe8e4d2),
  }),
  clover: Object.freeze({
    cell: 3,
    share: 0.2,
    stem: range(0.18, 0.3),
    head: range(0.75, 0.95),
    tilt: range(0.35, 0.7),
    palette: palette(0xe3b5cc, 0xf0ece4, 0xd8a9c4),
  }),
  dandelion: Object.freeze({
    cell: 4,
    share: 0.12,
    stem: range(0.4, 0.58),
    head: range(0.95, 1.15),
    tilt: range(0.35, 0.7),
    palette: palette(0xf2f1ea, 0xe9eae2),
  }),
});

/**
 * Drift field: noise wavelength, the share of flowers that ignore the drift (`uMix < mixShare`),
 * and the per-species weight offsets `w_k` of design M14 (tuned in task 3.2 within ±0.05).
 */
export const DRIFT = Object.freeze({
  wavelength: 9,
  mixShare: 0.12,
  offsets: Object.freeze({
    // Tuned in task 3.2 from the design values +0.04 / +0.03 / -0.02 / 0 / -0.06: shipped daisy
    // share was 19.9 % (6.1 points below the table). Shipped shares now 26.5 / 24.6 / 17.4 / 19.5 / 12.0 %.
    daisy: 0.07,
    buttercup: 0.05,
    yarrow: -0.06,
    clover: 0,
    dandelion: -0.06,
  } as const satisfies Record<FlowerSpecies, number>),
} as const);

export const ATLAS = Object.freeze({ cols: 4, rows: 2, cellPx: 64, marginPx: 4, stemCell: 5 } as const);

// ---------------------------------------------------------------------------
// Hash and noise
// ---------------------------------------------------------------------------

/** Lattice hash of the integer cell (i, j) and a seed, in [0, 1). Non-integers are floored. */
export function hash2(i: number, j: number, seed: number): number {
  const ii = Math.floor(fin(i)) | 0;
  const jj = Math.floor(fin(j)) | 0;
  let h = ((Math.floor(fin(seed)) >>> 0) ^ 0x9e3779b9) | 0;
  h = Math.imul(h ^ ii, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h ^ jj, 0xc2b2ae35);
  h ^= h >>> 16;
  // mulberry32-style finalizer.
  h = (h + 0x6d2b79f5) | 0;
  let t = Math.imul(h ^ (h >>> 15), h | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}

/**
 * Value noise in [0, 1]: corner hashes of the unit lattice cell, smoothstep-interpolated.
 * Continuous and 1.5-Lipschitz per lattice unit along each axis (max of s'(t) = 1.5, corner
 * differences at most 1). Non-finite coordinates are replaced by 0.
 */
export function valueNoise2(x: number, z: number, seed: number): number {
  const px = fin(x);
  const pz = fin(z);
  const i = Math.floor(px);
  const j = Math.floor(pz);
  const fx = px - i;
  const fz = pz - j;
  const sx = fx * fx * (3 - 2 * fx);
  const sz = fz * fz * (3 - 2 * fz);
  const a = hash2(i, j, seed);
  const b = hash2(i + 1, j, seed);
  const c = hash2(i, j + 1, seed);
  const d = hash2(i + 1, j + 1, seed);
  return clamp01(lerp(lerp(a, b, sx), lerp(c, d, sx), sz));
}

/**
 * Weighted sum of value-noise octaves `valueNoise2(x / λ_i, z / λ_i, seed + i)`. With weights summing
 * to 1 the result lies in [0, 1] (clamped against rounding). Non-finite coordinates are replaced by 0.
 */
export function fbm2(
  x: number,
  z: number,
  seed: number,
  wavelengths: readonly number[],
  weights: readonly number[],
): number {
  const px = fin(x);
  const pz = fin(z);
  const n = Math.min(wavelengths.length, weights.length);
  let sum = 0;
  for (let k = 0; k < n; k++) {
    const lambda = wavelengths[k]!;
    sum += weights[k]! * valueNoise2(px / lambda, pz / lambda, (seed + k) >>> 0);
  }
  return clamp01(sum);
}

// ---------------------------------------------------------------------------
// Tussocks and density patches
// ---------------------------------------------------------------------------

/** Clump_Center and Clump_Factor of cell (i, j), from the lattice hash of the cell index only. */
export function clumpCell(i: number, j: number): ClumpCell {
  const ii = Math.floor(fin(i));
  const jj = Math.floor(fin(j));
  const h0 = hash2(ii, jj, SEED.clump);
  const h1 = hash2(ii, jj, SEED.clump + 1);
  const h2 = hash2(ii, jj, SEED.clump + 2);
  const h3 = hash2(ii, jj, SEED.clump + 3);
  const span = 1 - 2 * CLUMP.centerInset; // inner 60 %
  const cx = (ii + CLUMP.centerInset + span * h0) * CLUMP.cell;
  const cz = (jj + CLUMP.centerInset + span * h1) * CLUMP.cell;
  const open = h2 < CLUMP.openShare;
  const k = open ? 1 : CLUMP.kMin + (CLUMP.kMax - CLUMP.kMin) * h3;
  return { cx, cz, k, open };
}

/**
 * Contract (x, z) toward the Clump_Center of its cell: p' = c + k (p - c), with k = 1 (identity)
 * for a Loose_Blade or an Open_Cell. `radial` is |p - c| (= |p' - c| / k), the lean factor input.
 */
export function clumpTransform(
  x: number,
  z: number,
  loose: boolean,
): { x: number; z: number; cx: number; cz: number; k: number; radial: number } {
  const px = fin(x);
  const pz = fin(z);
  const cell = clumpCell(Math.floor(px / CLUMP.cell), Math.floor(pz / CLUMP.cell));
  const radial = Math.hypot(px - cell.cx, pz - cell.cz);
  if (loose || cell.open) return { x: px, z: pz, cx: cell.cx, cz: cell.cz, k: 1, radial };
  const k = cell.k;
  return { x: cell.cx + k * (px - cell.cx), z: cell.cz + k * (pz - cell.cz), cx: cell.cx, cz: cell.cz, k, radial };
}

/** Large-scale grass acceptance factor: 0.6 + 0.4 fbm (wavelengths 16 and 7, weights 0.65 and 0.35). */
export function densityPatch(x: number, z: number): number {
  const n = fbm2(x, z, SEED.density, DENSITY_PATCH.wavelengths, DENSITY_PATCH.weights);
  return DENSITY_PATCH.min + (1 - DENSITY_PATCH.min) * n;
}

// ---------------------------------------------------------------------------
// Meadow tint
// ---------------------------------------------------------------------------

/** Straw blend in [0, 0.55]: 0.55 smoothstep(0.55, 0.8, n) of a 24-unit value noise. */
export function strawBlend(x: number, z: number): number {
  const w = MEADOW_TINT.strawWavelength;
  const n = valueNoise2(fin(x) / w, fin(z) / w, SEED.straw);
  return MEADOW_TINT.strawMax * smooth(STRAW_EDGE[0], STRAW_EDGE[1], n);
}

/**
 * Grass instance colour: `today` (Today_Grass_Color at this point and `uc`) mixed 45 / 55 with the
 * patch hue (blue-green to yellow-green on a 38-unit noise, then toward straw by `strawBlend`),
 * rescaled to lum(today) times a gain in [0.98, 1.06] rising with the straw blend, channels clamped
 * to [0, 1]. `uc` is already folded into `today` by the caller; it is accepted for the design
 * signature and does not change the result.
 */
export function meadowGrassColor(x: number, z: number, uc: number, today: RGB): RGB {
  void uc;
  const px = fin(x);
  const pz = fin(z);
  const t: RGB = [clamp01(fin(today[0])), clamp01(fin(today[1])), clamp01(fin(today[2]))];
  const hw = MEADOW_TINT.hueWavelength;
  const h = smooth(HUE_EDGE[0], HUE_EDGE[1], valueNoise2(px / hw, pz / hw, SEED.hue));
  const s = strawBlend(px, pz);
  const hue = mixRGB(mixRGB(TINT_LIN.blueGreen, TINT_LIN.yellowGreen, h), TINT_LIN.straw, s);
  const c = mixRGB(t, hue, MEADOW_TINT.patchMix);
  const gain = MEADOW_TINT.gainMin + (MEADOW_TINT.gainMax - MEADOW_TINT.gainMin) * (s / MEADOW_TINT.strawMax);
  const lc = lum(c);
  if (!(lc > 0)) return [clamp01(c[0]), clamp01(c[1]), clamp01(c[2])];
  const f = (lum(t) * gain) / lc;
  return [clamp01(c[0] * f), clamp01(c[1] * f), clamp01(c[2] * f)];
}

// ---------------------------------------------------------------------------
// Blade shapes
// ---------------------------------------------------------------------------

/** Archetype by cumulative share: upright for u < 0.45, broad for u < 0.75, drooping otherwise. */
export function bladeArchetype(u: number): BladeArchetype {
  return archetypePick(unit(u)).archetype;
}

/** Archetype plus the remainder of `u` rescaled to [0, 1] inside the archetype's share. */
function archetypePick(u: number): { archetype: BladeArchetype; rest: number } {
  let lo = 0;
  for (const a of ARCHETYPE_ORDER) {
    const share = ARCHETYPES[a].share;
    if (u < lo + share) return { archetype: a, rest: clamp01((u - lo) / share) };
    lo += share;
  }
  const last = ARCHETYPE_ORDER[ARCHETYPE_ORDER.length - 1]!;
  const share = ARCHETYPES[last].share;
  return { archetype: last, rest: clamp01((u - (lo - share)) / share) };
}

/**
 * Blade_Shape from five uniforms-like inputs. `radial` is the distance |p - c| from the Clump_Center
 * for a contracted blade, or null for a loose one. `straw` is the strawBlend at the blade.
 * lean = leanMax (radial === null ? uLean : min(1, radial) (0.5 + 0.5 uLean)).
 */
export function bladeShape(
  uArch: number,
  uBend: number,
  uLean: number,
  radial: number | null,
  straw: number,
  uTip: number,
): BladeShape {
  const { archetype, rest } = archetypePick(unit(uArch));
  const spec = ARCHETYPES[archetype];
  const widthK = lerpRange(spec.widthK, rest);
  const bend = lerpRange(spec.bend, unit(uBend));
  const ul = unit(uLean);
  const leanMax = spec.lean[1];
  const lean = radial === null ? leanMax * ul : leanMax * Math.min(1, Math.max(0, fin(radial))) * (0.5 + 0.5 * ul);
  const tipDry = clamp01(
    0.25 + 0.6 * fin(straw) + 0.3 * (unit(uTip) - 0.5) + (archetype === 'drooping' ? 0.15 : 0),
  );
  return { archetype, widthK, lean, bend, tipDry };
}

/** Tip width reduction in [0.78, 0.92]: 0.92 - 0.14 (clamp(widthK, 0.7, 1.6) - 0.7) / 0.9. */
export function bladeTaper(widthK: number): number {
  const w = clamp(Number.isFinite(widthK) ? widthK : 0.7, 0.7, 1.6);
  return 0.92 - (0.14 * (w - 0.7)) / 0.9;
}

/**
 * Blade yaw: for a contracted blade the outward direction atan2(dx, dz) from the Clump_Center
 * (local +z maps to (sin yaw, 0, cos yaw)) plus a jitter (2 yawU - 1) 0.5 rad; otherwise 2π yawU.
 */
export function bladeYaw(contracted: boolean, dx: number, dz: number, yawU: number): number {
  const u = unit(yawU);
  if (!contracted) return TAU * u;
  return Math.atan2(fin(dx), fin(dz)) + (2 * u - 1) * CLUMP.yawJitter;
}

/**
 * Bent blade spine at arc parameter v per unit blade length: angle from vertical lean + bend v,
 * integrated exactly, so the arc length from the base equals v. Returns (0, y, z), bending along +z.
 * Below |bend| 1e-4 the straight-chord form along the mean angle is used (continuous at the switch).
 */
export function bladeCenterline(v: number, lean: number, bend: number): readonly [number, number, number] {
  const t = fin(v);
  const a = fin(lean);
  const b = fin(bend);
  if (Math.abs(b) < 1e-4) {
    const m = a + (b * t) / 2;
    return [0, t * Math.cos(m), t * Math.sin(m)];
  }
  const a1 = a + b * t;
  return [0, (Math.sin(a1) - Math.sin(a)) / b, (Math.cos(a) - Math.cos(a1)) / b];
}

// ---------------------------------------------------------------------------
// Flower species and drifts
// ---------------------------------------------------------------------------

/** Flower_Species with the highest valueNoise2(x / 9, z / 9, seed_k) + w_k; ties go to list order. */
export function driftSpecies(x: number, z: number): FlowerSpecies {
  const px = fin(x) / DRIFT.wavelength;
  const pz = fin(z) / DRIFT.wavelength;
  let best: FlowerSpecies = SPECIES_ORDER[0]!;
  let bestScore = -Infinity;
  SPECIES_ORDER.forEach((s, k) => {
    const score = valueNoise2(px, pz, (SEED.drift + k) >>> 0) + DRIFT.offsets[s];
    if (score > bestScore) {
      bestScore = score;
      best = s;
    }
  });
  return best;
}

/** Species by cumulative share in list order (u clamped to [0, 1]). */
export function speciesByShare(u: number): FlowerSpecies {
  const uu = unit(u);
  let cum = 0;
  for (const s of SPECIES_ORDER) {
    cum += SPECIES[s].share;
    if (uu < cum) return s;
  }
  return SPECIES_ORDER[SPECIES_ORDER.length - 1]!;
}

/** Drift species when uMix >= 0.12, otherwise the share pick of uPick. */
export function flowerSpeciesFor(x: number, z: number, uMix: number, uPick: number): FlowerSpecies {
  return unit(uMix) >= DRIFT.mixShare ? driftSpecies(x, z) : speciesByShare(uPick);
}

// ---------------------------------------------------------------------------
// Flower atlas cells
// ---------------------------------------------------------------------------

/**
 * UV rectangle of Atlas_Cell k (rounded and clamped to [0, 7]): origin
 * ((k mod 4) / 4, 1 - (floor(k / 4) + 1) / 2), size (0.25, 0.5). Row 0 is the top of the canvas.
 */
export function atlasCellRect(cell: number): AtlasRect {
  const k = clamp(Math.round(fin(cell)), 0, ATLAS.cols * ATLAS.rows - 1);
  const du = 1 / ATLAS.cols;
  const dv = 1 / ATLAS.rows;
  return { u0: (k % ATLAS.cols) * du, v0: 1 - (Math.floor(k / ATLAS.cols) + 1) * dv, du, dv };
}

/** Inverse of atlasCellRect for points inside a cell; coordinates are clamped to the texture. */
export function atlasCellOf(u: number, v: number): number {
  const col = clamp(Math.floor(fin(u) * ATLAS.cols), 0, ATLAS.cols - 1);
  const row = clamp(ATLAS.rows - 1 - Math.floor(fin(v) * ATLAS.rows), 0, ATLAS.rows - 1);
  return row * ATLAS.cols + col;
}
