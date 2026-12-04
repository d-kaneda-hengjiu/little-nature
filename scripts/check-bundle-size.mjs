#!/usr/bin/env node
// Bundle size and self-containment check for dist/index.html.
// Usage: node scripts/check-bundle-size.mjs [path]   (default: dist/index.html)
import { readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const CAP = 1_048_576;
export const TARGET = 800 * 1024; // 819,200
/** Cap on the summed UTF-8 size of every <style> body (spec 07, Requirement 11.5). */
export const INLINE_CSS_CAP = 4096;
/**
 * UTF-8 byte count of the bodies of every <style> element, summed.
 * @param {string} html
 * @returns {number}
 */
export function inlineCssBytes(html) {
  let total = 0;
  for (const m of html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style\s*>/gi)) {
    total += Buffer.byteLength(m[1] ?? '', 'utf8');
  }
  return total;
}

/** Patterns for external asset references. Namespace strings such as
 *  xmlns="http://www.w3.org/2000/svg" are not matched. */
const EXTERNAL_PATTERNS = [
  { name: 'attribute', re: /\b(?:src|href|poster|srcset|data|action)\s*=\s*["']\s*https?:\/\//gi },
  { name: 'url()', re: /url\(\s*["']?\s*https?:\/\//gi },
  { name: '@import', re: /@import\s+(?:url\(\s*)?["']?\s*https?:\/\//gi },
  { name: 'call', re: /\b(?:fetch|import|XMLHttpRequest\.open)\s*\(\s*["'`]\s*https?:\/\//g },
];

/**
 * Pure check of a built HTML document.
 * @param {string} html
 * @param {number} bytes
 * @returns {{ errors: string[], warnings: string[] }}
 */
export function checkBundle(html, bytes) {
  /** @type {string[]} */
  const errors = [];
  /** @type {string[]} */
  const warnings = [];

  if (bytes > CAP) {
    errors.push(`bundle is ${bytes} bytes, exceeds cap of ${CAP} bytes`);
  } else if (bytes > TARGET) {
    warnings.push(`bundle is ${bytes} bytes, above target of ${TARGET} bytes`);
  }

  const css = inlineCssBytes(html);
  if (css > INLINE_CSS_CAP) {
    errors.push(`inline CSS is ${css} bytes, exceeds cap of ${INLINE_CSS_CAP} bytes`);
  }
  for (const { name, re } of EXTERNAL_PATTERNS) {
    for (const m of html.matchAll(re)) {
      errors.push(`external ${name} reference at offset ${m.index}: ${m[0]}`);
    }
  }

  for (const m of html.matchAll(/<script\b[^>]*\bsrc\s*=/gi)) {
    errors.push(`external <script src> at offset ${m.index}`);
  }
  for (const m of html.matchAll(/<link\b[^>]*>/gi)) {
    const tag = m[0];
    if (/\brel\s*=\s*["']?[^"'>]*\bstylesheet\b/i.test(tag) && /\bhref\s*=/i.test(tag)) {
      errors.push(`external <link rel="stylesheet" href> at offset ${m.index}`);
    }
  }

  return { errors, warnings };
}

function main() {
  const file = resolve(process.argv[2] ?? 'dist/index.html');
  let bytes;
  let html;
  try {
    bytes = statSync(file).size;
    html = readFileSync(file, 'utf8');
  } catch (err) {
    console.error(`check-bundle-size: cannot read ${file}: ${err instanceof Error ? err.message : err}`);
    process.exit(1);
  }
  const { errors, warnings } = checkBundle(html, bytes);
  const kb = (bytes / 1024).toFixed(1);
  const pct = ((bytes / CAP) * 100).toFixed(1);
  console.log(`${file}: ${bytes} bytes (${kb} KB, ${pct}% of ${CAP}-byte cap)`);
  console.log(`inline CSS: ${inlineCssBytes(html)} bytes (cap ${INLINE_CSS_CAP} bytes)`);
  for (const w of warnings) console.warn(`WARN: ${w}`);
  for (const e of errors) console.error(`ERROR: ${e}`);
  if (errors.length > 0) process.exit(1);
  console.log('check-bundle-size: OK');
}

const invokedDirectly =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (invokedDirectly) main();
