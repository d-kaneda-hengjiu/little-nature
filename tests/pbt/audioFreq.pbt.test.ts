import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
  BIRD_FREQ_MAX,
  BIRD_FREQ_MIN,
  FREQ_MAX,
  FREQ_MIN,
  NYQUIST_MARGIN,
  WIND_CUTOFF_BASE,
  WIND_CUTOFF_DEPTH,
  WIND_CUTOFF_MAX,
  WIND_CUTOFF_MIN,
  clampFrequency,
  maxFrequency,
  planBirdPhrases,
  windCutoff,
  windLfoWiring,
  type WindFilter,
} from '../../src/math/audioMath';

/*
 * Band convention. Design Property 2 says "strictly within [40, 18000] and below
 * NYQUIST_MARGIN * sampleRate", but the requirements glossary defines Frequency_Band as
 * the closed interval [40, 18000], and Requirement 4.1 bounds clampFrequency by
 * min(FREQ_MAX, Nyquist_Margin). For rates below 40 kHz the clamp returns exactly
 * 0.45 * sampleRate at the top. The requirements win: these tests assert the closed band
 * and `<= NYQUIST_MARGIN * sampleRate`.
 *
 * Creek filter: audioMath exports no creek cutoff constant; the graph builder passes it
 * through clampFrequency (Requirement 4.5), so the arbitrary-hz clampFrequency check below
 * covers any creek cutoff value.
 */

const RUNS = { numRuns: 200 };
const SAMPLE_RATE = fc.oneof(
  fc.double({ min: 22_050, max: 96_000, noNaN: true }),
  fc.constantFrom(22_050, 44_100, 48_000, 88_200, 96_000),
);
const ANY_HZ = fc.oneof(
  fc.double({ noNaN: false }),
  fc.double({ min: -100, max: 50_000, noNaN: true }),
  fc.constantFrom(Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 0, -0),
);
const PHASE = fc.oneof(
  fc.double({ min: -1e6, max: 1e6, noNaN: true }),
  fc.double({ min: -2 * Math.PI, max: 2 * Math.PI, noNaN: true }),
);
const WHICH = fc.constantFrom<WindFilter>('bandpass', 'lowpass');

function expectInBand(hz: number, sampleRate: number): void {
  expect(Number.isFinite(hz)).toBe(true);
  expect(hz).toBeGreaterThanOrEqual(FREQ_MIN);
  expect(hz).toBeLessThanOrEqual(FREQ_MAX);
  expect(hz).toBeLessThanOrEqual(NYQUIST_MARGIN * sampleRate);
}

describe('audio frequency properties', () => {
  /**
   * Feature: 04-procedural-soundscape, Property 2: All synthesized frequencies are in band
   * **Validates: Requirements 4.1, 4.2, 4.3, 4.4**
   */
  it('Property 2: clampFrequency is in band, total, and monotonic', () => {
    fc.assert(
      fc.property(ANY_HZ, ANY_HZ, SAMPLE_RATE, (a, b, sr) => {
        const ca = clampFrequency(a, sr);
        expectInBand(ca, sr);
        expect(ca).toBeLessThanOrEqual(maxFrequency(sr));
        if (!Number.isFinite(a)) expect(ca).toBe(FREQ_MIN);
        if (Number.isFinite(a) && Number.isFinite(b) && a <= b) {
          expect(ca).toBeLessThanOrEqual(clampFrequency(b, sr));
        }
      }),
      RUNS,
    );
  });

  it('Property 2: wind cutoff stays in [220, 750] over the full LFO phase', () => {
    fc.assert(
      fc.property(PHASE, WHICH, SAMPLE_RATE, (phase, which, sr) => {
        const hz = windCutoff(phase, which, sr);
        expectInBand(hz, sr);
        expect(hz).toBeGreaterThanOrEqual(WIND_CUTOFF_MIN);
        expect(hz).toBeLessThanOrEqual(WIND_CUTOFF_MAX);
        // Requirement 4.3: base offset plus a scaled sine.
        expect(hz).toBeCloseTo(WIND_CUTOFF_BASE + WIND_CUTOFF_DEPTH * Math.sin(phase), 9);
      }),
      RUNS,
    );
  });

  it('Property 2: wind LFO wiring realizes exactly [220, 750]', () => {
    fc.assert(
      fc.property(WHICH, SAMPLE_RATE, (which, sr) => {
        const { base, depth } = windLfoWiring(which, sr);
        expect(base).toBe((WIND_CUTOFF_MAX + WIND_CUTOFF_MIN) / 2);
        expect(depth).toBe((WIND_CUTOFF_MAX - WIND_CUTOFF_MIN) / 2);
        expect(base - depth).toBe(WIND_CUTOFF_MIN);
        expect(base + depth).toBe(WIND_CUTOFF_MAX);
        expectInBand(base, sr);
        // The sweep endpoints are reached at sin = -1 and sin = +1.
        expect(windCutoff(-Math.PI / 2, which, sr)).toBeCloseTo(WIND_CUTOFF_MIN, 9);
        expect(windCutoff(Math.PI / 2, which, sr)).toBeCloseTo(WIND_CUTOFF_MAX, 9);
      }),
      RUNS,
    );
  });

  it('Property 2: every bird note frequency is in band at every supported rate', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: -(2 ** 31), max: 2 ** 31 - 1 }),
        fc.double({ min: 0, max: 300, noNaN: true }),
        SAMPLE_RATE,
        (seed, horizon, sr) => {
          for (const phrase of planBirdPhrases(seed, horizon)) {
            for (const note of phrase.notes) {
              expectInBand(note.freqHz, sr);
              expect(note.freqHz).toBeGreaterThanOrEqual(BIRD_FREQ_MIN);
              expect(note.freqHz).toBeLessThanOrEqual(BIRD_FREQ_MAX);
              // Already clamped: clamping again at this rate changes nothing.
              expect(clampFrequency(note.freqHz, sr)).toBe(note.freqHz);
            }
          }
        },
      ),
      RUNS,
    );
  });
});
