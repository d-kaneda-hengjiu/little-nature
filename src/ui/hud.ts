/**
 * HUD (spec 07): the auto-hiding overlay built from code, its visibility binding, the WebGL 2
 * fallback message, and an idempotent `dispose()`. Every rule with inputs and outputs lives in
 * `src/math/hudMath.ts`; this file only binds it to the DOM and the injected APIs.
 * No `innerHTML`, no `requestAnimationFrame`, no import of `main.ts`.
 */
import type { SoundscapeApi } from '../audio/soundscape';
import {
  MOODS,
  TIME_PRESET_HOURS,
  type AutoMode,
  type Mood,
  type TimePreset,
  type WeatherPreset,
} from '../math/environment';
import {
  AUTO_READOUT_MS,
  clockText,
  createVisibility,
  hintRule,
  hintShown,
  hoursToSlider,
  isShown,
  keyAction,
  levelToSlider,
  matchMood,
  mergeEnvironmentSearch,
  nextHideAt,
  nextHintAt,
  nextQuality,
  percentText,
  pointerMove,
  pressedTimePreset,
  reveal,
  revealsOnKey,
  setHold,
  sliderToHours,
  sliderToLevel,
  stepHint,
  unlockNeeded,
  URL_SYNC_DELAY_MS,
  windToSlider,
  type HintInput,
  type HintTimer,
  type KeyAction,
  type KeyTarget,
  type Visibility,
} from '../math/hudMath';
import type {
  Disposable,
  EnvironmentApi,
  EnvironmentEvent,
  ExperienceApi,
  ExperienceEvent,
  QualityMode,
} from '../scene/types';

export const FALLBACK_TEXT = 'Little Nature needs WebGL 2, which this browser or device does not provide.';

export interface HudDeps {
  readonly environment: EnvironmentApi;
  readonly experience: ExperienceApi;
  readonly soundscape: SoundscapeApi;
  /** Requested quality mode (not the resolved one). */
  readonly getQualityMode: () => QualityMode;
  /** `__app.setQuality`. */
  readonly setQualityMode: (mode: QualityMode) => void;
  /** Default: `document`. */
  readonly doc?: Document;
  /** Default: `window`. */
  readonly win?: Window;
  /** Default: `performance.now()`. */
  readonly now?: () => number;
  /** Default: `e.isTrusted === true`. */
  readonly isTrusted?: (e: Event) => boolean;
  /** Default: `matchMedia('(prefers-reduced-motion: reduce)')`. */
  readonly reducedMotion?: boolean;
}

export interface HudHandle extends Disposable {
  /** The HUD_Root, `section#hud`. */
  readonly root: HTMLElement;
}

/**
 * Shows the Fallback_Message in `#loading` with `role="status"` and without the class `ready`,
 * or in a new element appended to `document.body` when `#loading` is missing.
 */
export function showWebGLFallback(loading: HTMLElement | null, doc: Document = document): void {
  let target = loading;
  if (!target) {
    target = doc.createElement('div');
    target.id = 'loading';
    doc.body.appendChild(target);
  }
  target.classList.remove('ready');
  target.setAttribute('role', 'status');
  target.textContent = FALLBACK_TEXT;
}

// ---------------------------------------------------------------------------
// DOM tree
// ---------------------------------------------------------------------------

type Attrs = Readonly<Record<string, string>>;
type RadioGroup = 'mood' | 'auto' | 'weather' | 'quality';
type VolumeId = 'master' | 'wind' | 'creek' | 'birds';

interface Range {
  readonly input: HTMLInputElement;
  /** Visible readout next to the slider. */
  readonly out: HTMLElement;
}

/** References to every control; the wiring sections bind them by name. */
interface HudDom {
  readonly root: HTMLElement;
  readonly panel: HTMLElement;
  readonly chip: HTMLButtonElement;
  readonly timeButtons: ReadonlyMap<TimePreset, HTMLButtonElement>;
  readonly time: Range;
  readonly wind: Range;
  readonly radios: Readonly<Record<RadioGroup, ReadonlyMap<string, HTMLInputElement>>>;
  readonly pause: HTMLButtonElement;
  readonly brk: HTMLButtonElement;
  readonly mute: HTMLButtonElement;
  readonly volumes: Readonly<Record<VolumeId, Range>>;
  readonly audio: HTMLElement;
  readonly play: HTMLButtonElement;
  readonly dismiss: HTMLButtonElement;
}

const WEATHER_VALUES = ['clear', 'overcast', 'mist', 'rain'] as const;
const AUTO_LABELS: Readonly<Record<string, string>> = { off: 'Fixed', 'day-cycle': 'Day cycle', 'real-clock': 'Real clock' };
const QUALITY_LABELS: Readonly<Record<string, string>> = { auto: 'Auto', high: 'High', low: 'Low' };
const VOLUME_LABELS: Readonly<Record<VolumeId, string>> = { master: 'Master', wind: 'Wind', creek: 'Creek', birds: 'Birds' };

/** "golden-hour" → "Golden hour". */
const title = (v: string): string => v.charAt(0).toUpperCase() + v.slice(1).replace(/-/g, ' ');

function buildDom(doc: Document): HudDom {
  const el = <K extends keyof HTMLElementTagNameMap>(
    tag: K,
    attrs: Attrs = {},
    text?: string,
    ...kids: Node[]
  ): HTMLElementTagNameMap[K] => {
    const e = doc.createElement(tag);
    for (const k in attrs) e.setAttribute(k, attrs[k]!);
    if (text !== undefined) e.textContent = text;
    e.append(...kids);
    return e;
  };
  const button = (text: string, attrs: Attrs = {}): HTMLButtonElement => el('button', { type: 'button', ...attrs }, text);
  const group = (legend: string, ...kids: Node[]): HTMLFieldSetElement =>
    el('fieldset', {}, undefined, el('legend', {}, legend), ...kids);
  const radioGroup = (name: RadioGroup, labels: Readonly<Record<string, string>>): Map<string, HTMLInputElement> => {
    const m = new Map<string, HTMLInputElement>();
    for (const v in labels) m.set(v, el('input', { type: 'radio', name: `hud-${name}`, id: `hud-${name}-${v}`, value: v }));
    return m;
  };
  const radioLabels = (m: ReadonlyMap<string, HTMLInputElement>, labels: Readonly<Record<string, string>>): Node[] =>
    [...m].map(([v, input]) => el('label', {}, undefined, input, doc.createTextNode(labels[v]!)));
  const range = (id: string, label: string, max: number): Range & { row: HTMLElement } => {
    const input = el('input', { type: 'range', id, min: '0', max: String(max), step: '1' });
    const out = el('span', { 'aria-hidden': 'true' });
    return { input, out, row: el('div', { class: 'row' }, undefined, el('label', { for: id }, label), input, out) };
  };
  const titles = (keys: readonly string[]): Record<string, string> =>
    Object.fromEntries(keys.map((k) => [k, title(k)]));

  const timeButtons = new Map<TimePreset, HTMLButtonElement>();
  for (const p of Object.keys(TIME_PRESET_HOURS) as TimePreset[]) {
    timeButtons.set(p, button(title(p), { 'data-time': p, 'aria-pressed': 'false' }));
  }
  const moodLabels = titles(Object.keys(MOODS) as Mood[]);
  const weatherLabels = titles(WEATHER_VALUES);
  const radios = {
    mood: radioGroup('mood', moodLabels),
    auto: radioGroup('auto', AUTO_LABELS),
    weather: radioGroup('weather', weatherLabels),
    quality: radioGroup('quality', QUALITY_LABELS),
  };
  const time = range('hud-time', 'Time', 95);
  const wind = range('hud-wind', 'Strength', 100);
  const pause = button('Pause glide (Space)', { id: 'hud-pause', 'aria-pressed': 'false' });
  const brk = button('Micro-break (B)', { id: 'hud-break', 'aria-pressed': 'false', 'aria-disabled': 'false' });
  const mute = button('Mute (M)', { id: 'hud-mute', 'aria-pressed': 'false' });
  const vol = (id: VolumeId) => range(`hud-vol-${id}`, VOLUME_LABELS[id], 100);
  const volumes = { master: vol('master'), wind: vol('wind'), creek: vol('creek'), birds: vol('birds') };

  const panel = el(
    'div',
    { id: 'hud-panel', role: 'region', 'aria-label': 'Settings' },
    undefined,
    group('Mood', ...radioLabels(radios.mood, moodLabels)),
    group(
      'Time',
      ...timeButtons.values(),
      time.row,
      el('div', { role: 'radiogroup', 'aria-label': 'Auto mode' }, undefined, ...radioLabels(radios.auto, AUTO_LABELS)),
    ),
    group('Weather', ...radioLabels(radios.weather, weatherLabels)),
    group('Wind', wind.row),
    group('Camera', pause, brk),
    group('Quality', ...radioLabels(radios.quality, QUALITY_LABELS), el('span', {}, ' (Q, 1-3)')),
    group('Sound', mute, ...Object.values(volumes).map((r) => r.row)),
  );
  panel.hidden = true;
  const chip = button('Settings', { id: 'hud-chip', 'aria-expanded': 'false', 'aria-controls': 'hud-panel' });
  const play = button('Play sound', { id: 'hud-audio-play' });
  const dismiss = button('×', { id: 'hud-audio-dismiss', 'aria-label': 'Dismiss' });
  const audio = el(
    'div',
    { id: 'hud-audio', role: 'status', 'aria-live': 'polite' },
    undefined,
    el('span', {}, 'Sound is paused.'),
    play,
    dismiss,
  );
  audio.hidden = true;
  const root = el(
    'section',
    { id: 'hud', 'aria-label': 'Scene controls', 'data-state': 'shown' },
    undefined,
    panel,
    chip,
    audio,
  );
  return { root, panel, chip, timeButtons, time, wind, radios, pause, brk, mute, volumes, audio, play, dismiss };
}

/** The stricter Key_Target of the event target and the focused element. */
function classify(...els: (EventTarget | null | undefined)[]): KeyTarget {
  let r: KeyTarget = 'other';
  for (const t of els) {
    const e = t as (HTMLElement & { isContentEditable?: boolean }) | null | undefined;
    if (!e || typeof e.tagName !== 'string') continue;
    const tag = e.tagName.toUpperCase();
    if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA' || e.isContentEditable === true) return 'form';
    if (tag === 'BUTTON') r = 'button';
  }
  return r;
}

// ---------------------------------------------------------------------------
// createHud
// ---------------------------------------------------------------------------

export function createHud(deps: HudDeps): HudHandle {
  const win = deps.win ?? window;
  const doc = deps.doc ?? win.document;
  const now = deps.now ?? (() => win.performance.now());
  const dom = buildDom(doc);
  const { root, panel, chip } = dom;

  // --- Lifecycle helpers ---------------------------------------------------
  let disposed = false;
  const warned = new Set<string>();
  const removers: (() => void)[] = [];
  const timers = new Map<string, number>();

  /** Wraps a handler: no-op after dispose, one warning per name on a throw. */
  const guard =
    <A extends unknown[]>(name: string, fn: (...a: A) => void) =>
    (...a: A): void => {
      if (disposed) return;
      try {
        fn(...a);
      } catch (err) {
        if (!warned.has(name)) {
          warned.add(name);
          console.warn(`[hud] ${name} failed`, err);
        }
      }
    };
  /** Adds a guarded DOM listener that `dispose()` removes. */
  const on = <E extends Event>(
    target: EventTarget,
    type: string,
    name: string,
    fn: (e: E) => void,
    opts?: AddEventListenerOptions,
  ): void => {
    const h = guard(name, fn) as EventListener;
    target.addEventListener(type, h, opts);
    removers.push(() => target.removeEventListener(type, h, opts));
  };
  /** Stores an API unsubscribe closure for `dispose()` (used by the control sections). */
  const track = (unsubscribe: () => void): void => {
    removers.push(unsubscribe);
  };
  /** (Re)arms the single timer of a slot; `null` only clears it. */
  const arm = (slot: string, delayMs: number | null, name: string, fn: () => void): void => {
    const id = timers.get(slot);
    if (id !== undefined) win.clearTimeout(id);
    timers.delete(slot);
    if (delayMs === null || disposed) return;
    timers.set(
      slot,
      win.setTimeout(
        guard(name, () => {
          timers.delete(slot);
          fn();
        }),
        Math.max(0, delayMs),
      ),
    );
  };

  // --- Panel ---------------------------------------------------------------
  let expanded = false;
  const setExpanded = (open: boolean): void => {
    expanded = open;
    panel.hidden = !open;
    chip.setAttribute('aria-expanded', String(open));
    schedReadout();
  };

  // --- Sync hooks (filled by the control sections) -------------------------
  const syncs: (() => void)[] = [];
  /** Re-reads every API state into the controls; runs at boot and whenever the HUD becomes shown. */
  const syncAll = (): void => {
    for (const s of syncs) s();
  };

  // --- Visibility ----------------------------------------------------------
  let vis: Visibility = createVisibility(now());
  let pointerIn = false;
  let focusIn = false;

  // --- Audio unlock state --------------------------------------------------
  const snd = deps.soundscape;
  const isTrusted = deps.isTrusted ?? ((e: Event) => e.isTrusted === true);
  let hint: HintTimer = { since: null };
  let attempted = false;
  /** An attempt left the status `locked`: no Web Audio, never retry, never hint. */
  let unavailable = false;
  let dismissed = false;
  const hintInput = (): HintInput => {
    const s = snd.getState();
    return { status: s.status, muted: s.muted, pageHidden: doc.hidden, attempted, dismissed: dismissed || unavailable };
  };
  /** Calls `unlock()` synchronously inside a trusted gesture listener while Unlock_Needed holds. */
  const tryUnlock = guard('unlock', (e: Event): void => {
    if (unavailable || !isTrusted(e) || !unlockNeeded(hintInput())) return;
    const wasLocked = snd.getState().status === 'locked';
    try {
      snd.unlock();
    } finally {
      if (wasLocked) {
        attempted = true;
        if (snd.getState().status === 'locked') unavailable = true;
      }
      render();
    }
  });

  /** Writes the visibility and hint state to the DOM and rearms the hide and hint timers. Never per frame. */
  const render = (): void => {
    const t = now();
    const shown = isShown(vis, t);
    root.dataset.state = shown ? 'shown' : 'hidden';
    if (!shown && !vis.hold && expanded) setExpanded(false);
    const hideAt = shown ? nextHideAt(vis) : null;
    arm('hide', hideAt === null ? null : hideAt - t, 'hide', render);
    hint = stepHint(hint, hintRule(hintInput()), t);
    dom.audio.hidden = !hintShown(hint, shown, t);
    // The hint timer waits for the Hint_Delay; a delay already over shows on the next reveal.
    const at = nextHintAt(hint);
    arm('hint', at !== null && at > t ? at - t : null, 'hint', render);
    schedReadout();
  };
  /** Applies a new Visibility_State; re-syncs on a hidden → shown change, renders on any change. */
  const apply = (next: Visibility): void => {
    const t = now();
    const was = isShown(vis, t);
    const changed = next.shownUntil !== vis.shownUntil || next.hold !== vis.hold;
    vis = next;
    if (!was && isShown(vis, t)) syncAll();
    if (changed || was !== isShown(vis, t)) render();
  };
  const activity = (): void => apply(reveal(vis, now()));
  const updateHold = (): void => {
    const hold = pointerIn || focusIn;
    if (hold !== vis.hold) apply(setHold(vis, now(), hold));
  };

  // Window gestures (capture, passive, propagation untouched): audio unlock first, then reveal.
  const onGesture = (e: Event): void => {
    tryUnlock(e);
    if (e.type === 'pointerdown' || (e.type === 'keydown' && revealsOnKey((e as KeyboardEvent).code))) activity();
  };
  on(doc, 'visibilitychange', 'visibility', render);
  for (const type of ['pointerdown', 'keydown', 'touchend']) {
    on(win, type, 'gesture', onGesture, { capture: true, passive: true });
  }

  let lastX: number | null = null;
  let lastY = 0;
  on<PointerEvent>(doc, 'pointermove', 'pointermove', (e) => {
    const x = e.clientX;
    const y = e.clientY;
    const d = lastX === null ? 0 : Math.hypot(x - lastX, y - lastY);
    lastX = x;
    lastY = y;
    if (e.buttons === 0) apply(pointerMove(vis, now(), d));
  });
  on(root, 'pointerenter', 'hold', () => {
    pointerIn = true;
    updateHold();
  });
  on(root, 'pointerleave', 'hold', () => {
    pointerIn = false;
    updateHold();
  });
  on(root, 'focusin', 'focus', () => {
    focusIn = true;
    activity();
    updateHold();
  });
  on<FocusEvent>(root, 'focusout', 'focus', (e) => {
    const next = e.relatedTarget as Node | null;
    if (next && root.contains(next)) return;
    focusIn = false;
    updateHold();
  });

  // --- Chip ----------------------------------------------------------------
  on(chip, 'click', 'chip', () => {
    if (!expanded) syncAll();
    setExpanded(!expanded);
  });

  // --- Shared control helpers ----------------------------------------------
  const { environment: env, experience: exp } = deps;
  const dragging = new Set<HTMLInputElement>();
  /** A slider under keyboard focus or an active pointer drag is never overwritten by a sync. */
  const busy = (i: HTMLInputElement): boolean => dragging.has(i) || doc.activeElement === i;
  const setRange = (r: Range, v: number, text: string): void => {
    r.input.value = String(v);
    r.input.setAttribute('aria-valuetext', text);
    r.out.textContent = text;
  };
  /** Binds a slider: `input` calls `onValue`, pointer down/up tracks the drag. */
  const slider = (r: Range, name: string, onValue: (v: number) => void): void => {
    on(r.input, 'input', name, () => onValue(Number(r.input.value)));
    on(r.input, 'pointerdown', name, () => dragging.add(r.input));
  };
  for (const type of ['pointerup', 'pointercancel']) on(win, type, 'drag', () => dragging.clear(), { capture: true });
  /** Binds a radio group: `change` on a checked radio calls `onValue` with its value. */
  const radios = (g: RadioGroup, name: string, onValue: (v: string) => void): void => {
    for (const input of dom.radios[g].values()) {
      on(input, 'change', name, () => {
        if (input.checked) onValue(input.value);
      });
    }
  };
  const check = (g: RadioGroup, value: string | null): void => {
    for (const [v, input] of dom.radios[g]) input.checked = v === value;
  };
  const press = (b: HTMLElement, v: boolean): void => b.setAttribute('aria-pressed', String(v));

  // --- Environment controls ------------------------------------------------
  const setTimeReadout = (hours: number): void => setRange(dom.time, hoursToSlider(hours), clockText(hours));
  const syncEnv = guard('sync-environment', (): void => {
    const s = env.getState();
    const t = s.targets;
    if (!busy(dom.time.input)) setTimeReadout(s.auto === 'off' ? t.hours : s.hours);
    if (!busy(dom.wind.input)) {
      const w = windToSlider(t.wind);
      setRange(dom.wind, w, percentText(w));
    }
    const preset = pressedTimePreset(t.hours);
    for (const [p, b] of dom.timeButtons) press(b, p === preset);
    check('weather', t.weather);
    check('auto', s.auto);
    check('mood', matchMood(t, s.auto));
    schedReadout();
  });
  syncs.push(syncEnv);
  let urlOn = true;
  track(
    env.subscribe(
      guard('environment-event', (e: EnvironmentEvent) => {
        if (e.type === 'targets-changed' || e.type === 'auto-mode-changed') {
          syncEnv();
          if (urlOn) arm('url', URL_SYNC_DELAY_MS, 'url', writeUrl);
        }
      }),
    ),
  );

  // --- URL_Sync: Env_Keys only, 1,000 ms after the last environment event ---
  function writeUrl(): void {
    const { targets, auto } = env.getState();
    const loc = win.location;
    const search = mergeEnvironmentSearch(loc.search, { targets, auto });
    if (search === loc.search) return;
    try {
      win.history.replaceState(win.history.state, '', loc.pathname + search + loc.hash);
    } catch (err) {
      urlOn = false;
      console.warn('[hud] URL sync stopped', err);
    }
  }
  for (const [p, b] of dom.timeButtons) on(b, 'click', 'time-preset', () => env.setTimeOfDay(p));
  slider(dom.time, 'time', (v) => {
    const h = sliderToHours(v);
    setTimeReadout(h);
    env.setTimeOfDay(h);
  });
  slider(dom.wind, 'wind', (v) => {
    dom.wind.out.textContent = percentText(v);
    dom.wind.input.setAttribute('aria-valuetext', percentText(v));
    env.setWind(sliderToLevel(v));
  });
  radios('weather', 'weather', (v) => env.setWeather(v as WeatherPreset));
  radios('auto', 'auto', (v) => env.setAutoMode(v as AutoMode));
  radios('mood', 'mood', (v) => env.applyMood(v as Mood));

  /** 1 Hz time readout while the panel is open and shown in an auto mode (auto hours emit no events). */
  function schedReadout(): void {
    const live = expanded && isShown(vis, now()) && env.getState().auto !== 'off';
    if (!live) arm('readout', null, 'readout', () => {});
    else if (!timers.has('readout')) {
      arm('readout', AUTO_READOUT_MS, 'readout', () => {
        if (!busy(dom.time.input)) setTimeReadout(env.getState().hours);
        schedReadout();
      });
    }
  }

  // --- Camera controls -----------------------------------------------------
  const breakDisabled = (): boolean => {
    const s = exp.getState();
    return s.mode !== 'auto' && !s.microBreak.active;
  };
  const syncCamera = guard('sync-camera', (): void => {
    const s = exp.getState();
    press(dom.pause, s.paused);
    press(dom.brk, s.microBreak.active);
    dom.brk.setAttribute('aria-disabled', String(breakDisabled()));
  });
  syncs.push(syncCamera);
  const CAMERA_EVENTS: ReadonlySet<string> = new Set([
    'glide-paused',
    'microbreak-start',
    'microbreak-complete',
    'microbreak-cancel',
    'mode-changed',
  ]);
  track(
    exp.subscribe(
      guard('experience-event', (e: ExperienceEvent) => {
        if (CAMERA_EVENTS.has(e.type)) syncCamera();
      }),
    ),
  );
  const toggleGlide = (): void => {
    exp.setGlidePaused(!exp.isGlidePaused());
    syncCamera();
  };
  /** Returns false while the micro-break button is disabled. */
  const toggleBreak = (): boolean => {
    if (breakDisabled()) return false;
    if (exp.getState().microBreak.active) exp.cancelMicroBreak();
    else exp.startMicroBreak();
    syncCamera();
    return true;
  };
  on(dom.pause, 'click', 'pause', toggleGlide);
  on(dom.brk, 'click', 'micro-break', toggleBreak);

  // --- Quality -------------------------------------------------------------
  const syncQuality = guard('sync-quality', (): void => check('quality', deps.getQualityMode()));
  syncs.push(syncQuality);
  const setQuality = (m: QualityMode): void => {
    deps.setQualityMode(m);
    syncQuality();
  };
  radios('quality', 'quality', (v) => setQuality(v as QualityMode));

  // --- Sound controls and Audio_Hint ---------------------------------------
  const LAYERS = ['wind', 'creek', 'birds'] as const;
  const setLevel = (r: Range, level: number): void => {
    const v = levelToSlider(level);
    setRange(r, v, percentText(v));
  };
  const syncSound = guard('sync-sound', (): void => {
    const s = snd.getState();
    press(dom.mute, s.muted);
    if (!busy(dom.volumes.master.input)) setLevel(dom.volumes.master, s.master);
    for (const l of LAYERS) if (!busy(dom.volumes[l].input)) setLevel(dom.volumes[l], s.levels[l]);
  });
  syncs.push(syncSound);
  track(
    snd.subscribe(
      guard('soundscape-event', () => {
        syncSound();
        render();
      }),
    ),
  );
  const toggleMute = (): void => {
    snd.setMuted(!snd.getState().muted);
    syncSound();
  };
  on(dom.mute, 'click', 'mute', toggleMute);
  /** Volume slider: readout at once, then the setter with v / 100. */
  const volume = (id: VolumeId, set: (level: number) => void): void => {
    const r = dom.volumes[id];
    slider(r, `volume-${id}`, (v) => {
      r.out.textContent = percentText(v);
      r.input.setAttribute('aria-valuetext', percentText(v));
      set(sliderToLevel(v));
    });
  };
  volume('master', (x) => snd.setMasterLevel(x));
  for (const l of LAYERS) volume(l, (x) => snd.setLayerLevel(l, x));
  on(dom.play, 'click', 'play-sound', tryUnlock);
  on(dom.dismiss, 'click', 'dismiss', () => {
    dismissed = true;
    render();
  });

  // --- Keyboard shortcuts (document, bubble phase) -------------------------
  /** Runs a Key_Action; returns whether it did anything. Task 5.3 adds `toggle-mute`. */
  const perform = (a: KeyAction): boolean => {
    switch (a.type) {
      case 'collapse':
        if (!expanded) return false;
        setExpanded(false);
        chip.focus();
        return true;
      case 'toggle-glide':
        toggleGlide();
        return true;
      case 'toggle-mute':
        toggleMute();
        return true;
      case 'toggle-micro-break':
        return toggleBreak();
      case 'set-quality':
        setQuality(a.mode);
        return true;
      case 'cycle-quality':
        setQuality(nextQuality(deps.getQualityMode()));
        return true;
      default:
        return false;
    }
  };
  on<KeyboardEvent>(doc, 'keydown', 'keydown', (e) => {
    const a = keyAction({
      code: e.code,
      ctrl: e.ctrlKey,
      meta: e.metaKey,
      alt: e.altKey,
      repeat: e.repeat,
      target: classify(e.target, doc.activeElement),
    });
    if (a && perform(a)) e.preventDefault();
  });

  // --- Boot ----------------------------------------------------------------
  syncAll();
  doc.body.appendChild(root);
  render();

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    for (const id of timers.values()) win.clearTimeout(id);
    timers.clear();
    for (const r of removers.splice(0)) {
      try {
        r();
      } catch {
        // An unsubscribe that throws must not block the rest of the cleanup.
      }
    }
    root.remove();
  };

  return { root, dispose };
}
