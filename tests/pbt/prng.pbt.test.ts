import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import { mulberry32 } from '../../src/math/prng';

const SEQ_LEN = 64;
const seed = fc.integer({ min: 0, max: 0xffffffff });

function take(next: () => number, n: number): number[] {
  return Array.from({ length: n }, () => next());
}

describe('mulberry32', () => {
  // **Validates: Requirements 2.3**
  it('same seed yields an identical sequence', () => {
    fc.assert(
      fc.property(seed, (s) => {
        const a = take(mulberry32(s), SEQ_LEN);
        const b = take(mulberry32(s), SEQ_LEN);
        expect(a).toEqual(b);
      }),
      { numRuns: 200 },
    );
  });

  // **Validates: Requirements 2.3**
  it('every value is in [0, 1)', () => {
    fc.assert(
      fc.property(seed, (s) => {
        for (const v of take(mulberry32(s), SEQ_LEN)) {
          expect(Number.isFinite(v)).toBe(true);
          expect(v).toBeGreaterThanOrEqual(0);
          expect(v).toBeLessThan(1);
        }
      }),
      { numRuns: 200 },
    );
  });

  it('is deterministic for the terrain tint seed and differs across seeds', () => {
    const a = take(mulberry32(0x7e44a1), 8);
    expect(take(mulberry32(0x7e44a1), 8)).toEqual(a);
    expect(take(mulberry32(0x7e44a2), 8)).not.toEqual(a);
  });
});
