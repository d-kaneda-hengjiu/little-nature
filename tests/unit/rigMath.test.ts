import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { CORRIDOR_BOOT } from '../../src/math/cameraCorridor';
import { WINDOW_VIEW, buildCameraSpline } from '../../src/math/cameraMath';
import { BOOT_RAMP_S, createRigState, setPaused } from '../../src/math/rigMath';

const SOURCE = readFileSync(
  fileURLToPath(new URL('../../src/math/rigMath.ts', import.meta.url)),
  'utf8',
);
/** Source with block and line comments removed, so prose such as "the window" is not flagged. */
const CODE = SOURCE.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

const spline = buildCameraSpline();

describe('rigMath module purity', () => {
  it('has no three.js import', () => {
    expect(SOURCE).not.toMatch(/from\s+['"]three(\/[^'"]*)?['"]/);
    expect(SOURCE).not.toMatch(/import\s*\(\s*['"]three/);
  });

  it('has no DOM references', () => {
    expect(CODE).not.toMatch(/\b(document|window|navigator|requestAnimationFrame)\b/);
  });
});

describe('createRigState boot pose (Requirement 3.1)', () => {
  const s = createRigState(spline);

  it('holds the CORRIDOR_BOOT position', () => {
    const [bx, by, bz] = CORRIDOR_BOOT.position;
    expect(s.position.x).toBeCloseTo(bx, 9);
    expect(s.position.y).toBeCloseTo(by, 9);
    expect(s.position.z).toBeCloseTo(bz, 9);
  });

  it('faces the CORRIDOR_BOOT target with zero speed and gain', () => {
    const [bx, , bz] = CORRIDOR_BOOT.position;
    const [tx, , tz] = CORRIDOR_BOOT.target;
    // Forward xz for yaw is (-sin(yaw), -cos(yaw)); it must point toward the target.
    const fx = -Math.sin(s.viewYaw);
    const fz = -Math.cos(s.viewYaw);
    const len = Math.hypot(tx - bx, tz - bz);
    expect(fx).toBeCloseTo((tx - bx) / len, 9);
    expect(fz).toBeCloseTo((tz - bz) / len, 9);
    expect(s.speed).toBe(0);
    expect(s.gain).toBe(0);
    expect(s.paused).toBe(false);
    expect(s.reduced).toBe(false);
  });

  it('has a pending Gain_Ramp 0 -> 1 over 3.0 s', () => {
    expect(BOOT_RAMP_S).toBe(3.0);
    expect(s.gainRamp).toEqual({ from: 0, to: 1, duration: 3.0, elapsed: 0 });
  });
});

describe('createRigState reduced (Requirement 7.1)', () => {
  const s = createRigState(spline, true);

  it('returns the Window_View pose with no Fade_Cut', () => {
    expect(s.reduced).toBe(true);
    expect(s.fadeCut).toBeNull();
    expect(s.position.x).toBeCloseTo(WINDOW_VIEW.position.x, 9);
    expect(s.position.y).toBeCloseTo(WINDOW_VIEW.position.y, 9);
    expect(s.position.z).toBeCloseTo(WINDOW_VIEW.position.z, 9);
    expect(Math.cos(s.viewYaw - WINDOW_VIEW.yaw)).toBeCloseTo(1, 12);
    expect(s.viewPitch).toBeCloseTo(WINDOW_VIEW.pitch, 12);
  });

  it('holds still: zero gain, speed, ramp and parallax', () => {
    expect(s.gain).toBe(0);
    expect(s.speed).toBe(0);
    expect(s.gainRamp).toBeNull();
    expect(s.parallax).toEqual({ yaw: 0, pitch: 0, yawVel: 0, pitchVel: 0 });
  });
});

describe('setPaused (Requirement 6.3)', () => {
  it('returns the same state when called with the current paused value', () => {
    const s = createRigState(spline);
    expect(setPaused(s, false)).toBe(s);
    const p = setPaused(s, true);
    expect(p).not.toBe(s);
    expect(p.paused).toBe(true);
    expect(setPaused(p, true)).toBe(p);
  });

  it('changes only the paused flag on a real change', () => {
    const s = createRigState(spline);
    const p = setPaused(s, true);
    expect({ ...p, paused: false }).toEqual(s);
  });
});
