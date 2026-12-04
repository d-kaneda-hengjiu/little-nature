/**
 * HUD math (spec 07): visibility timer state, key mapping, quality cycle, slider and readout maps,
 * mood and preset display, audio unlock and hint rules, and the URL merge.
 * Pure and deterministic: no `three` or DOM imports. Every state function returns a frozen object
 * and never mutates its inputs.
 */
import {
  DEFAULT_TARGETS,
  MOODS,
  TIME_PRESET_HOURS,
  formatEnvironmentQuery,
  wrapHours,
  type AutoMode,
  type EnvironmentQuery,
  type EnvironmentTargets,
  type Mood,
  type TimePreset,
} from './environment';
import type { SoundscapeStatus } from './audioMath';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Structurally equal to the scene `QualityMode` (not imported, because the scene types import `three`). */
export type HudQualityMode = 'auto' | 'high' | 'low';

/** Idle_Timeout: ms without Reveal_Activity before the HUD hides. */
export const HUD_IDLE_MS = 4000;
/** Boot_Reveal: ms the HUD stays shown after creation. */
export const HUD_BOOT_MS = 6000;
/** Summed button-less pointer movement (CSS px) that counts as one Reveal_Activity. */
export const REVEAL_MOVE_PX = 8;
/** Hint_Delay: ms the Hint_Rule must hold continuously before the Audio_Hint shows. */
export const HINT_DELAY_MS = 1200;
/** Debounce of the URL_Sync after the last environment event. */
export const URL_SYNC_DELAY_MS = 1000;
/** Period of the time readout refresh while an auto mode drives the hours. */
export const AUTO_READOUT_MS = 1000;
/** Time_Slider positions per day (15 min steps). */
export const TIME_SLIDER_STEPS = 96;
/** Maximum value of the wind and level sliders. */
export const LEVEL_SLIDER_MAX = 100;

export const QUALITY_CYCLE: readonly HudQualityMode[] = Object.freeze(['auto', 'high', 'low'] as const);
export const ENV_KEYS: readonly string[] = Object.freeze(['time', 'weather', 'wind', 'auto', 'mood']);
export const MOVEMENT_KEYS: ReadonlySet<string> = new Set([
  'KeyW',
  'KeyA',
  'KeyS',
  'KeyD',
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
]);
export const MODIFIER_KEYS: ReadonlySet<string> = new Set([
  'ShiftLeft',
  'ShiftRight',
  'ControlLeft',
  'ControlRight',
  'AltLeft',
  'AltRight',
  'MetaLeft',
  'MetaRight',
]);

const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);

// ---------------------------------------------------------------------------
// Visibility (Requirement 2)
// ---------------------------------------------------------------------------

export interface Visibility {
  readonly shownUntil: number;
  readonly hold: boolean;
  readonly moveSum: number;
}

const vis = (shownUntil: number, hold: boolean, moveSum: number): Visibility =>
  Object.freeze({ shownUntil, hold, moveSum });

/** Shown until `t0 + HUD_BOOT_MS`. A non-finite `t0` counts as 0, so `shownUntil` stays finite. */
export function createVisibility(t0: number): Visibility {
  const t = Number.isFinite(t0) ? t0 : 0;
  return vis(t + HUD_BOOT_MS, false, 0);
}

/** A Reveal_Activity at `t`: never shortens a pending deadline, resets the move sum. */
export function reveal(v: Visibility, t: number): Visibility {
  if (!Number.isFinite(t)) return v;
  return vis(Math.max(v.shownUntil, t + HUD_IDLE_MS), v.hold, 0);
}

/** Button-less pointer movement of `distPx`; a non-finite or negative distance counts as 0. */
export function pointerMove(v: Visibility, t: number, distPx: number): Visibility {
  if (!Number.isFinite(t)) return v;
  const d = Number.isFinite(distPx) && distPx > 0 ? distPx : 0;
  const s = v.moveSum + d;
  if (s >= REVEAL_MOVE_PX) return reveal(v, t);
  return vis(v.shownUntil, v.hold, s);
}

/** Starts or releases a Hold; a release restarts the idle period at `t`. */
export function setHold(v: Visibility, t: number, hold: boolean): Visibility {
  if (!Number.isFinite(t)) return v;
  if (hold) return vis(v.shownUntil, true, v.moveSum);
  return vis(Math.max(v.shownUntil, t + HUD_IDLE_MS), false, v.moveSum);
}

export function isShown(v: Visibility, t: number): boolean {
  return v.hold || t < v.shownUntil;
}

/** Time at which the HUD hides, or `null` while a Hold is active. */
export function nextHideAt(v: Visibility): number | null {
  return v.hold ? null : v.shownUntil;
}

/** Whether a `keydown` with this code is a Reveal_Activity (not a Movement_Key or bare modifier). */
export function revealsOnKey(code: string): boolean {
  return !MOVEMENT_KEYS.has(code) && !MODIFIER_KEYS.has(code);
}

// ---------------------------------------------------------------------------
// Keys (Requirement 5)
// ---------------------------------------------------------------------------

export type KeyTarget = 'form' | 'button' | 'other';
export interface KeyInput {
  readonly code: string;
  readonly ctrl: boolean;
  readonly meta: boolean;
  readonly alt: boolean;
  readonly repeat: boolean;
  readonly target: KeyTarget;
}
export type KeyAction =
  | { readonly type: 'toggle-glide' | 'toggle-mute' | 'cycle-quality' | 'toggle-micro-break' | 'collapse' }
  | { readonly type: 'set-quality'; readonly mode: HudQualityMode };

const KEY_ACTIONS: Readonly<Record<string, KeyAction>> = Object.freeze({
  Space: Object.freeze({ type: 'toggle-glide' as const }),
  KeyM: Object.freeze({ type: 'toggle-mute' as const }),
  KeyQ: Object.freeze({ type: 'cycle-quality' as const }),
  Digit1: Object.freeze({ type: 'set-quality' as const, mode: 'auto' as const }),
  Digit2: Object.freeze({ type: 'set-quality' as const, mode: 'high' as const }),
  Digit3: Object.freeze({ type: 'set-quality' as const, mode: 'low' as const }),
  KeyB: Object.freeze({ type: 'toggle-micro-break' as const }),
  Escape: Object.freeze({ type: 'collapse' as const }),
});

const BUTTON_NATIVE_KEYS: ReadonlySet<string> = new Set(['Space', 'Enter', 'NumpadEnter']);

export function keyAction(k: KeyInput): KeyAction | null {
  if (k.ctrl || k.meta || k.alt || k.repeat) return null;
  if (k.target === 'form' && k.code !== 'Escape') return null;
  if (k.target === 'button' && BUTTON_NATIVE_KEYS.has(k.code)) return null;
  return Object.prototype.hasOwnProperty.call(KEY_ACTIONS, k.code) ? KEY_ACTIONS[k.code]! : null;
}

/** Next mode of the Quality_Cycle; an unknown value returns `'auto'`. */
export function nextQuality(m: HudQualityMode): HudQualityMode {
  const i = QUALITY_CYCLE.indexOf(m);
  if (i < 0) return 'auto';
  return QUALITY_CYCLE[(i + 1) % QUALITY_CYCLE.length]!;
}

// ---------------------------------------------------------------------------
// Sliders and readouts (Requirement 4)
// ---------------------------------------------------------------------------

const TIME_SLIDER_MAX = TIME_SLIDER_STEPS - 1;
const STEPS_PER_HOUR = TIME_SLIDER_STEPS / 24;

const hoursOrDefault = (h: number): number => {
  const w = wrapHours(h);
  return Number.isFinite(w) ? w : DEFAULT_TARGETS.hours;
};

/** Hours to the Time_Slider value round(4 · wrapHours(h)) mod 96; non-finite → 68. */
export function hoursToSlider(h: number): number {
  return Math.round(STEPS_PER_HOUR * hoursOrDefault(h)) % TIME_SLIDER_STEPS;
}

/** Time_Slider value (clamped to an integer in [0, 95]; non-finite → 68) to hours. */
export function sliderToHours(v: number): number {
  const i = Number.isFinite(v) ? clamp(Math.round(v), 0, TIME_SLIDER_MAX) : hoursToSlider(DEFAULT_TARGETS.hours);
  return i / STEPS_PER_HOUR;
}

const pad2 = (n: number): string => (n < 10 ? `0${n}` : `${n}`);

/** "HH:MM" of the hours, to the nearest minute; 24:00 wraps to 00:00. Non-finite → default hours. */
export function clockText(h: number): string {
  const m = Math.round(hoursOrDefault(h) * 60) % 1440;
  return `${pad2(Math.floor(m / 60))}:${pad2(m % 60)}`;
}

const unitToSlider = (x: number, fallback: number): number =>
  Number.isFinite(x) ? Math.round(LEVEL_SLIDER_MAX * clamp(x, 0, 1)) : fallback;

/** Level in [0, 1] to a slider value in [0, 100]; non-finite → 0. */
export function levelToSlider(x: number): number {
  return unitToSlider(x, 0);
}

/** Wind strength in [0, 1] to a slider value in [0, 100]; non-finite → 50. */
export function windToSlider(s: number): number {
  return unitToSlider(s, unitToSlider(DEFAULT_TARGETS.wind, 0));
}

const sliderInt = (v: number): number => (Number.isFinite(v) ? clamp(Math.round(v), 0, LEVEL_SLIDER_MAX) : 0);

/** Slider value (clamped to an integer in [0, 100]; non-finite → 0) to a level in [0, 1]. */
export function sliderToLevel(v: number): number {
  return sliderInt(v) / LEVEL_SLIDER_MAX;
}

/** Readout of a 0–100 slider value, e.g. "35 %". */
export function percentText(v: number): string {
  return `${sliderInt(v)} %`;
}

// ---------------------------------------------------------------------------
// Environment display (Requirement 3)
// ---------------------------------------------------------------------------

const MOOD_ORDER = Object.freeze(Object.keys(MOODS) as Mood[]);
const PRESET_ORDER = Object.freeze(Object.keys(TIME_PRESET_HOURS) as TimePreset[]);

/** The mood whose bundle equals the targets and auto mode exactly, or `null`. */
export function matchMood(t: EnvironmentTargets, auto: AutoMode): Mood | null {
  for (const mood of MOOD_ORDER) {
    const b = MOODS[mood];
    if (b.auto !== auto || b.weather !== t.weather || b.wind !== t.wind) continue;
    if (b.time === null || TIME_PRESET_HOURS[b.time] === t.hours) return mood;
  }
  return null;
}

/** The Time_Preset whose hours equal `hours` exactly, or `null`. */
export function pressedTimePreset(hours: number): TimePreset | null {
  for (const p of PRESET_ORDER) if (TIME_PRESET_HOURS[p] === hours) return p;
  return null;
}

// ---------------------------------------------------------------------------
// Audio unlock and hint (Requirement 8)
// ---------------------------------------------------------------------------

export interface HintInput {
  readonly status: SoundscapeStatus;
  readonly muted: boolean;
  readonly pageHidden: boolean;
  readonly attempted: boolean;
  readonly dismissed: boolean;
}

/** Unlock_Needed: visible page and either `locked` with no attempt yet or `suspended`. */
export function unlockNeeded(i: HintInput): boolean {
  return !i.pageHidden && ((i.status === 'locked' && !i.attempted) || i.status === 'suspended');
}

/** Hint_Rule: Unlock_Needed, not muted and not dismissed. */
export function hintRule(i: HintInput): boolean {
  return unlockNeeded(i) && !i.muted && !i.dismissed;
}

export interface HintTimer {
  readonly since: number | null;
}

const NO_HINT: HintTimer = Object.freeze({ since: null });

/** Records when the Hint_Rule became true; resets at once when it is false. Non-finite `t` keeps the state. */
export function stepHint(h: HintTimer, rule: boolean, t: number): HintTimer {
  if (!rule) return NO_HINT;
  if (h.since !== null) return h;
  if (!Number.isFinite(t)) return h;
  return Object.freeze({ since: t });
}

/** Whether the Audio_Hint shows: HUD shown and the rule held for at least HINT_DELAY_MS. */
export function hintShown(h: HintTimer, hudShown: boolean, t: number): boolean {
  return hudShown && h.since !== null && t - h.since >= HINT_DELAY_MS;
}

/** Time at which the Audio_Hint may show, or `null` while the rule is false. */
export function nextHintAt(h: HintTimer): number | null {
  return h.since === null ? null : h.since + HINT_DELAY_MS;
}

// ---------------------------------------------------------------------------
// URL (Requirement 12)
// ---------------------------------------------------------------------------

/**
 * The search string with every Env_Key removed and the canonical environment query appended.
 * Other parameters keep their order. Returns a string starting with `?`.
 */
export function mergeEnvironmentSearch(search: string, q: EnvironmentQuery): string {
  let p: URLSearchParams;
  try {
    p = new URLSearchParams(typeof search === 'string' ? search : '');
  } catch {
    p = new URLSearchParams('');
  }
  for (const k of ENV_KEYS) p.delete(k);
  const rest = p.toString();
  const env = formatEnvironmentQuery(q);
  return `?${rest ? `${rest}&` : ''}${env}`;
}
