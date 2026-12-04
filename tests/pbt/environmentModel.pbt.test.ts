import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import {
  DAY_CYCLE_S,
  DEFAULT_TARGETS,
  H_GOLDEN,
  LIMITS,
  MOODS,
  TIME_BANDS,
  TIME_PRESET_HOURS,
  WEATHER_TARGETS,
  advanceChannel,
  advanceEnvironment,
  advanceEnvironmentInto,
  advanceHours,
  createMutableModel,
  autoTargetHours,
  birdActivityOf,
  createEnvironmentModel,
  formatEnvironmentQuery,
  hoursArc,
  isAutoMode,
  isMood,
  isTimePreset,
  isWeatherPreset,
  localClockHours,
  moodTargets,
  parseEnvironmentQuery,
  setAuto,
  setTargets,
  timeBandOf,
  type AutoMode,
  type Channel,
  type ChannelLimits,
  type EnvironmentModel,
  type EnvironmentQuery,
  type EnvironmentState,
  type Mood,
  type TimePreset,
  type WeatherPreset,
} from '../../src/math/environment';

const RUNS = 150;
const EPS = 1e-12;
const MAX_DT = 0.05;

const TIME_PRESETS = Object.keys(TIME_PRESET_HOURS) as TimePreset[];
const WEATHER_PRESETS = Object.keys(WEATHER_TARGETS) as WeatherPreset[];
const AUTO_MODES: AutoMode[] = ['off', 'real-clock', 'day-cycle'];
const MOOD_NAMES = Object.keys(MOODS) as Mood[];

const vCapOf = (l: ChannelLimits): number => Math.max(l.vMaxUp, l.vMaxDown);
/** Effective step after the model's clamp: non-finite gives 0, otherwise [0, 0.05]. */
/** Cyclic element access; the dt patterns are non-empty by construction. */
const cyc = (xs: readonly number[], i: number): number => {
  const x = xs[i % xs.length];
  if (x === undefined) throw new Error('empty pattern');
  return x;
};
const effDt = (dt: number): number => (Number.isFinite(dt) ? Math.min(Math.max(dt, 0), MAX_DT) : 0);

// ---------------------------------------------------------------------------
// Generators
// ---------------------------------------------------------------------------

const unit = fc.double({ min: 0, max: 1, noNaN: true });
const hoursVal = fc.double({ min: 0, max: 24, maxExcluded: true, noNaN: true });
const anyHours = fc.double({ min: -1e6, max: 1e6, noNaN: true, noDefaultInfinity: true });
/** Positive frame deltas in (0, 0.05]. */
const posDt = fc.double({ min: 0, max: MAX_DT, minExcluded: true, noNaN: true });
/** Frame deltas: mostly in (0, 0.05], plus 0, oversize (clamped) and non-finite edge cases. */
const anyDt = fc.oneof(
  { weight: 8, arbitrary: posDt },
  { weight: 1, arbitrary: fc.constantFrom(0, -0.01, 0.2, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY) },
);
/** Realistic frame deltas for long runs. */
const frameDt = fc.double({ min: 0.004, max: MAX_DT, noNaN: true });
/** A short cyclic dt pattern, repeated to build long sequences cheaply. */
const dtPattern = fc.array(frameDt, { minLength: 1, maxLength: 12 });

const linearLimits = fc.constantFrom(LIMITS.weather, LIMITS.wind, LIMITS.wetness);
const channelFor = (lim: ChannelLimits, value: fc.Arbitrary<number>): fc.Arbitrary<Channel> =>
  fc.record({ value, vel: fc.double({ min: -vCapOf(lim), max: vCapOf(lim), noNaN: true }) });

const timeTarget = fc.oneof(fc.constantFrom(...TIME_PRESETS).map((p) => TIME_PRESET_HOURS[p]), hoursVal);

// ---------------------------------------------------------------------------
// Property 1
// ---------------------------------------------------------------------------

describe('Feature: 06-environment-time-weather-wind, Property 1: Channels are rate-bounded and acceleration-bounded', () => {
  // **Validates: Requirements 1.1, 1.2, 1.3, 1.6, 1.8, 1.9**
  it('advanceChannel bounds the rate and the acceleration, is a no-op at dt = 0 and is deterministic', () => {
    fc.assert(
      fc.property(
        linearLimits.chain((lim) => fc.tuple(fc.constant(lim), channelFor(lim, unit), unit, anyDt)),
        ([lim, c, target, dt]) => {
          const n = advanceChannel(c, target, dt, lim);
          const h = effDt(dt);
          expect(advanceChannel(c, target, dt, lim)).toEqual(n);
          if (h === 0) {
            expect(n).toEqual(c);
            return;
          }
          expect(Number.isFinite(n.value) && Number.isFinite(n.vel)).toBe(true);
          expect(Math.abs(n.value - c.value)).toBeLessThanOrEqual(vCapOf(lim) * h + EPS);
          expect(Math.abs(n.vel)).toBeLessThanOrEqual(vCapOf(lim) + EPS);
          const arrival = n.value === target && n.vel === 0;
          if (!arrival) expect(Math.abs(n.vel - c.vel)).toBeLessThanOrEqual(lim.aMax * h + EPS);
        },
      ),
      { numRuns: RUNS },
    );
  });

  it('advanceHours bounds the circular rate and the acceleration and keeps hours in [0, 24)', () => {
    const lim = LIMITS.hours;
    fc.assert(
      fc.property(channelFor(lim, hoursVal), fc.oneof(hoursVal, anyHours), anyDt, (c, target, dt) => {
        const n = advanceHours(c, target, dt, lim);
        const h = effDt(dt);
        expect(advanceHours(c, target, dt, lim)).toEqual(n);
        if (h === 0) {
          expect(n).toEqual(c);
          return;
        }
        expect(n.value).toBeGreaterThanOrEqual(0);
        expect(n.value).toBeLessThan(24);
        expect(Math.abs(hoursArc(c.value, n.value))).toBeLessThanOrEqual(vCapOf(lim) * h + 1e-9);
        expect(Math.abs(n.vel)).toBeLessThanOrEqual(vCapOf(lim) + EPS);
        const t = ((target % 24) + 24) % 24;
        const arrival = n.vel === 0 && Math.abs(hoursArc(n.value, t)) <= 1e-9;
        if (!arrival) expect(Math.abs(n.vel - c.vel)).toBeLessThanOrEqual(lim.aMax * h + EPS);
      }),
      { numRuns: RUNS },
    );
  });

  it('advanceEnvironment keeps every channel in range with finite values and velocities', () => {
    const stateArb: fc.Arbitrary<EnvironmentState> = fc.record({
      hours: channelFor(LIMITS.hours, hoursVal),
      overcast: channelFor(LIMITS.weather, unit),
      mist: channelFor(LIMITS.weather, unit),
      rain: channelFor(LIMITS.weather, unit),
      wind: channelFor(LIMITS.wind, unit),
      wetness: channelFor(LIMITS.wetness, unit),
    });
    fc.assert(
      fc.property(
        stateArb,
        timeTarget,
        fc.constantFrom(...WEATHER_PRESETS),
        unit,
        fc.array(anyDt, { minLength: 1, maxLength: 40 }),
        (state, hours, weather, wind, dts) => {
          let m: EnvironmentModel = { ...createEnvironmentModel({ hours, weather, wind }), state };
          for (const dt of dts) {
            m = advanceEnvironment(m, dt, 0);
            const s = m.state;
            expect(s.hours.value).toBeGreaterThanOrEqual(0);
            expect(s.hours.value).toBeLessThan(24);
            for (const c of [s.overcast, s.mist, s.rain, s.wind, s.wetness]) {
              expect(c.value).toBeGreaterThanOrEqual(0);
              expect(c.value).toBeLessThanOrEqual(1);
            }
            for (const c of Object.values(s)) expect(Number.isFinite(c.value) && Number.isFinite(c.vel)).toBe(true);
          }
        },
      ),
      { numRuns: RUNS },
    );
  });
});

// ---------------------------------------------------------------------------
// Property 2
// ---------------------------------------------------------------------------

/** Runs a channel from rest toward a fixed target; checks monotone approach and the arrival time. */
function convergeCheck(
  start: number,
  target: number,
  pattern: readonly number[],
  lim: ChannelLimits,
  circular: boolean,
): void {
  const dist = (v: number): number => (circular ? hoursArc(v, target) : target - v);
  const d0 = dist(start);
  const vMax = d0 >= 0 ? lim.vMaxUp : lim.vMaxDown;
  const tMax = Math.abs(d0) / vMax + vMax / lim.aMax + 1;
  let c: Channel = { value: start, vel: 0 };
  let prevAbs = Math.abs(d0);
  const sign0 = Math.sign(d0);
  let elapsed = 0;
  let i = 0;
  while (elapsed <= tMax) {
    const dt = cyc(pattern, i++);
    c = circular ? advanceHours(c, target, dt, lim) : advanceChannel(c, target, dt, lim);
    elapsed += dt;
    const d = dist(c.value);
    expect(Math.abs(d)).toBeLessThanOrEqual(prevAbs + EPS);
    if (d !== 0) expect(Math.sign(d)).toBe(sign0); // never passes the target
    if (c.vel !== 0) expect(Math.sign(c.vel)).toBe(sign0);
    prevAbs = Math.abs(d);
    if (c.value === target && c.vel === 0) return;
  }
  throw new Error(`no arrival within ${tMax} s (start ${start}, target ${target}, value ${c.value})`);
}

describe('Feature: 06-environment-time-weather-wind, Property 2: From rest a channel converges monotonically with no overshoot', () => {
  // **Validates: Requirements 1.4**
  it('linear channels approach the target monotonically and arrive exactly in time', () => {
    fc.assert(
      fc.property(linearLimits, unit, unit, dtPattern, (lim, start, target, pattern) => {
        convergeCheck(start, target, pattern, lim, false);
      }),
      { numRuns: RUNS },
    );
  });

  it('the hours channel takes the shortest arc monotonically and arrives exactly in time', () => {
    fc.assert(
      fc.property(hoursVal, fc.oneof(hoursVal, hoursVal.map((h) => (h + 12) % 24)), dtPattern, (start, t, pattern) => {
        convergeCheck(start, t, pattern, LIMITS.hours, true);
      }),
      { numRuns: RUNS },
    );
  });
});

// ---------------------------------------------------------------------------
// Property 3
// ---------------------------------------------------------------------------

type Op =
  | { k: 'frame'; dt: number; clock: number }
  | { k: 'hours'; v: number }
  | { k: 'weather'; v: WeatherPreset }
  | { k: 'wind'; v: number }
  | { k: 'auto'; v: AutoMode; clock: number };

const clockArb = fc.oneof(hoursVal, fc.constantFrom(Number.NaN, Number.POSITIVE_INFINITY));
const opArb: fc.Arbitrary<Op> = fc.oneof(
  { weight: 12, arbitrary: fc.record({ k: fc.constant('frame' as const), dt: anyDt, clock: clockArb }) },
  { weight: 1, arbitrary: fc.record({ k: fc.constant('hours' as const), v: fc.oneof(timeTarget, anyHours, fc.constant(Number.NaN)) }) },
  { weight: 1, arbitrary: fc.record({ k: fc.constant('weather' as const), v: fc.constantFrom(...WEATHER_PRESETS) }) },
  { weight: 1, arbitrary: fc.record({ k: fc.constant('wind' as const), v: fc.double({ min: -1, max: 2, noNaN: true }) }) },
  { weight: 1, arbitrary: fc.record({ k: fc.constant('auto' as const), v: fc.constantFrom(...AUTO_MODES), clock: clockArb }) },
);

function runOps(m0: EnvironmentModel, ops: readonly Op[], check: boolean): EnvironmentModel[] {
  const out: EnvironmentModel[] = [];
  let m = m0;
  for (const op of ops) {
    if (op.k === 'frame') {
      const prev = m;
      m = advanceEnvironment(m, op.dt, op.clock);
      if (check) checkFrame(prev, m, effDt(op.dt));
    } else if (op.k === 'hours') m = setTargets(m, { hours: op.v });
    else if (op.k === 'weather') m = setTargets(m, { weather: op.v });
    else if (op.k === 'wind') m = setTargets(m, { wind: op.v });
    else m = setAuto(m, op.v, op.clock);
    out.push(m);
  }
  return out;
}

function checkFrame(a: EnvironmentModel, b: EnvironmentModel, h: number): void {
  if (h === 0) {
    expect(b.state).toEqual(a.state);
    return;
  }
  const w = WEATHER_TARGETS[b.targets.weather];
  const rows: [keyof EnvironmentState, ChannelLimits, number][] = [
    ['hours', LIMITS.hours, b.targets.hours],
    ['overcast', LIMITS.weather, w.o],
    ['mist', LIMITS.weather, w.m],
    ['rain', LIMITS.weather, w.r],
    ['wind', LIMITS.wind, b.targets.wind],
    ['wetness', LIMITS.wetness, b.state.rain.value],
  ];
  for (const [key, lim, target] of rows) {
    const p = a.state[key];
    const n = b.state[key];
    const dv = key === 'hours' ? hoursArc(p.value, n.value) : n.value - p.value;
    expect(Math.abs(dv)).toBeLessThanOrEqual(vCapOf(lim) * h + 1e-9);
    expect(Math.abs(n.vel)).toBeLessThanOrEqual(vCapOf(lim) + EPS);
    const arrival = n.vel === 0 && n.value === target;
    if (!arrival) expect(Math.abs(n.vel - p.vel)).toBeLessThanOrEqual(lim.aMax * h + EPS);
    if (key === 'hours') {
      expect(n.value).toBeGreaterThanOrEqual(0);
      expect(n.value).toBeLessThan(24);
    } else {
      expect(n.value).toBeGreaterThanOrEqual(0);
      expect(n.value).toBeLessThanOrEqual(1);
    }
  }
}

describe('Feature: 06-environment-time-weather-wind, Property 3: Interrupted transitions stay smooth', () => {
  // **Validates: Requirements 1.5, 1.7, 1.9, 3.4**
  it('interleaved frames and target changes keep every channel continuous, bounded and deterministic', () => {
    fc.assert(
      fc.property(
        timeTarget,
        fc.constantFrom(...WEATHER_PRESETS),
        unit,
        fc.constantFrom(...AUTO_MODES),
        hoursVal,
        fc.array(opArb, { minLength: 1, maxLength: 300 }),
        (hours, weather, wind, auto, clock, ops) => {
          const m0 = createEnvironmentModel({ hours, weather, wind }, auto, clock);
          const a = runOps(m0, ops, true);
          const b = runOps(m0, ops, false);
          expect(b).toEqual(a);
        },
      ),
      { numRuns: RUNS },
    );
  });

  // **Validates: Requirements 1.9, 16.1**
  it('the in-place frame step equals the pure step for any interleaved sequence', () => {
    fc.assert(
      fc.property(
        timeTarget,
        fc.constantFrom(...WEATHER_PRESETS),
        unit,
        fc.constantFrom(...AUTO_MODES),
        hoursVal,
        fc.array(opArb, { minLength: 1, maxLength: 300 }),
        (hours, weather, wind, auto, clock, ops) => {
          const m0 = createEnvironmentModel({ hours, weather, wind }, auto, clock);
          const pure = runOps(m0, ops, false);
          // Same ops as the controller runs them: setters build fresh models that share `state`
          // with the preallocated one, and frames write back into it.
          const work = createMutableModel(m0);
          let m: EnvironmentModel = work;
          ops.forEach((op, i) => {
            if (op.k === 'frame') m = advanceEnvironmentInto(m, op.dt, op.clock, work);
            else if (op.k === 'hours') m = setTargets(m, { hours: op.v });
            else if (op.k === 'weather') m = setTargets(m, { weather: op.v });
            else if (op.k === 'wind') m = setTargets(m, { wind: op.v });
            else m = setAuto(m, op.v, op.clock);
            const p = pure[i];
            expect(m.state).toEqual(p?.state);
            expect(m.targets).toEqual(p?.targets);
            expect([m.auto, m.cycleAnchorHours, m.cycleElapsedS]).toEqual([p?.auto, p?.cycleAnchorHours, p?.cycleElapsedS]);
          });
        },
      ),
      { numRuns: RUNS },
    );
  });
});

// ---------------------------------------------------------------------------
// Property 12
// ---------------------------------------------------------------------------

function expectValidQuery(q: EnvironmentQuery): void {
  expect(Number.isFinite(q.targets.hours)).toBe(true);
  expect(q.targets.hours).toBeGreaterThanOrEqual(0);
  expect(q.targets.hours).toBeLessThan(24);
  expect(isWeatherPreset(q.targets.weather)).toBe(true);
  expect(q.targets.wind).toBeGreaterThanOrEqual(0);
  expect(q.targets.wind).toBeLessThanOrEqual(1);
  expect(isAutoMode(q.auto)).toBe(true);
}

/** A query key value: valid, invalid, or absent (null). Valid values carry their expected parse. */
type KeyVal<T> = { raw: string; parsed: T } | { raw: string; parsed: undefined } | null;

const timeKey: fc.Arbitrary<KeyVal<number>> = fc.oneof(
  fc.constantFrom(...TIME_PRESETS).map((p) => ({ raw: p, parsed: TIME_PRESET_HOURS[p] })),
  fc.integer({ min: 0, max: 239_999 }).map((k) => {
    const raw = (k / 10_000).toFixed(4);
    return { raw, parsed: Number(raw) };
  }),
  fc.constantFrom('24', '-1', '1e1', 'abc', '', '12.34567', '100', 'NaN', ' 3').map((raw) => ({ raw, parsed: undefined })),
  fc.constant(null),
);
const weatherKey: fc.Arbitrary<KeyVal<WeatherPreset>> = fc.oneof(
  fc.constantFrom(...WEATHER_PRESETS).map((w) => ({ raw: w, parsed: w })),
  fc.constantFrom('snow', 'Clear', '', 'rain ').map((raw) => ({ raw, parsed: undefined })),
  fc.constant(null),
);
const windKey: fc.Arbitrary<KeyVal<number>> = fc.oneof(
  fc.integer({ min: 0, max: 10_000 }).map((k) => {
    const raw = (k / 10_000).toFixed(4);
    return { raw, parsed: Number(raw) };
  }),
  fc.constantFrom('1.5', '-0.1', '2', '.5', 'x', '', '0.12345').map((raw) => ({ raw, parsed: undefined })),
  fc.constant(null),
);
const autoKey: fc.Arbitrary<KeyVal<AutoMode>> = fc.oneof(
  fc.constantFrom(...AUTO_MODES).map((a) => ({ raw: a, parsed: a })),
  fc.constantFrom('on', 'clock', '').map((raw) => ({ raw, parsed: undefined })),
  fc.constant(null),
);
const moodKey: fc.Arbitrary<KeyVal<Mood>> = fc.oneof(
  fc.constantFrom(...MOOD_NAMES).map((m) => ({ raw: m, parsed: m })),
  fc.constantFrom('happy', 'Golden-Calm', '').map((raw) => ({ raw, parsed: undefined })),
  fc.constant(null),
);

describe('Feature: 06-environment-time-weather-wind, Property 12: Presets, moods and query parsing are total', () => {
  // **Validates: Requirements 2.6, 15.2, 15.3, 15.4, 15.5**
  it('any string parses to a valid query', () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.string(),
          fc.string({ unit: 'binary' }),
          fc.array(fc.tuple(fc.constantFrom('time', 'weather', 'wind', 'auto', 'mood', 'x'), fc.string()), { maxLength: 6 })
            .map((kv) => '?' + kv.map(([k, v]) => `${k}=${v}`).join('&')),
        ),
        (s) => expectValidQuery(parseEnvironmentQuery(s)),
      ),
      { numRuns: RUNS },
    );
  });

  it('each key is validated alone: valid keys apply (mood first), invalid or absent keys keep the default', () => {
    fc.assert(
      fc.property(moodKey, timeKey, weatherKey, windKey, autoKey, fc.boolean(), (mood, time, weather, wind, auto, lead) => {
        const parts: string[] = [];
        const add = (k: string, v: KeyVal<unknown>): void => {
          if (v) parts.push(`${k}=${encodeURIComponent(v.raw)}`);
        };
        add('time', time);
        add('weather', weather);
        add('mood', mood); // order in the string must not matter: mood is applied first
        add('wind', wind);
        add('auto', auto);
        const q = parseEnvironmentQuery((lead ? '?' : '') + parts.join('&'));
        expectValidQuery(q);

        const base: EnvironmentQuery =
          mood?.parsed !== undefined && mood !== null
            ? moodTargets(mood.parsed, DEFAULT_TARGETS.hours)
            : { targets: DEFAULT_TARGETS, auto: 'off' };
        const expHours = time?.parsed ?? base.targets.hours;
        const expWeather = weather?.parsed ?? base.targets.weather;
        const expWind = wind?.parsed ?? base.targets.wind;
        const expAuto = auto?.parsed ?? base.auto;
        expect(q.targets.hours).toBe(expHours);
        expect(q.targets.weather).toBe(expWeather);
        expect(q.targets.wind).toBe(expWind);
        expect(q.auto).toBe(expAuto);
      }),
      { numRuns: RUNS },
    );
  });

  it('canonical queries round-trip through formatEnvironmentQuery within 4-decimal precision', () => {
    const canonHours = fc.oneof(
      fc.constantFrom(...TIME_PRESETS).map((p) => TIME_PRESET_HOURS[p]),
      fc.integer({ min: 0, max: 239_999 }).map((k) => k / 10_000),
    );
    const canon: fc.Arbitrary<EnvironmentQuery> = fc.record({
      targets: fc.record({
        hours: canonHours,
        weather: fc.constantFrom(...WEATHER_PRESETS),
        wind: fc.integer({ min: 0, max: 10_000 }).map((k) => k / 10_000),
      }),
      auto: fc.constantFrom(...AUTO_MODES),
    });
    fc.assert(
      fc.property(canon, (q) => {
        const r = parseEnvironmentQuery('?' + formatEnvironmentQuery(q));
        expect(Math.abs(r.targets.hours - q.targets.hours)).toBeLessThanOrEqual(5e-5);
        expect(Math.abs(r.targets.wind - q.targets.wind)).toBeLessThanOrEqual(5e-5);
        expect(r.targets.weather).toBe(q.targets.weather);
        expect(r.auto).toBe(q.auto);
        // Idempotent on the canonical form.
        expect(parseEnvironmentQuery('?' + formatEnvironmentQuery(r))).toEqual(r);
      }),
      { numRuns: RUNS },
    );
  });

  it('the is* guards accept exactly their listed literals', () => {
    const literal = fc.constantFrom<unknown>(...TIME_PRESETS, ...WEATHER_PRESETS, ...AUTO_MODES, ...MOOD_NAMES);
    fc.assert(
      fc.property(fc.oneof(literal, fc.anything(), fc.string()), (v) => {
        expect(isTimePreset(v)).toBe((TIME_PRESETS as unknown[]).includes(v));
        expect(isWeatherPreset(v)).toBe((WEATHER_PRESETS as unknown[]).includes(v));
        expect(isAutoMode(v)).toBe((AUTO_MODES as unknown[]).includes(v));
        expect(isMood(v)).toBe((MOOD_NAMES as unknown[]).includes(v));
      }),
      { numRuns: RUNS },
    );
  });
});

// ---------------------------------------------------------------------------
// Property 13
// ---------------------------------------------------------------------------

const MS_PER_HOUR = 3_600_000;

describe('Feature: 06-environment-time-weather-wind, Property 13: Automatic modes are continuous, monotone and wrap without jumps', () => {
  // **Validates: Requirements 3.2, 3.3, 3.6**
  it('the real-clock arc equals the elapsed wall time, across the 24 h wrap', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 4_102_444_800_000 }), // 1970 .. 2100
        fc.double({ min: 0, max: 12 * MS_PER_HOUR, maxExcluded: true, noNaN: true }),
        fc.integer({ min: -840, max: 840 }),
        (t1, dms, tz) => {
          const t2 = t1 + dms;
          const h1 = localClockHours(t1, tz);
          const h2 = localClockHours(t2, tz);
          expect(h1).toBeGreaterThanOrEqual(0);
          expect(h1).toBeLessThan(24);
          // Compared on the circle: near a 12 h elapsed time the (-12, 12] arc may round across its own seam.
          expect(Math.abs(hoursArc(h1 + (t2 - t1) / MS_PER_HOUR, h2))).toBeLessThanOrEqual(1e-9);
        },
      ),
      { numRuns: RUNS },
    );
  });

  it('the day-cycle target arc equals 24 h times elapsed / 1440 s', () => {
    fc.assert(
      fc.property(
        hoursVal,
        fc.double({ min: 0, max: 1e5, noNaN: true }),
        fc.double({ min: 0, max: DAY_CYCLE_S / 2, maxExcluded: true, noNaN: true }),
        (anchor, e1, de) => {
          const m = setAuto(createEnvironmentModel({ hours: anchor }), 'day-cycle', 0);
          const e2 = e1 + de;
          const a = autoTargetHours({ ...m, cycleElapsedS: e1 }, 0);
          const b = autoTargetHours({ ...m, cycleElapsedS: e2 }, 0);
          expect(a).not.toBeNull();
          expect(b).not.toBeNull();
          expect(Math.abs(hoursArc((a as number) + (24 * (e2 - e1)) / DAY_CYCLE_S, b as number))).toBeLessThanOrEqual(1e-9);
        },
      ),
      { numRuns: RUNS },
    );
  });

  it('once caught up, the hours channel never moves backward in either auto mode', () => {
    fc.assert(
      fc.property(hoursVal, fc.constantFrom<AutoMode>('real-clock', 'day-cycle'), dtPattern, (start, mode, pattern) => {
        let clock = start;
        let m =
          mode === 'real-clock'
            ? createEnvironmentModel({ hours: start }, 'real-clock', clock)
            : setAuto(createEnvironmentModel({ hours: start }), 'day-cycle', 0);
        for (let i = 0; i < 2_000; i++) {
          const dt = cyc(pattern, i);
          clock = (clock + dt / 3600) % 24;
          const prev = m.state.hours.value;
          m = advanceEnvironment(m, dt, clock);
          expect(hoursArc(prev, m.state.hours.value)).toBeGreaterThanOrEqual(-1e-12);
        }
      }),
      { numRuns: RUNS },
    );
  });
});

// ---------------------------------------------------------------------------
// Property 14
// ---------------------------------------------------------------------------

const inBand = (h: number, from: number, to: number): boolean => (from < to ? h >= from && h < to : h >= from || h < to);

describe('Feature: 06-environment-time-weather-wind, Property 14: Time bands and bird activity are total and consistent', () => {
  // **Validates: Requirements 2.1, 11.1**
  it('every finite hours value lies in exactly one band, and bird activity follows the band', () => {
    fc.assert(
      fc.property(fc.oneof(anyHours, hoursVal, fc.constantFrom(0, 5, 7.5, 11, 15, 18, 20, 24, -24)), (h) => {
        const w = ((h % 24) + 24) % 24;
        const band = timeBandOf(h);
        const matches = TIME_BANDS.filter((b) => inBand(w, b.from, b.to));
        expect(matches).toHaveLength(1);
        expect(matches[0]?.band).toBe(band);
        const expected = band === 'dawn' ? 'dawn' : band === 'dusk' ? 'dusk' : band === 'night' ? 'night' : 'day';
        expect(birdActivityOf(h)).toBe(expected);
      }),
      { numRuns: RUNS },
    );
  });

  it('each time preset falls in the band of the same name and the default hours give day', () => {
    for (const p of TIME_PRESETS) expect(timeBandOf(TIME_PRESET_HOURS[p])).toBe(p);
    expect(birdActivityOf(H_GOLDEN)).toBe('day');
    expect(birdActivityOf(DEFAULT_TARGETS.hours)).toBe('day');
  });
});
