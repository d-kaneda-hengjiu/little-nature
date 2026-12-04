/**
 * Environment model (spec 06): time of day, weather and wind strength as acceleration-limited
 * channels, plus presets, moods, automatic time modes, time bands and the URL query parser.
 * Pure and deterministic: no `three` or DOM imports. Every function returns new objects and never
 * mutates its inputs, except `advanceEnvironmentInto`, which rewrites a caller-owned mutable model
 * for the allocation-free frame path.
 */
import type { BirdActivity } from './birdSong';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type TimePreset = 'dawn' | 'morning' | 'noon' | 'golden-hour' | 'dusk' | 'night';
export type WeatherPreset = 'clear' | 'overcast' | 'mist' | 'rain';
export type AutoMode = 'off' | 'real-clock' | 'day-cycle';
export type Mood = 'golden-calm' | 'fresh-morning' | 'misty-dawn' | 'soft-rain' | 'quiet-night' | 'living-day';
/** The named band that contains the current hours. */
export type TimeBand = TimePreset;

export interface Channel {
  readonly value: number;
  readonly vel: number;
}
export interface ChannelLimits {
  readonly vMaxUp: number;
  readonly vMaxDown: number;
  readonly aMax: number;
}

export interface EnvironmentState {
  readonly hours: Channel; // value in [0, 24)
  readonly overcast: Channel; // [0, 1]
  readonly mist: Channel; // [0, 1]
  readonly rain: Channel; // [0, 1]
  readonly wind: Channel; // [0, 1]
  readonly wetness: Channel; // [0, 1]; target is rain.value
}
export interface EnvironmentTargets {
  readonly hours: number; // [0, 24)
  readonly weather: WeatherPreset;
  readonly wind: number; // [0, 1]
}
export interface EnvironmentModel {
  readonly state: EnvironmentState;
  readonly targets: EnvironmentTargets;
  readonly auto: AutoMode;
  /** Day-cycle start hours, in [0, 24). */
  readonly cycleAnchorHours: number;
  /** Accumulated clamped dt since the day cycle started, finite and >= 0. */
  readonly cycleElapsedS: number;
}

export interface MoodBundle {
  /** `null` keeps the current hours (`living-day`). */
  readonly time: TimePreset | null;
  readonly weather: WeatherPreset;
  readonly wind: number;
  readonly auto: AutoMode;
}

export interface EnvironmentQuery {
  readonly targets: EnvironmentTargets;
  readonly auto: AutoMode;
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Frame delta clamp (same value as the motion and rig clocks). */
const MAX_DT = 0.05;
/** Arrival snap distance (hours: 1e-6 h). */
const SNAP_EPS = 1e-6;

/** Hours at which the sun is at 16° elevation in the afternoon: 18 - (12/π) asin(16/62). */
export const H_GOLDEN: number = 18 - (12 / Math.PI) * Math.asin(16 / 62);

export const TIME_PRESET_HOURS: Readonly<Record<TimePreset, number>> = Object.freeze({
  dawn: 6.2,
  morning: 9,
  noon: 12,
  'golden-hour': H_GOLDEN,
  dusk: 18.4,
  night: 23,
});

export const WEATHER_TARGETS: Readonly<Record<WeatherPreset, Readonly<{ o: 0 | 1; m: 0 | 1; r: 0 | 1 }>>> =
  Object.freeze({
    clear: Object.freeze({ o: 0, m: 0, r: 0 }),
    overcast: Object.freeze({ o: 1, m: 0, r: 0 }),
    mist: Object.freeze({ o: 0, m: 1, r: 0 }),
    rain: Object.freeze({ o: 0, m: 0, r: 1 }),
  } as const);

export const DEFAULT_TARGETS: EnvironmentTargets = Object.freeze({
  hours: H_GOLDEN,
  weather: 'clear',
  wind: 0.5,
});

export const LIMITS: Readonly<{
  hours: ChannelLimits;
  weather: ChannelLimits;
  wind: ChannelLimits;
  wetness: ChannelLimits;
}> = Object.freeze({
  hours: Object.freeze({ vMaxUp: 0.5, vMaxDown: 0.5, aMax: 0.1 }),
  weather: Object.freeze({ vMaxUp: 0.05, vMaxDown: 0.05, aMax: 0.01 }),
  wind: Object.freeze({ vMaxUp: 0.05, vMaxDown: 0.05, aMax: 0.02 }),
  wetness: Object.freeze({ vMaxUp: 1 / 45, vMaxDown: 1 / 120, aMax: 0.005 }),
});

/** A full 24 h day in 24 real minutes. */
export const DAY_CYCLE_S = 1440;

/** Time bands; `night` wraps across midnight ([20, 5)). */
export const TIME_BANDS: readonly { readonly band: TimeBand; readonly from: number; readonly to: number }[] =
  Object.freeze([
    Object.freeze({ band: 'night' as const, from: 20, to: 5 }),
    Object.freeze({ band: 'dawn' as const, from: 5, to: 7.5 }),
    Object.freeze({ band: 'morning' as const, from: 7.5, to: 11 }),
    Object.freeze({ band: 'noon' as const, from: 11, to: 15 }),
    Object.freeze({ band: 'golden-hour' as const, from: 15, to: 18 }),
    Object.freeze({ band: 'dusk' as const, from: 18, to: 20 }),
  ]);

export const MOODS: Readonly<Record<Mood, MoodBundle>> = Object.freeze({
  'golden-calm': Object.freeze({ time: 'golden-hour', weather: 'clear', wind: 0.5, auto: 'off' }),
  'fresh-morning': Object.freeze({ time: 'morning', weather: 'clear', wind: 0.35, auto: 'off' }),
  'misty-dawn': Object.freeze({ time: 'dawn', weather: 'mist', wind: 0.15, auto: 'off' }),
  'soft-rain': Object.freeze({ time: 'morning', weather: 'rain', wind: 0.3, auto: 'off' }),
  'quiet-night': Object.freeze({ time: 'night', weather: 'clear', wind: 0.2, auto: 'off' }),
  'living-day': Object.freeze({ time: null, weather: 'clear', wind: 0.5, auto: 'day-cycle' }),
} as const);

// ---------------------------------------------------------------------------
// Guards
// ---------------------------------------------------------------------------

export function isTimePreset(v: unknown): v is TimePreset {
  return v === 'dawn' || v === 'morning' || v === 'noon' || v === 'golden-hour' || v === 'dusk' || v === 'night';
}
export function isWeatherPreset(v: unknown): v is WeatherPreset {
  return v === 'clear' || v === 'overcast' || v === 'mist' || v === 'rain';
}
export function isAutoMode(v: unknown): v is AutoMode {
  return v === 'off' || v === 'real-clock' || v === 'day-cycle';
}
export function isMood(v: unknown): v is Mood {
  return (
    v === 'golden-calm' ||
    v === 'fresh-morning' ||
    v === 'misty-dawn' ||
    v === 'soft-rain' ||
    v === 'quiet-night' ||
    v === 'living-day'
  );
}

// ---------------------------------------------------------------------------
// Circular hours
// ---------------------------------------------------------------------------

const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);
const clamp01 = (v: number): number => clamp(v, 0, 1);

/** Wraps finite hours into [0, 24). Non-finite input returns NaN (the caller decides the fallback). */
export function wrapHours(h: number): number {
  if (!Number.isFinite(h)) return Number.NaN;
  let r = h % 24;
  if (r < 0) r += 24;
  // A tiny negative remainder can round up to exactly 24.
  return r >= 24 ? 0 : r;
}

/**
 * Shortest signed arc from `from` to `to` in (-12, 12]; an exact 12 h tie goes forward (+12).
 * Non-finite input returns 0.
 */
export function hoursArc(from: number, to: number): number {
  if (!Number.isFinite(from) || !Number.isFinite(to)) return 0;
  let d = (to - from) % 24;
  if (d < 0) d += 24; // [0, 24]
  if (d > 12) d -= 24; // (-12, 12]
  return d;
}

// ---------------------------------------------------------------------------
// Channels
// ---------------------------------------------------------------------------

const stepOf = (dt: number): number => (Number.isFinite(dt) ? clamp(dt, 0, MAX_DT) : 0);

// Scalar step results. The step cores below write here instead of returning objects, so the
// in-place frame path (`advanceEnvironmentInto`) allocates nothing. The pure functions use the
// same cores, so both variants produce bit-identical values.
let stepVel = 0;
let stepDelta = 0;
let stepArrived = false;
let outValue = 0;
let outVel = 0;

/** Shared channel step for a signed distance `d` to the target (dt > 0). */
function stepCore(vel0: number, d: number, dt: number, lim: ChannelLimits): void {
  const vCap = Math.max(lim.vMaxUp, lim.vMaxDown);
  const vMax = d >= 0 ? lim.vMaxUp : lim.vMaxDown;
  const vDes = Math.sign(d) * Math.min(vMax, Math.sqrt(2 * lim.aMax * Math.abs(d)));
  const v0 = Number.isFinite(vel0) ? vel0 : 0;
  const dv = lim.aMax * dt;
  const vel = clamp(v0 + clamp(vDes - v0, -dv, dv), -vCap, vCap);
  const delta = vel * dt;
  // Snap only when the remaining distance fits in one rate-bounded step this frame, so a tiny
  // dt can never move the value by more than vMax * dt (Requirement 1.2).
  const snap = Math.abs(d) <= SNAP_EPS && Math.abs(d) <= vMax * dt && Math.abs(v0) <= dv;
  const reach = d !== 0 && Math.sign(delta) === Math.sign(d) && Math.abs(delta) >= Math.abs(d);
  stepVel = vel;
  stepDelta = delta;
  stepArrived = snap || reach;
}

/** Linear channel step (h > 0) into `outValue` / `outVel`. */
function channelCore(value: number, vel: number, target: number, h: number, lim: ChannelLimits): void {
  if (!Number.isFinite(target)) {
    outValue = value;
    outVel = vel;
    return;
  }
  stepCore(vel, target - value, h, lim);
  if (stepArrived) {
    outValue = target;
    outVel = 0;
  } else {
    outValue = value + stepDelta;
    outVel = stepVel;
  }
}

/** Circular hours step (h > 0) into `outValue` / `outVel`. */
function hoursCore(value: number, vel: number, target: number, h: number, lim: ChannelLimits): void {
  const t = wrapHours(target);
  if (!Number.isFinite(t)) {
    outValue = value;
    outVel = vel;
    return;
  }
  stepCore(vel, hoursArc(value, t), h, lim);
  if (stepArrived) {
    outValue = t;
    outVel = 0;
  } else {
    const v = wrapHours(value + stepDelta);
    outValue = Number.isFinite(v) ? v : t;
    outVel = stepVel;
  }
}

/** Linear channel kept inside [0, 1]; the velocity is kept so the acceleration limit holds. */
function unitCore(value: number, vel: number, target: number, h: number, lim: ChannelLimits): void {
  channelCore(value, vel, target, h, lim);
  if (outValue < 0 || outValue > 1) outValue = clamp01(outValue);
}

/**
 * Advances a linear channel toward `target` with a velocity limit and an acceleration limit.
 * `dt` is clamped to [0, 0.05]; non-finite or 0 returns `c` unchanged. On the arrival frame the
 * value equals the target exactly and the velocity is 0.
 */
export function advanceChannel(c: Channel, target: number, dt: number, lim: ChannelLimits): Channel {
  const h = stepOf(dt);
  if (h === 0 || !Number.isFinite(target)) return c;
  channelCore(c.value, c.vel, target, h, lim);
  return { value: outValue, vel: outVel };
}

/** Circular variant of `advanceChannel` for hours: shortest arc, value wrapped into [0, 24). */
export function advanceHours(c: Channel, target: number, dt: number, lim: ChannelLimits): Channel {
  const h = stepOf(dt);
  if (h === 0 || !Number.isFinite(wrapHours(target))) return c;
  hoursCore(c.value, c.vel, target, h, lim);
  return { value: outValue, vel: outVel };
}

/** Linear channel kept inside [0, 1] (h > 0). */
function advanceUnit(c: Channel, target: number, h: number, lim: ChannelLimits): Channel {
  unitCore(c.value, c.vel, target, h, lim);
  return { value: outValue, vel: outVel };
}

const rest = (value: number): Channel => ({ value, vel: 0 });

// ---------------------------------------------------------------------------
// Model
// ---------------------------------------------------------------------------

function sanitizeTargets(t: Partial<EnvironmentTargets> | undefined, base: EnvironmentTargets): EnvironmentTargets {
  if (!t) return base;
  const h = typeof t.hours === 'number' ? wrapHours(t.hours) : Number.NaN;
  return {
    hours: Number.isFinite(h) ? h : base.hours,
    weather: isWeatherPreset(t.weather) ? t.weather : base.weather,
    wind: typeof t.wind === 'number' && Number.isFinite(t.wind) ? clamp01(t.wind) : base.wind,
  };
}

/**
 * A model at rest on its targets. With `auto = 'real-clock'` and finite `clockHours` the hours start
 * at the wall clock; with `'day-cycle'` the cycle is anchored at the start hours.
 */
export function createEnvironmentModel(
  t?: Partial<EnvironmentTargets>,
  auto: AutoMode = 'off',
  clockHours?: number,
): EnvironmentModel {
  const mode: AutoMode = isAutoMode(auto) ? auto : 'off';
  let targets = sanitizeTargets(t, DEFAULT_TARGETS);
  if (mode === 'real-clock' && typeof clockHours === 'number') {
    const ch = wrapHours(clockHours);
    if (Number.isFinite(ch)) targets = { ...targets, hours: ch };
  }
  const w = WEATHER_TARGETS[targets.weather];
  return {
    state: {
      hours: rest(targets.hours),
      overcast: rest(w.o),
      mist: rest(w.m),
      rain: rest(w.r),
      wind: rest(targets.wind),
      wetness: rest(w.r),
    },
    targets,
    auto: mode,
    cycleAnchorHours: targets.hours,
    cycleElapsedS: 0,
  };
}

/**
 * Applies a validated target patch: hours wrapped, weather guarded, wind clamped; invalid or
 * non-finite fields are ignored. Setting hours switches the auto mode to `off`.
 */
export function setTargets(m: EnvironmentModel, patch: Partial<EnvironmentTargets>): EnvironmentModel {
  if (!patch || typeof patch !== 'object') return m;
  const targets = sanitizeTargets(patch, m.targets);
  const hoursSet = typeof patch.hours === 'number' && Number.isFinite(patch.hours);
  return { ...m, targets, auto: hoursSet ? 'off' : m.auto };
}

/**
 * Switches the auto mode. `day-cycle` anchors at the current hours value; `real-clock` targets the
 * wall clock (non-finite `clockHours` keeps the previous target); `off` keeps the targets.
 * An invalid mode returns `m` unchanged.
 */
export function setAuto(m: EnvironmentModel, auto: AutoMode, clockHours: number): EnvironmentModel {
  if (!isAutoMode(auto)) return m;
  if (auto === 'day-cycle') {
    const anchor = m.state.hours.value;
    return { ...m, auto, cycleAnchorHours: anchor, cycleElapsedS: 0, targets: { ...m.targets, hours: anchor } };
  }
  if (auto === 'real-clock') {
    const ch = wrapHours(clockHours);
    return { ...m, auto, targets: Number.isFinite(ch) ? { ...m.targets, hours: ch } : m.targets };
  }
  return { ...m, auto };
}

/**
 * The automatic hours target, or `null` when the auto mode is `off`. Real clock: the wrapped wall
 * clock (non-finite keeps the previous target). Day cycle: anchor + 24 h * elapsed / DAY_CYCLE_S.
 */
export function autoTargetHours(m: EnvironmentModel, clockHours: number): number | null {
  if (m.auto === 'real-clock') {
    const ch = wrapHours(clockHours);
    return Number.isFinite(ch) ? ch : m.targets.hours;
  }
  if (m.auto === 'day-cycle') {
    const h = wrapHours(m.cycleAnchorHours + (24 * m.cycleElapsedS) / DAY_CYCLE_S);
    return Number.isFinite(h) ? h : m.targets.hours;
  }
  return null;
}

/**
 * Advances the model by one frame. `dt` is clamped to [0, 0.05]; non-finite or 0 returns `m`
 * unchanged. Auto modes update the hours target first; wetness follows the new rain value.
 */
export function advanceEnvironment(m: EnvironmentModel, dt: number, clockHours: number): EnvironmentModel {
  const h = stepOf(dt);
  if (h === 0) return m;
  let model = m;
  if (m.auto === 'day-cycle') model = { ...m, cycleElapsedS: m.cycleElapsedS + h };
  const autoH = autoTargetHours(model, clockHours);
  const targets = autoH === null || autoH === model.targets.hours ? model.targets : { ...model.targets, hours: autoH };
  const w = WEATHER_TARGETS[targets.weather];
  const s = model.state;
  const rain = advanceUnit(s.rain, w.r, h, LIMITS.weather);
  return {
    ...model,
    targets,
    state: {
      hours: advanceHours(s.hours, targets.hours, h, LIMITS.hours),
      overcast: advanceUnit(s.overcast, w.o, h, LIMITS.weather),
      mist: advanceUnit(s.mist, w.m, h, LIMITS.weather),
      rain,
      wind: advanceUnit(s.wind, targets.wind, h, LIMITS.wind),
      wetness: advanceUnit(s.wetness, rain.value, h, LIMITS.wetness),
    },
  };
}

// ---------------------------------------------------------------------------
// In-place frame step (Requirement 16.1: no allocation on the per-frame path)
// ---------------------------------------------------------------------------

export interface MutableChannel {
  value: number;
  vel: number;
}
export interface MutableEnvironmentState {
  readonly hours: MutableChannel;
  readonly overcast: MutableChannel;
  readonly mist: MutableChannel;
  readonly rain: MutableChannel;
  readonly wind: MutableChannel;
  readonly wetness: MutableChannel;
}
export interface MutableEnvironmentTargets {
  hours: number;
  weather: WeatherPreset;
  wind: number;
}
/** A preallocated model that `advanceEnvironmentInto` rewrites in place. */
export interface MutableEnvironmentModel {
  readonly state: MutableEnvironmentState;
  readonly targets: MutableEnvironmentTargets;
  auto: AutoMode;
  cycleAnchorHours: number;
  cycleElapsedS: number;
}

/** A new mutable deep copy of `m` (allocates; call once, outside the frame path). */
export function createMutableModel(m: EnvironmentModel = createEnvironmentModel()): MutableEnvironmentModel {
  const ch = (c: Channel): MutableChannel => ({ value: c.value, vel: c.vel });
  const s = m.state;
  return {
    state: {
      hours: ch(s.hours),
      overcast: ch(s.overcast),
      mist: ch(s.mist),
      rain: ch(s.rain),
      wind: ch(s.wind),
      wetness: ch(s.wetness),
    },
    targets: { hours: m.targets.hours, weather: m.targets.weather, wind: m.targets.wind },
    auto: m.auto,
    cycleAnchorHours: m.cycleAnchorHours,
    cycleElapsedS: m.cycleElapsedS,
  };
}

/**
 * In-place variant of `advanceEnvironment`: writes the result into `out` and returns `out`, with
 * no allocation. `out` then deep-equals `advanceEnvironment(m, dt, clockHours)`. `m` may be `out`
 * itself or share sub-objects with it (e.g. a model from `setTargets(out, ...)`): every input is
 * read before anything is written.
 */
export function advanceEnvironmentInto(
  m: EnvironmentModel,
  dt: number,
  clockHours: number,
  out: MutableEnvironmentModel,
): MutableEnvironmentModel {
  const h = stepOf(dt);
  const s = m.state;
  const auto = m.auto;
  const anchor = m.cycleAnchorHours;
  let elapsed = m.cycleElapsedS;
  let tHours = m.targets.hours;
  const weather = m.targets.weather;
  const tWind = m.targets.wind;
  let hv = s.hours.value, hw = s.hours.vel;
  let ov = s.overcast.value, ow = s.overcast.vel;
  let mv = s.mist.value, mw = s.mist.vel;
  let rv = s.rain.value, rw = s.rain.vel;
  let wv = s.wind.value, ww = s.wind.vel;
  let ev = s.wetness.value, ew = s.wetness.vel;

  if (h > 0) {
    // Same order and arithmetic as advanceEnvironment / autoTargetHours.
    if (auto === 'day-cycle') {
      elapsed += h;
      const a = wrapHours(anchor + (24 * elapsed) / DAY_CYCLE_S);
      if (Number.isFinite(a)) tHours = a;
    } else if (auto === 'real-clock') {
      const a = wrapHours(clockHours);
      if (Number.isFinite(a)) tHours = a;
    }
    const w = WEATHER_TARGETS[weather];
    unitCore(rv, rw, w.r, h, LIMITS.weather);
    rv = outValue;
    rw = outVel;
    hoursCore(hv, hw, tHours, h, LIMITS.hours);
    hv = outValue;
    hw = outVel;
    unitCore(ov, ow, w.o, h, LIMITS.weather);
    ov = outValue;
    ow = outVel;
    unitCore(mv, mw, w.m, h, LIMITS.weather);
    mv = outValue;
    mw = outVel;
    unitCore(wv, ww, tWind, h, LIMITS.wind);
    wv = outValue;
    ww = outVel;
    unitCore(ev, ew, rv, h, LIMITS.wetness);
    ev = outValue;
    ew = outVel;
  }

  const o = out.state;
  o.hours.value = hv;
  o.hours.vel = hw;
  o.overcast.value = ov;
  o.overcast.vel = ow;
  o.mist.value = mv;
  o.mist.vel = mw;
  o.rain.value = rv;
  o.rain.vel = rw;
  o.wind.value = wv;
  o.wind.vel = ww;
  o.wetness.value = ev;
  o.wetness.vel = ew;
  out.targets.hours = tHours;
  out.targets.weather = weather;
  out.targets.wind = tWind;
  out.auto = auto;
  out.cycleAnchorHours = anchor;
  out.cycleElapsedS = elapsed;
  return out;
}

const atRest = (c: Channel, v: number): boolean => c.vel === 0 && c.value === v;

/** True when every channel is at rest exactly on its target. */
export function isSettled(s: EnvironmentState, t: EnvironmentTargets): boolean {
  const w = WEATHER_TARGETS[t.weather];
  const at = atRest;
  return (
    at(s.hours, t.hours) &&
    at(s.overcast, w.o) &&
    at(s.mist, w.m) &&
    at(s.rain, w.r) &&
    at(s.wind, t.wind) &&
    at(s.wetness, s.rain.value)
  );
}

// ---------------------------------------------------------------------------
// Bands, bird activity, clock
// ---------------------------------------------------------------------------

/** The band containing `hours` (wrapped). Non-finite hours are treated as 0 h (night). */
export function timeBandOf(hours: number): TimeBand {
  const w = wrapHours(hours);
  const h = Number.isFinite(w) ? w : 0;
  if (h >= 5 && h < 7.5) return 'dawn';
  if (h >= 7.5 && h < 11) return 'morning';
  if (h >= 11 && h < 15) return 'noon';
  if (h >= 15 && h < 18) return 'golden-hour';
  if (h >= 18 && h < 20) return 'dusk';
  return 'night';
}

/** Bird activity of the band: dawn -> dawn; morning, noon, golden hour -> day; dusk -> dusk; night -> night. */
export function birdActivityOf(hours: number): BirdActivity {
  switch (timeBandOf(hours)) {
    case 'dawn':
      return 'dawn';
    case 'dusk':
      return 'dusk';
    case 'night':
      return 'night';
    default:
      return 'day';
  }
}

const MS_PER_DAY = 86_400_000;
const MS_PER_HOUR = 3_600_000;

/**
 * Local wall-clock hours in [0, 24) from an epoch time and a time-zone offset in minutes with the
 * sign of `Date.prototype.getTimezoneOffset` (local = UTC - offset). A `Date` may be passed instead
 * of epoch ms; its own offset is used when `tzOffsetMin` is omitted. Pure: never reads the clock.
 * Non-finite input returns NaN.
 */
export function localClockHours(epochMs: number | Date, tzOffsetMin?: number): number {
  const isDate = epochMs instanceof Date;
  const ms = isDate ? epochMs.getTime() : epochMs;
  const tz = tzOffsetMin ?? (isDate && Number.isFinite(ms) ? epochMs.getTimezoneOffset() : 0);
  if (!Number.isFinite(ms) || !Number.isFinite(tz)) return Number.NaN;
  let r = (ms - tz * 60_000) % MS_PER_DAY;
  if (r < 0) r += MS_PER_DAY;
  return wrapHours(r / MS_PER_HOUR);
}

// ---------------------------------------------------------------------------
// Moods and URL query
// ---------------------------------------------------------------------------

/** Targets and auto mode of a mood; `living-day` keeps `currentHours`. */
export function moodTargets(mood: Mood, currentHours: number): EnvironmentQuery {
  const b = MOODS[mood];
  const cur = wrapHours(currentHours);
  const hours = b.time === null ? (Number.isFinite(cur) ? cur : DEFAULT_TARGETS.hours) : TIME_PRESET_HOURS[b.time];
  return { targets: { hours, weather: b.weather, wind: b.wind }, auto: b.auto };
}

const HOURS_RE = /^\d{1,2}(\.\d{1,4})?$/;
const WIND_RE = /^(0(\.\d{1,4})?|1(\.0{1,4})?)$/;

/**
 * Parses `?time=&weather=&wind=&auto=&mood=`. `mood` is applied first; explicit keys override it.
 * Each key is validated alone and ignored when invalid. Total: any string gives a valid query.
 */
export function parseEnvironmentQuery(search: string): EnvironmentQuery {
  let hours = DEFAULT_TARGETS.hours;
  let weather: WeatherPreset = DEFAULT_TARGETS.weather;
  let wind = DEFAULT_TARGETS.wind;
  let auto: AutoMode = 'off';
  let params: URLSearchParams | null = null;
  try {
    params = new URLSearchParams(typeof search === 'string' ? search : '');
  } catch {
    params = null;
  }
  if (params) {
    const mood = params.get('mood');
    if (isMood(mood)) {
      const q = moodTargets(mood, hours);
      ({ hours, weather, wind } = q.targets);
      auto = q.auto;
    }
    const t = params.get('time');
    if (isTimePreset(t)) hours = TIME_PRESET_HOURS[t];
    else if (t !== null && HOURS_RE.test(t)) {
      const v = Number(t);
      if (v >= 0 && v < 24) hours = v;
    }
    const w = params.get('weather');
    if (isWeatherPreset(w)) weather = w;
    const s = params.get('wind');
    if (s !== null && WIND_RE.test(s)) wind = Number(s);
    const a = params.get('auto');
    if (isAutoMode(a)) auto = a;
  }
  return { targets: { hours, weather, wind }, auto };
}

const fmt4 = (v: number): string => v.toFixed(4).replace(/\.?0+$/, '');

/**
 * Canonical query string for a query (no leading `?`). Preset hours are written by name; other
 * hours and the wind with at most 4 decimals, so `parseEnvironmentQuery(format(q))` equals `q` for
 * canonical queries.
 */
export function formatEnvironmentQuery(q: EnvironmentQuery): string {
  const preset = (Object.keys(TIME_PRESET_HOURS) as TimePreset[]).find((p) => TIME_PRESET_HOURS[p] === q.targets.hours);
  const time = preset ?? fmt4(q.targets.hours);
  return `time=${time}&weather=${q.targets.weather}&wind=${fmt4(q.targets.wind)}&auto=${q.auto}`;
}
