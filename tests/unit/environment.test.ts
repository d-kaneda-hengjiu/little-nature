import { describe, it, expect, vi } from 'vitest';
import {
  createEnvironment,
  ENV_AUDIO_PUSH_INTERVAL_S,
  type EnvironmentDeps,
} from '../../src/scene/environment';
import {
  advanceEnvironmentInto,
  createEnvironmentModel,
  createMutableModel,
  H_GOLDEN,
  setTargets,
  TIME_PRESET_HOURS,
} from '../../src/math/environment';
import { needsRebake, type EnvironmentLook, type SkyParams } from '../../src/math/environmentLook';
import type { EnvAudio } from '../../src/math/audioMath';
import type { BirdActivity } from '../../src/math/birdSong';
import type { EnvironmentEvent } from '../../src/scene/types';

const DT = 0.05;

/** Fake sky with the real re-bake throttle, so bake counting matches the production rule. */
function fakeSky() {
  let bakes = 0;
  let lastBake = Number.NEGATIVE_INFINITY;
  let baked: SkyParams | null = null;
  const copy = (p: SkyParams): SkyParams => ({ ...p, sunDir: [p.sunDir[0], p.sunDir[1], p.sunDir[2]] });
  const sky = {
    apply: vi.fn((_look: EnvironmentLook, _camera: unknown, _dt?: number) => {}),
    rebakeIfNeeded: vi.fn((look: EnvironmentLook, tSec: number, settled: boolean) => {
      if (baked === null) {
        baked = copy(look.sky);
        lastBake = tSec;
        return false;
      }
      if (!needsRebake(baked, look.sky, tSec - lastBake, settled)) return false;
      baked = copy(look.sky);
      lastBake = tSec;
      bakes++;
      return true;
    }),
    setQuality: vi.fn(),
    get bakes() {
      return bakes;
    },
  };
  return sky;
}

function fakeDeps() {
  const sky = fakeSky();
  const soundscape = {
    setEnvironmentAudio: vi.fn((_e: EnvAudio) => {}),
    setBirdActivity: vi.fn((_a: BirdActivity) => {}),
  };
  const deps = {
    sky,
    water: { setLook: vi.fn() },
    wind: { setStrength: vi.fn() },
    terrain: { setWetness: vi.fn() },
    trees: { setWetness: vi.fn(), setTreelineTint: vi.fn() },
    fauna: { setWetness: vi.fn(), setEnvironment: vi.fn() },
    weatherFx: { update: vi.fn(), setQuality: vi.fn(), setMotionScale: vi.fn(), dispose: vi.fn() },
    soundscape,
    clockHours: vi.fn((): number => 12),
  };
  return deps;
}

function setup(extra: Partial<EnvironmentDeps> = {}) {
  const deps = fakeDeps();
  const env = createEnvironment({ ...deps, ...extra });
  const events: EnvironmentEvent[] = [];
  env.subscribe((e) => events.push(e));
  let t = 0;
  const step = (n: number): void => {
    for (let i = 0; i < n; i++) {
      t += DT;
      env.update(DT, t, null);
    }
  };
  /** Steps until the environment settles (or `maxS` seconds pass); returns frames run. */
  const settle = (maxS = 120): number => {
    let n = 0;
    do {
      step(1);
      n++;
    } while (env.getState().transitioning && n * DT < maxS);
    return n;
  };
  return { deps, env, events, step, settle, now: () => t };
}

const types = (es: readonly EnvironmentEvent[]): string[] => es.map((e) => (e.band ? `${e.type}:${e.band}` : e.type));

describe('environment controller: API setters and validation', () => {
  it('starts at the default environment at rest', () => {
    const { env } = setup();
    const s = env.getState();
    expect(s.hours).toBe(H_GOLDEN);
    expect(s.targets).toEqual({ hours: H_GOLDEN, weather: 'clear', wind: 0.5 });
    expect(s.auto).toBe('off');
    expect(s.transitioning).toBe(false);
    expect(s.weather.clear).toBe(1);
    expect(env.exposure).toBeCloseTo(0.72, 9);
  });

  it('ignores invalid input without events and clamps or wraps valid numbers', () => {
    const { env, events } = setup();
    const before = env.getState().targets;
    env.setTimeOfDay('bogus' as never);
    env.setTimeOfDay(Number.NaN);
    env.setTimeOfDay(Number.POSITIVE_INFINITY);
    env.setWeather('snow' as never);
    env.setWind(Number.NaN);
    env.setWind('0.3' as never);
    env.setAutoMode('sometimes' as never);
    env.applyMood('grumpy' as never);
    expect(events).toEqual([]);
    expect(env.getState().targets).toEqual(before);

    env.setWind(2);
    expect(env.getState().targets.wind).toBe(1);
    env.setWind(-1);
    expect(env.getState().targets.wind).toBe(0);
    env.setTimeOfDay(25);
    expect(env.getState().targets.hours).toBe(1);
    env.setTimeOfDay('night');
    expect(env.getState().targets.hours).toBe(TIME_PRESET_HOURS.night);
    env.setWeather('mist');
    expect(env.getState().targets.weather).toBe('mist');
    expect(types(events)).toEqual(Array(5).fill('targets-changed'));
  });

  it('setting the same target again emits nothing', () => {
    const { env, events } = setup();
    env.setWeather('clear');
    env.setWind(0.5);
    env.setAutoMode('off');
    expect(events).toEqual([]);
  });

  it('setTimeOfDay switches an automatic mode off (Requirement 3.5)', () => {
    const { env, events } = setup();
    env.setAutoMode('day-cycle');
    expect(env.getState().auto).toBe('day-cycle');
    expect(types(events)).toEqual(['auto-mode-changed']);
    events.length = 0;
    env.setTimeOfDay('noon');
    expect(env.getState().auto).toBe('off');
    expect(env.getState().targets.hours).toBe(12);
    expect(types(events)).toEqual(['targets-changed', 'auto-mode-changed']);
    // Weather and wind leave the auto mode alone.
    env.setAutoMode('real-clock');
    env.setWeather('rain');
    env.setWind(0.9);
    expect(env.getState().auto).toBe('real-clock');
  });

  it('reads the wall clock only in real-clock mode', () => {
    const { deps, env, step } = setup();
    step(20);
    expect(deps.clockHours).not.toHaveBeenCalled();
    deps.clockHours.mockReturnValue(9.5);
    env.setAutoMode('real-clock');
    expect(env.getState().targets.hours).toBe(9.5);
    step(5);
    expect(deps.clockHours.mock.calls.length).toBeGreaterThan(5);
  });

  it('applyMood sets the bundle targets and auto mode', () => {
    const { env, events } = setup();
    env.applyMood('soft-rain');
    expect(env.getState().targets).toEqual({ hours: TIME_PRESET_HOURS.morning, weather: 'rain', wind: 0.3 });
    expect(env.getState().auto).toBe('off');
    expect(types(events)).toEqual(['targets-changed']);

    events.length = 0;
    const hours = env.getState().hours;
    env.applyMood('living-day');
    const s = env.getState();
    expect(s.auto).toBe('day-cycle');
    expect(s.targets.hours).toBe(hours); // keeps the current hours
    expect(s.targets.weather).toBe('clear');
    expect(types(events)).toEqual(['targets-changed', 'auto-mode-changed']);

    env.applyMood('quiet-night');
    expect(env.getState().auto).toBe('off');
    expect(env.getState().targets.hours).toBe(TIME_PRESET_HOURS.night);
  });
});

describe('environment controller: events and bird activity', () => {
  it('emits transition-start, band changes in order and transition-end on a time change', () => {
    const { env, events, settle } = setup();
    env.setTimeOfDay('night');
    events.length = 0;
    const frames = settle();
    expect(env.getState().transitioning).toBe(false);
    expect(env.getState().hours).toBe(TIME_PRESET_HOURS.night);
    expect(frames * DT).toBeLessThan(40);
    expect(types(events)).toEqual(['transition-start', 'band-changed:dusk', 'band-changed:night', 'transition-end']);
    // Event objects are prebuilt and frozen.
    for (const e of events) expect(Object.isFrozen(e)).toBe(true);
  });

  it('calls setBirdActivity only when the band activity changes (Requirement 11.2)', () => {
    const { deps, env, step, settle } = setup();
    step(10);
    expect(deps.soundscape.setBirdActivity.mock.calls).toEqual([['day']]);
    env.setTimeOfDay('night');
    settle();
    step(100);
    expect(deps.soundscape.setBirdActivity.mock.calls).toEqual([['day'], ['dusk'], ['night']]);
  });

  it('does not repeat the bird activity the soundscape already has', () => {
    const soundscape = {
      setEnvironmentAudio: vi.fn(),
      setBirdActivity: vi.fn(),
      getBirdActivity: (): BirdActivity => 'day',
    };
    const { step } = setup({ soundscape });
    step(10);
    expect(soundscape.setBirdActivity).not.toHaveBeenCalled();
  });

  it('a listener that throws does not break the others; unsubscribe stops delivery', () => {
    const { env } = setup();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const seen: string[] = [];
    env.subscribe(() => {
      throw new Error('boom');
    });
    const off = env.subscribe((e) => seen.push(e.type));
    env.setWind(0.2);
    off();
    env.setWind(0.3);
    expect(seen).toEqual(['targets-changed']);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});

describe('environment controller: audio push throttle (Requirement 11.4)', () => {
  it('pushes EnvAudio at most every 0.25 s while changing, then once exactly at settle', () => {
    const { deps, env, step, settle, now } = setup();
    step(10);
    expect(deps.soundscape.setEnvironmentAudio).not.toHaveBeenCalled(); // default equals DEFAULT_ENV_AUDIO
    const t0 = now();
    env.setWeather('rain');
    env.setWind(1);
    const frames = settle();
    step(200); // settled: no more pushes
    const calls = deps.soundscape.setEnvironmentAudio.mock.calls;
    const times = deps.soundscape.setEnvironmentAudio.mock.invocationCallOrder.length;
    expect(times).toBeGreaterThan(5);
    // Recover push times from the sky.apply call order (one apply per frame).
    const pushFrames = deps.soundscape.setEnvironmentAudio.mock.invocationCallOrder.map(
      (order) => deps.sky.apply.mock.invocationCallOrder.filter((o) => o < order).length,
    );
    for (let i = 1; i < pushFrames.length; i++) {
      const gap = ((pushFrames[i] ?? 0) - (pushFrames[i - 1] ?? 0)) * DT;
      expect(gap).toBeGreaterThanOrEqual(ENV_AUDIO_PUSH_INTERVAL_S - 1e-9);
    }
    expect(calls.length).toBeLessThanOrEqual(Math.ceil((frames * DT) / ENV_AUDIO_PUSH_INTERVAL_S) + 1);
    // Each push is a fresh snapshot (the controller's scratch object is never handed out).
    const sent = calls.map((c) => c[0]);
    expect(new Set(sent).size).toBe(sent.length);
    // The final push carries the exact settled values.
    expect(sent[sent.length - 1]).toEqual({ windFactor: 0.4 + 1.2 * 1, rain: 1, night: 0 });
    expect(now()).toBeGreaterThan(t0);
  });
});

describe('environment controller: re-bake counting', () => {
  it('reports the sky bakes, at most 2 per second, and none once settled', () => {
    const { env, step, settle } = setup();
    step(5);
    expect(env.bakes).toBe(0);
    env.setTimeOfDay('night');
    const frames = settle();
    const afterTransition = env.bakes;
    expect(afterTransition).toBeGreaterThan(5);
    expect(afterTransition).toBeLessThanOrEqual(Math.floor(frames * DT * 2) + 2);
    step(40); // one settle bake at most, then nothing
    const settledBakes = env.bakes;
    expect(settledBakes - afterTransition).toBeLessThanOrEqual(1);
    step(200);
    expect(env.bakes).toBe(settledBakes);
  });

  it('is 0 without a sky handle and runs with no optional handles at all', () => {
    const env = createEnvironment({ clockHours: () => 12 });
    env.setWeather('rain');
    for (let i = 0; i < 100; i++) env.update(DT, i * DT, null);
    expect(env.bakes).toBe(0);
    expect(env.getState().weather.rain).toBeGreaterThan(0);
  });
});

describe('environment controller: frame path allocation (Requirement 16.1)', () => {
  it('keeps the look object identity and hands the same look to the handles every frame', () => {
    const { deps, env, step } = setup();
    const look = env.look;
    env.applyMood('soft-rain');
    step(50);
    env.setAutoMode('day-cycle');
    step(50);
    expect(env.look).toBe(look);
    for (const c of deps.sky.apply.mock.calls) expect(c[0]).toBe(look);
    for (const c of deps.weatherFx.update.mock.calls) expect(c[1]).toBe(look);
  });

  it('advanceEnvironmentInto rewrites the same model and channel objects', () => {
    const out = createMutableModel(createEnvironmentModel());
    const ids = [out.state, out.targets, out.state.hours, out.state.rain, out.state.wetness];
    let m = setTargets(out, { hours: 2, weather: 'rain', wind: 1 });
    for (let i = 0; i < 100; i++) m = advanceEnvironmentInto(m, DT, 0, out);
    expect(m).toBe(out);
    ids.forEach((o, i) => expect([out.state, out.targets, out.state.hours, out.state.rain, out.state.wetness][i]).toBe(o));
    expect(out.state.rain.value).toBeGreaterThan(0);
  });

  it('hands only preallocated objects to the handles over 10,000 transition frames', () => {
    // Every object argument the handles receive on the frame path is recorded by identity.
    // A per-frame allocation (fresh look, color array, model) would grow this set without bound.
    const seen = new Set<object>();
    const rec = (...args: unknown[]): void => {
      for (const a of args) if (typeof a === 'object' && a !== null) seen.add(a);
    };
    const audio: EnvAudio[] = [];
    let rebakes = 0;
    const env = createEnvironment({
      sky: { apply: rec, rebakeIfNeeded: (...a: unknown[]) => (rec(...a), rebakes++, false), bakes: 0 },
      water: { setLook: rec },
      wind: { setStrength: rec },
      terrain: { setWetness: rec },
      trees: { setWetness: rec, setTreelineTint: rec },
      fauna: { setWetness: rec, setEnvironment: rec },
      weatherFx: { update: rec },
      soundscape: { setEnvironmentAudio: (e) => audio.push(e), setBirdActivity: rec },
      clockHours: () => 12,
    });
    const look = env.look;
    const lookRefs = (): unknown[] => Object.values(look).filter((v) => typeof v === 'object' && v !== null);
    const refsBefore = lookRefs();
    // Day cycle keeps the hours moving for the whole run; rain and wind move the other channels.
    env.setAutoMode('day-cycle');
    env.setWeather('rain');
    env.setWind(1);
    let t = 0;
    const run = (n: number): void => {
      for (let i = 0; i < n; i++) {
        t += DT;
        env.update(DT, t, null);
      }
    };
    run(100);
    const afterWarmup = new Set(seen);
    run(10_000);
    // No object identity appeared after the first 100 frames: the frame path reuses its objects.
    expect([...seen].filter((o) => !afterWarmup.has(o))).toEqual([]);
    expect(seen.has(look)).toBe(true);
    expect(seen.size).toBeLessThanOrEqual(1 + refsBefore.length);
    for (const o of seen) expect(o === look || refsBefore.includes(o)).toBe(true);
    // The look and its nested arrays/objects keep their identity.
    expect(env.look).toBe(look);
    lookRefs().forEach((r, i) => expect(r).toBe(refsBefore[i]));
    // The only fresh objects are throttled EnvAudio snapshots (<= 4 Hz).
    expect(audio.length).toBeLessThanOrEqual(Math.ceil((t / ENV_AUDIO_PUSH_INTERVAL_S) + 1));
    // The model kept stepping the whole time (auto mode never skips the step).
    expect(env.getState().auto).toBe('day-cycle');
    expect(rebakes).toBe(10_100);
  });
});

describe('environment controller: quality, motion scale and dispose', () => {
  it('forwards quality and motion scale; ignores invalid quality', () => {
    const { deps, env } = setup();
    env.setQuality('low');
    env.setQuality('ultra' as never);
    env.setMotionScale(0.35);
    expect(deps.sky.setQuality.mock.calls).toEqual([['low']]);
    expect(deps.weatherFx.setQuality.mock.calls).toEqual([['low']]);
    expect(deps.weatherFx.setMotionScale.mock.calls).toEqual([[0.35]]);
  });

  it('dispose is idempotent and turns every entry point into a no-op', () => {
    const { deps, env, events, step } = setup();
    step(2);
    const applies = deps.sky.apply.mock.calls.length;
    env.dispose();
    env.dispose();
    expect(deps.weatherFx.dispose).toHaveBeenCalledTimes(1);
    const targets = env.getState().targets;
    env.setTimeOfDay('noon');
    env.setWeather('rain');
    env.setWind(0.1);
    env.setAutoMode('day-cycle');
    env.applyMood('quiet-night');
    env.setQuality('low');
    step(10);
    expect(env.getState().targets).toEqual(targets);
    expect(deps.sky.apply.mock.calls.length).toBe(applies);
    expect(deps.sky.setQuality).not.toHaveBeenCalled();
    expect(events).toEqual([]);
    const late = vi.fn();
    env.subscribe(late)();
    expect(late).not.toHaveBeenCalled();
  });
});

describe('environment controller: bake compensation on the water (task 18)', () => {
  it('scales the water environment intensity by the sky compensation and re-bakes before applying', () => {
    const order: string[] = [];
    const sky = {
      ...fakeSky(),
      envCompensation: 0.5,
    };
    const apply = sky.apply;
    const rebake = sky.rebakeIfNeeded;
    sky.apply = vi.fn((...a: Parameters<typeof apply>) => (order.push('apply'), apply(...a)));
    sky.rebakeIfNeeded = vi.fn((...a: Parameters<typeof rebake>) => (order.push('rebake'), rebake(...a)));
    const { deps, env, step } = setup({ sky });
    step(1);
    expect(order.slice(0, 2)).toEqual(['rebake', 'apply']);
    const [, , intensity] = deps.water.setLook.mock.calls.at(-1)!;
    expect(intensity).toBeCloseTo(env.look.waterEnvIntensity * 0.5, 12);
  });
});
