import { describe, it, expect } from 'vitest';
import { DEFAULT_TARGETS, H_GOLDEN } from '../../src/math/environment';
import {
  clockText,
  hoursToSlider,
  matchMood,
  mergeEnvironmentSearch,
  nextQuality,
} from '../../src/math/hudMath';

describe('hudMath concrete values', () => {
  it('maps golden hour to Time_Slider position 68 (Req 4.1)', () => {
    expect(hoursToSlider(H_GOLDEN)).toBe(68);
  });

  it('formats Clock_Text to the nearest minute and wraps 24:00 to 00:00 (Req 4.5)', () => {
    expect(clockText(H_GOLDEN)).toBe('17:00');
    expect(clockText(23.999)).toBe('00:00');
  });

  it('matches the default targets with auto off to golden-calm (Req 3.10)', () => {
    expect(matchMood(DEFAULT_TARGETS, 'off')).toBe('golden-calm');
  });

  it('cycles quality from auto to high (Req 5.6)', () => {
    expect(nextQuality('auto')).toBe('high');
  });

  it('merges the environment query, dropping mood and keeping other params (Req 12.4)', () => {
    expect(
      mergeEnvironmentSearch('?seed=3&mood=quiet-night', { targets: DEFAULT_TARGETS, auto: 'off' }),
    ).toBe('?seed=3&time=golden-hour&weather=clear&wind=0.5&auto=off');
  });
});
