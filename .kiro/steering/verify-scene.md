---
inclusion: manual
---

# On-Demand Visual and Bundle Verification (/verify-scene)

When invoked, run these steps in order:

1. Run `npm run typecheck` and `npm run test:pbt`. Fix failures before building.
2. Run `npm run build` and `node scripts/check-bundle-size.mjs`. Confirm `dist/index.html` is <= 1,048,576 bytes with zero external `http(s)://` asset references.
3. Run `node scripts/verify-webgl.mjs` (headless Chrome, GPU with SwiftShader fallback). It must:
   - Serve `dist/index.html` locally and wait for `#loading.ready`.
   - Assert zero `console.error`, zero `pageerror`, and zero WebGL or GLSL compile warnings.
   - Stop the loop, step `window.__app.stepFrame(t)` across 3 viewpoints, and capture `canvas.toDataURL('image/jpeg')` inside the same `page.evaluate()` call.
   - Verify frames are not solid black or white (pixel variance above threshold). Log `renderer.info.render.calls` and `triangles`.
4. Report metrics concisely. If a check fails, propose minimal atomic fixes.
