// @vitest-environment jsdom
/**
 * Spec 07 HUD binding (`src/ui/hud.ts`) in jsdom with fake timers, an injected `now` that follows the
 * fake clock, an injected `isTrusted`, and fake Environment, Experience and Soundscape APIs.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SoundscapeApi, SoundscapeState } from '../../src/audio/soundscape';
import { DEFAULT_ENV_AUDIO, DEFAULT_LEVELS, type SoundscapeStatus } from '../../src/math/audioMath';
import { DEFAULT_TARGETS, type AutoMode, type WeatherPreset } from '../../src/math/environment';
import type {
  CameraMode,
  EnvironmentApi,
  EnvironmentEvent,
  EnvironmentEventType,
  EnvironmentSnapshot,
  ExperienceApi,
  ExperienceEvent,
  ExperienceEventType,
  ExperienceState,
  QualityMode,
} from '../../src/scene/types';
import { createHud, FALLBACK_TEXT, showWebGLFallback, type HudHandle } from '../../src/ui/hud';

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------

const trustedEvents = new WeakSet<Event>();
/** Marks an event as a trusted user gesture for the injected `isTrusted`. */
const trusted = <E extends Event>(e: E): E => {
  trustedEvents.add(e);
  return e;
};

/** Emitter with a spied unsubscribe, so tests can count live subscriptions and unsubscribe calls. */
function emitter<T>() {
  const listeners = new Set<(v: T) => void>();
  const unsubscribed = vi.fn();
  const subscribe = vi.fn((l: (v: T) => void) => {
    listeners.add(l);
    return () => {
      unsubscribed();
      listeners.delete(l);
    };
  });
  const emit = (v: T): void => {
    for (const l of [...listeners]) l(v);
  };
  return { listeners, subscribe, unsubscribed, emit };
}

function makeEnv() {
  const s = {
    targets: { hours: DEFAULT_TARGETS.hours, weather: DEFAULT_TARGETS.weather as WeatherPreset, wind: DEFAULT_TARGETS.wind },
    auto: 'off' as AutoMode,
    hours: DEFAULT_TARGETS.hours,
  };
  const em = emitter<EnvironmentEvent>();
  const api = {
    getState: vi.fn(
      (): EnvironmentSnapshot => ({
        hours: s.hours,
        band: 'golden-hour',
        sunElevationDeg: 10,
        weather: { overcast: 0, mist: 0, rain: 0, clear: 1 },
        wind: s.targets.wind,
        wetness: 0,
        targets: { ...s.targets },
        auto: s.auto,
        transitioning: false,
        birdActivity: 'day',
      }),
    ),
    subscribe: em.subscribe,
    setTimeOfDay: vi.fn(),
    setWeather: vi.fn(),
    setWind: vi.fn(),
    setAutoMode: vi.fn(),
    applyMood: vi.fn(),
  } satisfies EnvironmentApi;
  return { s, api, em, emit: (type: EnvironmentEventType) => em.emit({ type }) };
}

function makeExp() {
  const s = { paused: false, mode: 'auto' as CameraMode, mbActive: false };
  const em = emitter<ExperienceEvent>();
  const api = {
    setGlidePaused: vi.fn((p: boolean) => {
      s.paused = p;
    }),
    isGlidePaused: vi.fn(() => s.paused),
    startMicroBreak: vi.fn(() => {
      s.mbActive = true;
    }),
    cancelMicroBreak: vi.fn(() => {
      s.mbActive = false;
    }),
    getState: vi.fn(
      (): ExperienceState => ({
        paused: s.paused,
        reduced: false,
        mode: s.mode,
        speed: 0.5,
        arcFraction: 0,
        exposure: 0.72,
        microBreak: { active: s.mbActive, phase: s.mbActive ? 'still' : 'idle', elapsed: 0, remaining: 0 },
      }),
    ),
    subscribe: em.subscribe,
  } satisfies ExperienceApi;
  return { s, api, em, emit: (type: ExperienceEventType) => em.emit({ type }) };
}

function makeSnd(status: SoundscapeStatus) {
  const s = {
    status,
    muted: false,
    levels: { ...DEFAULT_LEVELS },
    master: 1,
    /** Status that `unlock()` leaves behind. */
    unlockResult: 'running' as SoundscapeStatus,
  };
  const em = emitter<SoundscapeState>();
  const state = (): SoundscapeState => ({
    status: s.status,
    muted: s.muted,
    levels: { ...s.levels },
    master: s.master,
    sampleRate: s.status === 'locked' ? 0 : 48000,
  });
  const api = {
    getState: vi.fn(state),
    subscribe: em.subscribe,
    unlock: vi.fn(() => {
      s.status = s.unlockResult;
      em.emit(state());
    }),
    setMuted: vi.fn(),
    setLayerLevel: vi.fn(),
    getLayerLevels: vi.fn(() => ({ ...s.levels })),
    setMasterLevel: vi.fn(),
    getMasterLevel: vi.fn(() => s.master),
    setBirdActivity: vi.fn(),
    getBirdActivity: vi.fn(() => 'day' as const),
    setEnvironmentAudio: vi.fn(),
    getEnvironmentAudio: vi.fn(() => DEFAULT_ENV_AUDIO),
  } satisfies SoundscapeApi;
  return { s, api, em, emit: () => em.emit(state()) };
}

function makeFakes(status: SoundscapeStatus = 'running') {
  const quality = { mode: 'auto' as QualityMode };
  return {
    env: makeEnv(),
    exp: makeExp(),
    snd: makeSnd(status),
    quality,
    setQualityMode: vi.fn((m: QualityMode) => {
      quality.mode = m;
    }),
  };
}
type Fakes = ReturnType<typeof makeFakes>;

let current: HudHandle | null = null;

function setup(opts: { status?: SoundscapeStatus; prep?: (f: Fakes) => void } = {}) {
  const f = makeFakes(opts.status);
  opts.prep?.(f);
  const hud = createHud({
    environment: f.env.api,
    experience: f.exp.api,
    soundscape: f.snd.api,
    getQualityMode: () => f.quality.mode,
    setQualityMode: f.setQualityMode,
    now: () => Date.now(),
    isTrusted: (e) => trustedEvents.has(e),
  });
  current = hud;
  return { ...f, hud, root: hud.root };
}

// ---------------------------------------------------------------------------
// DOM helpers
// ---------------------------------------------------------------------------

const $ = <T extends HTMLElement = HTMLElement>(sel: string): T => {
  const e = document.querySelector<T>(sel);
  if (!e) throw new Error(`missing ${sel}`);
  return e;
};
const input = (sel: string): HTMLInputElement => $<HTMLInputElement>(sel);
const advance = (ms: number): void => {
  vi.advanceTimersByTime(ms);
};
const shown = (): boolean => $('#hud').dataset.state === 'shown';
const expanded = (): boolean => !$('#hud-panel').hidden;
const hintVisible = (): boolean => !$('#hud-audio').hidden;

function key(code: string, target: EventTarget = document.body, init: KeyboardEventInit = {}): KeyboardEvent {
  const e = new KeyboardEvent('keydown', { code, bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(e);
  return e;
}
function pointerDown(isTrusted = false): void {
  const e = new PointerEvent('pointerdown', { bubbles: true });
  window.dispatchEvent(isTrusted ? trusted(e) : e);
}
function move(x: number, y = 0, buttons = 0): void {
  document.dispatchEvent(new PointerEvent('pointermove', { clientX: x, clientY: y, buttons, bubbles: true }));
}
function setRangeValue(sel: string, v: number): void {
  const i = input(sel);
  i.value = String(v);
  i.dispatchEvent(new Event('input', { bubbles: true }));
}
const openPanel = (): void => {
  if (!expanded()) $('#hud-chip').click();
};
const blurActive = (): void => {
  const a = document.activeElement;
  if (a instanceof HTMLElement) a.blur();
};

beforeEach(() => {
  vi.useFakeTimers({ now: 0 });
  history.replaceState(null, '', '/');
});

afterEach(() => {
  blurActive();
  current?.dispose();
  current = null;
  vi.useRealTimers();
  vi.restoreAllMocks();
  document.body.replaceChildren();
  history.replaceState(null, '', '/');
});

// ---------------------------------------------------------------------------
// Structure, chip and Escape
// ---------------------------------------------------------------------------

describe('DOM tree and accessible names (Req 1.1, 1.6, 10.1-10.4)', () => {
  it('appends one labelled root with the chip, the collapsed panel and the hidden hint', () => {
    const { root } = setup();
    expect(document.querySelectorAll('#hud')).toHaveLength(1);
    expect(root.parentElement).toBe(document.body);
    expect(root.tagName).toBe('SECTION');
    expect(root.getAttribute('aria-label')).toBe('Scene controls');
    expect(root.dataset.state).toBe('shown');

    const chip = $('#hud-chip');
    expect(chip.tagName).toBe('BUTTON');
    expect(chip.textContent).toBe('Settings');
    expect(chip.getAttribute('aria-expanded')).toBe('false');
    expect(chip.getAttribute('aria-controls')).toBe('hud-panel');

    const panel = $('#hud-panel');
    expect(panel.hidden).toBe(true);
    expect(root.contains(panel) && root.contains(chip)).toBe(true);

    const audio = $('#hud-audio');
    expect(audio.hidden).toBe(true);
    expect(audio.getAttribute('role')).toBe('status');
    expect(audio.getAttribute('aria-live')).toBe('polite');
    expect(audio.querySelectorAll('button')).toHaveLength(2);
    expect($('#hud-audio-play').textContent).toBe('Play sound');
    expect($('#hud-audio-dismiss').getAttribute('aria-label')).toBe('Dismiss');

    const legends = Array.from(root.querySelectorAll('fieldset > legend')).map((l) => l.textContent).sort();
    expect(legends).toEqual(['Camera', 'Mood', 'Quality', 'Sound', 'Time', 'Weather', 'Wind']);

    expect(Array.from(root.querySelectorAll('button[data-time]')).map((b) => b.textContent)).toEqual([
      'Dawn',
      'Morning',
      'Noon',
      'Golden hour',
      'Dusk',
      'Night',
    ]);
    const count = (name: string): number => root.querySelectorAll(`input[type=radio][name=hud-${name}]`).length;
    expect([count('mood'), count('weather'), count('auto'), count('quality')]).toEqual([6, 4, 3, 3]);
    const ranges = Array.from(root.querySelectorAll<HTMLInputElement>('input[type=range]')).map((r) => r.id);
    expect(ranges).toEqual(['hud-time', 'hud-wind', 'hud-vol-master', 'hud-vol-wind', 'hud-vol-creek', 'hud-vol-birds']);
    for (const id of ['hud-pause', 'hud-break', 'hud-mute']) expect($(`#${id}`).getAttribute('aria-pressed')).toBe('false');

    // Every control has an accessible name.
    for (const b of Array.from(root.querySelectorAll('button'))) {
      expect((b.getAttribute('aria-label') ?? b.textContent ?? '').trim()).not.toBe('');
    }
    for (const i of Array.from(root.querySelectorAll<HTMLInputElement>('input'))) {
      const label = i.type === 'range' ? root.querySelector(`label[for="${i.id}"]`) : i.closest('label');
      expect(label?.textContent?.trim() ?? '').not.toBe('');
    }

    // No modal, alert or dialog (Req 1.6).
    expect(root.querySelectorAll('dialog, [role=dialog], [role=alertdialog], [role=alert], [aria-modal]')).toHaveLength(0);
  });

  it('shows the boot state of every API in the controls', () => {
    setup();
    expect(input('#hud-mood-golden-calm').checked).toBe(true);
    expect(input('#hud-weather-clear').checked).toBe(true);
    expect(input('#hud-auto-off').checked).toBe(true);
    expect(input('#hud-quality-auto').checked).toBe(true);
    expect(input('#hud-time').value).toBe('68');
    expect(input('#hud-time').getAttribute('aria-valuetext')).toBe('17:00');
    expect(input('#hud-wind').value).toBe('50');
    expect(input('#hud-wind').getAttribute('aria-valuetext')).toBe('50 %');
    expect(input('#hud-vol-master').value).toBe('100');
    expect(input('#hud-vol-wind').value).toBe('35');
    expect($('button[data-time="golden-hour"]').getAttribute('aria-pressed')).toBe('true');
    expect($('button[data-time="noon"]').getAttribute('aria-pressed')).toBe('false');
  });
});

describe('chip and Escape (Req 1.3, 1.4)', () => {
  it('toggles the panel and aria-expanded', () => {
    setup();
    const chip = $('#hud-chip');
    chip.click();
    expect(expanded()).toBe(true);
    expect(chip.getAttribute('aria-expanded')).toBe('true');
    chip.click();
    expect(expanded()).toBe(false);
    expect(chip.getAttribute('aria-expanded')).toBe('false');
  });

  it('collapses on Escape, even from a focused range, and returns focus to the chip', () => {
    setup();
    openPanel();
    const wind = input('#hud-wind');
    wind.focus();
    expect(document.activeElement).toBe(wind);
    const e = key('Escape', wind);
    expect(expanded()).toBe(false);
    expect($('#hud-chip').getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe($('#hud-chip'));
    expect(e.defaultPrevented).toBe(true);
  });

  it('leaves Escape alone while the panel is collapsed', () => {
    setup();
    expect(key('Escape').defaultPrevented).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Visibility
// ---------------------------------------------------------------------------

describe('boot reveal, idle hide and holds (Req 2.1-2.8, 2.10, 10.6)', () => {
  it('is shown for the Boot_Reveal, then hides; a reveal lasts the Idle_Timeout', () => {
    const { root } = setup();
    advance(5999);
    expect(shown()).toBe(true);
    advance(1);
    expect(shown()).toBe(false);
    expect(root.dataset.state).toBe('hidden');
    pointerDown();
    expect(shown()).toBe(true);
    advance(3999);
    expect(shown()).toBe(true);
    advance(1);
    expect(shown()).toBe(false);
  });

  it('keeps at most one pending timer (the hide timer) and none once hidden', () => {
    setup();
    expect(vi.getTimerCount()).toBe(1);
    for (let i = 0; i < 5; i++) {
      pointerDown();
      advance(100);
      expect(vi.getTimerCount()).toBe(1);
    }
    advance(10000);
    expect(shown()).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('collapses the panel on hide unless a Hold is active', () => {
    const { root } = setup();
    openPanel();
    advance(6000);
    expect(shown()).toBe(false);
    expect(expanded()).toBe(false);
    expect($('#hud-chip').getAttribute('aria-expanded')).toBe('false');

    pointerDown();
    openPanel();
    root.dispatchEvent(new PointerEvent('pointerenter'));
    advance(20000);
    expect(shown()).toBe(true);
    expect(expanded()).toBe(true);
    root.dispatchEvent(new PointerEvent('pointerleave'));
    advance(3999);
    expect(expanded()).toBe(true);
    advance(1);
    expect(shown()).toBe(false);
    expect(expanded()).toBe(false);
  });

  it('keeps every control in the tab order and the accessibility tree while hidden', () => {
    const { root } = setup();
    advance(6000);
    expect(shown()).toBe(false);
    expect(root.hasAttribute('inert')).toBe(false);
    expect(root.hasAttribute('aria-hidden')).toBe(false);
    expect(root.querySelectorAll('[inert], [tabindex="-1"], [aria-hidden="true"] button, [disabled]')).toHaveLength(0);
  });

  it('counts button-less pointer movement from 8 px and ignores drags', () => {
    setup();
    advance(6000);
    move(0);
    move(4);
    move(7);
    expect(shown()).toBe(false);
    move(100, 0, 1); // drag: excluded
    move(300, 0, 1);
    expect(shown()).toBe(false);
    move(301); // sum since the last reveal: 7 + 1 = 8
    expect(shown()).toBe(true);
    advance(4000);
    expect(shown()).toBe(false);
    move(305); // the sum was reset at the reveal
    expect(shown()).toBe(false);
  });

  it('does not reveal or extend on Movement_Keys and bare modifiers; other keys reveal', () => {
    setup();
    advance(5000);
    for (const c of ['KeyW', 'ArrowUp', 'KeyD', 'ShiftLeft', 'MetaRight']) key(c);
    advance(1000);
    expect(shown()).toBe(false);
    for (const c of ['KeyA', 'ArrowLeft', 'ControlLeft', 'AltRight']) key(c);
    expect(shown()).toBe(false);
    key('KeyH');
    expect(shown()).toBe(true);
  });

  it('holds while the focus is inside the root', () => {
    setup();
    advance(6000);
    const chip = $('#hud-chip');
    chip.focus();
    expect(shown()).toBe(true);
    advance(30000);
    expect(shown()).toBe(true);
    chip.click();
    $('#hud-pause').focus(); // focus moves within the root
    advance(30000);
    expect(shown()).toBe(true);
    expect(expanded()).toBe(true);
    blurActive();
    advance(3999);
    expect(shown()).toBe(true);
    advance(1);
    expect(shown()).toBe(false);
    expect(expanded()).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Controls and sync
// ---------------------------------------------------------------------------

describe('controls call their setters (Req 3.2-3.7, 6.1, 6.2, 6.5, 7.2-7.4)', () => {
  it('environment controls', () => {
    const { env } = setup();
    openPanel();
    $('button[data-time="dusk"]').click();
    expect(env.api.setTimeOfDay).toHaveBeenLastCalledWith('dusk');
    setRangeValue('#hud-time', 30);
    expect(env.api.setTimeOfDay).toHaveBeenLastCalledWith(7.5);
    expect(input('#hud-time').getAttribute('aria-valuetext')).toBe('07:30');
    setRangeValue('#hud-wind', 30);
    expect(env.api.setWind).toHaveBeenCalledWith(0.3);
    expect(input('#hud-wind').getAttribute('aria-valuetext')).toBe('30 %');
    input('#hud-weather-rain').click();
    expect(env.api.setWeather).toHaveBeenCalledWith('rain');
    input('#hud-auto-day-cycle').click();
    expect(env.api.setAutoMode).toHaveBeenCalledWith('day-cycle');
    input('#hud-mood-soft-rain').click();
    expect(env.api.applyMood).toHaveBeenCalledWith('soft-rain');
  });

  it('camera, quality and sound controls', () => {
    const { exp, snd, setQualityMode } = setup();
    openPanel();
    $('#hud-pause').click();
    expect(exp.api.setGlidePaused).toHaveBeenLastCalledWith(true);
    expect($('#hud-pause').getAttribute('aria-pressed')).toBe('true');
    $('#hud-pause').click();
    expect(exp.api.setGlidePaused).toHaveBeenLastCalledWith(false);
    $('#hud-break').click();
    expect(exp.api.startMicroBreak).toHaveBeenCalledTimes(1);
    expect($('#hud-break').getAttribute('aria-pressed')).toBe('true');
    $('#hud-break').click();
    expect(exp.api.cancelMicroBreak).toHaveBeenCalledTimes(1);
    input('#hud-quality-low').click();
    expect(setQualityMode).toHaveBeenLastCalledWith('low');
    $('#hud-mute').click();
    expect(snd.api.setMuted).toHaveBeenLastCalledWith(true);
    setRangeValue('#hud-vol-master', 40);
    expect(snd.api.setMasterLevel).toHaveBeenLastCalledWith(0.4);
    expect(input('#hud-vol-master').getAttribute('aria-valuetext')).toBe('40 %');
    setRangeValue('#hud-vol-wind', 10);
    setRangeValue('#hud-vol-creek', 20);
    setRangeValue('#hud-vol-birds', 90);
    expect(snd.api.setLayerLevel.mock.calls).toEqual([
      ['wind', 0.1],
      ['creek', 0.2],
      ['birds', 0.9],
    ]);
  });
});

describe('sync on API events (Req 3.8-3.11, 6.3, 6.4, 6.6, 7.11)', () => {
  it('updates environment controls on targets-changed and auto-mode-changed', () => {
    const { env } = setup();
    env.s.targets = { hours: 23, weather: 'mist', wind: 0.2 };
    env.emit('targets-changed');
    expect($('button[data-time="night"]').getAttribute('aria-pressed')).toBe('true');
    expect($('button[data-time="golden-hour"]').getAttribute('aria-pressed')).toBe('false');
    expect(input('#hud-weather-mist').checked).toBe(true);
    expect(input('#hud-time').value).toBe('92');
    expect(input('#hud-time').getAttribute('aria-valuetext')).toBe('23:00');
    expect(input('#hud-wind').value).toBe('20');
    expect(input('#hud-wind').getAttribute('aria-valuetext')).toBe('20 %');
    expect(document.querySelectorAll('input[name=hud-mood]:checked')).toHaveLength(0);
    env.s.targets = { hours: 23, weather: 'clear', wind: 0.2 };
    env.emit('targets-changed');
    expect(input('#hud-mood-quiet-night').checked).toBe(true);

    env.s.auto = 'day-cycle';
    env.s.hours = 8;
    env.emit('auto-mode-changed');
    expect(input('#hud-auto-day-cycle').checked).toBe(true);
    expect(input('#hud-time').value).toBe('32'); // auto mode shows the current hours
    expect(document.querySelectorAll('input[name=hud-mood]:checked')).toHaveLength(0);

    env.s.targets = { hours: 1, weather: 'rain', wind: 1 };
    env.emit('band-changed'); // not a sync event
    expect(input('#hud-weather-mist').checked).toBe(false);
    expect(input('#hud-weather-rain').checked).toBe(false);
  });

  it('skips the focused slider and the slider under a pointer drag', () => {
    const { env } = setup();
    openPanel();
    const time = input('#hud-time');
    time.focus();
    time.value = '10';
    env.s.targets = { hours: 12, weather: 'clear', wind: 0.9 };
    env.emit('targets-changed');
    expect(time.value).toBe('10');
    expect(input('#hud-wind').value).toBe('90');
    blurActive();

    const wind = input('#hud-wind');
    wind.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
    wind.value = '5';
    env.s.targets = { hours: 12, weather: 'clear', wind: 0.7 };
    env.emit('targets-changed');
    expect(wind.value).toBe('5');
    expect(time.value).toBe('48');
    window.dispatchEvent(new PointerEvent('pointerup'));
    env.emit('targets-changed');
    expect(wind.value).toBe('70');
  });

  it('updates the sound controls on a Soundscape state, skipping a focused slider', () => {
    const { snd } = setup();
    openPanel();
    const birds = input('#hud-vol-birds');
    birds.focus();
    birds.value = '1';
    snd.s.muted = true;
    snd.s.master = 0.3;
    snd.s.levels = { wind: 0.35, creek: 0.5, birds: 0.9 };
    snd.emit();
    expect($('#hud-mute').getAttribute('aria-pressed')).toBe('true');
    expect(input('#hud-vol-master').value).toBe('30');
    expect(input('#hud-vol-creek').value).toBe('50');
    expect(input('#hud-vol-creek').getAttribute('aria-valuetext')).toBe('50 %');
    expect(birds.value).toBe('1');
  });

  it('updates the camera buttons on experience events', () => {
    const { exp } = setup();
    exp.s.paused = true;
    exp.emit('glide-paused');
    expect($('#hud-pause').getAttribute('aria-pressed')).toBe('true');
    exp.s.mbActive = true;
    exp.emit('microbreak-start');
    expect($('#hud-break').getAttribute('aria-pressed')).toBe('true');
    exp.s.mbActive = false;
    exp.emit('microbreak-complete');
    expect($('#hud-break').getAttribute('aria-pressed')).toBe('false');
  });

  it('refreshes the time readout at 1 Hz while expanded and shown in an auto mode', () => {
    const { env } = setup({
      prep: (f) => {
        f.env.s.auto = 'day-cycle';
        f.env.s.hours = 10;
      },
    });
    const time = input('#hud-time');
    expect(time.value).toBe('40');
    env.s.hours = 10.25;
    advance(2000);
    expect(time.value).toBe('40'); // collapsed: no readout
    openPanel(); // opening re-reads the state
    expect(time.value).toBe('41');
    expect(time.getAttribute('aria-valuetext')).toBe('10:15');
    env.s.hours = 10.5;
    advance(999);
    expect(time.value).toBe('41');
    advance(1);
    expect(time.value).toBe('42');
    expect(time.getAttribute('aria-valuetext')).toBe('10:30');
    env.s.hours = 10.75;
    advance(1000);
    expect(time.value).toBe('43');
    $('#hud-chip').click();
    env.s.hours = 11;
    advance(1000);
    expect(time.value).toBe('43');
  });

  it('re-reads every state when the HUD becomes shown', () => {
    const { env, exp, snd, quality } = setup();
    advance(6000);
    expect(shown()).toBe(false);
    quality.mode = 'high';
    exp.s.paused = true;
    snd.s.muted = true;
    snd.s.master = 0.25;
    env.s.targets = { ...env.s.targets, weather: 'rain' };
    expect(input('#hud-quality-high').checked).toBe(false);
    pointerDown();
    expect(input('#hud-quality-high').checked).toBe(true);
    expect($('#hud-pause').getAttribute('aria-pressed')).toBe('true');
    expect($('#hud-mute').getAttribute('aria-pressed')).toBe('true');
    expect(input('#hud-vol-master').value).toBe('25');
    expect(input('#hud-weather-rain').checked).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Keyboard
// ---------------------------------------------------------------------------

describe('keyboard shortcuts (Req 5.4, 5.5, 5.7, 6.3)', () => {
  it('performs actions with preventDefault and keeps propagation', () => {
    const { exp, snd, setQualityMode } = setup();
    const seen = vi.fn();
    window.addEventListener('keydown', seen);
    try {
      const space = key('Space');
      expect(exp.api.setGlidePaused).toHaveBeenLastCalledWith(true);
      expect(space.defaultPrevented).toBe(true);
      expect(space.cancelBubble).toBe(false);
      expect(seen).toHaveBeenCalledTimes(1);

      expect(key('KeyM').defaultPrevented).toBe(true);
      expect(snd.api.setMuted).toHaveBeenLastCalledWith(true);
      key('KeyQ');
      expect(setQualityMode).toHaveBeenLastCalledWith('high');
      expect(input('#hud-quality-high').checked).toBe(true);
      key('KeyQ');
      expect(setQualityMode).toHaveBeenLastCalledWith('low');
      key('Digit1');
      expect(setQualityMode).toHaveBeenLastCalledWith('auto');
      key('Digit2');
      expect(setQualityMode).toHaveBeenLastCalledWith('high');
      key('Digit3');
      expect(setQualityMode).toHaveBeenLastCalledWith('low');
      key('KeyB');
      expect(exp.api.startMicroBreak).toHaveBeenCalledTimes(1);
      key('KeyB');
      expect(exp.api.cancelMicroBreak).toHaveBeenCalledTimes(1);

      const calls = exp.api.setGlidePaused.mock.calls.length;
      expect(key('KeyH').defaultPrevented).toBe(false);
      expect(key('Space', document.body, { ctrlKey: true }).defaultPrevented).toBe(false);
      expect(key('Space', document.body, { repeat: true }).defaultPrevented).toBe(false);
      expect(exp.api.setGlidePaused.mock.calls.length).toBe(calls);
      expect(seen).toHaveBeenCalledTimes(12);
    } finally {
      window.removeEventListener('keydown', seen);
    }
  });

  it('ignores HUD keys while a range input has focus', () => {
    const { exp, setQualityMode } = setup();
    openPanel();
    const wind = input('#hud-wind');
    wind.focus();
    expect(key('Space', wind).defaultPrevented).toBe(false);
    expect(key('KeyQ', wind).defaultPrevented).toBe(false);
    expect(key('KeyM', document.body).defaultPrevented).toBe(false); // focused element still counts
    expect(exp.api.setGlidePaused).not.toHaveBeenCalled();
    expect(setQualityMode).not.toHaveBeenCalled();
  });

  it('lets Space on a focused button activate it once', () => {
    const { exp } = setup();
    openPanel();
    const pause = $('#hud-pause');
    pause.focus();
    const e = key('Space', pause);
    expect(e.defaultPrevented).toBe(false);
    expect(exp.api.setGlidePaused).not.toHaveBeenCalled();
    pause.click(); // the native activation that follows the key
    expect(exp.api.setGlidePaused).toHaveBeenCalledTimes(1);
    expect(exp.api.setGlidePaused).toHaveBeenCalledWith(true);
  });

  it('disables the micro-break outside auto mode unless one is active', () => {
    const { exp } = setup();
    const brk = $('#hud-break');
    expect(brk.getAttribute('aria-disabled')).toBe('false');
    exp.s.mode = 'manual';
    exp.emit('mode-changed');
    expect(brk.getAttribute('aria-disabled')).toBe('true');
    brk.click();
    expect(key('KeyB').defaultPrevented).toBe(false);
    expect(exp.api.startMicroBreak).not.toHaveBeenCalled();

    exp.s.mbActive = true;
    exp.emit('microbreak-start');
    expect(brk.getAttribute('aria-disabled')).toBe('false');
    brk.click();
    expect(exp.api.cancelMicroBreak).toHaveBeenCalledTimes(1);
    expect(brk.getAttribute('aria-disabled')).toBe('true');
  });
});

// ---------------------------------------------------------------------------
// Audio unlock and hint
// ---------------------------------------------------------------------------

describe('audio unlock and the Audio_Hint (Req 8.2-8.9)', () => {
  it('registers capture, passive window gestures and unlocks only on trusted ones', () => {
    let addCalls: unknown[][] = [];
    const { snd } = setup({
      status: 'locked',
      prep: () => {
        addCalls = vi.spyOn(window, 'addEventListener').mock.calls;
      },
    });
    for (const type of ['pointerdown', 'keydown', 'touchend']) {
      const match = addCalls.some(([t, , o]) => {
        const opts = o as AddEventListenerOptions | undefined;
        return t === type && opts?.capture === true && opts.passive === true;
      });
      expect(match).toBe(true);
    }
    const after = vi.fn();
    window.addEventListener('pointerdown', after);
    pointerDown(false);
    window.dispatchEvent(new Event('touchend'));
    key('KeyH');
    expect(snd.api.unlock).not.toHaveBeenCalled();
    pointerDown(true);
    expect(snd.api.unlock).toHaveBeenCalledTimes(1);
    expect(after).toHaveBeenCalledTimes(2); // propagation untouched
    pointerDown(true); // running: no longer needed
    expect(snd.api.unlock).toHaveBeenCalledTimes(1);

    snd.s.status = 'suspended';
    snd.emit();
    window.dispatchEvent(trusted(new Event('touchend')));
    expect(snd.api.unlock).toHaveBeenCalledTimes(2);
    window.removeEventListener('pointerdown', after);
  });

  it('unlocks on a trusted keydown, including Movement_Keys', () => {
    const { snd } = setup({ status: 'locked' });
    document.body.dispatchEvent(trusted(new KeyboardEvent('keydown', { code: 'KeyW', bubbles: true })));
    expect(snd.api.unlock).toHaveBeenCalledTimes(1);
  });

  it('shows the hint after the Hint_Delay while shown and hides it at once on unlock', () => {
    setup({ status: 'locked' });
    advance(1199);
    expect(hintVisible()).toBe(false);
    advance(1);
    expect(hintVisible()).toBe(true);
    advance(4800);
    expect(shown()).toBe(false);
    expect(hintVisible()).toBe(false);
    pointerDown(false);
    expect(hintVisible()).toBe(true);
    pointerDown(true);
    expect(hintVisible()).toBe(false);
  });

  it('unlocks from the Play sound button only for a trusted click', () => {
    const { snd } = setup({ status: 'locked' });
    advance(1200);
    const play = $('#hud-audio-play');
    play.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(snd.api.unlock).not.toHaveBeenCalled();
    play.dispatchEvent(trusted(new MouseEvent('click', { bubbles: true })));
    expect(snd.api.unlock).toHaveBeenCalledTimes(1);
    expect(hintVisible()).toBe(false);
  });

  it('dismiss hides the hint for the session without touching the Soundscape', () => {
    const { snd } = setup({ status: 'locked' });
    advance(1200);
    expect(hintVisible()).toBe(true);
    $('#hud-audio-dismiss').dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(hintVisible()).toBe(false);
    for (const fn of [snd.api.unlock, snd.api.setMuted, snd.api.setMasterLevel, snd.api.setLayerLevel]) {
      expect(fn).not.toHaveBeenCalled();
    }
    advance(10000);
    pointerDown(false);
    advance(2000);
    expect(shown()).toBe(true);
    expect(hintVisible()).toBe(false);
    pointerDown(true); // later gestures still unlock
    expect(snd.api.unlock).toHaveBeenCalledTimes(1);
  });

  it('treats Web Audio as unavailable when an attempt stays locked', () => {
    const { snd } = setup({
      status: 'locked',
      prep: (f) => {
        f.snd.s.unlockResult = 'locked';
      },
    });
    pointerDown(true);
    expect(snd.api.unlock).toHaveBeenCalledTimes(1);
    advance(3000);
    expect(shown()).toBe(true);
    expect(hintVisible()).toBe(false);
    pointerDown(true);
    document.body.dispatchEvent(trusted(new KeyboardEvent('keydown', { code: 'KeyH', bubbles: true })));
    $('#hud-audio-play').dispatchEvent(trusted(new MouseEvent('click', { bubbles: true })));
    expect(snd.api.unlock).toHaveBeenCalledTimes(1);
    expect(hintVisible()).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// URL_Sync
// ---------------------------------------------------------------------------

describe('URL_Sync (Req 12.1-12.3, 12.6)', () => {
  it('debounces, preserves path, hash, state and other parameters, and skips unchanged writes', () => {
    history.replaceState({ k: 1 }, '', '/path/x?seed=3&mood=quiet-night&foo=bar#frag');
    const rs = vi.spyOn(history, 'replaceState');
    const { env } = setup();
    advance(5000);
    expect(rs).not.toHaveBeenCalled(); // nothing before the first event

    env.s.targets = { ...env.s.targets, weather: 'rain' };
    env.emit('targets-changed');
    advance(500);
    env.emit('auto-mode-changed');
    advance(999);
    expect(rs).not.toHaveBeenCalled();
    advance(1);
    expect(rs).toHaveBeenCalledTimes(1);
    const expected = '/path/x?seed=3&foo=bar&time=golden-hour&weather=rain&wind=0.5&auto=off#frag';
    expect(rs.mock.calls[0]![0]).toEqual({ k: 1 });
    expect(rs.mock.calls[0]![2]).toBe(expected);
    expect(location.pathname + location.search + location.hash).toBe(expected);
    expect(history.state).toEqual({ k: 1 });

    env.emit('targets-changed'); // same state: merged search equals the current one
    advance(2000);
    expect(rs).toHaveBeenCalledTimes(1);
    env.emit('band-changed'); // not a URL event
    advance(2000);
    expect(rs).toHaveBeenCalledTimes(1);
  });

  it('stops for the session with one warning when replaceState throws', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const rs = vi.spyOn(history, 'replaceState').mockImplementation(() => {
      throw new Error('SecurityError');
    });
    const { env } = setup();
    env.s.targets = { ...env.s.targets, weather: 'mist' };
    env.emit('targets-changed');
    advance(1000);
    expect(rs).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(1);
    env.s.targets = { ...env.s.targets, weather: 'rain' };
    env.emit('targets-changed');
    advance(3000);
    expect(rs).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(input('#hud-weather-rain').checked).toBe(true); // the HUD keeps working
  });
});

// ---------------------------------------------------------------------------
// Robustness and lifecycle
// ---------------------------------------------------------------------------

describe('guards and lifecycle (Req 1.7, 2.10, 13.3, 13.5, 13.7, 14.2)', () => {
  it('logs one warning per throwing handler and keeps working', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { env, exp } = setup();
    env.api.setWeather.mockImplementation(() => {
      throw new Error('boom');
    });
    openPanel();
    input('#hud-weather-rain').click();
    input('#hud-weather-mist').click();
    expect(env.api.setWeather).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]![0])).toContain('weather');
    $('#hud-pause').click();
    expect(exp.api.setGlidePaused).toHaveBeenCalledWith(true);
    $('#hud-chip').click();
    expect(expanded()).toBe(false);
  });

  it('calls no setter at construction or from its own timers', () => {
    const rs = vi.spyOn(history, 'replaceState');
    const f = setup({ status: 'locked' });
    advance(20000);
    const setters = [
      f.env.api.setTimeOfDay,
      f.env.api.setWeather,
      f.env.api.setWind,
      f.env.api.setAutoMode,
      f.env.api.applyMood,
      f.exp.api.setGlidePaused,
      f.exp.api.startMicroBreak,
      f.exp.api.cancelMicroBreak,
      f.snd.api.unlock,
      f.snd.api.setMuted,
      f.snd.api.setLayerLevel,
      f.snd.api.setMasterLevel,
      f.snd.api.setBirdActivity,
      f.snd.api.setEnvironmentAudio,
      f.setQualityMode,
      rs,
    ];
    for (const s of setters) expect(s).not.toHaveBeenCalled();
  });

  it('never uses requestAnimationFrame', () => {
    const raf = vi.fn(() => 0);
    const prev = Object.getOwnPropertyDescriptor(window, 'requestAnimationFrame');
    Object.defineProperty(window, 'requestAnimationFrame', { configurable: true, writable: true, value: raf });
    try {
      const { env } = setup({ status: 'locked' });
      openPanel();
      move(0);
      move(50);
      key('KeyQ');
      env.s.auto = 'day-cycle';
      env.emit('auto-mode-changed');
      advance(20000);
      pointerDown();
      advance(5000);
      expect(raf).not.toHaveBeenCalled();
    } finally {
      if (prev) Object.defineProperty(window, 'requestAnimationFrame', prev);
      else delete (window as { requestAnimationFrame?: unknown }).requestAnimationFrame;
    }
  });

  it('dispose removes the root, every listener, timer and subscription, and is idempotent', () => {
    const added: [EventTarget, string, unknown][] = [];
    const removed: [EventTarget, string, unknown][] = [];
    const f = setup({
      status: 'locked',
      prep: () => {
        for (const target of [window, document] as EventTarget[]) {
          const add = target.addEventListener.bind(target);
          const rem = target.removeEventListener.bind(target);
          vi.spyOn(target, 'addEventListener').mockImplementation((t, l, o) => {
            added.push([target, t, l]);
            add(t, l, o);
          });
          vi.spyOn(target, 'removeEventListener').mockImplementation((t, l, o) => {
            removed.push([target, t, l]);
            rem(t, l, o);
          });
        }
      },
    });
    openPanel();
    f.env.s.auto = 'day-cycle';
    f.env.emit('auto-mode-changed'); // arms the readout and URL timers
    // No focus() here: jsdom's own focus bookkeeping schedules fake timers of its own.
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    expect(added.length).toBeGreaterThan(0);

    blurActive();
    f.hud.dispose();
    expect(vi.getTimerCount()).toBe(0);
    expect(f.root.isConnected).toBe(false);
    expect(document.querySelector('#hud')).toBeNull();
    expect(f.env.em.listeners.size + f.exp.em.listeners.size + f.snd.em.listeners.size).toBe(0);
    for (const [t, type, l] of added) {
      expect(removed.some(([rt, rtype, rl]) => rt === t && rtype === type && rl === l)).toBe(true);
    }

    f.hud.dispose();
    expect(f.env.em.unsubscribed).toHaveBeenCalledTimes(1);
    expect(f.exp.em.unsubscribed).toHaveBeenCalledTimes(1);
    expect(f.snd.em.unsubscribed).toHaveBeenCalledTimes(1);

    pointerDown(true);
    key('Space');
    advance(10000);
    expect(f.snd.api.unlock).not.toHaveBeenCalled();
    expect(f.exp.api.setGlidePaused).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Fallback and source scan
// ---------------------------------------------------------------------------

describe('showWebGLFallback (Req 9.2, 9.4)', () => {
  it('writes the message into #loading with role status and without ready', () => {
    const loading = document.createElement('div');
    loading.id = 'loading';
    loading.className = 'ready';
    loading.textContent = 'Loading';
    document.body.append(loading);
    showWebGLFallback(loading, document);
    expect(loading.textContent).toBe(FALLBACK_TEXT);
    expect(loading.getAttribute('role')).toBe('status');
    expect(loading.classList.contains('ready')).toBe(false);
    expect(document.querySelectorAll('#loading')).toHaveLength(1);
    expect(document.querySelector('#hud')).toBeNull();
  });

  it('appends a new element to the body when #loading is missing', () => {
    showWebGLFallback(null);
    const el = document.getElementById('loading');
    expect(el?.parentElement).toBe(document.body);
    expect(el?.textContent).toBe(FALLBACK_TEXT);
    expect(el?.getAttribute('role')).toBe('status');
    expect(el?.classList.contains('ready')).toBe(false);
  });
});

describe('source scan (Req 1.2, 13.3, 2.10)', () => {
  it('uses no innerHTML, no requestAnimationFrame and no import of main.ts', () => {
    const src = readFileSync(resolve(process.cwd(), 'src/ui/hud.ts'), 'utf8');
    const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
    expect(code).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML/);
    expect(code).not.toMatch(/requestAnimationFrame/);
    const imports = [...code.matchAll(/\bfrom\s+['"]([^'"]+)['"]/g)].map((m) => m[1]);
    expect(imports.length).toBeGreaterThan(0);
    for (const p of imports) expect(p).not.toMatch(/(^|\/)main(\.ts)?$/);
  });
});
