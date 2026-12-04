# Implementation Plan: 09 Release

## Overview

Capture the screenshots first, then deploy GitHub Pages so the live URL exists, then write the README and the submission draft that embed both, and finish with the full Release_Check and a verified deployment. No file in `src/` changes. All artifacts are in English.

## Tasks

- [x] 1. Screenshot capture
  - [x] 1.1 Write `scripts/capture-media.mjs` and the `capture:media` npm script
    - Reuse the `scripts/verify-webgl.mjs` static server and Playwright launch pattern; viewport 1600 x 900
    - Shot list from design.md (golden-hour, morning, rain, misty-dawn, dusk, night, hud, meadow) with query keys `time`, `weather`, `wind`, `auto`, `mood` as parsed in `src/math/environment.ts`
    - Per shot: fresh page, wait for `#loading.ready` (60 s), `__app.stopLoop()`, 60 `__app.stepFrame` calls at 50 ms from a fixed time, then canvas `toDataURL('image/jpeg', q)` or `page.screenshot` for the HUD shot
    - Lower the JPEG quality from 0.85 to 0.55 in 0.05 steps until each file is at most 256,000 bytes; exit 1 with the shot name on timeout, page error or oversize
    - End with the Property 1 check over every file in `docs/media/` and print name, size and quality
    - _Requirements: 1.1, 1.2, 1.3, 1.4, 1.5_
  - [x] 1.2 Run `npm run capture:media`, inspect the images, and commit `docs/media/*.jpg` with the script
    - Adjust poses or presets only inside the script if a shot is blank or unrepresentative
    - **Property 1: Media size and format invariant**
    - _Requirements: 1.3, 1.4_

- [x] 2. GitHub Pages deployment
  - [x] 2.1 Write `.github/workflows/pages.yml` as specified in design.md
    - Push to `main` and `workflow_dispatch`; Node `lts/*`; `npm ci`, `npm run typecheck`, `npm run test`, `npm run build`, `npm run check:size`
    - `actions/configure-pages`, `actions/upload-pages-artifact` with `path: dist`, deploy job with `needs: build` and `actions/deploy-pages`
    - Permissions `contents: read`, `pages: write`, `id-token: write`; concurrency group `pages`; no Playwright verifier
    - _Requirements: 3.1, 3.2, 3.3, 3.4, 3.5_
  - [x] 2.2 Enable Pages, push, and confirm the deployment
    - `gh api -X POST repos/d-kaneda-hengjiu/little-nature/pages -f build_type=workflow` (use `-X PUT` on 409)
    - Commit the workflow and the task 1 files, push to `main`, `gh run watch` until the run succeeds
    - `curl` https://d-kaneda-hengjiu.github.io/little-nature/ returns 200 and contains `<title>Little Nature</title>` (retry up to 5 minutes)
    - _Requirements: 3.6_

- [x] 3. Checkpoint - Ensure all tests pass, ask the user if questions arise.

- [x] 4. README
  - [x] 4.1 Write `README.md` in English with every section listed in design.md
    - Pitch with Kiroween 2026 Frankenstein, live demo link, hero and gallery images from `docs/media/`
    - Controls, URL parameters, accessibility, tech highlights and budgets, project structure, build and verify commands, Built with Kiro (steering files and the 9 specs), MIT license
    - Take every figure and name from the sources in the design.md fact table; include the actual `check:size` output
    - _Requirements: 2.1, 2.2, 2.3, 2.4_
  - [x] 4.2 Check the README image links
    - Node one-liner that extracts every image path in `README.md` and fails if one is absolute, outside `docs/media/`, or missing
    - **Property 2: README image references resolve**
    - _Requirements: 2.5_

- [x] 5. Write `docs/SUBMISSION.md` in English
  - Frankenstein rationale, what it is, how Kiro was used (steering, 10 specs (01–09 including 04b), property-based tests mapped to EARS requirements, sub-agent orchestration), technical challenges, budgets met, links to the repository and the Pages_Site
  - Only figures from the code, specs or build output; under 800 words
  - _Requirements: 4.1, 4.2_

- [-] 6. Final release check and deployment
  - Run sequentially: `npm run typecheck`, `npm run test`, `npm run build`, `npm run check:size`, `npm run verify:webgl`, `npm run verify:audio`, `npm run verify:budget`; every command exits 0
  - Update any README or SUBMISSION figure that differs from these outputs
  - Commit README, SUBMISSION and any remaining changes, push to `main`, `gh run watch` until success, then repeat the `curl` check from task 2.2
  - _Requirements: 5.1, 5.2, 3.6_

## Notes

- No optional tasks. Tasks 1.2, 2.2 and 6 run Playwright or push to GitHub; the push and Pages enablement are approved external actions.
- `tmp/` stays uncommitted; only `docs/media/*.jpg` holds release images.

## Task Dependency Graph

```json
{
  "waves": [
    { "id": 0, "tasks": ["1.1", "2.1"] },
    { "id": 1, "tasks": ["1.2"] },
    { "id": 2, "tasks": ["2.2"] },
    { "id": 3, "tasks": ["3"] },
    { "id": 4, "tasks": ["4.1", "5"] },
    { "id": 5, "tasks": ["4.2"] },
    { "id": 6, "tasks": ["6"] }
  ]
}
```
