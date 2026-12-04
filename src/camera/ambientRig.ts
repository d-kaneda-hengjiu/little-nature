/**
 * Ambient rig: owns the rig state, reads pointer input and the reduced-motion preference,
 * writes the camera pose and the renderer exposure, and implements the Experience_API.
 * All path, speed, view and timeline math lives in the pure `src/math/` modules.
 */
import { Euler, type PerspectiveCamera, type WebGLRenderer } from 'three';
import { buildCameraSpline } from '../math/cameraMath';
import { MB_TOTAL_S } from '../math/microBreak';
import {
  REDUCED_MOTION_SCALE,
  advanceRig,
  cancelRigMicroBreak,
  createRigState,
  setPaused,
  startRigMicroBreak,
  type RigInput,
  type RigState,
} from '../math/rigMath';
import {
  once,
  type AmbientRig,
  type AmbientRigDeps,
  type ExperienceApi,
  type ExperienceEvent,
  type ExperienceState,
} from '../scene/types';

const REDUCED_MOTION_QUERY = '(prefers-reduced-motion: reduce)';

type Listener = (e: ExperienceEvent) => void;

/** Media query handle, or null when `matchMedia` is unavailable (treated as not reduced). */
function openReducedMotionQuery(): MediaQueryList | null {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return null;
  try {
    return window.matchMedia(REDUCED_MOTION_QUERY);
  } catch {
    return null;
  }
}

export function createAmbientRig(
  camera: PerspectiveCamera,
  renderer: WebGLRenderer,
  deps: AmbientRigDeps,
): AmbientRig {
  const spline = buildCameraSpline();
  const mq = openReducedMotionQuery();
  let reducedPref = mq?.matches === true;

  let state: RigState = createRigState(spline, reducedPref);
  let driven = false;

  // Pointer input since the last frame. `pointer` null means "no pointer" (parallax target 0).
  let pointer: { x: number; y: number } | null = null;
  let pointerMoved = false;

  const listeners: Listener[] = [];
  const queue: ExperienceEvent[] = [];
  const warned = new WeakSet<Listener>();
  const euler = new Euler(0, 0, 0, 'YXZ');

  function writePose(px: number, py: number, pz: number, yaw: number, pitch: number, exposure: number): void {
    camera.position.set(px, py, pz);
    euler.set(pitch, yaw, 0, 'YXZ'); // roll is literally 0
    camera.quaternion.setFromEuler(euler);
    renderer.toneMappingExposure = exposure;
  }

  // Requirement 7.1: the warm-up frame already sees the boot pose (Window_View under reduced motion).
  writePose(state.position.x, state.position.y, state.position.z, state.viewYaw, state.viewPitch, state.exposure);
  if (reducedPref) deps.setMotionScale(REDUCED_MOTION_SCALE, true);

  // ---------- DOM listeners ----------

  function onPointerMove(e: PointerEvent): void {
    if (e.pointerType === 'touch') return; // Requirement 5.5
    const rect = renderer.domElement.getBoundingClientRect();
    if (!(rect.width > 0) || !(rect.height > 0)) return;
    const x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
    const y = -(((e.clientY - rect.top) / rect.height) * 2 - 1);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return; // keep the previous target (5.7)
    pointer = { x: Math.max(-1, Math.min(1, x)), y: Math.max(-1, Math.min(1, y)) };
    pointerMoved = true;
  }
  function onPointerGone(): void {
    pointer = null; // Requirement 5.6: parallax target 0
  }
  function onReducedChange(e: MediaQueryListEvent): void {
    reducedPref = e.matches;
  }

  const win = typeof window !== 'undefined' ? window : null;
  win?.addEventListener('pointermove', onPointerMove);
  win?.document?.documentElement?.addEventListener('pointerleave', onPointerGone);
  win?.addEventListener('blur', onPointerGone);
  if (mq) {
    if (typeof mq.addEventListener === 'function') mq.addEventListener('change', onReducedChange);
    else mq.addListener?.(onReducedChange);
  }

  // ---------- events ----------

  function dispatch(): void {
    while (queue.length > 0) {
      const ev = queue.shift()!;
      for (const l of listeners.slice()) {
        try {
          l(ev);
        } catch (err) {
          if (!warned.has(l)) {
            warned.add(l);
            console.warn('[ambientRig] Experience_Event listener threw', err);
          }
        }
      }
    }
  }

  // ---------- frame update ----------

  function update(dt: number, _tSec: number): void {
    if (!driven) return; // Requirement 10.2: manual poses survive stopLoop()
    // Requirement 7.8: read the preference once per frame.
    if (mq) reducedPref = mq.matches;
    const input: RigInput = { pointer, pointerMoved, reduced: reducedPref };
    pointerMoved = false;
    const out = advanceRig(spline, state, input, dt);
    state = out.state;
    writePose(out.position.x, out.position.y, out.position.z, out.yaw, out.pitch, out.exposure);
    if (out.motionScale !== null) deps.setMotionScale(out.motionScale, false);
    for (const e of out.events) queue.push(e.phase ? { type: e.type, phase: e.phase } : { type: e.type });
    dispatch();
  }

  // ---------- Experience_API ----------

  const api: ExperienceApi = {
    setGlidePaused(paused: boolean): void {
      const next = setPaused(state, paused);
      if (next === state) return; // Requirement 6.3
      state = next;
      queue.push({ type: 'glide-paused' });
    },
    isGlidePaused(): boolean {
      return state.paused;
    },
    startMicroBreak(): void {
      const next = startRigMicroBreak(state);
      if (next === state) return; // Requirement 8.10
      state = next;
      queue.push({ type: 'microbreak-start' });
      queue.push({ type: 'microbreak-phase', phase: next.microBreak.phase });
    },
    cancelMicroBreak(): void {
      const next = cancelRigMicroBreak(state);
      if (next === state) return; // Requirement 8.10
      state = next;
      queue.push({ type: 'microbreak-cancel' });
    },
    getState(): ExperienceState {
      const mb = state.microBreak;
      return {
        paused: state.paused,
        reduced: state.reduced,
        speed: state.speed,
        arcFraction: spline.length > 0 ? state.arc / spline.length : 0,
        exposure: state.exposure,
        microBreak: {
          active: mb.active,
          phase: mb.phase,
          elapsed: mb.elapsed,
          remaining: mb.active ? Math.max(0, MB_TOTAL_S - mb.elapsed) : 0,
        },
      };
    },
    subscribe(listener: Listener): () => void {
      listeners.push(listener);
      return () => {
        const i = listeners.indexOf(listener);
        if (i >= 0) listeners.splice(i, 1);
      };
    },
  };

  const dispose = once(() => {
    win?.removeEventListener('pointermove', onPointerMove);
    win?.document?.documentElement?.removeEventListener('pointerleave', onPointerGone);
    win?.removeEventListener('blur', onPointerGone);
    if (mq) {
      if (typeof mq.removeEventListener === 'function') mq.removeEventListener('change', onReducedChange);
      else mq.removeListener?.(onReducedChange);
    }
    listeners.length = 0;
    queue.length = 0;
    driven = false;
  });

  return {
    ...api,
    api,
    setDriven(d: boolean): void {
      driven = d;
    },
    update,
    dispose,
  };
}
