import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import {
  ARCHETYPES,
  ATLAS,
  CLUMP,
  DENSITY_PATCH,
  MEADOW_TINT,
  atlasCellOf,
  atlasCellRect,
  bladeArchetype,
  bladeCenterline,
  bladeShape,
  bladeTaper,
  bladeYaw,
  clumpCell,
  clumpTransform,
  densityPatch,
  fbm2,
  meadowGrassColor,
  strawBlend,
  valueNoise2,
  type BladeArchetype,
} from '../../src/math/meadowField';

const RUNS = 200;
const TAU = Math.PI * 2;

/**
 * Private noise seeds of meadowField.ts (`SEED.density`, `SEED.hue`, `SEED.straw`), mirrored here so the
 * reference formulas of Requirements 3.1 and 7.1 can be evaluated exactly. Update both places together.
 */
const DENSITY_SEED = 0x51d3a9c7;
const HUE_SEED = 0x6e4f0b13;

type RGB = readonly [number, number, number];

// ---------------------------------------------------------------------------
// Generators
// ---------------------------------------------------------------------------

const coordArb = fc.double({ min: -1e4, max: 1e4, noNaN: true, noDefaultInfinity: true });
const nonFiniteArb = fc.constantFrom(Number.NaN, Infinity, -Infinity);
/** Coordinates including the non-finite edge cases (replaced by 0 by the module). */
const anyCoordArb = fc.oneof({ weight: 8, arbitrary: coordArb }, { weight: 1, arbitrary: nonFiniteArb });
const seedArb = fc.integer({ min: 0, max: 2 ** 32 - 1 });
const uniformArb = fc.double({ min: 0, max: 1, maxExcluded: true, noNaN: true });
const stepArb = fc.double({ min: 1e-6, max: 0.1, noNaN: true });
const strawArb = fc.double({ min: 0, max: 0.55, noNaN: true });
const radialArb = fc.option(fc.double({ min: 0, max: 3, noNaN: true }), { nil: null });

// ---------------------------------------------------------------------------
// Reference helpers (independent copies of the formulas in the requirements)
// ---------------------------------------------------------------------------

const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));
const clamp01 = (v: number): number => clamp(v, 0, 1);
const smoothstep = (a: number, b: number, t: number): number => {
  const u = clamp01((t - a) / (b - a));
  return u * u * (3 - 2 * u);
};
const mix = (a: RGB, b: RGB, t: number): RGB => [
  a[0] + (b[0] - a[0]) * t,
  a[1] + (b[1] - a[1]) * t,
  a[2] + (b[2] - a[2]) * t,
];
const lum = (c: RGB): number => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
function hexToLinear(hex: number): RGB {
  const ch = (v: number): number => {
    const c = v / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return [ch((hex >> 16) & 0xff), ch((hex >> 8) & 0xff), ch(hex & 0xff)];
}

/** Today_Grass_Color family: scaleRGB(mix(lin(0x9aa35e), lin(0x4e7a36), lushness), 0.9 + 0.2 uc). */
const GRASS_DRY = hexToLinear(0x9aa35e);
const GRASS_LUSH = hexToLinear(0x4e7a36);
function todayGrass(lushness: number, uc: number): RGB {
  const base = mix(GRASS_DRY, GRASS_LUSH, lushness);
  const g = 0.9 + 0.2 * uc;
  return [clamp01(base[0] * g), clamp01(base[1] * g), clamp01(base[2] * g)];
}

/** Requirement 7.1 mix and 7.2 rescale, before the channel clamp. */
function referenceTint(x: number, z: number, today: RGB): { c: RGB; out: RGB; straw: number; gain: number } {
  const h = smoothstep(0.25, 0.75, valueNoise2(x / 38, z / 38, HUE_SEED));
  const straw = strawBlend(x, z);
  const hue = mix(mix(hexToLinear(0x467a52), hexToLinear(0x86a040), h), hexToLinear(0xb0a466), straw);
  const c = mix(today, hue, 0.55);
  const gain = 0.98 + 0.08 * (straw / 0.55);
  const f = (lum(today) * gain) / lum(c);
  return { c, out: [c[0] * f, c[1] * f, c[2] * f], straw, gain };
}

const circularDiff = (a: number, b: number): number => {
  const d = (((a - b) % TAU) + TAU) % TAU;
  return Math.min(d, TAU - d);
};

// ---------------------------------------------------------------------------
// Property 1
// ---------------------------------------------------------------------------

describe('Feature: 08-meadow-variety, Property 1: Meadow noise fields are bounded, deterministic and Lipschitz', () => {
  // **Validates: Requirements 1.2, 1.3, 1.4, 1.5, 3.1, 3.3**

  it('valueNoise2, fbm2, densityPatch and strawBlend are finite, bounded and deterministic', () => {
    fc.assert(
      fc.property(anyCoordArb, anyCoordArb, seedArb, (x, z, seed) => {
        const n = valueNoise2(x, z, seed);
        const f = fbm2(x, z, seed, DENSITY_PATCH.wavelengths, DENSITY_PATCH.weights);
        const d = densityPatch(x, z);
        const s = strawBlend(x, z);
        for (const v of [n, f, d, s]) expect(Number.isFinite(v)).toBe(true);
        expect(n).toBeGreaterThanOrEqual(0);
        expect(n).toBeLessThanOrEqual(1);
        expect(f).toBeGreaterThanOrEqual(0);
        expect(f).toBeLessThanOrEqual(1);
        expect(d).toBeGreaterThanOrEqual(0.6);
        expect(d).toBeLessThanOrEqual(1);
        expect(s).toBeGreaterThanOrEqual(0);
        expect(s).toBeLessThanOrEqual(0.55);
        expect(valueNoise2(x, z, seed)).toBe(n);
        expect(fbm2(x, z, seed, DENSITY_PATCH.wavelengths, DENSITY_PATCH.weights)).toBe(f);
        expect(densityPatch(x, z)).toBe(d);
        expect(strawBlend(x, z)).toBe(s);
      }),
      { numRuns: RUNS },
    );
  });

  it('a non-finite coordinate is evaluated as 0 (so a fully non-finite point gives the value at (0, 0))', () => {
    fc.assert(
      fc.property(nonFiniteArb, nonFiniteArb, coordArb, seedArb, (bad1, bad2, ok, seed) => {
        expect(valueNoise2(bad1, ok, seed)).toBe(valueNoise2(0, ok, seed));
        expect(valueNoise2(ok, bad1, seed)).toBe(valueNoise2(ok, 0, seed));
        expect(valueNoise2(bad1, bad2, seed)).toBe(valueNoise2(0, 0, seed));
        const w = DENSITY_PATCH.wavelengths;
        const k = DENSITY_PATCH.weights;
        expect(fbm2(bad1, bad2, seed, w, k)).toBe(fbm2(0, 0, seed, w, k));
        expect(densityPatch(bad1, bad2)).toBe(densityPatch(0, 0));
        expect(densityPatch(bad1, ok)).toBe(densityPatch(0, ok));
        expect(strawBlend(bad1, bad2)).toBe(strawBlend(0, 0));
        expect(strawBlend(ok, bad2)).toBe(strawBlend(ok, 0));
      }),
      { numRuns: RUNS },
    );
  });

  it('densityPatch = 0.6 + 0.4 (0.65 noise(p / 16) + 0.35 noise(p / 7))', () => {
    expect(DENSITY_PATCH.min).toBe(0.6);
    expect([...DENSITY_PATCH.wavelengths]).toEqual([16, 7]);
    expect([...DENSITY_PATCH.weights]).toEqual([0.65, 0.35]);
    fc.assert(
      fc.property(coordArb, coordArb, (x, z) => {
        const octaves =
          0.65 * valueNoise2(x / 16, z / 16, DENSITY_SEED) + 0.35 * valueNoise2(x / 7, z / 7, DENSITY_SEED + 1);
        expect(Math.abs(densityPatch(x, z) - (0.6 + 0.4 * octaves))).toBeLessThanOrEqual(1e-12);
      }),
      { numRuns: RUNS },
    );
  });

  it('valueNoise2 is 1.5-Lipschitz per lattice unit along each axis', () => {
    fc.assert(
      fc.property(coordArb, coordArb, stepArb, fc.boolean(), fc.boolean(), seedArb, (x, z, step, alongX, neg, seed) => {
        const delta = neg ? -step : step;
        // Use the step as actually represented in floating point (exact by Sterbenz's lemma).
        const x2 = alongX ? x + delta : x;
        const z2 = alongX ? z : z + delta;
        const eff = alongX ? Math.abs(x2 - x) : Math.abs(z2 - z);
        const diff = Math.abs(valueNoise2(x2, z2, seed) - valueNoise2(x, z, seed));
        expect(diff).toBeLessThanOrEqual(1.5 * eff + 1e-12);
      }),
      { numRuns: RUNS },
    );
  });
});

// ---------------------------------------------------------------------------
// Property 2
// ---------------------------------------------------------------------------

describe('Feature: 08-meadow-variety, Property 2: The clump transform stays in its cell and contracts toward the hashed center', () => {
  // **Validates: Requirements 2.1, 2.2, 2.3, 2.4**

  it('clumpTransform returns c + k (p - c) inside the original cell, identity when loose or open', () => {
    fc.assert(
      fc.property(coordArb, coordArb, fc.boolean(), (x, z, loose) => {
        const i = Math.floor(x / CLUMP.cell);
        const j = Math.floor(z / CLUMP.cell);
        const cell = clumpCell(i, j);
        const t = clumpTransform(x, z, loose);

        expect(t.cx).toBe(cell.cx);
        expect(t.cz).toBe(cell.cz);
        const k = loose || cell.open ? 1 : cell.k;
        expect(t.k).toBe(k);
        expect(Math.abs(t.x - (cell.cx + k * (x - cell.cx)))).toBeLessThanOrEqual(1e-9);
        expect(Math.abs(t.z - (cell.cz + k * (z - cell.cz)))).toBeLessThanOrEqual(1e-9);
        expect(Math.abs(t.radial - Math.hypot(x - cell.cx, z - cell.cz))).toBeLessThanOrEqual(1e-9);

        // Same Clump_Cell as the original point (=== so that +0 and -0 compare equal).
        expect(Math.floor(t.x / CLUMP.cell) === i).toBe(true);
        expect(Math.floor(t.z / CLUMP.cell) === j).toBe(true);

        if (loose || cell.open) {
          expect(t.x === x).toBe(true);
          expect(t.z === z).toBe(true);
        }
      }),
      { numRuns: RUNS },
    );
  });

  it('clumpCell: center in the inner 60 %, k in [0.28, 0.60] or exactly 1 when open, a function of the cell index only', () => {
    const cellIdx = fc.integer({ min: -5000, max: 5000 });
    // Offsets stop short of the cell width: i * 2 + offset must not round onto the next cell.
    const off = fc.double({ min: 0, max: CLUMP.cell - 1e-6, noNaN: true });
    fc.assert(
      fc.property(cellIdx, cellIdx, off, off, off, off, fc.boolean(), (i, j, ax, az, bx, bz, loose) => {
        const cell = clumpCell(i, j);
        const eps = 1e-9;
        expect(cell.cx).toBeGreaterThanOrEqual((i + 0.2) * CLUMP.cell - eps);
        expect(cell.cx).toBeLessThanOrEqual((i + 0.8) * CLUMP.cell + eps);
        expect(cell.cz).toBeGreaterThanOrEqual((j + 0.2) * CLUMP.cell - eps);
        expect(cell.cz).toBeLessThanOrEqual((j + 0.8) * CLUMP.cell + eps);
        if (cell.open) {
          expect(cell.k).toBe(1);
        } else {
          expect(cell.k).toBeGreaterThanOrEqual(0.28);
          expect(cell.k).toBeLessThanOrEqual(0.6);
        }
        // Deterministic and floored: only the integer cell index matters.
        expect(clumpCell(i, j)).toEqual(cell);
        expect(clumpCell(i + 0.5, j + 0.25)).toEqual(cell);

        // Any two points of the same cell share c and k.
        const pa = clumpTransform(i * CLUMP.cell + ax, j * CLUMP.cell + az, loose);
        const pb = clumpTransform(i * CLUMP.cell + bx, j * CLUMP.cell + bz, loose);
        expect(pa.cx).toBe(pb.cx);
        expect(pa.cz).toBe(pb.cz);
        expect(pa.k).toBe(pb.k);
      }),
      { numRuns: RUNS },
    );
  });
});

// ---------------------------------------------------------------------------
// Property 4
// ---------------------------------------------------------------------------

describe('Feature: 08-meadow-variety, Property 4: Blade shapes follow their archetype and tussock', () => {
  // **Validates: Requirements 2.6, 5.1, 5.2, 5.3, 5.4, 5.5, 5.8, 7.5**

  const expectedArchetype = (u: number): BladeArchetype => (u < 0.45 ? 'upright' : u < 0.75 ? 'broad' : 'drooping');

  it('bladeArchetype splits by cumulative share 0.45 / 0.30 / 0.25', () => {
    expect(bladeArchetype(0)).toBe('upright');
    expect(bladeArchetype(0.45)).toBe('broad');
    expect(bladeArchetype(0.75)).toBe('drooping');
    fc.assert(
      fc.property(uniformArb, (u) => {
        expect(bladeArchetype(u)).toBe(expectedArchetype(u));
      }),
      { numRuns: RUNS },
    );
  });

  it('bladeShape stays in its archetype ranges, scales lean by the tussock radius and sets tipDry by formula', () => {
    fc.assert(
      fc.property(uniformArb, uniformArb, uniformArb, radialArb, strawArb, uniformArb, (uA, uB, uL, radial, straw, uT) => {
        const s = bladeShape(uA, uB, uL, radial, straw, uT);
        const arch = expectedArchetype(uA);
        expect(s.archetype).toBe(arch);
        const spec = ARCHETYPES[arch];
        const eps = 1e-12;
        expect(s.widthK).toBeGreaterThanOrEqual(spec.widthK[0] - eps);
        expect(s.widthK).toBeLessThanOrEqual(spec.widthK[1] + eps);
        expect(s.bend).toBeGreaterThanOrEqual(spec.bend[0] - eps);
        expect(s.bend).toBeLessThanOrEqual(spec.bend[1] + eps);
        expect(s.lean).toBeGreaterThanOrEqual(spec.lean[0]);
        expect(s.lean).toBeLessThanOrEqual(spec.lean[1] + eps);
        expect(2 * s.lean + s.bend).toBeLessThanOrEqual(2.2 + eps);
        // Requirement 5.12: Tip_Angle lean + bend stays at or below 1.40 rad.
        expect(s.lean + s.bend).toBeLessThanOrEqual(1.4 + eps);

        const leanMax = spec.lean[1];
        if (radial === null) {
          expect(Math.abs(s.lean - leanMax * uL)).toBeLessThanOrEqual(eps);
        } else {
          expect(s.lean).toBeLessThanOrEqual(leanMax * Math.min(1, radial) + eps);
        }

        const tip = clamp01(0.25 + 0.6 * straw + 0.3 * (uT - 0.5) + (arch === 'drooping' ? 0.15 : 0));
        expect(Math.abs(s.tipDry - tip)).toBeLessThanOrEqual(eps);
      }),
      { numRuns: RUNS },
    );
  });

  it('bladeTaper = 0.92 - 0.14 (clamp(w, 0.7, 1.6) - 0.7) / 0.9, in [0.78, 0.92]', () => {
    fc.assert(
      fc.property(fc.double({ min: -2, max: 4, noNaN: true }), (w) => {
        const t = bladeTaper(w);
        const ref = 0.92 - (0.14 * (clamp(w, 0.7, 1.6) - 0.7)) / 0.9;
        expect(Math.abs(t - ref)).toBeLessThanOrEqual(1e-12);
        expect(t).toBeGreaterThanOrEqual(0.78 - 1e-12);
        expect(t).toBeLessThanOrEqual(0.92 + 1e-12);
      }),
      { numRuns: RUNS },
    );
  });

  it('bladeYaw: contracted blades point outward within ±0.5 rad, loose blades use 2π u', () => {
    const d = fc.double({ min: -10, max: 10, noNaN: true });
    fc.assert(
      fc.property(d, d, uniformArb, (dx, dz, u) => {
        expect(circularDiff(bladeYaw(true, dx, dz, u), Math.atan2(dx, dz))).toBeLessThanOrEqual(
          CLUMP.yawJitter + 1e-12,
        );
        expect(bladeYaw(false, dx, dz, u)).toBe(TAU * u);
      }),
      { numRuns: RUNS },
    );
  });
});

// ---------------------------------------------------------------------------
// Property 5
// ---------------------------------------------------------------------------

describe('Feature: 08-meadow-variety, Property 5: The blade centerline preserves length and stays above ground', () => {
  // **Validates: Requirements 5.9, 5.10, 5.11**

  const leanArb = fc.oneof(fc.constant(0), fc.double({ min: 0, max: 0.25, noNaN: true }));
  const bendArb = fc.oneof(fc.constant(0), fc.double({ min: 0, max: 1.1, noNaN: true }));
  const shapeArb = fc.tuple(leanArb, bendArb).filter(([a, b]) => 2 * a + b <= 2.2);
  const vArb = fc.double({ min: 0, max: 1, noNaN: true });
  const H = 1e-4;

  it('finite, x = 0, y >= 0, unit speed and chord at most the arc length', () => {
    fc.assert(
      fc.property(shapeArb, vArb, ([lean, bend], v) => {
        const p = bladeCenterline(v, lean, bend);
        for (const c of p) expect(Number.isFinite(c)).toBe(true);
        expect(p[0]).toBe(0);
        expect(p[1]).toBeGreaterThanOrEqual(-1e-12);
        expect(Math.hypot(p[0], p[1], p[2])).toBeLessThanOrEqual(v + 1e-12);

        const v0 = Math.min(v, 1 - H);
        const a = bladeCenterline(v0, lean, bend);
        const b = bladeCenterline(v0 + H, lean, bend);
        const speed = Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]) / H;
        expect(Math.abs(speed - 1)).toBeLessThanOrEqual(1e-3);
      }),
      { numRuns: RUNS },
    );
  });

  it('every shape bladeShape returns keeps the tip at or above 0.35', () => {
    fc.assert(
      fc.property(uniformArb, uniformArb, uniformArb, radialArb, strawArb, uniformArb, (uA, uB, uL, radial, straw, uT) => {
        const s = bladeShape(uA, uB, uL, radial, straw, uT);
        expect(bladeCenterline(1, s.lean, s.bend)[1]).toBeGreaterThanOrEqual(0.35);
      }),
      { numRuns: RUNS },
    );
  });

  it('lean = bend = 0 gives the straight spine and the 1e-4 switch is continuous', () => {
    fc.assert(
      fc.property(vArb, leanArb, (v, lean) => {
        const p = bladeCenterline(v, 0, 0);
        expect(p[0]).toBe(0);
        expect(p[1]).toBe(v);
        expect(p[2]).toBe(0);

        const below = bladeCenterline(v, lean, 0.9999e-4);
        const at = bladeCenterline(v, lean, 1e-4);
        const above = bladeCenterline(v, lean, 1.0001e-4);
        for (let c = 0; c < 3; c++) {
          expect(Math.abs(at[c]! - above[c]!)).toBeLessThanOrEqual(1e-6);
          expect(Math.abs(below[c]! - at[c]!)).toBeLessThanOrEqual(1e-6);
        }
      }),
      { numRuns: RUNS },
    );
  });
});

// ---------------------------------------------------------------------------
// Property 6
// ---------------------------------------------------------------------------

describe("Feature: 08-meadow-variety, Property 6: Meadow colour is bounded and keeps today's luminance", () => {
  // **Validates: Requirements 7.1, 7.2, 7.3**

  it('matches the reference mix and rescale, keeps the luminance ratio at the straw gain, ignores uc', () => {
    expect(MEADOW_TINT.patchMix).toBe(0.55);
    fc.assert(
      fc.property(coordArb, coordArb, uniformArb, uniformArb, uniformArb, (x, z, lush, uc, uc2) => {
        const today = todayGrass(lush, uc);
        const got = meadowGrassColor(x, z, uc, today);
        const ref = referenceTint(x, z, today);
        for (let c = 0; c < 3; c++) {
          expect(got[c]).toBeGreaterThanOrEqual(0);
          expect(got[c]).toBeLessThanOrEqual(1);
          expect(Math.abs(got[c]! - clamp01(ref.out[c]!))).toBeLessThanOrEqual(1e-12);
        }
        const clamped = ref.out.some((v) => v < 0 || v > 1);
        if (!clamped) {
          const ratio = lum(got) / lum(today);
          expect(ratio).toBeGreaterThanOrEqual(0.98 - 1e-12);
          expect(ratio).toBeLessThanOrEqual(1.06 + 1e-12);
          // The ratio is the gain, a strictly increasing function of the straw blend.
          expect(Math.abs(ratio - (0.98 + 0.08 * (strawBlend(x, z) / 0.55)))).toBeLessThanOrEqual(1e-12);
        }
        expect(meadowGrassColor(x, z, uc2, today)).toEqual(got);
      }),
      { numRuns: RUNS },
    );
  });

  it('channels stay in [0, 1] for any today colour and any point, including non-finite inputs', () => {
    const chan = fc.oneof(
      { weight: 6, arbitrary: fc.double({ min: 0, max: 1, noNaN: true }) },
      { weight: 1, arbitrary: fc.double({ min: -10, max: 10, noNaN: true }) },
      { weight: 1, arbitrary: nonFiniteArb },
    );
    fc.assert(
      fc.property(anyCoordArb, anyCoordArb, uniformArb, chan, chan, chan, (x, z, uc, r, g, b) => {
        const got = meadowGrassColor(x, z, uc, [r, g, b]);
        for (const c of got) {
          expect(Number.isFinite(c)).toBe(true);
          expect(c).toBeGreaterThanOrEqual(0);
          expect(c).toBeLessThanOrEqual(1);
        }
      }),
      { numRuns: RUNS },
    );
  });
});

// ---------------------------------------------------------------------------
// Property 10
// ---------------------------------------------------------------------------

describe('Feature: 08-meadow-variety, Property 10: Atlas cells tile the texture without overlap', () => {
  // **Validates: Requirements 8.7**

  // s and t stop just below 1: u0 + s du at s = 1 can round onto the next cell's boundary.
  const inCellArb = fc.double({ min: 0, max: 1 - 1e-9, noNaN: true });

  it('each cell has the Requirement 8.7 origin and size, lies in [0, 1]^2, and its interior maps back to k', () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 7 }), inCellArb, inCellArb, (k, s, t) => {
        const r = atlasCellRect(k);
        expect(r.du).toBe(0.25);
        expect(r.dv).toBe(0.5);
        expect(r.u0).toBe((k % 4) / 4);
        expect(r.v0).toBe(1 - (Math.floor(k / 4) + 1) / 2);
        expect(r.u0).toBeGreaterThanOrEqual(0);
        expect(r.v0).toBeGreaterThanOrEqual(0);
        expect(r.u0 + r.du).toBeLessThanOrEqual(1);
        expect(r.v0 + r.dv).toBeLessThanOrEqual(1);
        expect(atlasCellOf(r.u0 + s * r.du, r.v0 + t * r.dv)).toBe(k);
      }),
      { numRuns: RUNS },
    );
  });

  it('the eight cells are pairwise disjoint and cover the texture; the stem UV maps to cell 5', () => {
    const n = ATLAS.cols * ATLAS.rows;
    const rects = Array.from({ length: n }, (_, k) => atlasCellRect(k));
    let area = 0;
    for (let a = 0; a < n; a++) {
      area += rects[a]!.du * rects[a]!.dv;
      for (let b = a + 1; b < n; b++) {
        const p = rects[a]!;
        const q = rects[b]!;
        const overlapU = Math.min(p.u0 + p.du, q.u0 + q.du) - Math.max(p.u0, q.u0);
        const overlapV = Math.min(p.v0 + p.dv, q.v0 + q.dv) - Math.max(p.v0, q.v0);
        expect(overlapU <= 0 || overlapV <= 0).toBe(true);
      }
    }
    expect(area).toBe(1);
    expect(atlasCellOf(0.375, 0.25)).toBe(ATLAS.stemCell);
  });
});
