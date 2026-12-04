/**
 * Environment controller (spec 06): owns the Environment_Model and one preallocated
 * Environment_Look, advances the model every frame, applies the look to the injected scene
 * handles, drives the throttled PMREM re-bake, pushes EnvAudio and Bird_Activity to the
 * soundscape, and implements the Environment_API for spec 07.
 *
 * Every dependency is injected (handles, soundscape, wall clock), and every handle is optional,
 * so the controller runs with flora disabled and in unit tests with fakes.
 */
import type { Camera } from 'three';
import {
  advanceEnvironmentInto,
  birdActivityOf,
  createEnvironmentModel,
  createMutableModel,
  hoursArc,
  isAutoMode,
  isMood,
  isSettled,
  isTimePreset,
  isWeatherPreset,
  moodTargets,
  setAuto,
  setTargets,
  timeBandOf,
  TIME_PRESET_HOURS,
  WEATHER_TARGETS,
  type Channel,
  type EnvironmentModel,
  type EnvironmentQuery,
  type EnvironmentTargets,
  type TimeBand,
  type TimePreset,
} from '../math/environment';
import {
  createLook,
  deriveLook,
  environmentAudio,
  type EnvironmentLook,
  type MutableEnvAudio,
} from '../math/environmentLook';
import { DEFAULT_ENV_AUDIO, type EnvAudio } from '../math/audioMath';
import type { BirdActivity } from '../math/birdSong';
import type { WeatherFxHandle } from './weatherFx';
import type {
  Disposable,
  EnvironmentApi,
  EnvironmentEvent,
  EnvironmentEventType,
  EnvironmentSnapshot,
  FaunaHandle,
  ResolvedQuality,
  SkyLighting,
  TerrainHandle,
  TreesHandle,
  WaterHandle,
  WindHandle,
} from './types';

/** Minimum interval between two EnvAudio pushes (<= 4 Hz, Requirement 11.4). */
export const ENV_AUDIO_PUSH_INTERVAL_S = 0.25;
/** An EnvAudio field must change by more than this before a push (Requirement 11.4). */
export const ENV_AUDIO_EPS = 0.002;
/**
 * While an auto mode moves the hours target continuously, the hours channel counts as settled
 * within this arc of its target, so transition events do not flap every few frames.
 */
export const AUTO_HOURS_SETTLE_ARC = 0.05;

const MAX_DT = 0.05;

/** The scene handles the controller writes; each is optional (e.g. flora disabled). */
export interface EnvironmentDeps {
  sky?: Pick<SkyLighting, 'apply' | 'rebakeIfNeeded' | 'bakes'> &
    Partial<Pick<SkyLighting, 'setQuality' | 'envCompensation'>>;
  water?: Pick<WaterHandle, 'setLook'>;
  wind?: Pick<WindHandle, 'setStrength'>;
  terrain?: Pick<TerrainHandle, 'setWetness'>;
  trees?: Pick<TreesHandle, 'setWetness' | 'setTreelineTint'>;
  fauna?: Pick<FaunaHandle, 'setWetness' | 'setEnvironment'>;
  weatherFx?: Pick<WeatherFxHandle, 'update'> & Partial<Pick<WeatherFxHandle, 'setQuality' | 'setMotionScale' | 'dispose'>>;
  soundscape?: {
    setEnvironmentAudio(env: EnvAudio): void;
    setBirdActivity(activity: BirdActivity): void;
    getEnvironmentAudio?(): EnvAudio;
    getBirdActivity?(): BirdActivity;
  };
  /** Local wall-clock hours (may be non-finite); read only while the auto mode is `real-clock`. */
  clockHours: () => number;
  /** Initial state at rest (URL query preview); the Default_Environment when omitted. */
  initial?: EnvironmentQuery;
}

export interface EnvironmentController extends EnvironmentApi, Disposable {
  /** Per frame: dt is clamped to [0, 0.05] (non-finite -> 0); `camera` anchors stars and rain. */
  update(dt: number, tSec: number, camera: Camera | null): void;
  /** The current Environment_Look (preallocated, rewritten in place). `look.exposure` feeds `composeExposure`. */
  readonly look: Readonly<EnvironmentLook>;
  /** Environment exposure in [0.68, 0.85] (same as `look.exposure`). */
  readonly exposure: number;
  /** Completed PMREM bakes reported by the sky (0 without a sky handle). */
  readonly bakes: number;
  /** The Environment_API view of this controller, stored by `main.ts`. */
  readonly api: EnvironmentApi;
  /** Forwards the resolved quality to the sky (stars, shadow map) and the rain draw range. */
  setQuality(q: ResolvedQuality): void;
  /** Forwards the motion-clock scale to the rain fall speed. */
  setMotionScale(m: number): void;
}

const EVENTS: Readonly<Record<Exclude<EnvironmentEventType, 'band-changed'>, EnvironmentEvent>> = Object.freeze({
  'targets-changed': Object.freeze({ type: 'targets-changed' as const }),
  'auto-mode-changed': Object.freeze({ type: 'auto-mode-changed' as const }),
  'transition-start': Object.freeze({ type: 'transition-start' as const }),
  'transition-end': Object.freeze({ type: 'transition-end' as const }),
});

const BAND_EVENTS: Readonly<Record<TimeBand, EnvironmentEvent>> = Object.freeze(
  Object.fromEntries(
    (Object.keys(TIME_PRESET_HOURS) as TimePreset[]).map((b) => [b, Object.freeze({ type: 'band-changed' as const, band: b })]),
  ) as Record<TimeBand, EnvironmentEvent>,
);

const sameTargets = (a: EnvironmentTargets, b: EnvironmentTargets): boolean =>
  a.hours === b.hours && a.weather === b.weather && a.wind === b.wind;

const atRest = (c: Channel, v: number): boolean => c.vel === 0 && c.value === v;

/**
 * Settled for events and the settle bake. With an auto mode the hours channel follows a moving
 * target, so it counts as settled within AUTO_HOURS_SETTLE_ARC; every other channel must be exact.
 */
function settledOf(m: EnvironmentModel): boolean {
  if (m.auto === 'off') return isSettled(m.state, m.targets);
  const near = Math.abs(hoursArc(m.state.hours.value, m.targets.hours)) <= AUTO_HOURS_SETTLE_ARC;
  if (!near) return false;
  // Every other channel exactly at rest on its target (no allocation).
  const s = m.state;
  const w = WEATHER_TARGETS[m.targets.weather];
  const at = atRest;
  return (
    at(s.overcast, w.o) &&
    at(s.mist, w.m) &&
    at(s.rain, w.r) &&
    at(s.wind, m.targets.wind) &&
    at(s.wetness, s.rain.value)
  );
}

export function createEnvironment(deps: EnvironmentDeps): EnvironmentController {
  const readClock = (): number => {
    try {
      return deps.clockHours();
    } catch {
      return Number.NaN;
    }
  };

  const init = deps.initial;
  let model: EnvironmentModel = createEnvironmentModel(
    init?.targets,
    init && isAutoMode(init.auto) ? init.auto : 'off',
    init?.auto === 'real-clock' ? readClock() : undefined,
  );
  // The frame path advances this preallocated model in place (Requirement 16.1). API calls build
  // a fresh model with the pure setters (not per frame); the next frame step writes it back here.
  const work = createMutableModel(model);
  model = work;
  const look = createLook();
  deriveLook(model.state, look);
  let lookDirty = false;

  let settled = settledOf(model);
  let band: TimeBand = timeBandOf(model.state.hours.value);

  // Audio push state. `envOut` is reused every frame; a fresh object is sent at most every 0.25 s.
  const envOut: MutableEnvAudio = { windFactor: 1, rain: 0, night: 0 };
  const initialEnv = deps.soundscape?.getEnvironmentAudio?.() ?? DEFAULT_ENV_AUDIO;
  const sentEnv: MutableEnvAudio = { windFactor: initialEnv.windFactor, rain: initialEnv.rain, night: initialEnv.night };
  let lastAudioSec = Number.NEGATIVE_INFINITY;
  let sentActivity: BirdActivity | null = deps.soundscape?.getBirdActivity?.() ?? null;

  const listeners = new Set<(e: EnvironmentEvent) => void>();
  let disposed = false;

  function emit(e: EnvironmentEvent): void {
    if (listeners.size === 0) return;
    for (const l of [...listeners]) {
      try {
        l(e);
      } catch (err) {
        console.warn('[environment] listener threw', err);
      }
    }
  }

  /** Replaces the model from an API call and emits `targets-changed` / `auto-mode-changed`. */
  function commit(next: EnvironmentModel): void {
    const prev = model;
    if (next === prev) return;
    model = next;
    lookDirty = true;
    if (!sameTargets(prev.targets, next.targets)) emit(EVENTS['targets-changed']);
    if (prev.auto !== next.auto) emit(EVENTS['auto-mode-changed']);
  }

  function applyLook(dt: number, tSec: number, camera: Camera | null): void {
    const wind = model.state.wind.value;
    const rain = model.state.rain.value;
    deps.sky?.apply(look, camera, dt);
    // The water binds the same environment map, so it gets the same bake compensation.
    const comp = deps.sky?.envCompensation ?? 1;
    deps.water?.setLook(look.rippleStrength, look.rimColor, look.waterEnvIntensity * comp);
    deps.wind?.setStrength(wind);
    deps.terrain?.setWetness(look.wetness);
    if (deps.trees) {
      deps.trees.setWetness(look.wetness);
      deps.trees.setTreelineTint(look.treelineTint);
    }
    if (deps.fauna) {
      deps.fauna.setWetness(look.wetness);
      // look.daylight already includes (1 - rain); rain is passed for the handle's own use.
      deps.fauna.setEnvironment(wind, look.daylight, look.fireflyVisibility, rain);
    }
    deps.weatherFx?.update(tSec, look, camera, wind);
  }

  function pushAudio(tSec: number): void {
    const ss = deps.soundscape;
    if (!ss) return;
    const activity = birdActivityOf(model.state.hours.value);
    if (activity !== sentActivity) {
      sentActivity = activity;
      ss.setBirdActivity(activity);
    }
    environmentAudio(model.state, envOut);
    const changed =
      Math.abs(envOut.windFactor - sentEnv.windFactor) > ENV_AUDIO_EPS ||
      Math.abs(envOut.rain - sentEnv.rain) > ENV_AUDIO_EPS ||
      Math.abs(envOut.night - sentEnv.night) > ENV_AUDIO_EPS;
    // A settled environment pushes its exact final values once the interval allows it.
    const exactDiff =
      settled &&
      (envOut.windFactor !== sentEnv.windFactor || envOut.rain !== sentEnv.rain || envOut.night !== sentEnv.night);
    if ((changed || exactDiff) && tSec - lastAudioSec >= ENV_AUDIO_PUSH_INTERVAL_S) {
      sentEnv.windFactor = envOut.windFactor;
      sentEnv.rain = envOut.rain;
      sentEnv.night = envOut.night;
      lastAudioSec = tSec;
      ss.setEnvironmentAudio({ windFactor: envOut.windFactor, rain: envOut.rain, night: envOut.night });
    }
  }

  function update(dt: number, tSec: number, camera: Camera | null): void {
    if (disposed) return;
    const h = Number.isFinite(dt) ? Math.min(MAX_DT, Math.max(0, dt)) : 0;
    const t = Number.isFinite(tSec) ? tSec : 0;
    // At rest with no auto mode the model cannot change: skip the step.
    if (h > 0 && !(model.auto === 'off' && settled)) {
      model = advanceEnvironmentInto(model, h, model.auto === 'real-clock' ? readClock() : Number.NaN, work);
      lookDirty = true;
    }
    if (lookDirty) {
      deriveLook(model.state, look);
      lookDirty = false;
    }
    const wasSettled = settled;
    settled = settledOf(model);

    // Re-bake before applying, so the frame that swaps in a new map also gets the reset
    // compensation for the sky and the water.
    deps.sky?.rebakeIfNeeded(look, t, settled);
    applyLook(h, t, camera);
    pushAudio(t);

    if (wasSettled && !settled) emit(EVENTS['transition-start']);
    else if (!wasSettled && settled) emit(EVENTS['transition-end']);
    const nextBand = timeBandOf(model.state.hours.value);
    if (nextBand !== band) {
      band = nextBand;
      emit(BAND_EVENTS[nextBand]);
    }
  }

  const api: EnvironmentApi = {
    getState(): EnvironmentSnapshot {
      const s = model.state;
      const o = s.overcast.value;
      const m = s.mist.value;
      const r = s.rain.value;
      return {
        hours: s.hours.value,
        band: timeBandOf(s.hours.value),
        sunElevationDeg: look.sunElevationDeg,
        weather: { overcast: o, mist: m, rain: r, clear: 1 - Math.max(o, m, r) },
        wind: s.wind.value,
        wetness: s.wetness.value,
        targets: { ...model.targets },
        auto: model.auto,
        transitioning: !settledOf(model),
        birdActivity: birdActivityOf(s.hours.value),
      };
    },
    subscribe(listener) {
      if (disposed || typeof listener !== 'function') return () => {};
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    setTimeOfDay(tod) {
      if (disposed) return;
      let hours: number;
      if (isTimePreset(tod)) hours = TIME_PRESET_HOURS[tod];
      else if (typeof tod === 'number' && Number.isFinite(tod)) hours = tod;
      else return;
      // setTargets wraps the hours and switches the auto mode to `off` (Requirement 3.5).
      commit(setTargets(model, { hours }));
    },
    setWeather(w) {
      if (disposed || !isWeatherPreset(w)) return;
      commit(setTargets(model, { weather: w }));
    },
    setWind(strength) {
      if (disposed || typeof strength !== 'number' || !Number.isFinite(strength)) return;
      commit(setTargets(model, { wind: strength }));
    },
    setAutoMode(mode) {
      if (disposed || !isAutoMode(mode) || mode === model.auto) return;
      commit(setAuto(model, mode, readClock()));
    },
    applyMood(mood) {
      if (disposed || !isMood(mood)) return;
      const q = moodTargets(mood, model.state.hours.value);
      let next = setTargets(model, q.targets);
      if (q.auto !== next.auto) next = setAuto(next, q.auto, readClock());
      commit(next);
    },
  };

  return {
    ...api,
    api,
    update,
    get look() {
      return look;
    },
    get exposure() {
      return look.exposure;
    },
    get bakes() {
      return deps.sky?.bakes ?? 0;
    },
    setQuality(q) {
      if (disposed || (q !== 'high' && q !== 'low')) return;
      deps.sky?.setQuality?.(q);
      deps.weatherFx?.setQuality?.(q);
    },
    setMotionScale(m) {
      if (disposed) return;
      deps.weatherFx?.setMotionScale?.(m);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      listeners.clear();
      // The rain streaks belong to the environment; stars and bake targets are freed by the sky
      // handle's own dispose() and fireflies by the fauna handle's (both idempotent).
      deps.weatherFx?.dispose?.();
    },
  };
}
