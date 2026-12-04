/**
 * Feature: 07-hud-controls, Property 6: URL merge round-trips, is idempotent and preserves other parameters
 *
 * **Validates: Requirements 12.2, 12.4, 12.5, 12.7**
 */
import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import { ENV_KEYS, mergeEnvironmentSearch } from '../../src/math/hudMath';
import {
  TIME_PRESET_HOURS,
  parseEnvironmentQuery,
  type AutoMode,
  type EnvironmentQuery,
  type TimePreset,
  type WeatherPreset,
} from '../../src/math/environment';

const RUNS = 300;

const TIME_PRESETS = Object.keys(TIME_PRESET_HOURS) as TimePreset[];
const WEATHERS: readonly WeatherPreset[] = ['clear', 'overcast', 'mist', 'rain'];
const AUTOS: readonly AutoMode[] = ['off', 'real-clock', 'day-cycle'];
const MERGED_KEYS = ['time', 'weather', 'wind', 'auto'];

/** Canonical query: preset hours or hours with at most 4 decimals in [0, 24), wind with at most 4 decimals in [0, 1]. */
const canonicalQuery: fc.Arbitrary<EnvironmentQuery> = fc.record({
  targets: fc.record({
    hours: fc.oneof(
      fc.constantFrom(...TIME_PRESETS).map((p) => TIME_PRESET_HOURS[p]),
      fc.integer({ min: 0, max: 239_999 }).map((k) => k / 10_000),
    ),
    weather: fc.constantFrom(...WEATHERS),
    wind: fc.integer({ min: 0, max: 10_000 }).map((k) => k / 10_000),
  }),
  auto: fc.constantFrom(...AUTOS),
});

/** Env_Keys in raw and percent-encoded spellings, so decoding is exercised. */
const envKeyName = fc.oneof(
  fc.constantFrom(...ENV_KEYS),
  fc.constantFrom('%74ime', 'w%69nd', 'weathe%72', '%61uto', 'mo%6Fd'),
);
/** Other keys, including near misses of the Env_Keys and characters that need encoding. */
const otherKeyName = fc.oneof(
  fc.constantFrom('seed', 'Time', 'mood2', 'winds', 'q', 'a+b', '', 'x%20y', '%', 'sound', 'quality'),
  fc.string({ maxLength: 6 }).map((s) => s.replace(/[&=#]/g, '')),
  fc.string({ unit: 'grapheme', maxLength: 6 }).map(encodeURIComponent),
);
const rawValue = fc.oneof(
  fc.constantFrom('', 'golden-hour', 'quiet-night', 'rain', '0.5', '1', 'day-cycle', 'a=b', '%zz', '+', '%2B'),
  fc.string({ maxLength: 8 }).map((s) => s.replace(/[&#]/g, '')),
  fc.string({ unit: 'grapheme', maxLength: 8 }).map(encodeURIComponent),
);
const segment = fc.oneof(
  fc.tuple(envKeyName, rawValue).map(([k, v]) => `${k}=${v}`),
  fc.tuple(otherKeyName, rawValue).map(([k, v]) => `${k}=${v}`),
  otherKeyName,
  fc.constant(''),
);
const searchArb: fc.Arbitrary<string> = fc.oneof(
  { weight: 4, arbitrary: fc.tuple(fc.boolean(), fc.array(segment, { maxLength: 8 })).map(([q, s]) => (q ? '?' : '') + s.join('&')) },
  { weight: 1, arbitrary: fc.string({ maxLength: 20 }) },
);

const otherParams = (search: string): [string, string][] =>
  [...new URLSearchParams(search)].filter(([k]) => !ENV_KEYS.includes(k));

describe('Feature: 07-hud-controls, Property 6: URL merge round-trips, is idempotent and preserves other parameters', () => {
  it('round-trips, is idempotent, keeps other parameters in order and writes each merged Env_Key once', () => {
    fc.assert(
      fc.property(searchArb, canonicalQuery, (s, q) => {
        const merged = mergeEnvironmentSearch(s, q);
        expect(merged.startsWith('?')).toBe(true);

        // Requirement 12.4: round trip.
        expect(parseEnvironmentQuery(merged)).toEqual(q);

        // Requirement 12.5: idempotence.
        expect(mergeEnvironmentSearch(merged, q)).toBe(merged);

        // Requirement 12.2: non-Env_Key parameters keep their decoded values and order.
        expect(otherParams(merged)).toEqual(otherParams(s));

        // Requirement 12.7: exactly time, weather, wind and auto once each, and no mood.
        const keys = [...new URLSearchParams(merged)].map(([k]) => k);
        for (const k of MERGED_KEYS) expect(keys.filter((x) => x === k)).toHaveLength(1);
        expect(keys).not.toContain('mood');
      }),
      { numRuns: RUNS },
    );
  });
});
