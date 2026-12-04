import { describe, it, expect, beforeAll } from 'vitest';
import fc from 'fast-check';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  BUTTERFLY_WIND_DROP,
  FAUNA_COUNTS,
  FIREFLY_COUNT,
  FIREFLY_MAX_SPEED,
  LEAF_MAX_SPEED,
  LEAF_MAX_SPEED_WIND,
  LEAF_POOL,
  activeLeafCount,
  butterflyDrop,
  butterflyPose,
  butterflyTargetCount,
  fireflyState,
  leafPose,
  leafSwayGain,
  makeButterflies,
  makeFireflies,
  makeLeaves,
  type LeafParams,
  type Vec3,
} from '../../src/math/faunaMotion';
import { placeTrees } from '../../src/math/floraPlacement';
import { terrainH, WATER_Y, WORLD_SIZE } from '../../src/math/terrainHeight';

const RUNS = 100;
const EPS = 1e-9;
const HALF_WORLD = WORLD_SIZE / 2;

const seedArb = fc.integer({ min: 0, max: 2 ** 32 - 1 });
const timeArb = fc.double({ min: 0, max: 1e5, noNaN: true, noDefaultInfinity: true });
const timesArb = fc.array(timeArb, { minLength: 1, maxLength: 8 });
/** Wind_Strength in range, with the edges and the default weighted in. */
const strengthArb = fc.oneof(
  { weight: 5, arbitrary: fc.double({ min: 0, max: 1, noNaN: true }) },
  { weight: 1, arbitrary: fc.constantFrom(0, 0.5, 0.6, 1) },
);
const unitArb = fc.double({ min: 0, max: 1, noNaN: true });
/** Motion-time step in (0, 0.05]. */
const stepArb = fc.double({ min: 1e-7, max: 0.05, noNaN: true, noDefaultInfinity: true });

const dist = (a: Vec3, b: Vec3): number => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
const groundOrWater = (x: number, z: number): number => Math.max(terrainH(x, z), WATER_Y);

/** Leaves per (tree seed, leaf seed); placement is the expensive part, so cache it. */
const leafCache = new Map<string, readonly LeafParams[]>();
function leavesFor(treeSeed: number, leafSeed: number): readonly LeafParams[] {
  const key = `${treeSeed}:${leafSeed}`;
  let v = leafCache.get(key);
  if (!v) {
    v = makeLeaves(placeTrees(treeSeed), leafSeed);
    leafCache.set(key, v);
  }
  return v;
}

/**
 * The pre-spec-06 `makeLeaves`, loaded from git so the "first 60 leaves are the old 60" check
 * compares against the real pre-spec-06 code. Pinned to the last commit before spec 06 touched
 * `faunaMotion.ts` (HEAD no longer works once spec 06 is committed). The file is written to `tmp/`
 * (scratch, not committed) with its relative imports pointed at `src/math/`. Null when git or the
 * commit is unavailable.
 */
const PRE_SPEC06_REF = '2b48ae1';
type MakeLeaves = (trees: ReturnType<typeof placeTrees>, seed?: number) => readonly LeafParams[];
let headMakeLeaves: MakeLeaves | null = null;
let headLeafCount = 0;
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

beforeAll(async () => {
  try {
    const src = execFileSync('git', ['show', `${PRE_SPEC06_REF}:src/math/faunaMotion.ts`], { cwd: ROOT, encoding: 'utf8' });
    const mathDir = resolve(ROOT, 'src/math');
    const patched = src.replace(/from '\.\/([A-Za-z]+)'/g, (_m, name: string) => `from '${resolve(mathDir, name)}'`);
    const out = resolve(ROOT, 'tmp/head-fauna/faunaMotion.head.ts');
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, patched);
    const mod = (await import(/* @vite-ignore */ pathToFileURL(out).href)) as {
      makeLeaves: MakeLeaves;
      FAUNA_COUNTS: { leaves: number };
    };
    headMakeLeaves = mod.makeLeaves;
    headLeafCount = mod.FAUNA_COUNTS.leaves;
  } catch {
    headMakeLeaves = null;
  }
}, 60_000);

describe('Feature: 06-environment-time-weather-wind, Property 9: Fauna stays within its bounds in any wind', () => {
  // **Validates: Requirements 10.6**
  it('activeLeafCount(s) is in [30, 90] and 60 at the default; leafSwayGain is in [0.7, 1.3]', () => {
    fc.assert(
      fc.property(strengthArb, (s) => {
        const n = activeLeafCount(s);
        expect(Number.isInteger(n)).toBe(true);
        expect(n).toBeGreaterThanOrEqual(30);
        expect(n).toBeLessThanOrEqual(LEAF_POOL);
        expect(n).toBe(Math.round(30 + 60 * s));
        const g = leafSwayGain(s);
        expect(g).toBeGreaterThanOrEqual(0.7 - EPS);
        expect(g).toBeLessThanOrEqual(1.3 + EPS);
      }),
      { numRuns: RUNS },
    );
    expect(activeLeafCount(0.5)).toBe(60);
    expect(leafSwayGain(0.5)).toBe(1);
  });

  // **Validates: Requirements 10.6**
  it('the first 60 leaves of the 90-leaf pool equal the committed 60-leaf draw', async () => {
    expect(FAUNA_COUNTS.leaves).toBe(90);
    if (!headMakeLeaves) {
      console.warn('faunaWind: git HEAD source unavailable; skipping the 60-leaf prefix comparison');
      return;
    }
    expect(headLeafCount).toBe(60);
    const head = headMakeLeaves;
    fc.assert(
      fc.property(seedArb, seedArb, (treeSeed, leafSeed) => {
        const trees = placeTrees(treeSeed);
        const today = head(trees, leafSeed);
        const pool = makeLeaves(trees, leafSeed);
        expect(pool.length).toBe(90);
        expect(today.length).toBe(60);
        expect(pool.slice(0, 60)).toEqual(today);
      }),
      // Two tree placements plus two leaf draws per run; 100 runs stay in the time budget.
      { numRuns: RUNS },
    );
  }, 120_000);

  // **Validates: Requirements 10.7, 10.8**
  it('leaves with sway gain leafSwayGain(s) move at most LEAF_MAX_SPEED_WIND (LEAF_MAX_SPEED at s <= 0.5)', () => {
    fc.assert(
      fc.property(
        seedArb,
        seedArb,
        fc.nat({ max: LEAF_POOL - 1 }),
        strengthArb,
        timeArb,
        stepArb,
        (treeSeed, leafSeed, i, s, t, h) => {
          const p = leavesFor(treeSeed, leafSeed)[i]!;
          const g = leafSwayGain(s);
          const a = leafPose(p, t, g);
          const b = leafPose(p, t + h, g);
          // The respawn wrap is a hidden teleport (envelope 0), not motion.
          fc.pre(a.cycle === b.cycle);
          const d = dist(a.pos, b.pos);
          expect(d).toBeLessThanOrEqual(LEAF_MAX_SPEED_WIND * h + EPS);
          if (s <= 0.5) expect(d).toBeLessThanOrEqual(LEAF_MAX_SPEED * h + EPS);
        },
      ),
      { numRuns: 200 },
    );
  }, 120_000);

  // **Validates: Requirements 10.7**
  it('a sway-gain change at a respawn never moves the leaf (pose at cycle start is gain-independent, envelope 0)', () => {
    fc.assert(
      fc.property(seedArb, seedArb, fc.nat({ max: LEAF_POOL - 1 }), fc.integer({ min: 0, max: 1000 }), strengthArb, (ts, ls, i, cyc, s) => {
        const p = leavesFor(ts, ls)[i]!;
        // Just after the wrap: `cyc * period - offset` alone can round into the end of the
        // previous cycle (u ~ 1), where the sway is not 0. The renderer swaps the gain on the
        // first frame of the new cycle, so test there.
        const tStart = (cyc + 1e-7) * p.period - p.offset;
        const a = leafPose(p, tStart, 1);
        fc.pre(a.cycle === cyc);
        const b = leafPose(p, tStart, leafSwayGain(s));
        expect(b.cycle).toBe(cyc);
        expect(b.envelope).toBeLessThan(1e-6);
        expect(dist(a.pos, b.pos)).toBeLessThanOrEqual(1e-5);
      }),
      { numRuns: RUNS },
    );
  });

  // **Validates: Requirements 10.8**
  it('leaves with sway gain leafSwayGain(s) stay inside the world and >= 0.05 above ground or water', () => {
    fc.assert(
      fc.property(seedArb, seedArb, strengthArb, timesArb, (treeSeed, leafSeed, s, times) => {
        const g = leafSwayGain(s);
        for (const p of leavesFor(treeSeed, leafSeed)) {
          for (const t of times) {
            const { pos } = leafPose(p, t, g);
            expect(Math.abs(pos.x)).toBeLessThanOrEqual(HALF_WORLD);
            expect(Math.abs(pos.z)).toBeLessThanOrEqual(HALF_WORLD);
            expect(pos.y - groundOrWater(pos.x, pos.z)).toBeGreaterThanOrEqual(0.05 - EPS);
          }
        }
      }),
      { numRuns: RUNS },
    );
  }, 120_000);

  // **Validates: Requirements 6.8, 10.9**
  it('butterflyTargetCount is in [0, 9], 9 for s <= 0.6 in full daylight without rain, 3 at s = 1, non-increasing in s', () => {
    fc.assert(
      fc.property(unitArb, unitArb, unitArb, unitArb, (a, b, d, r) => {
        const [lo, hi] = a <= b ? [a, b] : [b, a];
        const nLo = butterflyTargetCount(lo, d, r);
        const nHi = butterflyTargetCount(hi, d, r);
        for (const n of [nLo, nHi]) {
          expect(Number.isInteger(n)).toBe(true);
          expect(n).toBeGreaterThanOrEqual(0);
          expect(n).toBeLessThanOrEqual(FAUNA_COUNTS.butterflies);
        }
        expect(nHi).toBeLessThanOrEqual(nLo);
        expect(butterflyTargetCount(Math.min(lo, 0.6), 1, 0)).toBe(9);
      }),
      { numRuns: RUNS },
    );
    expect(butterflyTargetCount(1, 1, 0)).toBe(3);
    expect(butterflyTargetCount(0.5, 0, 0)).toBe(0);
    expect(butterflyTargetCount(0.5, 1, 1)).toBe(0);
  });

  // **Validates: Requirements 10.10**
  it('butterflies lowered by butterflyDrop(s) keep a ground clearance of at least 0.1', () => {
    fc.assert(
      fc.property(seedArb, strengthArb, timesArb, (seed, s, times) => {
        const drop = butterflyDrop(s);
        expect(drop).toBeGreaterThanOrEqual(0);
        expect(drop).toBeLessThanOrEqual(BUTTERFLY_WIND_DROP + EPS);
        if (s <= 0.6) expect(drop).toBe(0);
        for (const p of makeButterflies(seed)) {
          for (const t of times) {
            const { pos } = butterflyPose(p, t);
            expect(pos.y - drop - terrainH(pos.x, pos.z)).toBeGreaterThanOrEqual(0.1 - EPS);
          }
        }
      }),
      { numRuns: RUNS },
    );
  }, 120_000);

  // **Validates: Requirements 6.7**
  it('64 fireflies per seed move at most FIREFLY_MAX_SPEED with glow in [0, 1]', () => {
    fc.assert(
      fc.property(seedArb, fc.nat({ max: FIREFLY_COUNT - 1 }), timeArb, stepArb, (seed, i, t, h) => {
        const flies = makeFireflies(seed);
        expect(flies.length).toBe(FIREFLY_COUNT);
        const p = flies[i]!;
        const a = fireflyState(p, t);
        const b = fireflyState(p, t + h);
        expect(dist(a.pos, b.pos)).toBeLessThanOrEqual(FIREFLY_MAX_SPEED * h + EPS);
        for (const st of [a, b]) {
          expect(st.glow).toBeGreaterThanOrEqual(0);
          expect(st.glow).toBeLessThanOrEqual(1);
          expect(Number.isFinite(st.pos.x + st.pos.y + st.pos.z)).toBe(true);
        }
      }),
      { numRuns: RUNS },
    );
  });
});
