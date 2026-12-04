import { describe, it, expect } from 'vitest';
import {
  CAP,
  TARGET,
  INLINE_CSS_CAP,
  checkBundle,
  inlineCssBytes,
} from '../../scripts/check-bundle-size.mjs';

const CLEAN = '<!doctype html><html><head><style>body{margin:0}</style></head><body><script type="module">console.log(1)</script></body></html>';

describe('checkBundle', () => {
  it('exposes the cap and target budgets', () => {
    expect(CAP).toBe(1_048_576);
    expect(TARGET).toBe(819_200);
  });

  it('passes a clean, small bundle with no errors or warnings', () => {
    expect(checkBundle(CLEAN, 1000)).toEqual({ errors: [], warnings: [] });
  });

  // Requirement 7.1
  it('fails when the bundle is 1,048,577 bytes', () => {
    const { errors } = checkBundle(CLEAN, 1_048_577);
    expect(errors.length).toBeGreaterThan(0);
  });

  it('does not fail at exactly the cap', () => {
    expect(checkBundle(CLEAN, CAP).errors).toEqual([]);
  });

  // Requirement 7.2
  it('warns without failing at 900,000 bytes', () => {
    const { errors, warnings } = checkBundle(CLEAN, 900_000);
    expect(errors).toEqual([]);
    expect(warnings.length).toBeGreaterThan(0);
  });

  // Requirement 7.3
  it.each([
    ['img src', '<img src="https://example.com/a.png">'],
    ['css url()', '<style>body{background:url(https://example.com/bg.png)}</style>'],
  ])('fails on external HTTP(S) reference: %s', (_label, snippet) => {
    const { errors } = checkBundle(`<html><body>${snippet}</body></html>`, 1000);
    expect(errors.length).toBeGreaterThan(0);
  });

  // Requirement 7.4
  it.each([
    ['script src', '<script src="app.js"></script>'],
    ['stylesheet link', '<link rel="stylesheet" href="a.css">'],
  ])('fails on external %s', (_label, snippet) => {
    const { errors } = checkBundle(`<html><head>${snippet}</head></html>`, 1000);
    expect(errors.length).toBeGreaterThan(0);
  });

  it('passes inline SVG with an xmlns namespace string', () => {
    const html =
      '<html><body><svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 1 1"><rect width="1" height="1"/></svg></body></html>';
    expect(checkBundle(html, 1000)).toEqual({ errors: [], warnings: [] });
  });
});

// Spec 07, Requirements 11.5 and 14.3
describe('Inline_CSS cap', () => {
  const withCss = (...bodies: string[]): string =>
    `<html><head>${bodies.map((b) => `<style>${b}</style>`).join('')}</head><body></body></html>`;

  it('exposes a 4,096-byte cap', () => {
    expect(INLINE_CSS_CAP).toBe(4096);
  });

  it('passes at exactly 4,096 bytes', () => {
    const html = withCss('a'.repeat(4096));
    expect(inlineCssBytes(html)).toBe(4096);
    expect(checkBundle(html, 1000).errors).toEqual([]);
  });

  it('fails at 4,097 bytes', () => {
    const html = withCss('a'.repeat(4097));
    expect(inlineCssBytes(html)).toBe(4097);
    expect(checkBundle(html, 1000).errors.length).toBeGreaterThan(0);
  });

  it('sums several <style> elements', () => {
    const html = withCss('a'.repeat(2000), 'b'.repeat(2000), 'c'.repeat(97));
    expect(inlineCssBytes(html)).toBe(4097);
    expect(checkBundle(html, 1000).errors.length).toBeGreaterThan(0);
    expect(checkBundle(withCss('a'.repeat(2048), 'b'.repeat(2048)), 1000).errors).toEqual([]);
  });

  it('counts UTF-8 bytes, not UTF-16 code units', () => {
    // "é" is 2 bytes in UTF-8
    expect(inlineCssBytes(withCss('/*é*/'))).toBe(6);
  });
});
