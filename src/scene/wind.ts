/**
 * Shared wind: one motion clock and one `uWindTime` uniform object for every
 * wind material, plus `injectWind`, which patches a material's vertex shader
 * in `onBeforeCompile`. The GLSL `windAt` is generated from the constants in
 * `src/math/motion.ts`, so CPU and GPU wind use identical numbers.
 */
import type { WebGLProgramParametersWithUniforms } from 'three';
import {
  WIND_A_AMP,
  WIND_A_FREQ,
  WIND_A_KX,
  WIND_A_KZ,
  WIND_A_SPEED,
  WIND_B_AMP,
  WIND_B_FREQ,
  WIND_B_KX,
  WIND_B_KZ,
  WIND_B_PHASE,
  WIND_B_SPEED,
  WIND_DIR_X,
  WIND_DIR_Z,
  advanceMotionClock,
  createMotionClock,
  setMotionTarget,
  type MotionClock,
} from '../math/motion';
import type { WindHandle } from './types';

/** Format a finite number as a GLSL float literal (always with a decimal point or exponent). */
export function glslFloat(n: number): string {
  if (!Number.isFinite(n)) throw new Error(`wind: non-finite GLSL constant ${n}`);
  const s = String(n);
  const lit = /[.e]/i.test(s) ? s : `${s}.0`;
  return n < 0 ? `(${lit})` : lit;
}

const f = glslFloat;

/** GLSL source of `windAt`, mirroring `windAt` in `src/math/motion.ts`. */
export const WIND_GLSL = /* glsl */ `
uniform float uWindTime;
vec2 windAt(vec2 p, float t) {
  float a = sin((${f(WIND_A_KX)} * p.x + ${f(WIND_A_KZ)} * p.y) * ${f(WIND_A_FREQ)} - ${f(WIND_A_SPEED)} * t);
  float b = sin((${f(WIND_B_KX)} * p.x + ${f(WIND_B_KZ)} * p.y) * ${f(WIND_B_FREQ)} - ${f(WIND_B_SPEED)} * t + ${f(WIND_B_PHASE)});
  float s = ${f(WIND_A_AMP)} * (0.5 + 0.5 * a) + ${f(WIND_B_AMP)} * b;
  return vec2(${f(WIND_DIR_X)}, ${f(WIND_DIR_Z)}) * s;
}
`;

export interface WindOptions {
  /** Multiplier on the wind displacement. */
  strength: number;
  /** Height factor source: `uv.y` (cards, blades) or `position.y` (flowers); 0 at the base. */
  heightFrom: 'uvY' | 'positionY';
  /** Normal-direction flutter amplitude (0 disables it). */
  flutter: number;
}

const BEGIN_VERTEX = '#include <begin_vertex>';

/** GLSL inserted after `#include <begin_vertex>`. Only active with instancing. */
export function windVertexChunk(opts: WindOptions): string {
  const hf = opts.heightFrom === 'uvY' ? 'uv.y' : 'position.y';
  const flutter =
    opts.flutter !== 0
      ? `\n  transformed += normal * ${f(opts.flutter)} * sin(uWindTime * 3.1 + dot(instPos, vec3(1.7, 2.3, 1.1))) * hf;`
      : '';
  return /* glsl */ `
#ifdef USE_INSTANCING
  // Own block scope: three's defaultnormal_vertex later declares 'mat3 im' in main().
  {
  vec3 instPos = instanceMatrix[3].xyz;
  mat3 im = mat3(instanceMatrix);
  vec2 w = windAt(instPos.xz, uWindTime) * ${f(opts.strength)};
  float hf = ${hf};
  vec3 offW = vec3(w.x, 0.0, w.y) * hf * hf;
  // World offset to instance-local space; valid for yaw-only rotation with sx = sz, or uniform scale.
  transformed += transpose(im) * offW / dot(im[0], im[0]);
  transformed.y -= 0.5 * dot(offW, offW);${flutter}
  }
#endif
`;
}

/** Stable program cache key for a wind variant; combine with a per-material prefix. */
export function windCacheKey(opts: WindOptions): string {
  return `wind:${opts.heightFrom}:${opts.strength}:${opts.flutter}`;
}

/**
 * Patch `shader` (from `onBeforeCompile`) with the wind displacement.
 * `uniforms.uWindTime` must be the shared object from `createWind().uniforms`
 * so every material animates from the same clock. Without instancing the code
 * compiles to a no-op. Returns false (shader unchanged) if `begin_vertex` is missing.
 */
export function injectWind(
  shader: WebGLProgramParametersWithUniforms,
  uniforms: WindHandle['uniforms'],
  opts: WindOptions,
): boolean {
  if (!shader.vertexShader.includes(BEGIN_VERTEX)) return false;
  shader.uniforms.uWindTime = uniforms.uWindTime;
  shader.vertexShader =
    WIND_GLSL + shader.vertexShader.replace(BEGIN_VERTEX, `${BEGIN_VERTEX}\n${windVertexChunk(opts)}`);
  return true;
}

export function createWind(): WindHandle {
  let clock: MotionClock = createMotionClock();
  const uniforms = { uWindTime: { value: 0 } };
  return {
    uniforms,
    update(tSec: number): void {
      clock = advanceMotionClock(clock, tSec);
      uniforms.uWindTime.value = clock.time;
    },
    setMotionScale(s: number, immediate = false): void {
      clock = setMotionTarget(clock, s, immediate);
    },
    get motionTime(): number {
      return clock.time;
    },
  };
}
