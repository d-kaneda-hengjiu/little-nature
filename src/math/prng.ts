/**
 * Seeded pseudo-random number generator (mulberry32).
 * Pure: no `three` or DOM imports. Same seed yields the same sequence.
 */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return function next(): number {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    // Unsigned 32-bit integer divided by 2^32 is always in [0, 1).
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
