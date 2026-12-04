import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { FREQ_MAX, FREQ_MIN, NYQUIST_MARGIN, maxFrequency } from '../../src/math/audioMath';
import {
  ATTACK_MIN_S,
  BIRD_ACTIVITIES,
  BIRD_SYL_FREQ_MAX,
  BIRD_SYL_FREQ_MIN,
  EDGE_MAX_FRACTION,
  FLAT_BEND_MAX,
  FLUTTER_DEPTH_MAX,
  FLUTTER_RATE_MAX,
  FLUTTER_RATE_MIN,
  RELEASE_MIN_S,
  SWEEP_RATIO_MAX,
  SYLLABLE_MAX_S,
  SYLLABLE_MIN_S,
  TRILL_DEPTH_MAX,
  TRILL_RATE_MAX,
  TRILL_RATE_MIN,
  carsonBounds,
  curvePointCount,
  harmonicAllowed,
  planBirdEvents,
  songCarsonBounds,
  syllableCurves,
  syllableFrequencyAt,
  type BirdEvent,
  type BirdSong,
  type BirdSyllable,
  type ContourShape,
} from '../../src/math/birdSong';

const RUNS = { numRuns: 100 };
const SEED = fc.integer({ min: 0, max: 0xffffffff });
const ACTIVITY = fc.constantFrom(...BIRD_ACTIVITIES);
const HORIZON = fc.double({ min: 0, max: 3600, noNaN: true });
const SAMPLE_RATE = fc.oneof(
  fc.double({ min: 22_050, max: 96_000, noNaN: true }),
  fc.constantFrom(22_050, 44_100, 48_000, 88_200, 96_000),
);
const SHAPES: readonly ContourShape[] = ['up', 'down', 'chevron', 'flat'];

function allSongs(events: readonly BirdEvent[]): BirdSong[] {
  return events.flatMap((e) => [...e.songs]);
}

/** Contour breakpoints the shape actually passes through. */
function contourMinMax(s: BirdSyllable): { min: number; max: number } {
  const pts = s.shape === 'chevron' ? [s.startHz, s.endHz, s.peakHz] : [s.startHz, s.endHz];
  return { min: Math.min(...pts), max: Math.max(...pts) };
}

/**
 * Picks up to `k` songs from a plan by fractional indices, so Property 3 stays bounded in
 * run time (curves are ~250 points per syllable) while still sampling the whole horizon.
 */
function pickSongs(songs: readonly BirdSong[], picks: readonly number[]): BirdSong[] {
  if (songs.length === 0) return [];
  return picks.map((u) => songs[Math.min(songs.length - 1, Math.floor(u * songs.length))] as BirdSong);
}

describe('Feature: 04b-natural-birdsong, Property 1: Planned syllables are in spec', () => {
  /** **Validates: Requirements 1.1, 1.2, 1.3, 1.4, 1.5, 5.1** */
  it('every planned syllable and song lies within the pinned ranges', () => {
    fc.assert(
      fc.property(SEED, ACTIVITY, HORIZON, (seed, activity, horizon) => {
        const songs = allSongs(planBirdEvents(seed, horizon, activity));
        for (const song of songs) {
          // 1.5: harmonic gain in [0, 0.12]
          expect(song.harmonicGain).toBeGreaterThanOrEqual(0);
          expect(song.harmonicGain).toBeLessThanOrEqual(0.12);
          for (const s of song.syllables) {
            // 1.1: duration
            expect(s.durationSec).toBeGreaterThanOrEqual(SYLLABLE_MIN_S);
            expect(s.durationSec).toBeLessThanOrEqual(SYLLABLE_MAX_S);
            // 1.2: contour shape and ratio
            expect(SHAPES).toContain(s.shape);
            const { min, max } = contourMinMax(s);
            expect(min).toBeGreaterThan(0);
            const ratio = max / min;
            expect(ratio).toBeLessThanOrEqual(s.shape === 'flat' ? FLAT_BEND_MAX : SWEEP_RATIO_MAX);
            // 1.3: trill off, or rate [15, 40] and depth (0, 0.08]
            if (s.trillHz === 0 || s.trillDepth === 0) {
              expect(s.trillHz).toBe(0);
              expect(s.trillDepth).toBe(0);
            } else {
              expect(s.trillHz).toBeGreaterThanOrEqual(TRILL_RATE_MIN);
              expect(s.trillHz).toBeLessThanOrEqual(TRILL_RATE_MAX);
              expect(s.trillDepth).toBeGreaterThan(0);
              expect(s.trillDepth).toBeLessThanOrEqual(TRILL_DEPTH_MAX);
            }
            // 1.4: flutter off, or rate [10, 30] and depth (0, 0.35]
            if (s.flutterHz === 0 || s.flutterDepth === 0) {
              expect(s.flutterHz).toBe(0);
              expect(s.flutterDepth).toBe(0);
            } else {
              expect(s.flutterHz).toBeGreaterThanOrEqual(FLUTTER_RATE_MIN);
              expect(s.flutterHz).toBeLessThanOrEqual(FLUTTER_RATE_MAX);
              expect(s.flutterDepth).toBeGreaterThan(0);
              expect(s.flutterDepth).toBeLessThanOrEqual(FLUTTER_DEPTH_MAX);
            }
            // peak gain in (0, 1]
            expect(s.peakGain).toBeGreaterThan(0);
            expect(s.peakGain).toBeLessThanOrEqual(1);
            // 5.1: Carson bound within [1500, 7000]
            const cb = carsonBounds(s);
            expect(cb.lo).toBeGreaterThanOrEqual(BIRD_SYL_FREQ_MIN);
            expect(cb.hi).toBeLessThanOrEqual(BIRD_SYL_FREQ_MAX);
          }
        }
      }),
      RUNS,
    );
  });
});

/** In-range syllable generated directly, independent of the planner. */
const SYLLABLE: fc.Arbitrary<BirdSyllable> = fc
  .record({
    dur: fc.double({ min: SYLLABLE_MIN_S, max: SYLLABLE_MAX_S, noNaN: true }),
    shape: fc.constantFrom(...SHAPES),
    base: fc.double({ min: 1600, max: 3200, noNaN: true }),
    ratio: fc.double({ min: 1, max: SWEEP_RATIO_MAX, noNaN: true }),
    peakAt: fc.double({ min: 0.3, max: 0.7, noNaN: true }),
    curve: fc.double({ min: 0.5, max: 2, noNaN: true }),
    trillOn: fc.boolean(),
    trillHz: fc.double({ min: TRILL_RATE_MIN, max: TRILL_RATE_MAX, noNaN: true }),
    trillDepth: fc.double({ min: 1e-4, max: TRILL_DEPTH_MAX, noNaN: true }),
    flutterOn: fc.boolean(),
    flutterHz: fc.double({ min: FLUTTER_RATE_MIN, max: FLUTTER_RATE_MAX, noNaN: true }),
    flutterDepth: fc.double({ min: 1e-4, max: FLUTTER_DEPTH_MAX, noNaN: true }),
    peakGain: fc.double({ min: 1e-3, max: 1, noNaN: true }),
    attackFrac: fc.double({ min: 0.08, max: 0.35, noNaN: true }),
    releaseFrac: fc.double({ min: 0.2, max: 0.6, noNaN: true }),
    rising: fc.boolean(),
  })
  .map((r) => {
    const lo = r.base;
    const hi = r.base * (r.shape === 'flat' ? Math.min(r.ratio, FLAT_BEND_MAX) : r.ratio);
    let startHz = r.rising ? lo : hi;
    let endHz = r.rising ? hi : lo;
    let peakHz = Math.max(startHz, endHz);
    if (r.shape === 'up') [startHz, endHz] = [lo, hi];
    if (r.shape === 'down') [startHz, endHz] = [hi, lo];
    if (r.shape === 'chevron') {
      startHz = lo;
      endHz = lo + (hi - lo) * 0.3;
      peakHz = hi;
    } else {
      peakHz = Math.max(startHz, endHz);
    }
    let attackSec = Math.max(ATTACK_MIN_S, r.attackFrac * r.dur);
    let releaseSec = Math.max(RELEASE_MIN_S, r.releaseFrac * r.dur);
    const edgeMax = EDGE_MAX_FRACTION * r.dur;
    if (attackSec + releaseSec > edgeMax) {
      const k = (edgeMax / (attackSec + releaseSec)) * (1 - 1e-12);
      attackSec *= k;
      releaseSec *= k;
    }
    return {
      startSec: 0,
      durationSec: r.dur,
      shape: r.shape,
      startHz,
      endHz,
      peakHz,
      peakAt: r.peakAt,
      curve: r.curve,
      trillHz: r.trillOn ? r.trillHz : 0,
      trillDepth: r.trillOn ? r.trillDepth : 0,
      flutterHz: r.flutterOn ? r.flutterHz : 0,
      flutterDepth: r.flutterOn ? r.flutterDepth : 0,
      peakGain: r.peakGain,
      attackSec,
      releaseSec,
    };
  });

const raisedCosine = (x: number): number => 0.5 * (1 - Math.cos(Math.PI * Math.min(1, Math.max(0, x))));

function checkEnvelope(s: BirdSyllable): void {
  const { freq, gain } = syllableCurves(s);
  const n = Math.max(16, Math.ceil(s.durationSec * 1000) + 1);
  // 1.8: 1000 points per second, at least 16, start and end included
  expect(curvePointCount(s.durationSec)).toBe(n);
  expect(freq.length).toBe(n);
  expect(gain.length).toBe(n);
  // 1.6: exact zero at both ends
  expect(gain[0]).toBe(0);
  expect(gain[n - 1]).toBe(0);
  // 1.6: attack >= 3 ms, release >= 5 ms
  expect(s.attackSec).toBeGreaterThanOrEqual(ATTACK_MIN_S);
  expect(s.releaseSec).toBeGreaterThanOrEqual(RELEASE_MIN_S);
  const step = s.durationSec / (n - 1);
  for (let i = 0; i < n; i++) {
    const g = gain[i] as number;
    const f = freq[i] as number;
    expect(Number.isFinite(g)).toBe(true);
    expect(Number.isFinite(f)).toBe(true);
    // 1.7: within [0, peakGain]
    expect(g).toBeGreaterThanOrEqual(0);
    expect(g).toBeLessThanOrEqual(s.peakGain);
    // 1.6: raised-cosine edges bound the envelope during attack and release
    const t = i === n - 1 ? s.durationSec : i * step;
    const edge = Math.min(raisedCosine(t / s.attackSec), raisedCosine((s.durationSec - t) / s.releaseSec));
    expect(g).toBeLessThanOrEqual(s.peakGain * edge + 1e-6);
  }
}

describe('Feature: 04b-natural-birdsong, Property 2: Envelope curves start and end at zero and stay bounded', () => {
  /** **Validates: Requirements 1.6, 1.7, 1.8** */
  it('generated in-range syllables give zero-ended, bounded, finite curves', () => {
    fc.assert(fc.property(SYLLABLE, (s) => checkEnvelope(s)), RUNS);
  });

  /** **Validates: Requirements 1.6, 1.7, 1.8** */
  it('planned syllables give zero-ended, bounded, finite curves', () => {
    fc.assert(
      fc.property(
        SEED,
        ACTIVITY,
        fc.array(fc.double({ min: 0, max: 1, maxExcluded: true, noNaN: true }), { minLength: 1, maxLength: 4 }),
        (seed, activity, picks) => {
          const songs = pickSongs(allSongs(planBirdEvents(seed, 900, activity)), picks);
          for (const song of songs) for (const s of song.syllables) checkEnvelope(s);
        },
      ),
      RUNS,
    );
  });
});

describe('Feature: 04b-natural-birdsong, Property 3: Every instantaneous frequency is in band at every sample rate', () => {
  /** **Validates: Requirements 5.1, 5.2, 5.3** */
  it('curve values, analytic frequencies, and the harmonic stay in band', () => {
    fc.assert(
      fc.property(
        SEED,
        ACTIVITY,
        SAMPLE_RATE,
        fc.array(fc.double({ min: 0, max: 1, maxExcluded: true, noNaN: true }), { minLength: 1, maxLength: 6 }),
        fc.array(fc.double({ min: 0, max: 1, noNaN: true }), { minLength: 8, maxLength: 8 }),
        (seed, activity, sr, picks, times) => {
          const band = maxFrequency(sr);
          expect(band).toBeLessThanOrEqual(Math.min(FREQ_MAX, NYQUIST_MARGIN * sr));
          const songs = pickSongs(allSongs(planBirdEvents(seed, 1800, activity)), picks);
          for (const song of songs) {
            let curveMax = -Infinity;
            for (const s of song.syllables) {
              const cb = carsonBounds(s);
              const { freq } = syllableCurves(s);
              for (const f of freq) {
                expect(f).toBeGreaterThanOrEqual(cb.lo);
                expect(f).toBeLessThanOrEqual(cb.hi);
                expect(f).toBeGreaterThanOrEqual(FREQ_MIN);
                expect(f).toBeLessThanOrEqual(band);
                if (f > curveMax) curveMax = f;
              }
              // Analytic instantaneous frequency (contour x (1 +/- trill depth)) at sampled times.
              const { min, max } = contourMinMax(s);
              const tol = 1e-9 * max;
              for (const u of times) {
                const f = syllableFrequencyAt(s, u * s.durationSec);
                expect(Number.isFinite(f)).toBe(true);
                expect(f).toBeGreaterThanOrEqual(min * (1 - s.trillDepth) - tol);
                expect(f).toBeLessThanOrEqual(max * (1 + s.trillDepth) + tol);
                expect(f).toBeGreaterThanOrEqual(cb.lo - tol);
                expect(f).toBeLessThanOrEqual(cb.hi + tol);
                expect(f).toBeGreaterThanOrEqual(FREQ_MIN);
                expect(f).toBeLessThan(NYQUIST_MARGIN * sr);
                expect(f).toBeLessThanOrEqual(band);
              }
            }
            // 5.3: harmonic gate is exact, and an allowed harmonic stays in band.
            const hi = songCarsonBounds(song).hi;
            const allowed = harmonicAllowed(song, sr);
            expect(allowed).toBe(song.harmonicGain > 0 && 2 * hi <= band);
            if (allowed) {
              expect(2 * curveMax).toBeLessThanOrEqual(band);
              expect(2 * curveMax).toBeLessThanOrEqual(FREQ_MAX);
            }
          }
        },
      ),
      RUNS,
    );
  });
});
