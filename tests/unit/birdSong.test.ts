import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  BIRD_DRY_MAX,
  BIRD_IOI_MAX_S,
  BIRD_IOI_MIN_S,
  BIRD_PEAK,
  BIRD_SEND_MAX,
  BIRD_VOICE_PEAK,
  HARMONIC_MAX_GAIN,
  REVERB_L1,
} from '../../src/math/audioMath';
import {
  ACTIVITY_PROFILES,
  BIRD_ACTIVITIES,
  TEMPLATES,
  TEMPLATE_IDS,
  birdDistanceControl,
  generateReverbImpulse,
  onePoleCoefficient,
  planBirdEvents,
  type BirdActivity,
} from '../../src/math/birdSong';

const SOURCE = readFileSync(fileURLToPath(new URL('../../src/math/birdSong.ts', import.meta.url)), 'utf8');
/** Source with block and line comments removed, so prose such as "Web Audio" is not flagged. */
const CODE = SOURCE.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

describe('birdSong module purity', () => {
  it('imports only ./prng and ./audioMath', () => {
    const specifiers = [...CODE.matchAll(/(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g)].map((m) => m[1]);
    expect(specifiers.length).toBeGreaterThan(0);
    expect(new Set(specifiers)).toEqual(new Set(['./prng', './audioMath']));
    expect(CODE).not.toMatch(/\brequire\s*\(/);
  });

  it('uses no three.js, DOM, or Web Audio identifiers', () => {
    expect(CODE).not.toMatch(/\bTHREE\b|['"]three/);
    expect(CODE).not.toMatch(/\b(window|document|navigator|globalThis)\b/);
    expect(CODE).not.toMatch(
      /\b(AudioContext|OfflineAudioContext|BaseAudioContext|AudioBuffer|AudioParam|AudioNode|OscillatorNode|GainNode|ConvolverNode|IIRFilterNode|StereoPannerNode)\b/,
    );
  });
});

describe('voice templates match the design table', () => {
  it('has the four templates in fixed order', () => {
    expect(TEMPLATE_IDS).toEqual(['warbler', 'thrush', 'whistle', 'chip']);
    expect(Object.keys(TEMPLATES).sort()).toEqual([...TEMPLATE_IDS].sort());
  });

  it('warbler', () => {
    const t = TEMPLATES.warbler;
    expect(t.syllables).toEqual([6, 10]);
    expect(t.syllableS).toEqual([0.025, 0.07]);
    expect(t.gapS).toEqual([0.015, 0.045]);
    expect(t.centreHz).toEqual([3800, 5600]);
    expect([...t.contours].sort()).toEqual(['down', 'up']);
    expect(t.trill).toEqual({ prob: 0.7, rateHz: [25, 40], depth: [0.03, 0.07] });
    expect(t.flutter).toEqual({ prob: 0.2, rateHz: [15, 30], depth: [0.05, 0.25] });
    expect(t.harmonic).toEqual([0.03, 0.08]);
    expect(t.phrase).toEqual({ kind: 'step', ratio: [0.97, 1.03] });
  });

  it('thrush', () => {
    const t = TEMPLATES.thrush;
    expect(t.syllables).toEqual([3, 6]);
    expect(t.syllableS).toEqual([0.12, 0.25]);
    expect(t.gapS).toEqual([0.06, 0.18]);
    expect(t.centreHz).toEqual([1800, 3600]);
    expect([...t.contours].sort()).toEqual(['chevron', 'flat', 'up']);
    expect(t.trill).toEqual({ prob: 0.25, rateHz: [15, 25], depth: [0.02, 0.04] });
    expect(t.flutter).toEqual({ prob: 0.5, rateHz: [10, 20], depth: [0.1, 0.35] });
    expect(t.harmonic).toEqual([0.06, 0.12]);
    expect(t.phrase).toEqual({ kind: 'step', ratio: [0.84, 1.19] });
  });

  it('whistle', () => {
    const t = TEMPLATES.whistle;
    expect(t.syllables).toEqual([3, 4]);
    expect(t.syllableS).toEqual([0.15, 0.25]);
    expect(t.gapS).toEqual([0.12, 0.26]);
    expect(t.centreHz).toEqual([2600, 4000]);
    expect(t.contours).toEqual(['flat']);
    expect(t.sweepRatio[1]).toBeLessThanOrEqual(1.03);
    expect(t.trill.prob).toBe(0);
    expect(t.flutter).toEqual({ prob: 0.15, rateHz: [10, 15], depth: [0.05, 0.15] });
    expect(t.harmonic).toEqual([0.02, 0.05]);
    expect(t.phrase).toEqual({ kind: 'alternate', ratio: [0.8, 0.9] });
  });

  it('chip', () => {
    const t = TEMPLATES.chip;
    expect(t.syllables).toEqual([3, 6]);
    expect(t.syllableS).toEqual([0.02, 0.045]);
    expect(t.gapS).toEqual([0.12, 0.3]);
    expect(t.centreHz).toEqual([4200, 5600]);
    expect(t.contours).toEqual(['down']);
    // end/start in [0.6, 0.8] means max/min in [1/0.8, 1/0.6].
    expect(t.sweepRatio[0]).toBeCloseTo(1 / 0.8, 12);
    expect(t.sweepRatio[1]).toBeCloseTo(1 / 0.6, 12);
    expect(t.trill.prob).toBe(0);
    expect(t.flutter.prob).toBe(0);
    expect(t.harmonic).toEqual([0.05, 0.1]);
    expect(t.phrase).toEqual({ kind: 'step', ratio: [0.98, 1.02] });
  });

  it('keeps every template inside the global syllable, modulation, and harmonic limits', () => {
    for (const id of TEMPLATE_IDS) {
      const t = TEMPLATES[id];
      expect(t.syllableS[0]).toBeGreaterThanOrEqual(0.02);
      expect(t.syllableS[1]).toBeLessThanOrEqual(0.25);
      expect(t.gapS[0]).toBeGreaterThanOrEqual(0.015);
      expect(t.sweepRatio[1]).toBeLessThanOrEqual(2.0);
      expect(t.harmonic[1]).toBeLessThanOrEqual(HARMONIC_MAX_GAIN);
      if (t.trill.prob > 0) {
        expect(t.trill.rateHz[0]).toBeGreaterThanOrEqual(15);
        expect(t.trill.rateHz[1]).toBeLessThanOrEqual(40);
        expect(t.trill.depth[1]).toBeLessThanOrEqual(0.08);
      }
      if (t.flutter.prob > 0) {
        expect(t.flutter.rateHz[0]).toBeGreaterThanOrEqual(10);
        expect(t.flutter.rateHz[1]).toBeLessThanOrEqual(30);
        expect(t.flutter.depth[1]).toBeLessThanOrEqual(0.35);
      }
    }
  });
});

describe('activity profiles match the design table', () => {
  const expected: Record<BirdActivity, object> = {
    dawn: {
      ioiMinS: 2.5,
      ioiMaxS: 7,
      responseProb: 0.35,
      weights: { warbler: 0.35, thrush: 0.35, whistle: 0.15, chip: 0.15 },
      gainScale: 1,
      distMinM: 8,
      distMaxM: 45,
    },
    day: {
      ioiMinS: 5,
      ioiMaxS: 14,
      responseProb: 0.2,
      weights: { warbler: 0.3, thrush: 0.25, whistle: 0.25, chip: 0.2 },
      gainScale: 1,
      distMinM: 8,
      distMaxM: 50,
    },
    dusk: {
      ioiMinS: 7,
      ioiMaxS: 18,
      responseProb: 0.15,
      weights: { warbler: 0.15, thrush: 0.5, whistle: 0.2, chip: 0.15 },
      gainScale: 0.85,
      distMinM: 10,
      distMaxM: 55,
    },
    night: {
      ioiMinS: 45,
      ioiMaxS: 120,
      responseProb: 0,
      weights: { warbler: 0, thrush: 0, whistle: 0.6, chip: 0.4 },
      gainScale: 0.5,
      distMinM: 30,
      distMaxM: 60,
    },
  };

  it.each(BIRD_ACTIVITIES)('%s', (a) => {
    expect(ACTIVITY_PROFILES[a]).toEqual(expected[a]);
  });

  it('has weights summing to 1 for every activity', () => {
    for (const a of BIRD_ACTIVITIES) {
      const w = ACTIVITY_PROFILES[a].weights;
      const sum = TEMPLATE_IDS.reduce((s, id) => s + w[id], 0);
      expect(sum).toBeCloseTo(1, 12);
    }
  });

  it('has strictly increasing mean IOI from dawn to night', () => {
    const means = BIRD_ACTIVITIES.map((a) => (ACTIVITY_PROFILES[a].ioiMinS + ACTIVITY_PROFILES[a].ioiMaxS) / 2);
    expect(means).toEqual([4.75, 9.5, 12.5, 82.5]);
  });

  it('day keeps the spec 04 [5, 14] s spacing', () => {
    expect([BIRD_IOI_MIN_S, BIRD_IOI_MAX_S]).toEqual([5, 14]);
    expect([ACTIVITY_PROFILES.day.ioiMinS, ACTIVITY_PROFILES.day.ioiMaxS]).toEqual([5, 14]);
  });

  it('the planner falls back to day for an invalid activity', () => {
    for (const bogus of ['noon', '', 'DAY', undefined, 42]) {
      expect(planBirdEvents(1234, 600, bogus as unknown as BirdActivity)).toEqual(planBirdEvents(1234, 600, 'day'));
    }
  });
});

describe('peak bound', () => {
  it('BIRD_PEAK is 1.12 * (1 + 0.6 * 1) = 1.792', () => {
    expect(HARMONIC_MAX_GAIN).toBe(0.12);
    expect(BIRD_VOICE_PEAK).toBeCloseTo(1.12, 12);
    expect(BIRD_DRY_MAX).toBe(1);
    expect(BIRD_SEND_MAX).toBe(0.6);
    expect(REVERB_L1).toBe(1);
    expect(BIRD_PEAK).toBeCloseTo(1.792, 12);
  });
});

describe('call and response rate', () => {
  it('a fixed-seed 3600 s day plan has a response fraction in [0.12, 0.28]', () => {
    const events = planBirdEvents(0x5eed, 3600, 'day');
    expect(events.length).toBeGreaterThan(200);
    const responses = events.filter((e) => e.songs.length === 2).length;
    const fraction = responses / events.length;
    expect(fraction).toBeGreaterThanOrEqual(0.12);
    expect(fraction).toBeLessThanOrEqual(0.28);
  });
});

describe('distance, air filter, and reverb examples', () => {
  it.each([
    [8, 1, 0.35, 12000],
    [20, 0.726, 0.408, 7589.5],
    [60, 0.494, 0.6, 4381.8],
    [Number.NaN, 0.494, 0.6, 4381.8],
  ])('birdDistanceControl(%s)', (d, dry, send, cutoff) => {
    const c = birdDistanceControl(d);
    expect(Math.abs(c.dryGain - dry)).toBeLessThanOrEqual(1e-3);
    expect(Math.abs(c.sendGain - send)).toBeLessThanOrEqual(1e-3);
    expect(Math.abs(c.cutoffHz - cutoff)).toBeLessThanOrEqual(0.5);
  });

  it('onePoleCoefficient(12000, 48000) is exp(-pi/2) ~ 0.208', () => {
    expect(onePoleCoefficient(12000, 48000)).toBeCloseTo(Math.exp(-Math.PI / 2), 12);
    expect(onePoleCoefficient(12000, 48000)).toBeCloseTo(0.208, 3);
  });

  it('generateReverbImpulse(seed, 48000) has two 57600-sample channels', () => {
    const ir = generateReverbImpulse(7, 48000);
    expect(ir).toHaveLength(2);
    expect(ir[0]).toHaveLength(57600);
    expect(ir[1]).toHaveLength(57600);
  });
});
