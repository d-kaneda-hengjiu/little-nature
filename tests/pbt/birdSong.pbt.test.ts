import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import {
  ACTIVITY_PROFILES,
  BIRD_ACTIVITIES,
  BIRD_DIST_MAX_M,
  BIRD_DIST_MIN_M,
  BIRD_EVENT_GAP_S,
  BIRD_EVENT_MAX_S,
  BIRD_SYL_FREQ_MAX,
  BIRD_SYL_FREQ_MIN,
  CUE_DISTANCE_M,
  CUE_GAIN_SCALE,
  PHRASE_MAX_S,
  PHRASE_SYLLABLES_MAX,
  PHRASE_SYLLABLES_MIN,
  PHRASE_TEMPO_JITTER,
  RESPONSE_GAP_MAX_S,
  RESPONSE_GAP_MIN_S,
  SINGER_DIST_SEPARATION_M,
  SINGER_PAN_MIN,
  SINGER_TEMPO_RANGE,
  SYLLABLE_GAP_MIN_S,
  SYLLABLE_MAX_S,
  SYLLABLE_MIN_S,
  SYLLABLE_PEAK_GAIN_RANGE,
  TEMPLATES,
  carsonBounds,
  completionCueSong,
  isBirdActivity,
  planBirdEvents,
  type BirdActivity,
  type BirdEvent,
  type BirdSong,
  type BirdTemplateId,
} from '../../src/math/birdSong';
import { BIRD_PAN_MAX } from '../../src/math/audioMath';

const RUNS = 100;
const TIMEOUT_MS = 120_000;
/** Matches the 1e-9 margins built into the planner, plus floating-point headroom. */
const EPS = 1e-9;

const seedArb = fc.integer({ min: -0x80000000, max: 0xffffffff });
const activityArb = fc.constantFrom<BirdActivity>(...BIRD_ACTIVITIES);
const horizonArb = fc.double({ min: 0, max: 3600, noNaN: true });

/** Combined tempo factor range: singer factor times per-phrase factor. */
const TEMPO_MIN = SINGER_TEMPO_RANGE[0] * (1 - PHRASE_TEMPO_JITTER);
const TEMPO_MAX = SINGER_TEMPO_RANGE[1] * (1 + PHRASE_TEMPO_JITTER);

function gapsOf(song: BirdSong): number[] {
  const gaps: number[] = [];
  for (let i = 1; i < song.syllables.length; i++) {
    const prev = song.syllables[i - 1]!;
    gaps.push(song.syllables[i]!.startSec - (prev.startSec + prev.durationSec));
  }
  return gaps;
}

/** Song shape shared by planned songs and the completion cue. */
function expectSongShape(song: BirdSong): void {
  const n = song.syllables.length;
  expect(n).toBeGreaterThanOrEqual(PHRASE_SYLLABLES_MIN);
  expect(n).toBeLessThanOrEqual(PHRASE_SYLLABLES_MAX);
  expect(song.syllables[0]!.startSec).toBe(0);
  for (const g of gapsOf(song)) expect(g).toBeGreaterThanOrEqual(SYLLABLE_GAP_MIN_S - EPS);
  const last = song.syllables[n - 1]!;
  expect(song.durationSec).toBeCloseTo(last.startSec + last.durationSec, 12);
  expect(song.durationSec).toBeLessThanOrEqual(PHRASE_MAX_S + EPS);
  for (const s of song.syllables) {
    expect(s.durationSec).toBeGreaterThanOrEqual(SYLLABLE_MIN_S);
    expect(s.durationSec).toBeLessThanOrEqual(SYLLABLE_MAX_S);
    const cb = carsonBounds(s);
    expect(cb.lo).toBeGreaterThanOrEqual(BIRD_SYL_FREQ_MIN - EPS);
    expect(cb.hi).toBeLessThanOrEqual(BIRD_SYL_FREQ_MAX + EPS);
  }
}

/** Song fields that must lie within the template's (tempo-widened) ranges. */
function expectWithinTemplate(song: BirdSong): void {
  const t = TEMPLATES[song.template];
  expect(song.syllables.length).toBeLessThanOrEqual(t.syllables[1]);
  // warbler and whistle can never exceed 2.0 s, so they are never truncated below the template minimum.
  if (song.template === 'warbler' || song.template === 'whistle') {
    expect(song.syllables.length).toBeGreaterThanOrEqual(t.syllables[0]);
  }
  expect(song.harmonicGain).toBeGreaterThanOrEqual(t.harmonic[0] - EPS);
  expect(song.harmonicGain).toBeLessThanOrEqual(t.harmonic[1] + EPS);
  const durLo = Math.max(SYLLABLE_MIN_S, t.syllableS[0] * TEMPO_MIN) - EPS;
  const durHi = Math.min(SYLLABLE_MAX_S, t.syllableS[1] * TEMPO_MAX) + EPS;
  for (const s of song.syllables) {
    expect(t.contours).toContain(s.shape);
    expect(s.durationSec).toBeGreaterThanOrEqual(durLo);
    expect(s.durationSec).toBeLessThanOrEqual(durHi);
    if (t.trill.prob === 0) expect(s.trillHz).toBe(0);
    if (s.trillHz > 0) {
      expect(s.trillHz).toBeGreaterThanOrEqual(t.trill.rateHz[0] - EPS);
      expect(s.trillHz).toBeLessThanOrEqual(t.trill.rateHz[1] + EPS);
      expect(s.trillDepth).toBeGreaterThanOrEqual(t.trill.depth[0] - EPS);
      expect(s.trillDepth).toBeLessThanOrEqual(t.trill.depth[1] + EPS);
    } else {
      expect(s.trillDepth).toBe(0);
    }
    if (t.flutter.prob === 0) expect(s.flutterHz).toBe(0);
    if (s.flutterHz > 0) {
      expect(s.flutterHz).toBeGreaterThanOrEqual(t.flutter.rateHz[0] - EPS);
      expect(s.flutterHz).toBeLessThanOrEqual(t.flutter.rateHz[1] + EPS);
      expect(s.flutterDepth).toBeGreaterThanOrEqual(t.flutter.depth[0] - EPS);
      expect(s.flutterDepth).toBeLessThanOrEqual(t.flutter.depth[1] + EPS);
    } else {
      expect(s.flutterDepth).toBe(0);
    }
  }
  const gapLo = Math.max(SYLLABLE_GAP_MIN_S, t.gapS[0] * TEMPO_MIN) - EPS;
  const gapHi = t.gapS[1] * TEMPO_MAX + EPS;
  for (const g of gapsOf(song)) {
    expect(g).toBeGreaterThanOrEqual(gapLo);
    expect(g).toBeLessThanOrEqual(gapHi);
  }
}

/** Absolute [start, end] of every song in the plan, in plan order. */
function songIntervals(events: readonly BirdEvent[]): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  for (const e of events) {
    for (const s of e.songs) out.push([e.onsetSec + s.onsetSec, e.onsetSec + s.onsetSec + s.durationSec]);
  }
  return out;
}

describe('Feature: 04b-natural-birdsong, Property 4: Songs and events are well formed', () => {
  /** **Validates: Requirements 2.1, 2.2, 2.4, 2.5, 3.1** */
  it(
    'every planned song, response, and singer pair is in spec',
    () => {
      fc.assert(
        fc.property(seedArb, activityArb, horizonArb, (seed, activity, horizon) => {
          const p = ACTIVITY_PROFILES[activity];
          const events = planBirdEvents(seed, horizon, activity);
          const singers = new Map<string, { pan: number; distanceM: number }>();
          for (const e of events) {
            expect(e.songs.length === 1 || e.songs.length === 2).toBe(true);
            const call = e.songs[0]!;
            expect(call.onsetSec).toBe(0);
            for (const song of e.songs) {
              expectSongShape(song);
              expectWithinTemplate(song);
              expect(p.weights[song.template]).toBeGreaterThan(0);
              expect(song.distanceM).toBeGreaterThanOrEqual(Math.max(BIRD_DIST_MIN_M, p.distMinM) - EPS);
              expect(song.distanceM).toBeLessThanOrEqual(Math.min(BIRD_DIST_MAX_M, p.distMaxM) + EPS);
              expect(Math.abs(song.pan)).toBeGreaterThanOrEqual(SINGER_PAN_MIN - EPS);
              expect(Math.abs(song.pan)).toBeLessThanOrEqual(BIRD_PAN_MAX + EPS);
              // A singer is the same bird for the whole plan.
              const key = `${song.template}:${song.singer}`;
              const prev = singers.get(key);
              if (prev) {
                expect(song.pan).toBe(prev.pan);
                expect(song.distanceM).toBe(prev.distanceM);
              } else {
                singers.set(key, { pan: song.pan, distanceM: song.distanceM });
              }
            }
            if (e.songs.length === 2) {
              const resp = e.songs[1]!;
              expect(resp.template).toBe(call.template);
              expect(resp.singer).toBe(1 - call.singer);
              const gap = resp.onsetSec - call.durationSec;
              expect(gap).toBeGreaterThanOrEqual(RESPONSE_GAP_MIN_S - EPS);
              expect(gap).toBeLessThanOrEqual(RESPONSE_GAP_MAX_S + EPS);
            }
          }
          for (const id of Object.keys(TEMPLATES) as BirdTemplateId[]) {
            const a = singers.get(`${id}:0`);
            const b = singers.get(`${id}:1`);
            if (!a || !b) continue;
            expect(Math.sign(a.pan)).toBe(-Math.sign(b.pan));
            expect(Math.abs(a.distanceM - b.distanceM)).toBeGreaterThanOrEqual(SINGER_DIST_SEPARATION_M - EPS);
          }
        }),
        { numRuns: RUNS },
      );
    },
    TIMEOUT_MS,
  );
});

describe('Feature: 04b-natural-birdsong, Property 5: Event timing follows the activity and songs never overlap', () => {
  /** **Validates: Requirements 4.1, 4.2, 6.3** */
  it(
    'onsets follow the profile interval range, keep a 0.3 s gap, and songs never overlap',
    () => {
      fc.assert(
        fc.property(seedArb, activityArb, horizonArb, (seed, activity, horizon) => {
          const p = ACTIVITY_PROFILES[activity];
          const ioiCap = activity === 'day' ? p.ioiMaxS : Math.max(p.ioiMaxS, BIRD_EVENT_MAX_S + BIRD_EVENT_GAP_S);
          const events = planBirdEvents(seed, horizon, activity);
          for (let i = 0; i < events.length; i++) {
            const e = events[i]!;
            expect(e.onsetSec).toBeLessThanOrEqual(horizon);
            const last = e.songs[e.songs.length - 1]!;
            expect(e.endSec).toBeCloseTo(e.onsetSec + last.onsetSec + last.durationSec, 9);
            if (activity === 'night') expect(e.songs.length).toBe(1);
            if (i === 0) {
              expect(e.onsetSec).toBeGreaterThanOrEqual(p.ioiMinS - EPS);
              expect(e.onsetSec).toBeLessThanOrEqual(p.ioiMaxS + EPS);
            } else {
              const prev = events[i - 1]!;
              const ioi = e.onsetSec - prev.onsetSec;
              expect(ioi).toBeGreaterThan(0);
              expect(ioi).toBeGreaterThanOrEqual(p.ioiMinS - EPS);
              expect(ioi).toBeLessThanOrEqual(ioiCap + EPS);
              expect(e.onsetSec - prev.endSec).toBeGreaterThanOrEqual(BIRD_EVENT_GAP_S - EPS);
            }
          }
          const iv = songIntervals(events);
          for (let i = 1; i < iv.length; i++) expect(iv[i]![0]).toBeGreaterThan(iv[i - 1]![1]);
        }),
        { numRuns: RUNS },
      );
    },
    TIMEOUT_MS,
  );

  it('profile mean intervals rise strictly from dawn to day to dusk to night', () => {
    const means = BIRD_ACTIVITIES.map((a) => (ACTIVITY_PROFILES[a].ioiMinS + ACTIVITY_PROFILES[a].ioiMaxS) / 2);
    for (let i = 1; i < means.length; i++) expect(means[i]!).toBeGreaterThan(means[i - 1]!);
  });

  /**
   * For long plans and fixed seeds, the mean interval matches the profile mean within
   * 4 standard errors of a uniform draw: tol = 4 * (ioiMax - ioiMin) / sqrt(12 * n).
   * Night uses a 24 h horizon to get about 1000 events.
   */
  it('mean interval of a long plan matches the profile mean (fixed seeds, 4 standard errors)', () => {
    for (const activity of BIRD_ACTIVITIES) {
      const p = ACTIVITY_PROFILES[activity];
      const horizon = activity === 'night' ? 86_400 : 3600;
      for (const seed of [1, 42, 0xdecaf, 123_456_789]) {
        const events = planBirdEvents(seed, horizon, activity);
        const n = events.length;
        const mean = events[n - 1]!.onsetSec / n; // first onset counts as one interval from 0
        const expected = (p.ioiMinS + p.ioiMaxS) / 2;
        const tol = (4 * (p.ioiMaxS - p.ioiMinS)) / Math.sqrt(12 * n);
        expect(Math.abs(mean - expected)).toBeLessThanOrEqual(tol);
      }
    }
  });
});

describe('Feature: 04b-natural-birdsong, Property 6: Planning is deterministic and prefix-stable', () => {
  /** **Validates: Requirements 2.6** */
  it(
    'same inputs give identical plans and a shorter horizon is an exact prefix',
    () => {
      fc.assert(
        fc.property(seedArb, activityArb, horizonArb, horizonArb, (seed, activity, ha, hb) => {
          const h1 = Math.min(ha, hb);
          const h2 = Math.max(ha, hb);
          const short = planBirdEvents(seed, h1, activity);
          expect(planBirdEvents(seed, h1, activity)).toEqual(short);
          const long = planBirdEvents(seed, h2, activity);
          expect(long.length).toBeGreaterThanOrEqual(short.length);
          expect(long.slice(0, short.length)).toEqual(short);
          for (const e of short) expect(e.onsetSec).toBeLessThanOrEqual(h1);
          for (const e of long) expect(e.onsetSec).toBeLessThanOrEqual(h2);
          // Events beyond the short prefix all start after h1.
          for (const e of long.slice(short.length)) expect(e.onsetSec).toBeGreaterThan(h1);
        }),
        { numRuns: RUNS },
      );
    },
    TIMEOUT_MS,
  );
});

describe('Feature: 04b-natural-birdsong, Property 10: The completion cue is soft and in spec', () => {
  /** **Validates: Requirements 7.5, 7.6** */
  it('the cue is a deterministic, soft, trill-free thrush or whistle song', () => {
    fc.assert(
      fc.property(seedArb, fc.integer({ min: 0, max: 1000 }), (seed, index) => {
        const cue = completionCueSong(seed, index);
        expect(completionCueSong(seed, index)).toEqual(cue);
        expect(['thrush', 'whistle']).toContain(cue.template);
        expect(cue.onsetSec).toBe(0);
        expect(cue.distanceM).toBe(CUE_DISTANCE_M);
        expect(Math.abs(cue.pan)).toBeLessThanOrEqual(0.375 + EPS);
        expectSongShape(cue);
        for (const s of cue.syllables) {
          expect(s.trillHz).toBe(0);
          expect(s.trillDepth).toBe(0);
          expect(s.peakGain).toBeGreaterThan(0);
          expect(s.peakGain).toBeLessThanOrEqual(CUE_GAIN_SCALE * SYLLABLE_PEAK_GAIN_RANGE[1] + EPS);
        }
      }),
      { numRuns: RUNS },
    );
  });
});

describe('Feature: 04b-natural-birdsong, Property 11: Activity validation is total', () => {
  const nearMisses = fc.constantFrom('Day', 'DAWN', ' day', 'day ', 'dusk\n', 'nite', 'morning', '', 'evening');
  const anyValue = fc.oneof(
    fc.anything(),
    fc.string(),
    fc.double(),
    fc.constantFrom(null, undefined, NaN, 0, {}, [], ['day'], { day: true }),
    nearMisses,
    activityArb,
  );

  /** **Validates: Requirements 4.6** */
  it('isBirdActivity is true exactly for the four activity names', () => {
    fc.assert(
      fc.property(anyValue, (v) => {
        const expected = v === 'dawn' || v === 'day' || v === 'dusk' || v === 'night';
        expect(isBirdActivity(v)).toBe(expected);
      }),
      { numRuns: RUNS },
    );
  });

  /** **Validates: Requirements 4.6** */
  it('planning with an invalid activity equals the day plan', () => {
    fc.assert(
      fc.property(
        anyValue.filter((v) => !isBirdActivity(v)),
        seedArb,
        fc.double({ min: 0, max: 600, noNaN: true }),
        (v, seed, horizon) => {
          expect(planBirdEvents(seed, horizon, v as BirdActivity)).toEqual(planBirdEvents(seed, horizon, 'day'));
        },
      ),
      { numRuns: RUNS },
    );
  });
});
