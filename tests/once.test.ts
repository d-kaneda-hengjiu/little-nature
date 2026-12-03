import { describe, it, expect } from 'vitest';
import { once } from '../src/scene/types';

describe('once', () => {
  it('runs the wrapped function only on the first call', () => {
    let calls = 0;
    const dispose = once(() => {
      calls++;
    });
    dispose();
    dispose();
    dispose();
    expect(calls).toBe(1);
  });

  it('does not run the wrapped function until called', () => {
    let calls = 0;
    once(() => {
      calls++;
    });
    expect(calls).toBe(0);
  });
});
