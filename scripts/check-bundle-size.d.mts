export declare const CAP: number;
export declare const TARGET: number;
export declare const INLINE_CSS_CAP: number;
export declare function inlineCssBytes(html: string): number;
export declare function checkBundle(
  html: string,
  bytes: number,
): { errors: string[]; warnings: string[] };
