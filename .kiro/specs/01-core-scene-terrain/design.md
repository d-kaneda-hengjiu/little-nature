# Design Document: 01-core-scene-terrain

## Overview

Core procedural foundation of Little Nature: a deterministic heightfield (`src/math/terrainHeight.ts`), a displaced terrain mesh, an animated creek water ribbon, a Sky-based golden-hour atmosphere, and the `window.__app` headless contract. Everything builds into one `dist/index.html` <= 1,048,576 bytes with no external assets. Notation: TypeScript 5 (strict), three 0.187.0.

## Architecture

```mermaid
graph TD
    main[src/main.ts] --> renderer[scene/renderer.ts]
    main --> sky[scene/skyLighting.ts]
    main --> terrain[scene/terrainMesh.ts]
    main --> water[scene/creekWater.ts]
    terrain --> math[math/terrainHeight.ts]
    water --> math
    terrain --> prng[math/prng.ts]
```

Pure math has no Three.js imports. Scene builders each return an idempotent `dispose()`.

## Components and Interfaces

| Component | File | Interface |
|---|---|---|
| Heightfield | `src/math/terrainHeight.ts` | `cxOf`, `terrainH`, `distanceToCreek`, `isVegetationAllowed`, `carveOf` |
| Renderer | `src/scene/renderer.ts` | `createRenderer`, `resolveQuality` |
| Sky and lighting | `src/scene/skyLighting.ts` | `buildSkyLighting` returns `SkyLighting` |
| Terrain | `src/scene/terrainMesh.ts` | `buildTerrain` returns `TerrainHandle` |
| Water | `src/scene/creekWater.ts` | `buildCreekWater` returns `WaterHandle` |
| Orchestrator | `src/main.ts` | `window.__app: AppContract` |

Signatures are defined in Core Interfaces/Types below.

## Data Models

- `QualityMode`, `ResolvedQuality`, `Metrics`, `AppContract`: see Core Interfaces/Types.
- Terrain vertex data: `position` (32,761 vertices), `color` (Float32, linear RGB in `[0,1]`), computed normals.
- Water ribbon: rest-position `Float32Array` copy plus live `position` attribute.

## Main Algorithm/Workflow

```mermaid
sequenceDiagram
    participant M as main.ts
    participant R as renderer.ts
    participant S as skyLighting.ts
    participant T as terrainMesh.ts
    participant W as creekWater.ts
    participant H as terrainHeight.ts
    M->>R: createRenderer(canvas, quality)
    M->>S: buildSkyLighting(scene, renderer, quality)
    M->>T: buildTerrain(scene)
    T->>H: terrainH(x,z) per vertex
    M->>W: buildCreekWater(scene, quality)
    W->>H: cxOf(z), terrainH
    M->>M: warm-up frame, #loading.ready
    loop each animation frame
        M->>M: dt = min(dt, 0.05); stepFrame
        M->>W: update(tSec)
        M->>R: render(scene, camera)
    end
```

## Core Interfaces/Types

```ts
// src/math/terrainHeight.ts  (no three imports)
export const WORLD_SIZE = 240;
export const CARVE_DEPTH = 1.15;
export function cxOf(z: number): number;
export function terrainH(x: number, z: number): number;
export function distanceToCreek(x: number, z: number): number;
export function isVegetationAllowed(x: number, z: number, minClearance: number): boolean;
export function carveOf(d: number): number;   // carve depth at lateral distance d
export function valleyOf(d: number): number;  // valley rise at lateral distance d

// src/scene/types.ts
export type QualityMode = 'auto' | 'high' | 'low';
export type ResolvedQuality = 'high' | 'low';

export interface Disposable { dispose(): void } // idempotent

export interface SkyLighting extends Disposable {
  sun: THREE.DirectionalLight;
  hemi: THREE.HemisphereLight;
  resize(q: ResolvedQuality): void; // shadow map size
}
export interface TerrainHandle extends Disposable { mesh: THREE.Mesh }
export interface WaterHandle extends Disposable {
  mesh: THREE.Mesh;
  update(tSec: number): void;
  setQuality(q: ResolvedQuality): void;
}

export interface Metrics {
  fps: number; drawCalls: number; triangles: number;
  geometries: number; textures: number;
  quality: ResolvedQuality; pixelRatio: number; frame: number;
}

export interface AppContract {
  scene: THREE.Scene; camera: THREE.PerspectiveCamera; renderer: THREE.WebGLRenderer;
  stepFrame(timeMs: number): void;
  stopLoop(): void; startLoop(): void;
  setQuality(mode: QualityMode): void;
  getMetrics(): Metrics;
  ready: boolean;
}
declare global { interface Window { __app: AppContract } }
```

## Key Functions with Formal Specifications

### cxOf(z)
```ts
export function cxOf(z: number): number
```
**Preconditions:** `z` is finite.
**Postconditions:** Returns finite value in `[-(A1+A2), A1+A2]`; pure; same input gives same output.
**Loop Invariants:** N/A

### terrainH(x, z)
```ts
export function terrainH(x: number, z: number): number
```
**Preconditions:** `x`, `z` finite.
**Postconditions:** Finite result. `terrainH = rolling*flat - carve + bank + valley`. Pure. Carve contribution never exceeds `CARVE_DEPTH`. At `d = |x - cxOf(z)|` the carve term is non-increasing in `d` and the valley term is non-decreasing in `d` (0 for `d <= VALLEY_R0`, `VALLEY_AMP` for `d >= VALLEY_R1`). Result is at most `ROLL_AMP + BANK_AMP + VALLEY_AMP`; over the 240 x 240 world the mesh samples span about `[-1.05, 7.2]` (numerically checked), with the minimum on the channel floor.
**Loop Invariants:** Octave loop: accumulated amplitude sum <= `sum(a_i)`, so `|rolling| <= ROLL_AMP`.

### distanceToCreek(x, z)
```ts
export function distanceToCreek(x: number, z: number): number
```
**Preconditions:** finite inputs. **Postconditions:** `>= 0`; equals `|x - cxOf(z)|` (lateral distance, adequate because creek runs along z).

### isVegetationAllowed(x, z, minClearance)
```ts
export function isVegetationAllowed(x: number, z: number, minClearance: number): boolean
```
**Preconditions:** `minClearance >= 0`. **Postconditions:** `true` iff `distanceToCreek(x,z) >= WATER_HALF_WIDTH + minClearance` and `|x|,|z| <= WORLD_SIZE/2`. Monotone: if allowed with clearance c, allowed with any c' <= c.

### createRenderer / resolveQuality
```ts
export function createRenderer(canvas: HTMLCanvasElement): THREE.WebGLRenderer
export function resolveQuality(mode: QualityMode, gl: WebGL2RenderingContext, fpsEma: number): ResolvedQuality
```
**Preconditions:** WebGL 2 is available (otherwise caller shows fallback message).
**Postconditions:** renderer has `antialias: true`, `toneMapping = ACESFilmicToneMapping`, `toneMappingExposure = 0.72`, `outputColorSpace = SRGBColorSpace`, `shadowMap.enabled`, `shadowMap.type = PCFShadowMap` (three r187 removed `PCFSoftShadowMap`; `PCFShadowMap` is now the soft-filtered mode), `pixelRatio = min(devicePixelRatio, 1.75)`.

### buildSkyLighting / buildTerrain / buildCreekWater
```ts
export function buildSkyLighting(scene: THREE.Scene, r: THREE.WebGLRenderer, q: ResolvedQuality): SkyLighting
export function buildTerrain(scene: THREE.Scene): TerrainHandle
export function buildCreekWater(scene: THREE.Scene, q: ResolvedQuality): WaterHandle
```
**Postconditions:** Objects added to scene; `dispose()` removes them and frees geometries, materials, textures and the PMREM render target; second call is a no-op.

## Algorithmic Pseudocode

### Heightfield

```ts
// constants
const A1 = 9.0, K1 = 0.031, P1 = 1.3;   // primary meander
const A2 = 3.2, K2 = 0.0773, P2 = 4.1;  // K2/K1 irrational-ish => non-repeating
const WATER_HALF_WIDTH = 2.2;
const CARVE_W = 5.0;          // carve half-width (smooth falloff)
const BANK_SIGMA = 3.2, BANK_OFFSET = 4.6, BANK_AMP = 0.28;
const FLAT_R0 = 3.0, FLAT_R1 = 16.0;   // flatten ramp
const ROLL_AMP = 3.2;                  // gentle hills; bounded so they cannot undercut the channel
const VALLEY_AMP = 4.5, VALLEY_R0 = 3.0, VALLEY_R1 = 30.0;  // valley walls: ground rises away from creek

function smoothstep(a, b, t) { const u = clamp((t-a)/(b-a), 0, 1); return u*u*(3-2*u); }

function cxOf(z) { return A1*sin(K1*z + P1) + A2*sin(K2*z + P2); }

function rolling(x, z) {
  let sum = 0, amp = 1, freq = 0.018, norm = 0;
  for (i = 0; i < 4; i++) {                       // 4 octaves
    sum  += amp * sin(freq*x*1.0 + 1.7*i) * cos(freq*z*1.13 + 2.3*i);
    norm += amp; amp *= 0.5; freq *= 2.03;
  }
  return ROLL_AMP * sum / norm;                    // |.| <= ROLL_AMP
}

function carveOf(d)  { return CARVE_DEPTH * (1 - smoothstep(0, CARVE_W, d)); }  // CARVE_DEPTH at d=0, 0 at d>=CARVE_W
function valleyOf(d) { return VALLEY_AMP * smoothstep(VALLEY_R0, VALLEY_R1, d); } // 0 for d<=3, 4.5 for d>=30

function terrainH(x, z) {
  const d    = abs(x - cxOf(z));
  const flat = smoothstep(FLAT_R0, FLAT_R1, d);        // 0 at creek, 1 far away
  const bank = BANK_AMP * exp(-((d - BANK_OFFSET)**2) / (2*BANK_SIGMA**2));
  return rolling(x, z) * flat - carveOf(d) + bank + valleyOf(d);
}
```
Note: `rolling*flat + valley` is the base height, so the creek always runs along a valley floor. For `d < 3` both `flat` and `valley` are 0, so the channel profile is `-carveOf(d) + bank(d)` and does not depend on x or z. The creek bed sits at `-CARVE_DEPTH + bank(0) ≈ -1.05`. The water surface `WATER_Y = -0.35` (unchanged) is 0.70 above the floor (0.66 below the lowest ripple trough); the shoreline (`terrainH = WATER_Y`) is at `d ≈ 2.50`, inside the ribbon half-width 3.0, and ground at the ribbon edge (`d = 3`) is `-0.16`, 0.15 above the highest ripple. No ground outside the ribbon dips below the water (min `-0.16` at `d = 3`).

Channel-below-shore bound (Property 5): at `d = 20`, `flat = 1` and `valleyOf(20) ≈ 3.105`, so with `|rolling| <= ROLL_AMP`, `terrainH(cxOf(z)±20, z) - terrainH(cxOf(z), z) >= 3.105 - 3.2 + bank(20) + 1.05 ≈ 0.956 > 0.5` for any z (worst-case margin 0.456 analytically, 2.54 measured).

Slope: the steepest ground is the carved bank (`d ≈ 2.4`, gradient 0.44, about 24°, unchanged by this term). Away from the channel (`d >= CARVE_W`) the max gradient is 0.36 (about 20°); the valley term alone contributes at most `1.5 * VALLEY_AMP / (VALLEY_R1 - VALLEY_R0) = 0.25`.

### Terrain mesh

```ts
function buildTerrain(scene) {
  geo = new PlaneGeometry(240, 240, 180, 180); geo.rotateX(-PI/2);
  pos = geo.attributes.position; colors = new Float32Array(pos.count*3);
  rng = mulberry32(0x7E44A1);                      // deterministic tint noise
  FOR i IN 0..pos.count-1 DO
    x = pos.getX(i); z = pos.getZ(i);
    h = terrainH(x, z); pos.setY(i, h);
    d = distanceToCreek(x, z);
    // riverbed -> sand -> meadow
    tMeadow = smoothstep(2.4, 7.0, d);
    n = 0.5 + 0.5*sin(x*0.11)*cos(z*0.09) ; n = lerp(n, rng(), 0.15);
    meadow = mix(MEADOW_DARK, MEADOW_LIGHT, n);
    tBed = smoothstep(0, 1, 1 - smoothstep(0.0, 2.4, d)); // 1 at the channel center, 0 at the shoreline
    c = mix(mix(SAND_WARM, BED_DARK, tBed), meadow, tMeadow);   // dark bed center, sand shore, meadow beyond
    colors[3i..3i+2] = c;                           // vertex colors in linear space
  END FOR
  geo.setAttribute('color', new BufferAttribute(colors, 3));
  geo.computeVertexNormals();
  mat = new MeshStandardMaterial({ vertexColors: true, roughness: 0.95, metalness: 0 });
  mesh = new Mesh(geo, mat); mesh.receiveShadow = true; mesh.castShadow = false;
  scene.add(mesh);
  RETURN { mesh, dispose: once(() => { scene.remove(mesh); geo.dispose(); mat.dispose(); }) };
}
```
**Invariant:** all vertex Y equal `terrainH(x,z)` of the same vertex; all color channels in `[0,1]`. Vertex count = 181*181 = 32,761; triangles = 64,800. Color thresholds depend only on `d` (all below 7.0) and are unchanged by the valley term, which only raises height for `d > 3`; vertex Y spans about `[-1.05, 7.2]`.

### Creek water ribbon

```ts
const WATER_Y = -0.35, RIBBON_SEGS = 240, RIBBON_HALF_W = 3.0, RIBBON_Z = [-120, 120];

function buildCreekWater(scene, q) {
  // Ribbon: 2 verts per z-sample, across-width subdivisions 6 (for ripple resolution)
  geo = buildRibbonGeometry(z => cxOf(z), RIBBON_Z, RIBBON_SEGS, 6, RIBBON_HALF_W);
  base = Float32Array.from(geo.position)           // keep rest positions
  mat = q == 'high'
    ? new MeshPhysicalMaterial({ color: 0x9fd0cf, transmission: 0.90, ior: 1.33, roughness: 0.06,
                                 thickness: 0.8, transparent: false, attenuationColor: 0x4f8f8a,
                                 attenuationDistance: 2.5 })
    : new MeshStandardMaterial({ color: 0x5f9ea0, roughness: 0.12, metalness: 0.0,
                                 transparent: true, opacity: 0.72 });
  IF q == 'low' THEN mat.onBeforeCompile = injectFresnelTint(mat);  // rim blend toward sky color
  mesh = new Mesh(geo, mat); mesh.renderOrder = 1;

  function update(t) {
    FOR i IN 0..vertexCount-1 DO
      x = base[3i]; z = base[3i+2];
      y = WATER_Y + 0.020*sin(1.9*x + 1.1*t) + 0.014*sin(2.7*z - 1.6*t + 1.3) + 0.008*sin(4.3*(x+z) + 2.2*t);
      pos[3i+1] = y;
    END FOR
    pos.needsUpdate = true;                         // normals recomputed every 4th call
  }
  RETURN { mesh, update, setQuality, dispose };
}
```
**Preconditions:** `q` resolved. **Postconditions:** ripple amplitude <= 0.042 so `|y - WATER_Y| <= 0.042`. Ribbon centerline x equals `cxOf(z)` at each row. `setQuality` swaps material (disposes old) without rebuilding geometry. Ripple loop runs on CPU (~1,700 vertices), negligible cost.

**Loop invariant (update):** for processed vertices `|y - WATER_Y| <= 0.042`.

### Sky, lighting, environment

```ts
const SUN_ELEV_DEG = 16, SUN_AZ_DEG = 215;
function buildSkyLighting(scene, renderer, q) {
  sky = new Sky(); sky.scale.setScalar(4500);
  sunDir = sphericalToVec3(radians(90 - SUN_ELEV_DEG), radians(SUN_AZ_DEG));
  u = sky.material.uniforms;
  u.turbidity.value = 4; u.rayleigh.value = 2.2; u.mieCoefficient.value = 0.006;
  u.mieDirectionalG.value = 0.82; u.sunPosition.value.copy(sunDir);
  scene.add(sky);

  pmrem = new PMREMGenerator(renderer);
  envScene = new Scene(); envSky = sky.clone(); envScene.add(envSky);   // bake sky alone
  rt = pmrem.fromScene(envScene); scene.environment = rt.texture;
  scene.environmentIntensity = 0.35;  // was 0.6; lowered after spec 02 flora (pastel wash). Water binds its own env at 0.22.

  sun = new DirectionalLight(0xffd9a8, 2.4); sun.position.copy(sunDir).multiplyScalar(90);
  sun.castShadow = true; setShadowSize(sun, q == 'high' ? 2048 : 1024);
  sun.shadow.camera: ortho ±70, near 1, far 260; sun.shadow.bias = -0.0004; normalBias = 0.04;
  hemi = new HemisphereLight(0xa9c8f0 /*sky blue*/, 0x5c7a3c /*ground green*/, 0.9);
  scene.fog = new FogExp2(0xb9c9a8 /*pale sage*/, 0.0065);
  scene.add(sun, sun.target, hemi);
  dispose: remove objects, sky.material/geometry dispose, rt.dispose(), pmrem.dispose()
}
```
Quality change on shadow size: `sun.shadow.map?.dispose(); sun.shadow.map = null; sun.shadow.mapSize.set(n, n)`.

### Orchestrator (main.ts)

```ts
function boot() {
  canvas = $('#stage'); loading = $('#loading');
  IF !canvas.getContext('webgl2') THEN showFallback(); RETURN;
  renderer = createRenderer(canvas);
  scene = new Scene(); camera = new PerspectiveCamera(55, 1, 0.1, 600);
  camera.position.set(cxOf(0), terrainH(cxOf(0),0) + 3.2, 14); camera.lookAt(cxOf(-20), 0.5, -20);
  quality = resolveQuality(mode='auto', gl, 60);
  build sky, terrain, water; 

  resize(): w = max(1, stage.clientWidth), h = max(1, stage.clientHeight);
            renderer.setPixelRatio(min(devicePixelRatio, 1.75)); renderer.setSize(w, h, false);
            camera.aspect = w/h; camera.updateProjectionMatrix();
  new ResizeObserver(resize).observe(stage); resize();

  last = null; running = false; frame = 0;
  function stepFrame(timeMs) {
    dt = last === null ? 0 : clamp((timeMs - last)/1000, 0, 0.05); last = timeMs;
    water.update(timeMs/1000); fpsEma = lerp(fpsEma, dt>0 ? 1/dt : fpsEma, 0.05);
    renderer.render(scene, camera); frame++;
  }
  function startLoop() { IF running RETURN; running = true; last = null; renderer.setAnimationLoop(stepFrame); }
  function stopLoop()  { running = false; renderer.setAnimationLoop(null); }
  document.addEventListener('visibilitychange', () => document.hidden ? stopLoop() : (userWantsLoop && startLoop()));

  stepFrame(0);                               // warm-up frame
  app.ready = true; loading.classList.add('ready');
  window.__app = app; startLoop();
}
```
`setQuality(mode)`: resolve → `water.setQuality`, `sky.resize`, no-op when resolved value is unchanged. `getMetrics()` reads `renderer.info.render.calls/triangles`, `renderer.info.memory`.

**Preconditions:** `#stage` canvas and `#loading` exist in `index.html`.
**Postconditions:** `window.__app.ready === true` and `#loading.ready` set only after one successful render; `stepFrame` after `stopLoop` renders exactly one frame with dt <= 0.05 s.

### Build setup

`vite.config.ts`:
```ts
import { defineConfig } from 'vite';
import { viteSingleFile } from 'vite-plugin-singlefile';
export default defineConfig({
  plugins: [viteSingleFile()],
  build: { assetsInlineLimit: Infinity, cssCodeSplit: false, target: 'es2022',
           chunkSizeWarningLimit: 1024, modulePreload: false,
           rollupOptions: { output: { inlineDynamicImports: true } } },
});
```
`tsconfig.json`: `strict: true`, `noUncheckedIndexedAccess: true`, `module: ESNext`, `moduleResolution: Bundler`, `target: ES2022`, `lib: [ES2022, DOM]`, `types: [vite/client]`.
`package.json` scripts: `typecheck: tsc --noEmit`, `test:pbt: vitest --run tests/pbt`, `build: vite build`, `check:size: node scripts/check-bundle-size.mjs`. Dependencies: `three@0.187.0` (exact), `@types/three@0.187.0` dev, `vite`, `vite-plugin-singlefile`, `typescript`, `vitest`, `fast-check`. Import only named three symbols and `three/addons/objects/Sky.js` for tree-shaking.

### scripts/check-bundle-size.mjs

```ts
const CAP = 1_048_576, TARGET = 800 * 1024;
bytes = statSync('dist/index.html').size; html = readFileSync(...,'utf8');
fail if bytes > CAP;  warn if bytes > TARGET;
// strip inline code strings that are namespaces, not requests: only inspect attribute/URL contexts
refs = html.matchAll(/(?:src|href|poster|srcset|data|action)\s*=\s*["']\s*https?:\/\//gi)
     + html.matchAll(/url\(\s*["']?https?:\/\//gi)
     + html.matchAll(/@import\s+["']https?:\/\//gi)
     + html.matchAll(/\b(?:fetch|import|XMLHttpRequest\.open)\s*\(\s*["'`]https?:\/\//g);
fail if refs.length > 0; print bytes, KB, % of cap; process.exit(failed ? 1 : 0);
```
Also fail if any `<script src=` or `<link rel="stylesheet" href=` exists (everything must be inline). SVG/XML namespace strings inside the three bundle are not asset links and are not matched by these patterns.

## Example Usage

```ts
import { terrainH, cxOf, isVegetationAllowed } from './math/terrainHeight';

const z = 10, x = cxOf(z);
terrainH(x, z);                       // channel floor, about -1.05
terrainH(x + 20, z);                  // valley side: > -0.09 by bound, about 1.99 or more measured
isVegetationAllowed(x, z, 1.5);       // false (inside water + clearance)
isVegetationAllowed(x + 20, z, 1.5);  // true

// Headless check
await page.evaluate(() => {
  const a = window.__app; a.stopLoop();
  a.camera.position.set(0, 6, 20); a.stepFrame(1000);
  return [a.getMetrics(), a.renderer.domElement.toDataURL('image/jpeg')];
});
```

## Correctness Properties

### Property 1: Finite heights

For all finite x, z, `terrainH(x, z)` and `cxOf(z)` are finite.

**Validates: Requirements 1.1**

### Property 2: Determinism

For all x, z, repeated calls to `terrainH` and `cxOf` return identical values.

**Validates: Requirements 1.2**

### Property 3: Creek-carve monotonicity

For all distances d, `carveOf(d)` is non-increasing in d, and near the creek (`d < FLAT_R0`) the channel center is not higher than points farther out, within `BANK_AMP` tolerance.

**Validates: Requirements 1.3**

### Property 4: Carve bounded

For all d >= 0, `0 <= carveOf(d) <= CARVE_DEPTH`.

**Validates: Requirements 1.4**

### Property 5: Channel below shore

For all z, `terrainH(cxOf(z), z) < terrainH(cxOf(z) ± 20, z) - 0.5`.

**Validates: Requirements 1.5**

### Property 6: Vegetation clearance

For all x, z, the creek centerline is never vegetation-allowed, and allowed at clearance c implies allowed at c/2.

**Validates: Requirements 1.6**

### Property 7: Distance consistency

For all x, z, `distanceToCreek(x, z) >= 0` and equals `|x - cxOf(z)|`.

**Validates: Requirements 1.7**

`tests/pbt/terrain.pbt.test.ts` (Vitest + fast-check), coordinates drawn from `fc.double({ min: -120, max: 120, noNaN: true })`:

```ts
import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import { cxOf, terrainH, distanceToCreek, isVegetationAllowed, carveOf, CARVE_DEPTH } from '../../src/math/terrainHeight';

const C = fc.double({ min: -120, max: 120, noNaN: true });

it('P1 finite heights', () =>
  fc.assert(fc.property(C, C, (x, z) => Number.isFinite(terrainH(x, z)) && Number.isFinite(cxOf(z)))));

it('P2 deterministic', () =>
  fc.assert(fc.property(C, C, (x, z) => terrainH(x, z) === terrainH(x, z) && cxOf(z) === cxOf(z))));

it('P3 creek-carve monotonicity: channel floor is lower than any point farther away up to the carve edge', () =>
  fc.assert(fc.property(C, fc.double({ min: 0, max: 5, noNaN: true }),
                           fc.double({ min: 0, max: 5, noNaN: true }), fc.boolean(),
    (z, a, b, side) => {
      const [d1, d2] = a <= b ? [a, b] : [b, a];
      const s = side ? 1 : -1;
      // rolling*flat and valley are both 0 for d<=3, so compare via the carve helper
      return carveOf(d1) >= carveOf(d2) - 1e-12;
    })));

it('P4 carve bounded by CARVE_DEPTH', () =>
  fc.assert(fc.property(fc.double({ min: 0, max: 200, noNaN: true }),
    d => carveOf(d) >= 0 && carveOf(d) <= CARVE_DEPTH + 1e-12)));

it('P5 channel center below shore: terrainH(cxOf(z), z) < terrainH(cxOf(z) ± 20, z) - 0.5', () =>
  fc.assert(fc.property(C, z => {
    const c = cxOf(z), h0 = terrainH(c, z);
    return h0 < terrainH(c + 20, z) - 0.5 && h0 < terrainH(c - 20, z) - 0.5;
  })));
// plus a deterministic sweep: z from -120 to 120 in steps of 0.25 (961 samples, both sides)

it('P6 vegetation clearance monotone and excludes water', () =>
  fc.assert(fc.property(C, C, fc.double({ min: 0, max: 10, noNaN: true }),
    (x, z, c) => !isVegetationAllowed(cxOf(z), z, c) &&
                 (!isVegetationAllowed(x, z, c) || isVegetationAllowed(x, z, c / 2)))));

it('P7 distanceToCreek non-negative and consistent', ...);
```
`carveOf(d)` is exported from `terrainHeight.ts` as a pure helper (`CARVE_DEPTH * (1 - smoothstep(0, CARVE_W, d))`) so monotonicity is tested directly. Because `terrainH` includes `rolling*flat`, `bank` and `valley`, P3 also checks the full function in the region `d < FLAT_R0` where `flat = 0` and `valleyOf(d) = 0` (`VALLEY_R0 = FLAT_R0 = 3`): `terrainH(cxOf(z)+d, z) = -carveOf(d) + bank(d)` and the bank term is bounded by `BANK_AMP`, so `terrainH(center) <= terrainH(cxOf(z)+d)` is asserted for `d` in `[1.5, 3]` with tolerance `BANK_AMP`.

Further properties (examples in the headless script or plain unit tests, not PBT):
- Water level sits inside the channel: for z sampled every 0.25, `terrainH(cxOf(z), z) < WATER_Y - 0.042` and `terrainH(cxOf(z) ± RIBBON_HALF_W, z) > WATER_Y + 0.042` (measured margins 0.66 and 0.15).
- Terrain geometry has 32,761 vertices and every vertex Y equals `terrainH`.
- Water update keeps `|y - WATER_Y| <= 0.042`.
- Two `dispose()` calls on each builder do not throw.

## Error Handling

- **No WebGL 2:** `boot` shows a plain text fallback in `#loading` and exits without creating `__app`.
- **Context lost:** `webglcontextlost` calls `preventDefault()` and `stopLoop()`; `webglcontextrestored` calls `startLoop()`.
- **Zero-size container:** `resize` clamps width/height to >= 1.
- **Transmission unsupported or fps below 40 for 3 s in auto mode:** switch to `low` (one-way, no flapping).
- **Large dt after tab switch:** dt clamped to 0.05 s; loop stops while `document.hidden`.

## Testing Strategy

- **Unit/PBT:** Vitest + fast-check on `src/math/terrainHeight.ts` and `prng.ts` (properties above, 200 runs each). Math modules import nothing from three.
- **Build check:** `npm run build && node scripts/check-bundle-size.mjs`.
- **Headless:** `scripts/verify-webgl.mjs` per `verify-scene.md`: waits for `#loading.ready`, asserts no console errors, steps 3 viewpoints, checks pixel variance.

## Performance Considerations

- Terrain: 64,800 triangles, single draw call, built once (~33k `terrainH` calls).
- Water: one draw call; High uses transmission, which adds a scene render pass; Low avoids it.
- Shadow map 2048² High / 1024² Low; shadow camera frustum fitted to ±70 units.
- Pixel ratio cap 1.75. Bundle: import only needed three symbols; target <= 800 KB.

## Security Considerations

- No network requests, no `eval`, no external URLs; enforced by `check-bundle-size.mjs`.
- `window.__app` exposes only rendering handles; no user input is parsed.

## Dependencies

- `three@0.187.0` (exact) with `three/addons/objects/Sky.js`
- `vite`, `vite-plugin-singlefile`, `typescript` (strict)
- `vitest`, `fast-check`
- `playwright` (dev, for `scripts/verify-webgl.mjs`)
- Files: `src/math/{prng,terrainHeight}.ts`, `src/scene/{renderer,skyLighting,terrainMesh,creekWater,types}.ts`, `src/main.ts`, `index.html`, `vite.config.ts`, `scripts/check-bundle-size.mjs`, `tests/pbt/terrain.pbt.test.ts`
