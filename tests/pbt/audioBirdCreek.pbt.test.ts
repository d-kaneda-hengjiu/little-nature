import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
  BIRD_ATTACK_S,
  BIRD_FREQ_MAX,
  BIRD_FREQ_MIN,
  BIRD_IOI_MAX_S,
  BIRD_IOI_MIN_S,
  BIRD_NOTES_MAX,
  BIRD_NOTES_MIN,
  BIRD_RELEASE_S,
  CREEK_FAR,
  CREEK_GAIN_FLOOR,
  CREEK_PAN_MAX,
  CREEK_PAN_RADIUS,
  birdNoteEnvelope,
  creekControl,
  planBirdPhrases,
  type CameraPose,
} from '../../src/math/audioMath';
import { A1, A2, K1, K2, cxOf } from '../../src/math/terrainHeight';

const RUNS = { numRuns: 200 };
const TIME_EPS = 1e-9;
const SEED = fc.integer({ min: -(2 ** 31), max: 2 ** 31 - 1 });
const HORIZON = fc.double({ min: 0, max: 600, noNaN: true });

describe('bird planner properties', () => {
  /**
   * Feature: 04-procedural-soundscape, Property 5: Bird planner is deterministic and in spec
   * **Validates: Requirements 5.1, 5.2, 5.3, 5.4, 5.5**
   */
  it('Property 5: phrases are ordered, spaced, and well formed', () => {
    fc.assert(
      fc.property(SEED, HORIZON, (seed, horizon) => {
        const phrases = planBirdPhrases(seed, horizon);
        let prevOnset = 0; // the first onset is measured from time 0
        for (const phrase of phrases) {
          const ioi = phrase.onsetSec - prevOnset;
          expect(ioi).toBeGreaterThanOrEqual(BIRD_IOI_MIN_S - TIME_EPS);
          expect(ioi).toBeLessThanOrEqual(BIRD_IOI_MAX_S + TIME_EPS);
          expect(phrase.onsetSec).toBeLessThanOrEqual(horizon);
          prevOnset = phrase.onsetSec;

          expect(phrase.pan).toBeGreaterThanOrEqual(-1);
          expect(phrase.pan).toBeLessThanOrEqual(1);

          const n = phrase.notes.length;
          expect(n).toBeGreaterThanOrEqual(BIRD_NOTES_MIN);
          expect(n).toBeLessThanOrEqual(BIRD_NOTES_MAX);

          for (let k = 0; k < n; k++) {
            const note = phrase.notes[k]!;
            expect(note.freqHz).toBeGreaterThanOrEqual(BIRD_FREQ_MIN);
            expect(note.freqHz).toBeLessThanOrEqual(BIRD_FREQ_MAX);
            expect(note.peakGain).toBeGreaterThan(0);
            expect(note.peakGain).toBeLessThanOrEqual(1);
            expect(note.startSec).toBeGreaterThanOrEqual(0);
            if (k > 0) {
              const prev = phrase.notes[k - 1]!;
              // Notes within a phrase never overlap.
              expect(note.startSec).toBeGreaterThanOrEqual(prev.startSec + prev.durationSec);
            }

            const env = birdNoteEnvelope(note);
            expect(env[0]!.gain).toBe(0);
            expect(env[env.length - 1]!.gain).toBe(0);
            expect(env[0]!.timeSec).toBe(note.startSec);
            expect(env[env.length - 1]!.timeSec).toBeCloseTo(note.startSec + note.durationSec, 9);
            for (let i = 1; i < env.length; i++) {
              expect(env[i]!.timeSec).toBeGreaterThanOrEqual(env[i - 1]!.timeSec);
            }
            const peak = Math.max(...env.map((p) => p.gain));
            expect(peak).toBe(note.peakGain);
            // BIRD_ATTACK_S rise and BIRD_RELEASE_S fall.
            expect(env[1]!.timeSec - env[0]!.timeSec).toBeCloseTo(BIRD_ATTACK_S, 9);
            expect(env[env.length - 1]!.timeSec - env[env.length - 2]!.timeSec).toBeCloseTo(
              BIRD_RELEASE_S,
              9,
            );
          }
        }
      }),
      RUNS,
    );
  });

  it('Property 5: planning is deterministic per seed and prefix-stable across horizons', () => {
    fc.assert(
      fc.property(SEED, HORIZON, HORIZON, (seed, h1, h2) => {
        const lo = Math.min(h1, h2);
        const hi = Math.max(h1, h2);
        const a = planBirdPhrases(seed, hi);
        expect(planBirdPhrases(seed, hi)).toEqual(a);
        const short = planBirdPhrases(seed, lo);
        expect(a.slice(0, short.length)).toEqual(short);
        // Everything past the shorter plan starts after its horizon.
        for (const p of a.slice(short.length)) expect(p.onsetSec).toBeGreaterThan(lo);
      }),
      RUNS,
    );
  });
});

/*
 * Lipschitz constants for creekControl, derived from its formula:
 *   |d cxOf/dz| <= A1*K1 + A2*K2 = 9*0.031 + 3.2*0.0773 ≈ 0.5264, so the creek offset
 *   dx = cxOf(z) - x changes by at most |Δx| + CX_LIP*|Δz|.
 *   gainFactor = 1 - (1 - FLOOR) * smoothstep(d / CREEK_FAR); max smoothstep slope is 1.5, so
 *   |Δgain| <= (1 - FLOOR) * 1.5 / CREEK_FAR * |Δd| = 0.02125 * |Δd|, and |Δd| <= |Δdx|.
 *   pan = PAN_MAX * cos(yaw) * s(dx), s(dx) = dx / hypot(dx, R); |s'| <= 1/R and |s| < 1, so
 *   |Δpan| <= PAN_MAX/R * |Δdx| + PAN_MAX * |Δyaw| = 0.2*|Δdx| + 0.8*|Δyaw|.
 */
const CX_LIP = A1 * K1 + A2 * K2;
const GAIN_LIP = ((1 - CREEK_GAIN_FLOOR) * 1.5) / CREEK_FAR;
const PAN_LIP_DX = CREEK_PAN_MAX / CREEK_PAN_RADIUS;
const PAN_LIP_YAW = CREEK_PAN_MAX;
const LIP_SLACK = 1e-9;

const COORD = fc.double({ min: -500, max: 500, noNaN: true });
const YAW = fc.double({ min: -20, max: 20, noNaN: true });
const DELTA = fc.oneof(
  fc.double({ min: -1e-3, max: 1e-3, noNaN: true }),
  fc.double({ min: -1, max: 1, noNaN: true }),
);
const FINITE_POSE = fc.record({ x: COORD, z: COORD, yaw: YAW });
const MAYBE = (arb: fc.Arbitrary<number>): fc.Arbitrary<number> =>
  fc.oneof(arb, fc.constantFrom(Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY));
const NON_FINITE_POSE = fc
  .record({ x: MAYBE(COORD), z: MAYBE(COORD), yaw: MAYBE(YAW) })
  .filter((p) => !Number.isFinite(p.x) || !Number.isFinite(p.z) || !Number.isFinite(p.yaw));

describe('creek control properties', () => {
  /**
   * Feature: 04-procedural-soundscape, Property 8: Creek mapping is bounded and continuous
   * **Validates: Requirements 8.1, 8.2, 8.3, 8.4**
   */
  it('Property 8: gainFactor and pan are bounded, and pan follows the creek side', () => {
    fc.assert(
      fc.property(FINITE_POSE, (pose) => {
        const { gainFactor, pan } = creekControl(pose);
        expect(gainFactor).toBeGreaterThanOrEqual(0);
        expect(gainFactor).toBeLessThanOrEqual(1);
        expect(pan).toBeGreaterThanOrEqual(-1);
        expect(pan).toBeLessThanOrEqual(1);
        // Creek on the camera's right (cos(yaw) * dx > 0) maps to positive pan.
        const side = Math.cos(pose.yaw) * (cxOf(pose.z) - pose.x);
        if (pan !== 0) expect(Math.sign(pan)).toBe(Math.sign(side));
      }),
      RUNS,
    );
  });

  it('Property 8: gainFactor is 1 on the centerline and falls monotonically to the floor', () => {
    fc.assert(
      fc.property(
        COORD,
        YAW,
        fc.double({ min: 0, max: 2 * CREEK_FAR, noNaN: true }),
        fc.double({ min: 0, max: 2 * CREEK_FAR, noNaN: true }),
        fc.boolean(),
        (z, yaw, da, db, leftBank) => {
          const c = cxOf(z);
          expect(creekControl({ x: c, z, yaw }).gainFactor).toBe(1);
          const near = Math.min(da, db);
          const far = Math.max(da, db);
          const sgn = leftBank ? -1 : 1;
          const gNear = creekControl({ x: c + sgn * near, z, yaw }).gainFactor;
          const gFar = creekControl({ x: c + sgn * far, z, yaw }).gainFactor;
          expect(gFar).toBeLessThanOrEqual(gNear);
          expect(gFar).toBeGreaterThanOrEqual(CREEK_GAIN_FLOOR);
          if (far >= CREEK_FAR) expect(gFar).toBe(CREEK_GAIN_FLOOR);
        },
      ),
      RUNS,
    );
  });

  it('Property 8: gainFactor and pan are Lipschitz-continuous in x, z, and yaw', () => {
    fc.assert(
      fc.property(FINITE_POSE, DELTA, DELTA, DELTA, (p, ex, ez, ey) => {
        const q: CameraPose = { x: p.x + ex, z: p.z + ez, yaw: p.yaw + ey };
        const a = creekControl(p);
        const b = creekControl(q);
        const ddx = Math.abs(q.x - p.x) + CX_LIP * Math.abs(q.z - p.z);
        const dyaw = Math.abs(q.yaw - p.yaw);
        expect(Math.abs(b.gainFactor - a.gainFactor)).toBeLessThanOrEqual(GAIN_LIP * ddx + LIP_SLACK);
        expect(Math.abs(b.pan - a.pan)).toBeLessThanOrEqual(
          PAN_LIP_DX * ddx + PAN_LIP_YAW * dyaw + LIP_SLACK,
        );
      }),
      RUNS,
    );
  });

  it('Property 8: non-finite pose components give a safe gain and zero pan', () => {
    fc.assert(
      fc.property(NON_FINITE_POSE, (pose) => {
        const { gainFactor, pan } = creekControl(pose);
        expect(Number.isFinite(gainFactor)).toBe(true);
        expect(gainFactor).toBeGreaterThanOrEqual(0);
        expect(gainFactor).toBeLessThanOrEqual(1);
        expect(pan).toBe(0);
      }),
      RUNS,
    );
  });
});
