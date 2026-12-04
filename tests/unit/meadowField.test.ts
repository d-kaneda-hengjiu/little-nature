// Unit tests for the pure meadow fields (spec 08-meadow-variety).
// Validates: Requirements 1.1, 9.1, 9.3
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  ARCHETYPES,
  ATLAS,
  CLUMP,
  DENSITY_PATCH,
  DRIFT,
  MEADOW_TINT,
  SPECIES,
  SPECIES_ORDER,
  TIP_STRENGTH,
  TIP_TINT,
  bladeCenterline,
} from '../../src/math/meadowField';

const SOURCE = readFileSync(fileURLToPath(new URL('../../src/math/meadowField.ts', import.meta.url)), 'utf8');
/** Source with block and line comments removed, so prose such as "no DOM imports" is not flagged. */
const CODE = SOURCE.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

/** Independent sRGB hex to linear RGB conversion for the design tables. */
function hexToLinear(hex: number): [number, number, number] {
  const ch = (v: number): number => {
    const c = v / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return [ch((hex >> 16) & 0xff), ch((hex >> 8) & 0xff), ch(hex & 0xff)];
}

describe('meadowField module purity (Requirement 1.1)', () => {
  it('has no three.js import', () => {
    expect(SOURCE).not.toMatch(/from\s+['"]three(\/[^'"]*)?['"]/);
    expect(SOURCE).not.toMatch(/import\s*\(\s*['"]three/);
  });

  it('uses no DOM globals', () => {
    expect(CODE).not.toMatch(
      /\b(document|window|navigator|globalThis|self|HTML\w*Element|OffscreenCanvas|CanvasRenderingContext2D|requestAnimationFrame|localStorage|location)\b/,
    );
  });

  it('imports nothing at all (in particular not floraPlacement.ts)', () => {
    expect(CODE).not.toMatch(/^\s*import\b/m);
    expect(CODE).not.toMatch(/\bimport\s*\(/);
    expect(CODE).not.toMatch(/\brequire\s*\(/);
  });
});

describe('constants equal the design tables', () => {
  it('CLUMP and DENSITY_PATCH (design M2, M3)', () => {
    expect(CLUMP.cell).toBe(2);
    expect(CLUMP.kMin).toBe(0.28);
    expect(CLUMP.kMax).toBe(0.6);
    expect(CLUMP.openShare).toBe(0.15);
    expect(CLUMP.looseShare).toBe(0.3);
    expect(CLUMP.yawJitter).toBe(0.5);
    expect(DENSITY_PATCH.min).toBe(0.6);
    expect([...DENSITY_PATCH.wavelengths]).toEqual([16, 7]);
    expect([...DENSITY_PATCH.weights]).toEqual([0.65, 0.35]);
  });

  it('blade archetypes (design M7)', () => {
    expect(ARCHETYPES.upright).toEqual({
      share: 0.45,
      widthK: [0.7, 0.95],
      sy: [1.0, 1.3],
      bend: [0.1, 0.3],
      lean: [0, 0.2],
    });
    expect(ARCHETYPES.broad).toEqual({
      share: 0.3,
      widthK: [1.1, 1.55],
      sy: [0.7, 0.95],
      bend: [0.2, 0.45],
      lean: [0, 0.25],
    });
    expect(ARCHETYPES.drooping).toEqual({
      share: 0.25,
      widthK: [0.85, 1.15],
      sy: [0.95, 1.3],
      bend: [0.7, 1.1],
      lean: [0, 0.25],
    });
    const total = ARCHETYPES.upright.share + ARCHETYPES.broad.share + ARCHETYPES.drooping.share;
    expect(total).toBeCloseTo(1, 12);
    // Requirement 5.12: the maximum Tip_Angle of every archetype stays at or below 1.40 rad.
    for (const spec of Object.values(ARCHETYPES)) {
      expect(spec.lean[1] + spec.bend[1]).toBeLessThanOrEqual(1.4);
    }
  });

  it('meadow tint and tip tint (design M9, M10)', () => {
    expect(MEADOW_TINT).toMatchObject({
      blueGreen: 0x467a52,
      yellowGreen: 0x86a040,
      straw: 0xb0a466,
      patchMix: 0.55,
      hueWavelength: 38,
      strawWavelength: 24,
      strawMax: 0.55,
      gainMin: 0.98,
      gainMax: 1.06,
    });
    expect([...TIP_TINT]).toEqual([1.22, 1.12, 0.8]);
    expect(TIP_STRENGTH).toBe(0.6);
  });

  it('drift field and atlas layout (design M12, M14)', () => {
    expect(DRIFT.wavelength).toBe(9);
    expect(DRIFT.mixShare).toBe(0.12);
    // Tuned in task 3.2 (design M14 records the final values).
    expect(DRIFT.offsets).toEqual({ daisy: 0.07, buttercup: 0.05, yarrow: -0.06, clover: 0, dandelion: -0.06 });
    expect(ATLAS).toEqual({ cols: 4, rows: 2, cellPx: 64, marginPx: 4, stemCell: 5 });
  });
});

describe('Species_Table (Requirements 9.1, 9.3)', () => {
  const TABLE = {
    daisy: { cell: 0, share: 0.26, stem: [0.42, 0.62], head: [1.0, 1.25], tilt: [0.15, 0.5], hex: [0xffffff, 0xf7f3ea, 0xf2efe4] },
    buttercup: { cell: 1, share: 0.24, stem: [0.36, 0.56], head: [0.8, 1.0], tilt: [0.2, 0.55], hex: [0xf2df85, 0xf4e59a, 0xefd98a] },
    yarrow: { cell: 2, share: 0.18, stem: [0.5, 0.7], head: [1.1, 1.35], tilt: [0.0, 0.2], hex: [0xf1ece0, 0xf0dde0, 0xe8e4d2] },
    clover: { cell: 3, share: 0.2, stem: [0.18, 0.3], head: [0.75, 0.95], tilt: [0.35, 0.7], hex: [0xe3b5cc, 0xf0ece4, 0xd8a9c4] },
    dandelion: { cell: 4, share: 0.12, stem: [0.4, 0.58], head: [0.95, 1.15], tilt: [0.35, 0.7], hex: [0xf2f1ea, 0xe9eae2] },
  } as const;

  it('lists the five species in table order', () => {
    expect([...SPECIES_ORDER]).toEqual(['daisy', 'buttercup', 'yarrow', 'clover', 'dandelion']);
    expect(Object.keys(SPECIES).sort()).toEqual([...SPECIES_ORDER].sort());
  });

  it.each(Object.keys(TABLE) as (keyof typeof TABLE)[])('%s matches the design table', (name) => {
    const want = TABLE[name];
    const got = SPECIES[name];
    expect(got.cell).toBe(want.cell);
    expect(got.share).toBe(want.share);
    expect([...got.stem]).toEqual([...want.stem]);
    expect([...got.head]).toEqual([...want.head]);
    expect([...got.tilt]).toEqual([...want.tilt]);
    expect(got.palette).toHaveLength(want.hex.length);
    got.palette.forEach((c, i) => {
      const ref = hexToLinear(want.hex[i]!);
      for (let k = 0; k < 3; k++) expect(c[k]).toBeCloseTo(ref[k]!, 12);
    });
  });

  it('cells are distinct and avoid the stem cell', () => {
    const cells = SPECIES_ORDER.map((s) => SPECIES[s].cell);
    expect(new Set(cells).size).toBe(cells.length);
    expect(cells).not.toContain(ATLAS.stemCell);
  });

  it('shares sum to 1', () => {
    const total = SPECIES_ORDER.reduce((sum, s) => sum + SPECIES[s].share, 0);
    expect(total).toBeCloseTo(1, 12);
  });

  it('every palette colour has luminance >= 0.45 and saturation <= 0.75 in linear RGB', () => {
    for (const s of SPECIES_ORDER) {
      for (const c of SPECIES[s].palette) {
        const [r, g, b] = c;
        const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        const max = Math.max(r, g, b);
        const sat = (max - Math.min(r, g, b)) / max;
        expect(lum, `${s} luminance`).toBeGreaterThanOrEqual(0.45);
        expect(sat, `${s} saturation`).toBeLessThanOrEqual(0.75);
      }
    }
  });
});

describe('today-equivalent blade (design M5)', () => {
  it('lean 0, bend 0.2255 puts the scaled arc tip within 0.01 of the baked tip (0, 1.05, 0.12)', () => {
    const [x, y, z] = bladeCenterline(1, 0, 0.2255).map((c) => c * 1.05) as [number, number, number];
    const dist = Math.hypot(x - 0, y - 1.05, z - 0.12);
    expect(dist).toBeLessThan(0.01);
    expect(y).toBeCloseTo(1.041, 3);
    expect(z).toBeCloseTo(0.118, 3);
  });

  it('the base of the spine is at the origin', () => {
    expect(bladeCenterline(0, 0, 0.2255)).toEqual([0, 0, 0]);
  });
});
