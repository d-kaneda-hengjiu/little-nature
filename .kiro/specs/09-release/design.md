# Design Document: 09 Release

## Overview

Spec 09 ships what specs 01 to 08 built. It adds four artifacts and touches no file in `src/`:

| Artifact | Purpose |
| --- | --- |
| `scripts/capture-media.mjs` | Deterministic Playwright capture of the Media_Set into `docs/media/*.jpg` |
| `.github/workflows/pages.yml` | Build, test and deploy `dist/` to GitHub Pages on push to `main` |
| `README.md` | English project page with pitch, live link, screenshots and reference sections |
| `docs/SUBMISSION.md` | English Kiroween 2026 submission draft (category Frankenstein) |

Order: capture script and media first, then the workflow and Pages enablement so the live URL exists, then README and submission, then the Release_Check and the final push.

## Architecture

```mermaid
flowchart LR
  B[npm run build] --> D[dist/index.html]
  D --> C[capture-media.mjs<br/>static server + Playwright]
  C --> M[docs/media/*.jpg]
  M --> R[README.md]
  P[push to main] --> W[pages.yml]
  W --> A[upload-pages-artifact dist/]
  A --> X[deploy-pages]
  X --> S[Pages_Site]
  S --> R
  S --> SUB[docs/SUBMISSION.md]
```

## Components and Interfaces

### Capture_Script (`scripts/capture-media.mjs`)

- Reuses the `scripts/verify-webgl.mjs` pattern: `node:http` server on `127.0.0.1` with an ephemeral port that serves `dist/index.html` for `/` and `/index.html`, Playwright `chromium.launch()` with the same SwiftShader-friendly flags, viewport 1600 x 900.
- Fails early with a message if `dist/index.html` is missing (`npm run build` first).
- Shot list (names are file names in `docs/media/`):

| File | Query | Extra |
| --- | --- | --- |
| `golden-hour.jpg` | none (default `golden-calm`) | |
| `morning.jpg` | `?time=morning` | |
| `rain.jpg` | `?mood=soft-rain` | |
| `misty-dawn.jpg` | `?mood=misty-dawn` | |
| `dusk.jpg` | `?time=dusk` | |
| `night.jpg` | `?mood=quiet-night` | |
| `hud.jpg` | none | open the HUD panel through the "Settings" chip, then page screenshot |
| `meadow.jpg` | none | camera 4.5 units back from the densest Flower_Drift (most High wildflowers within 3 units), eye 1.2 above `terrainH`, looking at the drift centre (about 15° down), first of 16 headings with an allowed camera spot and no trunk within 3 units of the view ray. Changed in task 1.2: `meadow-tussock` (30° down, eye 0.9) showed only blades, and the spec 08 `meadow-drift` pose (point 16, eye 1.2, 8° down across the band) framed a trunk and no flowers |

  The exact query keys and values come from `parseEnvironmentQuery` in `src/math/environment.ts`. If a key name differs from the table, the script follows the source.
- Per shot: open a fresh page, `waitForSelector('#loading.ready', { timeout: 60_000 })`, call `__app.stopLoop()`, then call `__app.stepFrame(t)` for 60 frames at 50 ms steps from a fixed `t` so the environment and the glide settle. Canvas shots use `renderer.domElement.toDataURL('image/jpeg', q)` in the same task as the last `stepFrame`. The HUD shot uses `page.screenshot({ type: 'jpeg', quality: q })` so the DOM overlay is included.
- Size control: start at `q = 0.85` and lower it in 0.05 steps to 0.55 until the JPG is at most 256,000 bytes. If the file is still too large at 0.55, exit with code 1 and name the shot.
- After all shots: check every file in `docs/media/` (JPEG magic `FF D8 FF`, size at most 256,000) and print `name size quality`.
- New npm script: `"capture:media": "npm run build && node scripts/capture-media.mjs"`.

### Pages_Workflow (`.github/workflows/pages.yml`)

```yaml
name: Deploy to GitHub Pages
on:
  push:
    branches: [main]
  workflow_dispatch:
permissions:
  contents: read
  pages: write
  id-token: write
concurrency:
  group: pages
  cancel-in-progress: false
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with: { node-version: lts/*, cache: npm }
      - run: npm ci
      - run: npm run typecheck
      - run: npm run test
      - run: npm run build
      - run: npm run check:size
      - uses: actions/configure-pages@v5
      - uses: actions/upload-pages-artifact@v3
        with: { path: dist }
  deploy:
    needs: build
    runs-on: ubuntu-latest
    environment:
      name: github-pages
      url: ${{ steps.deployment.outputs.page_url }}
    steps:
      - id: deployment
        uses: actions/deploy-pages@v4
```

- `needs: build` skips the deploy job on any failed build step (Requirement 3.5).
- No Playwright step. `npm ci` installs the `playwright` package but no browsers are downloaded or run (Requirement 3.4). If `npm ci` triggers a browser download, set `PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1` on the job.
- The App is a single file with zero external requests, so the `/little-nature/` sub-path needs no Vite `base` change.
- Pages enablement (one time): `gh api -X POST repos/d-kaneda-hengjiu/little-nature/pages -f build_type=workflow`. A 409 response means Pages already exists; then use `-X PUT` with the same field.
- Deployment check: `gh run watch` on the run for the pushed commit, then `curl -sSf https://d-kaneda-hengjiu.github.io/little-nature/` must return 200 and contain `<title>Little Nature</title>`. Allow up to 5 minutes of retries for the Pages CDN.

### README (`README.md`)

Sections, in order: title and one-line pitch; live demo link; hero image `docs/media/golden-hour.jpg` and a gallery of the other shots; "Why" (Frankenstein: demoscene-grade procedural WebGL/DSP fused with Attention Restoration Theory soft fascination, prospect-refuge framing, mid-range fractal dimension D 1.3 to 1.5, 1/f audio); Controls; URL parameters; Accessibility; Tech highlights and budgets; Project structure; Build and verify; Built with Kiro; License (MIT).

Fact sources (no invented numbers):

| Fact | Source |
| --- | --- |
| Keys Space, M, Q, 1-3, B, Esc and their actions | `KEY_ACTIONS` in `src/math/hudMath.ts`, labels in `src/ui/hud.ts` |
| Drag look and WASD walk | `src/math/manualCamera.ts`, spec 05 |
| Time presets and hours | `TimePreset`, `TIME_PRESET_HOURS` in `src/math/environment.ts` |
| Weather, wind, auto, moods | `WeatherPreset`, `AutoMode`, `MOODS`, query parser in `src/math/environment.ts` |
| Triangle budgets 800,000 / 260,000 and draw calls 32 / 20 | `TRIANGLE_BUDGET`, `DRAW_CALL_BUDGET` in `scripts/verify-webgl.mjs` |
| Audio ceiling 0.85 and layer budgets | `MASTER_CEILING`, `WIND_BUDGET`, `CREEK_BUDGET`, `BIRD_BUDGET` in `src/math/audioMath.ts` |
| Bundle limit and actual size | `scripts/check-bundle-size.mjs` and `npm run check:size` output |
| Grass and flower counts | spec 08 mesh census in `scripts/verify-webgl.mjs` |
| Reduced motion, keyboard, aria | spec 03 Window_View, `src/ui/hud.ts` attributes |
| Spec list | `.kiro/specs/*` directory names and their requirements introductions |

### Submission_Draft (`docs/SUBMISSION.md`)

Sections: Title and links (repository, Pages_Site); Category: Frankenstein and the rationale; What it is; How Kiro was used (steering files in `.kiro/steering/`, 9 specs 01 to 08 plus 04b with requirements, design and tasks, property-based tests in `tests/pbt/` mapped to EARS acceptance criteria, sub-agent orchestration for spec phases and task execution); Technical challenges (single-file budget, zero assets, synthesized audio under a hard ceiling, stable frame budgets on Low hardware, deterministic headless verification); Budgets met (figures from the `check:size`, `verify:webgl` and `verify:audio` outputs of the Release_Check). Under 800 words.

## Data Models

The Capture_Script shot record:

```ts
interface Shot {
  name: string;            // file name without extension
  query: string;           // '' or '?key=value&...'
  mode: 'canvas' | 'page'; // toDataURL or page.screenshot
  prepare?: (page) => Promise<void>; // open HUD or set the meadow pose
}
```

## Error Handling

- Missing `dist/index.html`: Capture_Script prints `run npm run build first` and exits 1.
- `#loading.ready` timeout, page error or console error: exit 1 with the shot name.
- Oversize JPG at quality 0.55: exit 1 with the shot name and size.
- Pages API 409 on POST: switch to PUT. Workflow failure: read `gh run view --log-failed`, fix, push again.
- Pages_Site not 200 after 5 minutes: report the failure and stop.

## Correctness Properties

*A property is a characteristic or behavior that should hold true across all valid executions of a system-essentially, a formal statement about what the system should do. Properties serve as the bridge between human-readable specifications and machine-verifiable correctness guarantees.*

These properties are invariants over the release files. They are checked by the Capture_Script and by a link check during the README task, not by fast-check, because they have no generated input space.

### Property 1: Media size and format invariant

For any file in `docs/media/`, the file starts with the JPEG magic bytes `FF D8 FF` and its size is at most 256,000 bytes.

**Validates: Requirements 1.4**

### Property 2: README image references resolve

For any image reference in `README.md`, the path is relative, lies under `docs/media/`, and the file exists.

**Validates: Requirements 2.5**

## Testing Strategy

- No new Vitest or fast-check tests. The existing `npm run test` suite must stay green.
- Property 1 runs at the end of every Capture_Script run.
- Property 2 runs as a one-line Node check over the README image links in task 4.
- The Pages_Workflow is checked by one real run and the `curl` check (integration).
- The Release_Check in the final task runs every existing gate, including the slow Playwright verifiers.
