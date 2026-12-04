/**
 * Unit tests for the shared wind clock and GLSL injection (src/scene/wind.ts).
 * Validates: Requirements 9.6, 9.7
 */
import { describe, expect, it } from 'vitest';
import type { WebGLProgramParametersWithUniforms } from 'three';
import * as motion from '../../src/math/motion';
import {
  WIND_GLSL,
  createWind,
  glslFloat,
  injectWind,
  windCacheKey,
  windVertexChunk,
  type WindOptions,
} from '../../src/scene/wind';

const OPTS: WindOptions = { strength: 1, heightFrom: 'uvY', flutter: 0.02 };

function stubShader(vertexShader: string): WebGLProgramParametersWithUniforms {
  return {
    vertexShader,
    fragmentShader: 'void main() {}',
    uniforms: {},
  } as unknown as WebGLProgramParametersWithUniforms;
}

describe('createWind', () => {
  it('update(t) writes the motion time into the shared uniform object', () => {
    const wind = createWind();
    const uniformRef = wind.uniforms.uWindTime;
    wind.update(1.0);
    wind.update(1.03);
    wind.update(1.06);
    expect(wind.motionTime).toBeCloseTo(0.06, 10);
    expect(wind.uniforms.uWindTime).toBe(uniformRef);
    expect(uniformRef.value).toBe(wind.motionTime);
  });

  it('clamps large frame gaps to MAX_DT', () => {
    const wind = createWind();
    wind.update(0);
    wind.update(10);
    expect(wind.motionTime).toBeCloseTo(motion.MAX_DT, 10);
  });

  it('setMotionScale(0, true) freezes motionTime', () => {
    const wind = createWind();
    wind.update(0);
    wind.update(0.04);
    const frozen = wind.motionTime;
    expect(frozen).toBeGreaterThan(0);
    wind.setMotionScale(0, true);
    for (let i = 1; i <= 20; i++) wind.update(0.04 + i * 0.03);
    expect(wind.motionTime).toBe(frozen);
    expect(wind.uniforms.uWindTime.value).toBe(frozen);
  });
});

describe('createWind strength (spec 06)', () => {
  /** Validates: Requirements 10.1, 10.2, 10.5 */
  const run = (wind: ReturnType<typeof createWind>, from: number, frames: number): number => {
    let t = from;
    for (let i = 0; i < frames; i++) wind.update((t += 0.016));
    return t;
  };

  it('defaults to amplitude 1 and phase equal to the motion time exactly', () => {
    const wind = createWind();
    expect(wind.uniforms.uWindAmp.value).toBe(1);
    run(wind, 0, 200);
    expect(wind.uniforms.uWindTime.value).toBe(wind.motionTime);
    wind.setStrength(0.5);
    run(wind, 4, 50);
    expect(wind.uniforms.uWindAmp.value).toBe(1);
    expect(wind.uniforms.uWindTime.value).toBe(wind.motionTime);
  });

  it('setStrength writes windAmpGain, clamps, ignores non-finite, keeps the object identity', () => {
    const wind = createWind();
    const ref = wind.uniforms.uWindAmp;
    wind.setStrength(1);
    expect(ref.value).toBeCloseTo(motion.windAmpGain(1), 12);
    wind.setStrength(5);
    expect(ref.value).toBeCloseTo(motion.WIND_AMP_GAIN_MAX, 12);
    wind.setStrength(-1);
    expect(ref.value).toBeCloseTo(motion.WIND_AMP_GAIN_MIN, 12);
    wind.setStrength(Number.NaN);
    expect(ref.value).toBeCloseTo(motion.WIND_AMP_GAIN_MIN, 12);
    expect(wind.uniforms.uWindAmp).toBe(ref);
  });

  it('integrates the phase at windRate(s) without jumps on strength changes', () => {
    const wind = createWind();
    let t = run(wind, 0, 10);
    wind.setStrength(1);
    const p0 = wind.uniforms.uWindTime.value;
    const m0 = wind.motionTime;
    expect(p0).toBe(m0); // the change itself does not move the phase
    t = run(wind, t, 100);
    const dPhase = wind.uniforms.uWindTime.value - p0;
    expect(dPhase).toBeCloseTo((wind.motionTime - m0) * motion.windRate(1), 9);
    wind.setStrength(0);
    let prev = wind.uniforms.uWindTime.value;
    for (let i = 0; i < 50; i++) {
      wind.update((t += 0.016));
      const p = wind.uniforms.uWindTime.value;
      expect(p - prev).toBeGreaterThanOrEqual(0);
      expect(p - prev).toBeLessThanOrEqual(motion.MAX_DT * motion.windRate(1) + 1e-12);
      prev = p;
    }
  });

  it('composes reducedWindFactor of the eased motion scale and keeps the tip-speed bound', () => {
    const wind = createWind();
    wind.setStrength(1);
    wind.setMotionScale(0.35, true);
    expect(wind.uniforms.uWindAmp.value).toBeCloseTo(motion.windAmpGain(1) * motion.reducedWindFactor(0.35), 12);

    // Finite-difference tip speed per motion second at the strongest setting.
    const bound = motion.windTipSpeedBound(1, 0.35);
    expect(bound).toBeLessThanOrEqual(motion.WIND_TIP_SPEED_MAX);
    let t = 0;
    wind.update(t);
    let prevP = wind.uniforms.uWindTime.value;
    let prevM = wind.motionTime;
    const x = 3.1;
    const z = -7.4;
    for (let i = 0; i < 400; i++) {
      wind.update((t += 0.016));
      const amp = wind.uniforms.uWindAmp.value;
      const [ax, az] = motion.windAt(x, z, prevP);
      const [bx, bz] = motion.windAt(x, z, wind.uniforms.uWindTime.value);
      const dm = wind.motionTime - prevM;
      if (dm > 0) expect((amp * Math.hypot(bx - ax, bz - az)) / dm).toBeLessThanOrEqual(bound + 1e-9);
      prevP = wind.uniforms.uWindTime.value;
      prevM = wind.motionTime;
    }

    // Easing back to full motion never jumps the amplitude.
    wind.setMotionScale(1, false);
    let prevAmp = wind.uniforms.uWindAmp.value;
    for (let i = 0; i < 100; i++) {
      wind.update((t += 0.016));
      const a = wind.uniforms.uWindAmp.value;
      expect(Math.abs(a - prevAmp)).toBeLessThan(0.02);
      prevAmp = a;
    }
    expect(prevAmp).toBeCloseTo(motion.windAmpGain(1), 9);
  });
});

describe('WIND_GLSL', () => {
  it('contains the same numeric constants as src/math/motion.ts', () => {
    const constants = [
      motion.WIND_A_KX,
      motion.WIND_A_KZ,
      motion.WIND_A_FREQ,
      motion.WIND_A_SPEED,
      motion.WIND_B_KX,
      motion.WIND_B_KZ,
      motion.WIND_B_FREQ,
      motion.WIND_B_SPEED,
      motion.WIND_B_PHASE,
      motion.WIND_A_AMP,
      motion.WIND_B_AMP,
      motion.WIND_DIR_X,
      motion.WIND_DIR_Z,
    ];
    for (const c of constants) expect(WIND_GLSL).toContain(glslFloat(c));
    expect(WIND_GLSL).toContain(`vec2(${glslFloat(motion.WIND_DIR_X)}, ${glslFloat(motion.WIND_DIR_Z)})`);
    expect(WIND_GLSL).toContain('uniform float uWindTime;');
    expect(WIND_GLSL).toContain('uniform float uWindAmp;');
  });

  it('scales the displacement and the flutter by uWindAmp', () => {
    const chunk = windVertexChunk({ strength: 0.45, heightFrom: 'uvY', flutter: 0.03 });
    expect(chunk).toContain('windAt(instPos.xz, uWindTime) * (0.45 * uWindAmp);');
    expect(chunk).toContain('normal * (0.03 * uWindAmp) * sin(');
  });
});

describe('glslFloat', () => {
  it('formats integers, decimals and negatives as GLSL float literals', () => {
    expect(glslFloat(1)).toBe('1.0');
    expect(glslFloat(0.11)).toBe('0.11');
    expect(glslFloat(-0.35)).toBe('(-0.35)');
    expect(glslFloat(1e-7)).toBe('1e-7');
  });

  it('throws on non-finite input', () => {
    expect(() => glslFloat(Number.NaN)).toThrow();
    expect(() => glslFloat(Number.POSITIVE_INFINITY)).toThrow();
  });
});

describe('windVertexChunk / windCacheKey', () => {
  it('selects the height source and toggles flutter', () => {
    const uv = windVertexChunk({ strength: 0.5, heightFrom: 'uvY', flutter: 0 });
    const pos = windVertexChunk({ strength: 0.5, heightFrom: 'positionY', flutter: 0.03 });
    expect(uv).toContain('float hf = uv.y;');
    expect(uv).not.toContain('normal *');
    expect(pos).toContain('float hf = position.y;');
    expect(pos).toContain('normal * (0.03 * uWindAmp)');
    expect(uv).toContain('#ifdef USE_INSTANCING');
  });

  it('produces distinct keys for distinct options', () => {
    const a = windCacheKey({ strength: 1, heightFrom: 'uvY', flutter: 0 });
    const b = windCacheKey({ strength: 1, heightFrom: 'positionY', flutter: 0 });
    const c = windCacheKey({ strength: 0.5, heightFrom: 'uvY', flutter: 0 });
    expect(new Set([a, b, c]).size).toBe(3);
    expect(windCacheKey({ strength: 1, heightFrom: 'uvY', flutter: 0 })).toBe(a);
  });
});

describe('injectWind', () => {
  it('patches a shader with begin_vertex and shares the uWindTime object', () => {
    const wind = createWind();
    const shader = stubShader('void main() {\n#include <begin_vertex>\n}');
    expect(injectWind(shader, wind.uniforms, OPTS)).toBe(true);
    expect(shader.uniforms.uWindTime).toBe(wind.uniforms.uWindTime);
    expect(shader.uniforms.uWindAmp).toBe(wind.uniforms.uWindAmp);
    expect(shader.vertexShader.startsWith(WIND_GLSL)).toBe(true);
    expect(shader.vertexShader).toContain(`#include <begin_vertex>\n${windVertexChunk(OPTS)}`);

    wind.update(0);
    wind.update(0.05);
    expect(shader.uniforms.uWindTime?.value).toBe(wind.motionTime);
  });

  it('returns false and leaves the shader unchanged without begin_vertex', () => {
    const wind = createWind();
    const src = 'void main() { gl_Position = vec4(0.0); }';
    const shader = stubShader(src);
    expect(injectWind(shader, wind.uniforms, OPTS)).toBe(false);
    expect(shader.vertexShader).toBe(src);
    expect(shader.uniforms).toEqual({});
  });
});
