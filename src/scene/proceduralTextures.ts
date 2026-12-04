/**
 * Procedural canvas textures for foliage and fauna (spec 02, Requirement 6).
 * Everything is drawn in code with a seeded PRNG, so the bundle carries no image assets.
 * Bark 256x256 (tiling), leaf 128x128 alpha card, petal 64x64 (butterflies), glow 64x64, and the
 * 256x128 Flower_Atlas of spec 08.
 */
import { CanvasTexture, RepeatWrapping, SRGBColorSpace } from 'three';
import { ATLAS } from '../math/meadowField';
import { mulberry32 } from '../math/prng';
import { once, type ProceduralTextures } from './types';

const BARK_SIZE = 256;
const LEAF_SIZE = 128;
const PETAL_SIZE = 64;
const GLOW_SIZE = 64;

const BARK_SEED = 0xba4c;
const LEAF_SEED = 0x1eaf;
const ATLAS_SEED = 0xf10a;

type Ctx = CanvasRenderingContext2D;

function makeCanvas(width: number, height = width): { canvas: HTMLCanvasElement; ctx: Ctx } {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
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

// ---------------------------------------------------------------------------
// Flower_Atlas (spec 08, Requirement 8)
// ---------------------------------------------------------------------------

/** Largest radius a head motif may reach from its cell center (cell half-size minus the margin). */
export const FLOWER_HEAD_RADIUS = ATLAS.cellPx / 2 - ATLAS.marginPx; // 28 px
const TAU = Math.PI * 2;

/**
 * Head motifs, drawn around the origin (the cell center) within FLOWER_HEAD_RADIUS (all reach at
 * most about 25.5 px), stroke widths included.
 * Heads are light and mostly neutral: the instance colour multiplies them and gives the hue. Each
 * motif is drawn back to front with darker, lower layers first, which reads as soft shading.
 */
function drawDaisy(ctx: Ctx, rng: () => number): void {
  const n = 14 + Math.floor(rng() * 3); // 14 to 16 petals
  const rot = rng() * TAU;
  for (let layer = 0; layer < 2; layer++) {
    // Layer 0: slightly grey under-petals offset by half a step; layer 1: the white top petals.
    ctx.fillStyle = layer === 0 ? '#dcdcd6' : '#f8f8f5';
    for (let i = 0; i < n; i++) {
      const len = 9.5 + rng() * 1.2; // ellipse ry; tip at 14.5 + ry <= 25.7
      ctx.save();
      ctx.rotate(rot + ((i + (layer === 0 ? 0.5 : 0)) / n) * TAU + (rng() - 0.5) * 0.12);
      ctx.beginPath();
      ctx.ellipse(0, -14.5, 2.5, len, 0, 0, TAU);
      ctx.fill();
      ctx.restore();
    }
  }
  // Soft grey ring at the petal bases, then the yellow disc with a light highlight.
  ctx.fillStyle = 'rgba(170,170,160,0.35)';
  ctx.beginPath();
  ctx.arc(0, 0, 8.5, 0, TAU);
  ctx.fill();
  ctx.fillStyle = '#f0c75a';
  ctx.beginPath();
  ctx.arc(0, 0, 6, 0, TAU);
  ctx.fill();
  ctx.fillStyle = '#f7dc8a';
  ctx.beginPath();
  ctx.arc(-1.5, -1.5, 2.8, 0, TAU);
  ctx.fill();
}

function drawButtercup(ctx: Ctx, rng: () => number): void {
  const rot = rng() * TAU;
  for (let i = 0; i < 5; i++) {
    ctx.save();
    ctx.rotate(rot + (i / 5) * TAU + (rng() - 0.5) * 0.1);
    // Broad rounded petal (reaches 12 + 12 = 24 px) with a darker cupped base and a thin rim.
    ctx.beginPath();
    ctx.ellipse(0, -12, 10, 12, 0, 0, TAU);
    ctx.fillStyle = '#fff6d8';
    ctx.fill();
    ctx.strokeStyle = 'rgba(190,175,135,0.55)';
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.beginPath();
    ctx.ellipse(0, -8, 6, 6.5, 0, 0, TAU);
    ctx.fillStyle = 'rgba(215,200,160,0.35)';
    ctx.fill();
    ctx.restore();
  }
  ctx.fillStyle = '#e0b44a';
  ctx.beginPath();
  ctx.arc(0, 0, 6.5, 0, TAU);
  ctx.fill();
  // Ring of stamen dots.
  ctx.fillStyle = '#f2d27a';
  for (let i = 0; i < 9; i++) {
    const a = (i / 9) * TAU + rng() * 0.3;
    ctx.beginPath();
    ctx.arc(Math.cos(a) * 4.2, Math.sin(a) * 4.2, 1.1, 0, TAU);
    ctx.fill();
  }
}

function drawYarrow(ctx: Ctx, rng: () => number): void {
  const n = 18 + Math.floor(rng() * 7); // 18 to 24 florets
  const golden = Math.PI * (3 - Math.sqrt(5));
  const spread = 19.5; // floret centers within 19.5 + 0.8 jitter, radius <= 4 -> <= 24.3
  // Faint shadow disc under the umbel so it reads as one dome at small size.
  ctx.fillStyle = 'rgba(150,148,138,0.3)';
  ctx.beginPath();
  ctx.arc(0, 1, 22, 0, TAU);
  ctx.fill();
  for (let i = n - 1; i >= 0; i--) {
    // Outer florets first (lower on the dome, darker), center florets last (lighter).
    const t = Math.sqrt((i + 0.5) / n);
    const a = i * golden + rng() * 0.4;
    const d = spread * t + (rng() - 0.5) * 1.6;
    const r = 3 + rng();
    const x = Math.cos(a) * d, y = Math.sin(a) * d;
    const g = Math.round(244 - 34 * t);
    ctx.fillStyle = `rgb(${g},${g - 3},${g - 12})`;
    ctx.beginPath();
    ctx.arc(x, y, r, 0, TAU);
    ctx.fill();
    ctx.fillStyle = 'rgba(175,165,140,0.75)';
    ctx.beginPath();
    ctx.arc(x, y, 0.9, 0, TAU);
    ctx.fill();
  }
}

function drawClover(ctx: Ctx, rng: () => number): void {
  // About 30 teardrop florets in two rings: 18 long outer ones, 12 short inner ones on top.
  const rings: readonly { n: number; dist: number; rx: number; ry: number; fill: string }[] = [
    { n: 18, dist: 15, rx: 3.2, ry: 8.5, fill: '#dad5d0' }, // reaches 23.5
    { n: 12, dist: 9, rx: 3, ry: 6.5, fill: '#f3f1ed' },
  ];
  ctx.fillStyle = 'rgba(160,150,150,0.35)';
  ctx.beginPath();
  ctx.arc(0, 0, 18, 0, TAU);
  ctx.fill();
  for (const ring of rings) {
    const rot = rng() * TAU;
    for (let i = 0; i < ring.n; i++) {
      ctx.save();
      ctx.rotate(rot + (i / ring.n) * TAU + (rng() - 0.5) * 0.15);
      ctx.fillStyle = ring.fill;
      ctx.beginPath();
      ctx.ellipse(0, -ring.dist, ring.rx, ring.ry, 0, 0, TAU);
      ctx.fill();
      // Lighter tip highlight.
      ctx.fillStyle = 'rgba(255,255,255,0.6)';
      ctx.beginPath();
      ctx.ellipse(0, -ring.dist - ring.ry * 0.45, ring.rx * 0.55, ring.ry * 0.35, 0, 0, TAU);
      ctx.fill();
      ctx.restore();
    }
  }
  ctx.fillStyle = '#f7f5f2';
  ctx.beginPath();
  ctx.arc(0, 0, 4.5, 0, TAU);
  ctx.fill();
}

function drawDandelion(ctx: Ctx, rng: () => number): void {
  const n = 38 + Math.floor(rng() * 5); // about 40 seeds
  // Faint halo so the puff keeps a round silhouette when minified.
  ctx.fillStyle = 'rgba(246,246,240,0.22)';
  ctx.beginPath();
  ctx.arc(0, 0, 24.5, 0, TAU);
  ctx.fill();
  ctx.lineCap = 'round';
  ctx.lineWidth = 1.2;
  for (let i = 0; i < n; i++) {
    const a = (i / n) * TAU + (rng() - 0.5) * 0.12;
    const len = 19.5 + rng() * 2.5; // tip center <= 22, tip radius 2.5 -> <= 24.5
    const cx = Math.cos(a), cy = Math.sin(a);
    ctx.strokeStyle = 'rgba(214,214,204,0.9)';
    ctx.beginPath();
    ctx.moveTo(cx * 3, cy * 3);
    ctx.lineTo(cx * len, cy * len);
    ctx.stroke();
    ctx.fillStyle = 'rgba(246,246,240,0.85)';
    ctx.beginPath();
    ctx.arc(cx * len, cy * len, 2.5, 0, TAU);
    ctx.fill();
  }
  ctx.fillStyle = '#cfcfc2';
  ctx.beginPath();
  ctx.arc(0, 0, 3.5, 0, TAU);
  ctx.fill();
}

const HEAD_MOTIFS: readonly ((ctx: Ctx, rng: () => number) => void)[] = [
  drawDaisy,
  drawButtercup,
  drawYarrow,
  drawClover,
  drawDandelion,
];

/**
 * Flower_Atlas: 4 x 2 cells of 64 px. Cells 0 to 4 hold the daisy, buttercup, yarrow, clover and
 * dandelion heads inside a 28 px radius of the cell center (4 px transparent margin), cell 5 is
 * opaque white for the stems, cells 6 and 7 stay transparent. Row 0 is the top of the canvas.
 */
export function drawFlowerAtlas(ctx: Ctx, rng: () => number): void {
  const C = ATLAS.cellPx;
  ctx.clearRect(0, 0, ATLAS.cols * C, ATLAS.rows * C);
  HEAD_MOTIFS.forEach((draw, k) => {
    ctx.save();
    ctx.translate(C * (k % ATLAS.cols) + C / 2, C * Math.floor(k / ATLAS.cols) + C / 2);
    draw(ctx, rng);
    ctx.restore();
  });
  const s = ATLAS.stemCell;
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(C * (s % ATLAS.cols), C * Math.floor(s / ATLAS.cols), C, C);
}

function toTexture(canvas: HTMLCanvasElement): CanvasTexture {
  const tex = new CanvasTexture(canvas);
  tex.colorSpace = SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

/** Draws all five textures. Throws if a 2D canvas context is unavailable. */
export function createProceduralTextures(): ProceduralTextures {
  const bark = makeCanvas(BARK_SIZE);
  const leaf = makeCanvas(LEAF_SIZE);
  const petal = makeCanvas(PETAL_SIZE);
  const glow = makeCanvas(GLOW_SIZE);
  const atlas = makeCanvas(ATLAS.cols * ATLAS.cellPx, ATLAS.rows * ATLAS.cellPx);

  drawBark(bark.ctx, mulberry32(BARK_SEED));
  drawLeaf(leaf.ctx, mulberry32(LEAF_SEED));
  drawPetal(petal.ctx);
  drawGlow(glow.ctx);
  drawFlowerAtlas(atlas.ctx, mulberry32(ATLAS_SEED));

  const barkTex = toTexture(bark.canvas);
  barkTex.wrapS = RepeatWrapping;
  barkTex.wrapT = RepeatWrapping;
  const leafTex = toTexture(leaf.canvas);
  const petalTex = toTexture(petal.canvas);
  const glowTex = toTexture(glow.canvas);
  const atlasTex = toTexture(atlas.canvas);

  return {
    bark: barkTex,
    leaf: leafTex,
    petal: petalTex,
    glow: glowTex,
    flowerAtlas: atlasTex,
    dispose: once(() => {
      barkTex.dispose();
      leafTex.dispose();
      petalTex.dispose();
      glowTex.dispose();
      atlasTex.dispose();
    }),
  };
}
