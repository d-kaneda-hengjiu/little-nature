/**
 * Unit tests for the rain streaks (Requirements 9.1, 9.2, 9.3).
 */
import { describe, it, expect } from 'vitest';
import { LineSegments, PerspectiveCamera, Scene, ShaderMaterial, Texture, Vector3 } from 'three';
import {
  createWeatherFx,
  rainFallScale,
  rainStreakCountFor,
  RAIN_STREAKS_HIGH,
  RAIN_STREAKS_LOW,
  RAIN_VISIBLE_MIN,
} from '../../src/scene/weatherFx';
import { createLook, deriveLook, RAIN_STREAK_ALPHA_MAX, type EnvironmentLook } from '../../src/math/environmentLook';
import { createEnvironmentModel, WEATHER_TARGETS, type WeatherPreset } from '../../src/math/environment';

/** Look for a weather preset mix, optionally with a partial rain value. */
function lookFor(weather: WeatherPreset, rainScale = 1): EnvironmentLook {
  const base = createEnvironmentModel().state;
  const w = WEATHER_TARGETS[weather];
  const state = {
    ...base,
    overcast: { value: w.o, vel: 0 },
    mist: { value: w.m, vel: 0 },
    rain: { value: w.r * rainScale, vel: 0 },
    wetness: { value: w.r * rainScale, vel: 0 },
  };
  return deriveLook(state, createLook());
}

function makeCamera(): PerspectiveCamera {
  const cam = new PerspectiveCamera(50, 16 / 9, 0.1, 500);
  cam.position.set(3, 1.6, -12);
  return cam;
}

function material(fx: ReturnType<typeof createWeatherFx>): ShaderMaterial {
  return fx.rain.material as ShaderMaterial;
}

function uniform(fx: ReturnType<typeof createWeatherFx>, name: string): unknown {
  return material(fx).uniforms[name]!.value;
}

/** Runs `steps` frames of 1/60 s from `t0`; returns the final time. */
function run(
  fx: ReturnType<typeof createWeatherFx>,
  look: EnvironmentLook,
  cam: PerspectiveCamera,
  t0: number,
  steps: number,
): number {
  let t = t0;
  for (let i = 0; i < steps; i++) {
    t += 1 / 60;
    fx.update(t, look, cam, 0.5);
  }
  return t;
}

describe('createWeatherFx', () => {
  it('builds one LineSegments with 2 vertices per streak and adds it to the scene', () => {
    const scene = new Scene();
    const fx = createWeatherFx(scene, 'high');
    expect(fx.rain).toBeInstanceOf(LineSegments);
    expect(scene.children).toContain(fx.rain);
    expect(fx.rain.geometry.getAttribute('position').count).toBe(RAIN_STREAKS_HIGH * 2);
    fx.dispose();
  });

  it('sets the draw range per quality (6,000 / 2,400 vertices)', () => {
    expect(rainStreakCountFor('high')).toBe(3000);
    expect(rainStreakCountFor('low')).toBe(1200);
    const scene = new Scene();
    const high = createWeatherFx(scene, 'high');
    expect(high.rain.geometry.drawRange.count).toBe(6000);
    high.setQuality('low');
    expect(high.rain.geometry.drawRange.count).toBe(RAIN_STREAKS_LOW * 2);
    high.setQuality('high');
    expect(high.rain.geometry.drawRange.count).toBe(6000);
    const low = createWeatherFx(scene, 'low');
    expect(low.rain.geometry.drawRange.count).toBe(2400);
    high.dispose();
    low.dispose();
  });

  it('is hidden when dry and visible with rain', () => {
    const fx = createWeatherFx(new Scene(), 'high');
    const cam = makeCamera();
    expect(fx.rain.visible).toBe(false);
    fx.update(0, lookFor('clear'), cam, 0.5);
    expect(fx.rain.visible).toBe(false);
    fx.update(0.016, lookFor('overcast'), cam, 0.5);
    expect(fx.rain.visible).toBe(false);
    fx.update(0.032, lookFor('rain', RAIN_VISIBLE_MIN * 0.5), cam, 0.5);
    expect(fx.rain.visible).toBe(false);
    fx.update(0.048, lookFor('rain'), cam, 0.5);
    expect(fx.rain.visible).toBe(true);
    fx.update(0.064, lookFor('clear'), cam, 0.5);
    expect(fx.rain.visible).toBe(false);
    fx.dispose();
  });

  it('writes alpha = 0.32 * rain', () => {
    const fx = createWeatherFx(new Scene(), 'high');
    const cam = makeCamera();
    let t = 0;
    for (const r of [0.05, 0.25, 0.5, 0.8, 1]) {
      t += 0.016;
      const look = lookFor('rain', r);
      fx.update(t, look, cam, 0.5);
      expect(look.rainStreakAlpha).toBeCloseTo(RAIN_STREAK_ALPHA_MAX * r, 10);
      expect(uniform(fx, 'uAlpha') as number).toBeCloseTo(0.32 * r, 10);
    }
    fx.dispose();
  });

  it('anchors the rain box on the camera position', () => {
    const fx = createWeatherFx(new Scene(), 'high');
    const cam = makeCamera();
    const look = lookFor('rain');
    fx.update(0, look, cam, 0.5);
    expect((uniform(fx, 'uCam') as Vector3).equals(cam.position)).toBe(true);
    cam.position.set(-7.5, 2.2, 40);
    fx.update(0.016, look, cam, 0.5);
    expect((uniform(fx, 'uCam') as Vector3).equals(cam.position)).toBe(true);
    fx.dispose();
  });

  it('lowers the fall rate to 0.5 + 0.5 m under reduced motion', () => {
    expect(rainFallScale(1)).toBe(1);
    expect(rainFallScale(0)).toBe(0.5);
    expect(rainFallScale(0.4)).toBeCloseTo(0.7, 12);
    const look = lookFor('rain');
    const cam = makeCamera();
    const fallAfter = (m: number): number => {
      const fx = createWeatherFx(new Scene(), 'high');
      fx.setMotionScale(m);
      fx.update(0, look, cam, 0.5);
      run(fx, look, cam, 0, 30);
      const v = uniform(fx, 'uFall') as number;
      fx.dispose();
      return v;
    };
    const full = fallAfter(1);
    expect(full).toBeGreaterThan(0);
    expect(fallAfter(0) / full).toBeCloseTo(0.5, 6);
    expect(fallAfter(0.4) / full).toBeCloseTo(0.7, 6);
  });

  it('keeps the fall accumulator continuous when the motion scale changes mid-run', () => {
    const fx = createWeatherFx(new Scene(), 'high');
    const look = lookFor('rain');
    const cam = makeCamera();
    fx.update(0, look, cam, 0.5);
    let t = run(fx, look, cam, 0, 20);
    const before = uniform(fx, 'uFall') as number;
    fx.setMotionScale(0);
    // Changing the scale alone does not move the phase.
    fx.update(t, look, cam, 0.5);
    expect(uniform(fx, 'uFall') as number).toBeCloseTo(before, 10);
    t += 1 / 60;
    fx.update(t, look, cam, 0.5);
    const step = (uniform(fx, 'uFall') as number) - before;
    expect(step).toBeGreaterThan(0);
    expect(step).toBeCloseTo((7 * 0.5) / 60, 6);
    fx.setMotionScale(1);
    t += 1 / 60;
    fx.update(t, look, cam, 0.5);
    expect((uniform(fx, 'uFall') as number) - before - step).toBeCloseTo(7 / 60, 6);
    // A long stall is clamped to 0.05 s, so there is no jump.
    const prev = uniform(fx, 'uFall') as number;
    fx.update(t + 10, look, cam, 0.5);
    expect((uniform(fx, 'uFall') as number) - prev).toBeCloseTo(7 * 0.05, 6);
    fx.dispose();
  });

  it('dispose removes the streaks and frees geometry and material once', () => {
    const scene = new Scene();
    const fx = createWeatherFx(scene, 'high');
    let geo = 0;
    let mat = 0;
    fx.rain.geometry.addEventListener('dispose', () => geo++);
    material(fx).addEventListener('dispose', () => mat++);
    fx.dispose();
    expect(scene.children).not.toContain(fx.rain);
    expect(geo).toBe(1);
    expect(mat).toBe(1);
    fx.dispose();
    expect(geo).toBe(1);
    expect(mat).toBe(1);
  });

  it('uses fog chunks and no texture uniforms', () => {
    const fx = createWeatherFx(new Scene(), 'high');
    const m = material(fx);
    expect(m.fog).toBe(true);
    expect(m.vertexShader).toContain('#include <fog_pars_vertex>');
    expect(m.vertexShader).toContain('#include <fog_vertex>');
    expect(m.fragmentShader).toContain('#include <fog_pars_fragment>');
    expect(m.fragmentShader).toContain('#include <fog_fragment>');
    expect(m.fragmentShader).not.toMatch(/sampler2D/);
    for (const u of Object.values(m.uniforms)) {
      expect(u.value instanceof Texture).toBe(false);
    }
    fx.dispose();
  });
});
