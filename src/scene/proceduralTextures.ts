/**
 * Procedural canvas textures for foliage and fauna (spec 02, Requirement 6).
 * Everything is drawn in code with a seeded PRNG, so the bundle carries no image assets.
 * Bark 256x256 (tiling), leaf 128x128 alpha card, petal 64x64, glow 64x64.
 */
import { CanvasTexture, RepeatWrapping, SRGBColorSpace } from 'three';
import { mulberry32 } from '../math/prng';
import { once, type ProceduralTextures } from './types';

const BARK_SIZE = 256;
const LEAF_SIZE = 128;
const PETAL_SIZE = 64;
const GLOW_SIZE = 64;

const BARK_SEED = 0xba4c;
const LEAF_SEED = 0x1eaf;

type Ctx = CanvasRenderingContext2D;

function makeCanvas(size: number): { canvas: HTMLCanvasElement; ctx: Ctx } {
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('proceduralTextures: 2D canvas context unavailable');
  return { canvas, ctx };
}

/** Bark: warm brown base with vertical bezier ridges; tiles on both axes. */
function drawBark(ctx: Ctx, rng: () => number): void {
  const S = BARK_SIZE;
  ctx.fillStyle = '#6b5a48';
  ctx.fillRect(0, 0, S, S);

  // Low-contrast mottling, wrapped horizontally and vertically.
  for (let i = 0; i < 260; i++) {
    const x = rng() * S, y = rng() * S, w = 2 + rng() * 6, h = 6 + rng() * 20;
    const light = rng() < 0.5;
    ctx.fillStyle = light ? 'rgba(133,113,88,0.18)' : 'rgba(74,61,49,0.22)';
    for (const ox of [-S, 0, S]) for (const oy of [-S, 0, S]) ctx.fillRect(x + ox, y + oy, w, h);
  }

  // 22 ridges. Each starts and ends at the same x so the texture tiles vertically.
  const ridges = 22;
  for (let i = 0; i < ridges; i++) {
    const x0 = ((i + 0.5 + (rng() - 0.5) * 0.6) / ridges) * S;
    const c1 = (rng() - 0.5) * 14, c2 = (rng() - 0.5) * 14;
    const width = 2.5 + rng() * 3.5;
    const trace = (dx: number): void => {
      ctx.beginPath();
      ctx.moveTo(x0 + dx, 0);
      ctx.bezierCurveTo(x0 + dx + c1, S * 0.33, x0 + dx + c2, S * 0.66, x0 + dx, S);
      ctx.stroke();
    };
    for (const ox of [-S, 0, S]) {
      ctx.lineCap = 'butt';
      ctx.strokeStyle = '#4a3d31';
      ctx.lineWidth = width;
      trace(ox);
      ctx.strokeStyle = 'rgba(133,113,88,0.85)';
      ctx.lineWidth = 1.2;
      trace(ox + width * 0.5 + 0.8);
    }
  }

  // Short horizontal cracks between ridges.
  ctx.strokeStyle = 'rgba(58,47,38,0.55)';
  ctx.lineWidth = 1;
  for (let i = 0; i < 40; i++) {
    const x = rng() * S, y = rng() * S, len = 3 + rng() * 7;
    for (const ox of [-S, 0, S]) {
      ctx.beginPath();
      ctx.moveTo(x + ox, y);
      ctx.lineTo(x + ox + len, y + (rng() - 0.5) * 2);
      ctx.stroke();
    }
  }
}

/** Leaf card: 6 to 8 broad leaves radiating from the lower center, opaque interior, transparent background. */
function drawLeaf(ctx: Ctx, rng: () => number): void {
  const S = LEAF_SIZE;
  ctx.clearRect(0, 0, S, S);
  const n = 6 + Math.floor(rng() * 3);
  const baseX = S * 0.5, baseY = S * 0.94;
  const shades = ['#c9d8b0', '#bfd0a4', '#d2dfbb'];

  for (let i = 0; i < n; i++) {
    const t = n === 1 ? 0.5 : i / (n - 1);
    const ang = (-1.0 + 2.0 * t) + (rng() - 0.5) * 0.16; // radians from vertical
    // Center leaves reach near the top edge; outer leaves are shorter so they stay inside the card.
    const len = S * (0.6 + 0.14 * rng()) * (1 - 0.5 * Math.abs(t - 0.5));
    const w = len * (0.55 + 0.12 * rng()); // control offset; max half-width is about w / 2

    ctx.save();
    ctx.translate(baseX, baseY);
    ctx.rotate(ang);
    const stem = len * 0.12;

    // Petiole.
    ctx.strokeStyle = '#a9bb8e';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(0, 0);
    ctx.lineTo(0, -stem);
    ctx.stroke();

    // Blade outline: two quadratic curves from the petiole tip to the leaf tip.
    ctx.translate(0, -stem);
    const L = len - stem;
    ctx.beginPath();
    ctx.moveTo(0, 0);
    ctx.quadraticCurveTo(w, -L * 0.45, 0, -L);
    ctx.quadraticCurveTo(-w, -L * 0.45, 0, 0);
    ctx.closePath();
    ctx.fillStyle = shades[i % shades.length]!;
    ctx.fill();

    // Veins, clipped to the blade so alpha stays exactly the leaf shape.
    ctx.save();
    ctx.clip();
    ctx.strokeStyle = '#9fb086';
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    ctx.moveTo(0, 0);
    ctx.lineTo(0, -L * 0.92);
    ctx.stroke();
    ctx.lineWidth = 0.9;
    for (let k = 1; k <= 3; k++) {
      const y = -L * (0.2 + 0.2 * k);
      const reach = w * 0.42 * (1 - 0.18 * k);
      for (const side of [-1, 1]) {
        ctx.beginPath();
        ctx.moveTo(0, y);
        ctx.quadraticCurveTo(side * reach * 0.5, y - L * 0.04, side * reach, y - L * 0.12);
        ctx.stroke();
      }
    }
    ctx.restore();
    ctx.restore();
  }
}

/** Petal: 5 rounded white petals around a warm yellow center. */
function drawPetal(ctx: Ctx): void {
  const S = PETAL_SIZE, c = S / 2;
  ctx.clearRect(0, 0, S, S);
  ctx.fillStyle = '#ffffff';
  for (let i = 0; i < 5; i++) {
    ctx.save();
    ctx.translate(c, c);
    ctx.rotate((i / 5) * Math.PI * 2);
    ctx.beginPath();
    ctx.ellipse(0, -S * 0.25, S * 0.15, S * 0.23, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }
  ctx.fillStyle = '#f0c75a';
  ctx.beginPath();
  ctx.arc(c, c, S * 0.11, 0, Math.PI * 2);
  ctx.fill();
}

/** Glow: radial gradient from opaque white at the center to transparent at the edge. */
function drawGlow(ctx: Ctx): void {
  const S = GLOW_SIZE, c = S / 2;
  ctx.clearRect(0, 0, S, S);
  const g = ctx.createRadialGradient(c, c, 0, c, c, c);
  g.addColorStop(0, 'rgba(255,255,255,1)');
  g.addColorStop(0.35, 'rgba(255,255,255,0.55)');
  g.addColorStop(1, 'rgba(255,255,255,0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, S, S);
}

function toTexture(canvas: HTMLCanvasElement): CanvasTexture {
  const tex = new CanvasTexture(canvas);
  tex.colorSpace = SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

/** Draws all four textures. Throws if a 2D canvas context is unavailable. */
export function createProceduralTextures(): ProceduralTextures {
  const bark = makeCanvas(BARK_SIZE);
  const leaf = makeCanvas(LEAF_SIZE);
  const petal = makeCanvas(PETAL_SIZE);
  const glow = makeCanvas(GLOW_SIZE);

  drawBark(bark.ctx, mulberry32(BARK_SEED));
  drawLeaf(leaf.ctx, mulberry32(LEAF_SEED));
  drawPetal(petal.ctx);
  drawGlow(glow.ctx);

  const barkTex = toTexture(bark.canvas);
  barkTex.wrapS = RepeatWrapping;
  barkTex.wrapT = RepeatWrapping;
  const leafTex = toTexture(leaf.canvas);
  const petalTex = toTexture(petal.canvas);
  const glowTex = toTexture(glow.canvas);

  return {
    bark: barkTex,
    leaf: leafTex,
    petal: petalTex,
    glow: glowTex,
    dispose: once(() => {
      barkTex.dispose();
      leafTex.dispose();
      petalTex.dispose();
      glowTex.dispose();
    }),
  };
}
