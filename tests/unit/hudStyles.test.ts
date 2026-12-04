// Static checks on the HUD styles in index.html (spec 07-hud-controls).
// Validates: Requirements 10.5, 10.7, 11.1, 11.2, 11.3, 11.4, 11.5
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { INLINE_CSS_CAP, inlineCssBytes } from '../../scripts/check-bundle-size.mjs';

const html = readFileSync(resolve(__dirname, '../../index.html'), 'utf8');
const css = [...html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style\s*>/gi)]
  .map((m) => m[1] ?? '')
  .join('\n')
  .replace(/\/\*[\s\S]*?\*\//g, '');

interface Rule {
  selector: string;
  body: string;
  media: string | null;
}

/** Minimal CSS rule splitter: handles flat rules and one level of @media nesting. */
function parseRules(src: string): Rule[] {
  const rules: Rule[] = [];
  let i = 0;
  const readBlock = (start: number): number => {
    let depth = 0;
    for (let j = start; j < src.length; j++) {
      if (src[j] === '{') depth++;
      else if (src[j] === '}' && --depth === 0) return j;
    }
    throw new Error('unbalanced braces in inline CSS');
  };
  while (i < src.length) {
    const open = src.indexOf('{', i);
    if (open < 0) break;
    const prelude = src.slice(i, open).trim();
    const close = readBlock(open);
    const inner = src.slice(open + 1, close);
    if (prelude.startsWith('@media')) {
      for (const r of parseRules(inner)) rules.push({ ...r, media: prelude });
    } else {
      rules.push({ selector: prelude, body: inner.trim(), media: null });
    }
    i = close + 1;
  }
  return rules;
}

function declarations(body: string): Array<[string, string]> {
  return body
    .split(';')
    .map((d) => d.trim())
    .filter((d) => d.includes(':'))
    .map((d) => {
      const k = d.indexOf(':');
      return [d.slice(0, k).trim().toLowerCase(), d.slice(k + 1).trim()];
    });
}

const rules = parseRules(css);
const hudRules = rules.filter((r) => r.selector.includes('#hud'));
const hudDecls = hudRules.flatMap((r) => declarations(r.body));

/** Palette RGB triples. The light tones may appear at any alpha; the dark surface needs a in [0.5, 0.8]. */
const LIGHT = new Map([
  ['eef2e6', [238, 242, 230]],
  ['b7d3a0', [183, 211, 160]],
  ['f3e7c4', [243, 231, 196]],
]);
const SURFACE = [24, 30, 22];

function isPaletteColor(token: string): boolean {
  const t = token.toLowerCase().replace(/\s+/g, '');
  const hex = /^#([0-9a-f]{6})$/.exec(t);
  if (hex) return LIGHT.has(hex[1]!);
  const rgba = /^rgba?\((\d+),(\d+),(\d+)(?:,([\d.]+))?\)$/.exec(t);
  if (!rgba) return false;
  const rgb = [Number(rgba[1]), Number(rgba[2]), Number(rgba[3])];
  const a = rgba[4] === undefined ? 1 : Number(rgba[4]);
  const same = (p: number[]) => p.every((v, k) => v === rgb[k]);
  if (same(SURFACE)) return a >= 0.5 && a <= 0.8;
  return [...LIGHT.values()].some(same);
}

const COLOR_TOKEN = /#[0-9a-fA-F]{3,8}\b|rgba?\([^)]*\)|hsla?\([^)]*\)/g;
const NAMED_COLOR = /\b(?:red|lime|magenta|fuchsia|cyan|aqua|yellow|orange|blue|green|white|black)\b/i;

describe('HUD styles in index.html', () => {
  it('has HUD rules in the inline <style>', () => {
    expect(hudRules.length).toBeGreaterThan(0);
  });

  it('shows a 2 px solid #f3e7c4 outline with 2 px offset on :focus-visible (10.5)', () => {
    const focus = hudRules.filter((r) => r.selector.includes(':focus-visible'));
    expect(focus.length).toBeGreaterThan(0);
    const d = new Map(focus.flatMap((r) => declarations(r.body)));
    expect(d.get('outline')?.toLowerCase().split(/\s+/).sort()).toEqual(['#f3e7c4', '2px', 'solid']);
    expect(d.get('outline-offset')).toBe('2px');
  });

  it('renders #hud text in #eef2e6 at >= 13 px with the system-ui stack (10.7)', () => {
    const root = new Map(
      hudRules.filter((r) => r.selector === '#hud' && !r.media).flatMap((r) => declarations(r.body)),
    );
    expect(root.get('color')?.toLowerCase()).toBe('#eef2e6');
    const font = root.get('font') ?? '';
    expect(font).toMatch(/system-ui,\s*-apple-system,\s*sans-serif/);
    for (const [k, v] of hudDecls) {
      if (k !== 'font' && k !== 'font-size') continue;
      if (/^inherit$/i.test(v)) continue;
      const px = /(\d+(?:\.\d+)?)px/.exec(v);
      expect(px, `font size for "${k}: ${v}"`).not.toBeNull();
      expect(Number(px![1])).toBeGreaterThanOrEqual(13);
    }
  });

  it('uses only palette colors in #hud rules (11.1)', () => {
    for (const [k, v] of hudDecls) {
      for (const token of v.match(COLOR_TOKEN) ?? []) {
        expect(isPaletteColor(token), `${k}: ${token}`).toBe(true);
      }
      if (/color|background|border|outline|fill|stroke|shadow/.test(k)) {
        expect(NAMED_COLOR.test(v), `${k}: ${v}`).toBe(false);
      }
    }
  });

  it('animates only opacity with a 0.6 s ease, and has no keyframes or transform animation (11.2)', () => {
    expect(css).not.toMatch(/@keyframes/i);
    const transitions = hudDecls.filter(([k]) => k === 'transition' || k.startsWith('transition-'));
    expect(transitions.length).toBeGreaterThan(0);
    for (const [k, v] of transitions) {
      const clean = v.replace(/!important/i, '').trim();
      if (clean === 'none') continue;
      expect(k).toBe('transition');
      for (const part of clean.split(',')) {
        expect(part.trim().split(/\s+/)[0], `transition: ${v}`).toBe('opacity');
      }
    }
    const root = new Map(
      hudRules.filter((r) => r.selector === '#hud' && !r.media).flatMap((r) => declarations(r.body)),
    );
    expect(root.get('transition')).toMatch(/^opacity\s+(?:0?\.6s)\s+ease$/);
    for (const [k] of hudDecls) {
      expect(k.startsWith('animation'), k).toBe(false);
    }
    for (const r of hudRules) {
      expect(r.body, r.selector).not.toMatch(/filter\s*:\s*[^;]*blur/i);
    }
  });

  it('disables HUD transitions under prefers-reduced-motion: reduce (11.3)', () => {
    const reduced = rules.filter((r) => r.media && /prefers-reduced-motion\s*:\s*reduce/.test(r.media));
    const hudReduced = reduced.filter((r) => r.selector.split(',').some((s) => s.trim() === '#hud'));
    expect(hudReduced.length).toBeGreaterThan(0);
    const sel = hudReduced.map((r) => r.selector).join(',');
    expect(sel).toMatch(/#hud\s+\*/);
    for (const r of hudReduced) {
      const t = new Map(declarations(r.body)).get('transition');
      expect(t?.replace(/\s+/g, '')).toMatch(/^(?:none|0s)(?:!important)?$/);
    }
  });

  it('uses no backdrop-filter (11.4)', () => {
    expect(css).not.toMatch(/backdrop-filter/i);
  });

  it('keeps Inline_CSS at or below 4,096 bytes (11.5)', () => {
    expect(INLINE_CSS_CAP).toBe(4096);
    expect(inlineCssBytes(html)).toBeLessThanOrEqual(INLINE_CSS_CAP);
  });
});
