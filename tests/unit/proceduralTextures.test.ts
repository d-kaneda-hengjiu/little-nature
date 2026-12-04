/**
 * Unit tests for the procedural canvas textures (spec 08, Requirement 8).
 * `document.createElement('canvas')` is stubbed with a recording 2D context that tracks the current
 * transform, so the Flower_Atlas layout can be checked in world (canvas) pixels without a browser.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SRGBColorSpace, Texture } from 'three';
import { ATLAS } from '../../src/math/meadowField';
import { createProceduralTextures } from '../../src/scene/proceduralTextures';
import type { ProceduralTextures } from '../../src/scene/types';

// ---------- recording canvas ----------

/** Affine transform [a, b, c, d, e, f] as in CanvasRenderingContext2D (x' = a x + c y + e). */
type Mat = [number, number, number, number, number, number];
interface Box { x0: number; y0: number; x1: number; y1: number }
/** A pixel-producing call (fill, stroke or fillRect) with its world-space bounding box. */
interface DrawRecord { op: 'fill' | 'stroke' | 'fillRect'; box: Box; fillStyle: string }

const emptyBox = (): Box => ({ x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity });
const r4 = (v: number): number => Math.round(v * 1e4) / 1e4;

class RecordingContext {
  readonly log: string[] = [];
  readonly draws: DrawRecord[] = [];
  fillStyle: unknown = '#000000';
  strokeStyle: unknown = '#000000';
  lineWidth = 1;
  lineCap = 'butt';
  private m: Mat = [1, 0, 0, 1, 0, 0];
  private stack: { m: Mat; lineWidth: number; fillStyle: unknown; strokeStyle: unknown }[] = [];
  private path: Box = emptyBox();

  constructor(readonly canvas: { width: number; height: number }) {}

  private tx(x: number, y: number): [number, number] {
    const [a, b, c, d, e, f] = this.m;
    return [a * x + c * y + e, b * x + d * y + f];
  }
  private addPoint(x: number, y: number): void {
    const [wx, wy] = this.tx(x, y);
    const p = this.path;
    p.x0 = Math.min(p.x0, wx); p.y0 = Math.min(p.y0, wy);
    p.x1 = Math.max(p.x1, wx); p.y1 = Math.max(p.y1, wy);
  }
  /** Adds the exact bounds of a full ellipse (center, radii, own rotation) under the transform. */
  private addEllipse(x: number, y: number, rx: number, ry: number, rot: number): void {
    const [a, b, c, d] = this.m;
    const cr = Math.cos(rot), sr = Math.sin(rot);
    // L = M_lin * R(rot) * diag(rx, ry)
    const l00 = (a * cr + c * sr) * rx, l01 = (-a * sr + c * cr) * ry;
    const l10 = (b * cr + d * sr) * rx, l11 = (-b * sr + d * cr) * ry;
    const hx = Math.hypot(l00, l01), hy = Math.hypot(l10, l11);
    const [wx, wy] = this.tx(x, y);
    const p = this.path;
    p.x0 = Math.min(p.x0, wx - hx); p.y0 = Math.min(p.y0, wy - hy);
    p.x1 = Math.max(p.x1, wx + hx); p.y1 = Math.max(p.y1, wy + hy);
    this.log.push(`ellipse ${r4(wx)} ${r4(wy)} ${r4(hx)} ${r4(hy)}`);
  }

  save(): void {
    this.stack.push({ m: [...this.m] as Mat, lineWidth: this.lineWidth, fillStyle: this.fillStyle, strokeStyle: this.strokeStyle });
    this.log.push('save');
  }
  restore(): void {
    const s = this.stack.pop();
    if (s) {
      this.m = s.m; this.lineWidth = s.lineWidth; this.fillStyle = s.fillStyle; this.strokeStyle = s.strokeStyle;
    }
    this.log.push('restore');
  }
  translate(x: number, y: number): void {
    const [a, b, c, d, e, f] = this.m;
    this.m = [a, b, c, d, a * x + c * y + e, b * x + d * y + f];
    this.log.push(`translate ${r4(this.m[4])} ${r4(this.m[5])}`);
  }
  rotate(t: number): void {
    const [a, b, c, d, e, f] = this.m;
    const ct = Math.cos(t), st = Math.sin(t);
    this.m = [a * ct + c * st, b * ct + d * st, -a * st + c * ct, -b * st + d * ct, e, f];
    this.log.push(`rotate ${r4(t)}`);
  }
  beginPath(): void { this.path = emptyBox(); this.log.push('beginPath'); }
  closePath(): void { this.log.push('closePath'); }
  moveTo(x: number, y: number): void {
    this.addPoint(x, y);
    const [wx, wy] = this.tx(x, y);
    this.log.push(`moveTo ${r4(wx)} ${r4(wy)}`);
  }
  lineTo(x: number, y: number): void {
    this.addPoint(x, y);
    const [wx, wy] = this.tx(x, y);
    this.log.push(`lineTo ${r4(wx)} ${r4(wy)}`);
  }
  // Curves: the control-point hull bounds the curve.
  quadraticCurveTo(cx: number, cy: number, x: number, y: number): void {
    this.addPoint(cx, cy); this.addPoint(x, y);
    this.log.push(`quadraticCurveTo ${r4(cx)} ${r4(cy)} ${r4(x)} ${r4(y)}`);
  }
  bezierCurveTo(c1x: number, c1y: number, c2x: number, c2y: number, x: number, y: number): void {
    this.addPoint(c1x, c1y); this.addPoint(c2x, c2y); this.addPoint(x, y);
    this.log.push(`bezierCurveTo ${r4(c1x)} ${r4(c1y)} ${r4(c2x)} ${r4(c2y)} ${r4(x)} ${r4(y)}`);
  }
  arc(x: number, y: number, r: number): void {
    this.addEllipse(x, y, r, r, 0);
    this.log[this.log.length - 1] = this.log[this.log.length - 1]!.replace('ellipse', 'arc');
  }
  ellipse(x: number, y: number, rx: number, ry: number, rot: number): void {
    this.addEllipse(x, y, rx, ry, rot);
  }
  fill(): void {
    this.draws.push({ op: 'fill', box: { ...this.path }, fillStyle: String(this.fillStyle) });
    this.log.push(`fill ${String(this.fillStyle)}`);
  }
  stroke(): void {
    const h = this.lineWidth / 2, p = this.path;
    this.draws.push({ op: 'stroke', box: { x0: p.x0 - h, y0: p.y0 - h, x1: p.x1 + h, y1: p.y1 + h }, fillStyle: String(this.fillStyle) });
    this.log.push(`stroke ${String(this.strokeStyle)} ${r4(this.lineWidth)}`);
  }
  clip(): void { this.log.push('clip'); }
  fillRect(x: number, y: number, w: number, h: number): void {
    const pts = [this.tx(x, y), this.tx(x + w, y), this.tx(x, y + h), this.tx(x + w, y + h)];
    const xs = pts.map((q) => q[0]), ys = pts.map((q) => q[1]);
    const box = { x0: Math.min(...xs), y0: Math.min(...ys), x1: Math.max(...xs), y1: Math.max(...ys) };
    this.draws.push({ op: 'fillRect', box, fillStyle: String(this.fillStyle) });
    this.log.push(`fillRect ${r4(box.x0)} ${r4(box.y0)} ${r4(box.x1)} ${r4(box.y1)} ${String(this.fillStyle)}`);
  }
  clearRect(x: number, y: number, w: number, h: number): void {
    this.log.push(`clearRect ${x} ${y} ${w} ${h}`);
  }
  createRadialGradient(...args: number[]): { addColorStop: (o: number, c: string) => void } {
    this.log.push(`createRadialGradient ${args.join(' ')}`);
    return { addColorStop: (o, c) => this.log.push(`addColorStop ${o} ${c}`) };
  }
}

interface FakeCanvas { width: number; height: number; ctx: RecordingContext | null; getContext(kind: string): RecordingContext | null }

let canvases: FakeCanvas[] = [];

function makeFakeCanvas(): FakeCanvas {
  const canvas: FakeCanvas = {
    width: 300,
    height: 150,
    ctx: null,
    getContext(kind: string) {
      if (kind !== '2d') return null;
      canvas.ctx ??= new RecordingContext(canvas);
      return canvas.ctx;
    },
  };
  canvases.push(canvas);
  return canvas;
}

beforeEach(() => {
  canvases = [];
  vi.stubGlobal('document', {
    createElement: (tag: string) => {
      if (tag !== 'canvas') throw new Error(`unexpected element ${tag}`);
      return makeFakeCanvas();
    },
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

// ---------- helpers ----------

const ATLAS_W = ATLAS.cols * ATLAS.cellPx; // 256
const ATLAS_H = ATLAS.rows * ATLAS.cellPx; // 128

function build(): { tex: ProceduralTextures; atlasCtx: RecordingContext; logs: string[][] } {
  const start = canvases.length;
  const tex = createProceduralTextures();
  const made = canvases.slice(start);
  const atlas = made.filter((c) => c.width === ATLAS_W && c.height === ATLAS_H);
  expect(atlas).toHaveLength(1);
  return { tex, atlasCtx: atlas[0]!.ctx!, logs: made.map((c) => c.ctx?.log ?? []) };
}

function cellBox(k: number, inset = 0): Box {
  const C = ATLAS.cellPx;
  const x0 = (k % ATLAS.cols) * C, y0 = Math.floor(k / ATLAS.cols) * C;
  return { x0: x0 + inset, y0: y0 + inset, x1: x0 + C - inset, y1: y0 + C - inset };
}

function cellOf(b: Box): number {
  const C = ATLAS.cellPx;
  const col = Math.floor((b.x0 + b.x1) / 2 / C), row = Math.floor((b.y0 + b.y1) / 2 / C);
  return row * ATLAS.cols + col;
}

const inside = (b: Box, outer: Box): boolean =>
  b.x0 >= outer.x0 && b.y0 >= outer.y0 && b.x1 <= outer.x1 && b.y1 <= outer.y1;

const intersects = (a: Box, b: Box): boolean => a.x0 < b.x1 && a.x1 > b.x0 && a.y0 < b.y1 && a.y1 > b.y0;

const textureEntries = (tex: ProceduralTextures): [string, Texture][] =>
  Object.entries(tex).filter((e): e is [string, Texture] => e[1] instanceof Texture);

// ---------- tests ----------

describe('createProceduralTextures (Requirement 8)', () => {
  it('returns five distinct textures: bark, leaf, petal, glow and flowerAtlas', () => {
    const { tex } = build();
    const entries = textureEntries(tex);
    expect(entries.map((e) => e[0]).sort()).toEqual(['bark', 'flowerAtlas', 'glow', 'leaf', 'petal']);
    expect(new Set(entries.map((e) => e[1])).size).toBe(5);
    tex.dispose();
  });

  it('draws the atlas on a 256 x 128 canvas in sRGB and keeps the 64 x 64 petal (8.1, 8.5)', () => {
    const { tex } = build();
    const atlasImg = tex.flowerAtlas.image as FakeCanvas;
    expect(atlasImg.width).toBe(256);
    expect(atlasImg.height).toBe(128);
    expect(tex.flowerAtlas.colorSpace).toBe(SRGBColorSpace);
    const petalImg = tex.petal.image as FakeCanvas;
    expect(petalImg.width).toBe(64);
    expect(petalImg.height).toBe(64);
    tex.dispose();
  });

  it('keeps every cell 0 to 4 drawing call inside its cell minus a 4 px margin (8.2, 8.4)', () => {
    const { tex, atlasCtx } = build();
    const perCell = new Map<number, number>();
    for (const d of atlasCtx.draws) {
      // Every call stays on the canvas, so the center attribution below is well defined.
      expect(inside(d.box, { x0: 0, y0: 0, x1: ATLAS_W, y1: ATLAS_H })).toBe(true);
      const k = cellOf(d.box);
      perCell.set(k, (perCell.get(k) ?? 0) + 1);
      if (k <= 4) {
        const ok = inside(d.box, cellBox(k, ATLAS.marginPx));
        if (!ok) throw new Error(`cell ${k} ${d.op} escapes the margin: ${JSON.stringify(d.box)}`);
      }
    }
    for (let k = 0; k <= 4; k++) expect(perCell.get(k) ?? 0).toBeGreaterThan(0);
    tex.dispose();
  });

  it('fills cell 5 opaque white and leaves cells 6 and 7 untouched (8.3)', () => {
    const { tex, atlasCtx } = build();
    const full = cellBox(ATLAS.stemCell);
    const stemFills = atlasCtx.draws.filter(
      (d) => d.op === 'fillRect' && d.box.x0 === full.x0 && d.box.y0 === full.y0 && d.box.x1 === full.x1 && d.box.y1 === full.y1,
    );
    expect(stemFills).toHaveLength(1);
    expect(stemFills[0]!.fillStyle.toLowerCase()).toBe('#ffffff');
    for (const k of [6, 7]) {
      for (const d of atlasCtx.draws) expect(intersects(d.box, cellBox(k))).toBe(false);
    }
    tex.dispose();
  });

  it('produces identical drawing logs on two builds', () => {
    const a = build();
    const b = build();
    expect(a.logs.length).toBe(5);
    expect(b.logs).toEqual(a.logs);
    expect(b.atlasCtx.log.length).toBeGreaterThan(0);
    expect(b.atlasCtx.log).toEqual(a.atlasCtx.log);
    a.tex.dispose();
    b.tex.dispose();
  });

  it('disposes all five textures exactly once, and repeated dispose has no effect (8.6)', () => {
    const { tex } = build();
    const counts = new Map<string, number>();
    for (const [name, t] of textureEntries(tex)) {
      counts.set(name, 0);
      t.addEventListener('dispose', () => counts.set(name, counts.get(name)! + 1));
    }
    tex.dispose();
    tex.dispose();
    expect([...counts.values()]).toEqual([1, 1, 1, 1, 1]);
    expect(counts.size).toBe(5);
  });
});
