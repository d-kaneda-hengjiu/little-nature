import {
  ACESFilmicToneMapping,
  PCFShadowMap,
  SRGBColorSpace,
  WebGLRenderer,
} from 'three';
import type { QualityMode, ResolvedQuality } from './types';

export const MAX_PIXEL_RATIO = 1.75;
export const TONE_MAPPING_EXPOSURE = 0.72;

/** Frame-rate estimate below which `auto` resolves to `low`. */
export const LOW_FPS_THRESHOLD = 40;
/** Minimum WebGL 2 capabilities for `auto` to resolve to `high`. */
export const MIN_HIGH_TEXTURE_SIZE = 4096;
export const MIN_HIGH_SAMPLES = 4;

// WebGL enum values (fixed by the spec), used so a stub gl object only needs `getParameter`.
const GL_MAX_TEXTURE_SIZE = 0x0d33;
const GL_MAX_SAMPLES = 0x8d57;

/** The part of a WebGL 2 context `resolveQuality` reads. */
export type QualityProbe = Pick<WebGL2RenderingContext, 'getParameter'>;

export function createRenderer(canvas: HTMLCanvasElement): WebGLRenderer {
  const renderer = new WebGLRenderer({ canvas, antialias: true });
  renderer.toneMapping = ACESFilmicToneMapping;
  renderer.toneMappingExposure = TONE_MAPPING_EXPOSURE;
  renderer.outputColorSpace = SRGBColorSpace;
  renderer.shadowMap.enabled = true;
  // three r187 removed PCFSoftShadowMap (it logs a warning and falls back);
  // PCFShadowMap is now the soft-filtered PCF mode.
  renderer.shadowMap.type = PCFShadowMap;
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, MAX_PIXEL_RATIO));
  return renderer;
}

function readInt(gl: QualityProbe, pname: number): number {
  const v: unknown = gl.getParameter(pname);
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

/**
 * `high`/`low` are returned unchanged. `auto` resolves to `low` when the frame-rate
 * estimate is below 40 fps or the context lacks the texture size / MSAA sample count
 * expected of a desktop-class GPU; otherwise `high`.
 */
export function resolveQuality(mode: QualityMode, gl: QualityProbe, fpsEma: number): ResolvedQuality {
  if (mode === 'high' || mode === 'low') return mode;
  if (!(fpsEma >= LOW_FPS_THRESHOLD)) return 'low';
  const maxTex = readInt(gl, GL_MAX_TEXTURE_SIZE);
  const maxSamples = readInt(gl, GL_MAX_SAMPLES);
  if (maxTex < MIN_HIGH_TEXTURE_SIZE || maxSamples < MIN_HIGH_SAMPLES) return 'low';
  return 'high';
}
