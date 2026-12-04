/**
 * Rain streaks: one `LineSegments` with a `ShaderMaterial` (Requirement 9.1, 9.2, 9.3, 9.6, 16.3).
 *
 * Every streak is 2 vertices (head and tail) with static attributes generated once from a
 * seeded mulberry32. The vertex shader animates the fall and the wind drift from two
 * CPU-integrated phases and wraps each drop into a 30 x 16 x 30 box centered on the camera,
 * so the volume follows the camera with no per-drop CPU work. Lines add 0 triangles.
 * The frame path writes uniforms only; nothing is allocated per frame.
 */
import {
  BufferAttribute,
  BufferGeometry,
  Color,
  LineSegments,
  ShaderMaterial,
  UniformsLib,
  UniformsUtils,
  Vector2,
  Vector3,
  type Camera,
  type Scene,
} from 'three';
import { mulberry32 } from '../math/prng';
import { MAX_DT, WIND_DIR_X, WIND_DIR_Z, windAmpGain } from '../math/motion';
import type { EnvironmentLook } from '../math/environmentLook';
import { once, type Disposable, type ResolvedQuality } from './types';

export const RAIN_STREAKS_HIGH = 3000;
export const RAIN_STREAKS_LOW = 1200;
/** Camera-wrapped box size in world units (x, y, z). */
export const RAIN_BOX: readonly [number, number, number] = [30, 16, 30];
/** Rain is hidden while its intensity is below this value. */
export const RAIN_VISIBLE_MIN = 0.01;
/** Base fall speed in units per second (scaled per drop by its speed factor). */
export const RAIN_FALL_SPEED = 7;
/** Streak length in units. */
export const RAIN_STREAK_LENGTH = 0.55;
/** Horizontal slant per unit of fall at wind amplitude gain 1. */
export const RAIN_SLANT_PER_GAIN = 0.22;
const RAIN_SEED = 0x7a1c3e;

/**
 * Speed factors are quantized to k / SPEED_DENOM (k integer), so the fall phase can wrap at
 * `RAIN_BOX[1] * SPEED_DENOM` and the drift phase at `RAIN_BOX[0] * SPEED_DENOM` (RAIN_BOX x = z)
 * without moving any drop. This keeps the shader `mod` inputs small (float precision).
 */
const SPEED_DENOM = 8;
const SPEED_K_MIN = 6; // 0.75
const SPEED_K_MAX = 10; // 1.25
const FALL_WRAP = RAIN_BOX[1] * SPEED_DENOM;
const DRIFT_WRAP = RAIN_BOX[0] * SPEED_DENOM;

/** Reduced motion: rain falls at 0.5 + 0.5 m of its normal speed (Requirement 9.6). */
export function rainFallScale(motionScale: number): number {
  const m = Number.isFinite(motionScale) ? Math.min(1, Math.max(0, motionScale)) : 1;
  return 0.5 + 0.5 * m;
}

export function rainStreakCountFor(q: ResolvedQuality): number {
  return q === 'high' ? RAIN_STREAKS_HIGH : RAIN_STREAKS_LOW;
}

export interface WeatherFxHandle extends Disposable {
  readonly rain: LineSegments;
  /**
   * Advances the fall and drift phases, writes alpha (`look.rainStreakAlpha`), tint, slant
   * (wind strength through `windAmpGain`) and the camera anchor, and hides the streaks while
   * rain (`look.rippleStrength`) is below 0.01. Uniform writes only.
   */
  update(tSec: number, look: EnvironmentLook, camera: Camera | null, wind: number): void;
  /** Draw range: 3,000 streaks at High, the first 1,200 at Low. */
  setQuality(q: ResolvedQuality): void;
  /** Motion-clock scale m in [0, 1]; the fall speed becomes (0.5 + 0.5 m) of normal. */
  setMotionScale(m: number): void;
}

const RAIN_VERTEX = /* glsl */ `
#include <common>
#include <fog_pars_vertex>
attribute vec2 aSeg; // x: 0 head, 1 tail; y: speed factor
uniform vec3 uCam;
uniform vec3 uBox;
uniform float uFall;
uniform vec2 uDrift;
uniform vec2 uSlant;
uniform float uLen;
varying float vFade;
void main() {
  float speed = aSeg.y;
  vec3 p = position * uBox;
  p.y -= uFall * speed;
  p.xz += uDrift * speed;
  // Wrap the head into the box centered on the camera (drops stay fixed in the world).
  vec3 rel = mod(p - uCam + 0.5 * uBox, uBox) - 0.5 * uBox;
  vec3 head = uCam + rel;
  // Tail: upward and upwind along the fall velocity, applied after the wrap so no segment splits.
  vec3 dir = normalize(vec3(-uSlant.x, 1.0, -uSlant.y));
  vec3 world = head + dir * (uLen * aSeg.x);
  // Fade toward the box edges so wrapping drops never pop, and along the streak.
  float edgeH = 1.0 - smoothstep(0.36, 0.5, max(abs(rel.x) / uBox.x, abs(rel.z) / uBox.z));
  float edgeV = 1.0 - smoothstep(0.36, 0.5, abs(rel.y) / uBox.y);
  vFade = edgeH * edgeV * (1.0 - aSeg.x);
  vec4 mvPosition = viewMatrix * vec4(world, 1.0);
  gl_Position = projectionMatrix * mvPosition;
  #include <fog_vertex>
}
`;

const RAIN_FRAGMENT = /* glsl */ `
#include <common>
#include <fog_pars_fragment>
uniform vec3 uColor;
uniform float uAlpha;
varying float vFade;
void main() {
  gl_FragColor = vec4(uColor, uAlpha * vFade);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
  #include <fog_fragment>
}
`;

/** Pale streak base color (linear RGB), tinted toward the hemisphere sky color. */
const PALE: readonly [number, number, number] = [0.8, 0.84, 0.88];
const SKY_TINT = 0.35;

export function createWeatherFx(scene: Scene, q: ResolvedQuality): WeatherFxHandle {
  const n = RAIN_STREAKS_HIGH;
  const pos = new Float32Array(n * 2 * 3);
  const seg = new Float32Array(n * 2 * 2);
  const rnd = mulberry32(RAIN_SEED);
  for (let i = 0; i < n; i++) {
    const x = rnd();
    const y = rnd();
    const z = rnd();
    const k = SPEED_K_MIN + Math.floor(rnd() * (SPEED_K_MAX - SPEED_K_MIN + 1));
    const speed = Math.min(SPEED_K_MAX, k) / SPEED_DENOM;
    for (let e = 0; e < 2; e++) {
      const v = i * 2 + e;
      pos[v * 3] = x;
      pos[v * 3 + 1] = y;
      pos[v * 3 + 2] = z;
      seg[v * 2] = e;
      seg[v * 2 + 1] = speed;
    }
  }
  const geometry = new BufferGeometry();
  geometry.setAttribute('position', new BufferAttribute(pos, 3));
  geometry.setAttribute('aSeg', new BufferAttribute(seg, 2));
  geometry.setDrawRange(0, rainStreakCountFor(q) * 2);

  const material = new ShaderMaterial({
    name: 'RainStreaks',
    uniforms: UniformsUtils.merge([
      UniformsLib.fog,
      {
        uCam: { value: new Vector3() },
        uBox: { value: new Vector3(RAIN_BOX[0], RAIN_BOX[1], RAIN_BOX[2]) },
        uFall: { value: 0 },
        uDrift: { value: new Vector2() },
        uSlant: { value: new Vector2() },
        uLen: { value: RAIN_STREAK_LENGTH },
        uColor: { value: new Color(PALE[0], PALE[1], PALE[2]) },
        uAlpha: { value: 0 },
      },
    ]),
    vertexShader: RAIN_VERTEX,
    fragmentShader: RAIN_FRAGMENT,
    transparent: true,
    depthWrite: false,
    fog: true,
  });
  const u = material.uniforms;
  const uCam = u['uCam']!.value as Vector3;
  const uFall = u['uFall']!;
  const uDrift = u['uDrift']!.value as Vector2;
  const uSlant = u['uSlant']!.value as Vector2;
  const uColor = u['uColor']!.value as Color;
  const uAlpha = u['uAlpha']!;

  const rain = new LineSegments(geometry, material);
  rain.name = 'rain';
  rain.frustumCulled = false; // positions come from the shader
  rain.castShadow = false;
  rain.receiveShadow = false;
  rain.visible = false;
  scene.add(rain);

  let fallScale = 1;
  let lastT = Number.NaN;
  let fall = 0;
  let driftX = 0;
  let driftZ = 0;

  function update(tSec: number, look: EnvironmentLook, camera: Camera | null, wind: number): void {
    let dt = Number.isFinite(lastT) && Number.isFinite(tSec) ? tSec - lastT : 0;
    dt = Number.isFinite(dt) ? Math.min(MAX_DT, Math.max(0, dt)) : 0;
    if (Number.isFinite(tSec)) lastT = tSec;

    const r = Number.isFinite(look.rippleStrength) ? look.rippleStrength : 0;
    rain.visible = r >= RAIN_VISIBLE_MIN;

    const slant = RAIN_SLANT_PER_GAIN * windAmpGain(wind);
    const sx = WIND_DIR_X * slant;
    const sz = WIND_DIR_Z * slant;
    // Phases keep advancing while hidden, so rain never restarts from a fixed pattern.
    const d = dt * fallScale * RAIN_FALL_SPEED;
    fall = (fall + d) % FALL_WRAP;
    driftX = (driftX + d * sx) % DRIFT_WRAP;
    driftZ = (driftZ + d * sz) % DRIFT_WRAP;
    if (!rain.visible) return;

    uFall.value = fall;
    uDrift.set(driftX, driftZ);
    uSlant.set(sx, sz);
    uAlpha.value = Math.min(1, Math.max(0, look.rainStreakAlpha));
    const lit = 0.3 + 0.7 * Math.min(1, Math.max(0, look.hemiIntensity));
    const s = look.hemiSky;
    uColor.setRGB(
      (PALE[0] + (s[0] - PALE[0]) * SKY_TINT) * lit,
      (PALE[1] + (s[1] - PALE[1]) * SKY_TINT) * lit,
      (PALE[2] + (s[2] - PALE[2]) * SKY_TINT) * lit,
    );
    if (camera) uCam.copy(camera.position);
  }

  function setQuality(next: ResolvedQuality): void {
    geometry.setDrawRange(0, rainStreakCountFor(next) * 2);
  }

  function setMotionScale(m: number): void {
    fallScale = rainFallScale(m);
  }

  const dispose = once(() => {
    scene.remove(rain);
    geometry.dispose();
    material.dispose();
  });

  return { rain, update, setQuality, setMotionScale, dispose };
}
