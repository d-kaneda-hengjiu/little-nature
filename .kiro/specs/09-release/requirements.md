# Requirements Document

## Introduction

Spec 09 prepares Little Nature for public release and the Kiroween 2026 submission (category Frankenstein). It adds an English README with screenshots, a deterministic screenshot capture script, a GitHub Pages deployment through GitHub Actions, and an English submission draft. It changes no runtime code in `src/`.

Repository: https://github.com/d-kaneda-hengjiu/little-nature (public, default branch `main`). Live URL: https://d-kaneda-hengjiu.github.io/little-nature/.

## Glossary

- **App**: the single-file build `dist/index.html` produced by `npm run build`.
- **README**: the file `README.md` at the repository root.
- **Capture_Script**: the Node script `scripts/capture-media.mjs`.
- **Media_Set**: the JPG screenshots under `docs/media/` written by the Capture_Script.
- **Pages_Workflow**: the GitHub Actions workflow `.github/workflows/pages.yml`.
- **Pages_Site**: the GitHub Pages site at https://d-kaneda-hengjiu.github.io/little-nature/.
- **Submission_Draft**: the file `docs/SUBMISSION.md`.
- **Release_Check**: the sequential run of `npm run typecheck`, `npm run test`, `npm run build`, `npm run check:size`, `npm run verify:webgl`, `npm run verify:audio` and `npm run verify:budget`.

## Requirements

### Requirement 1: Screenshot capture

**User Story:** As a maintainer, I want reproducible screenshots, so that the README shows the real App.

#### Acceptance Criteria

1. THE Capture_Script SHALL serve `dist/index.html` from a local static server in the same way as `scripts/verify-webgl.mjs` and load the App in headless Chromium through Playwright.
2. WHEN the Capture_Script loads a shot, THE Capture_Script SHALL pass the shot's environment through URL query parameters, wait for `#loading.ready`, stop the loop and render through `window.__app.stepFrame` with fixed times.
3. THE Capture_Script SHALL write 6 to 8 JPG files to `docs/media/` covering default golden hour, morning, rain, dusk or mist, night, HUD open and a meadow close-up.
4. THE Media_Set SHALL contain only JPG files of at most 256,000 bytes each.
5. IF a shot fails to reach `#loading.ready` within 60 s or exceeds 256,000 bytes at the lowest allowed quality, THEN THE Capture_Script SHALL exit with a non-zero code and name the shot.

### Requirement 2: README

**User Story:** As a visitor or judge, I want an accurate English README, so that I understand and can run the project.

#### Acceptance Criteria

1. THE README SHALL contain, in English: a pitch naming the Kiroween 2026 category Frankenstein, the Pages_Site link, the Media_Set images, controls, URL parameters, accessibility, tech highlights and budgets, project structure, build and verify commands, the Kiro specs and steering used, and the MIT license.
2. THE README SHALL list controls as: passive by default, drag to look, WASD to walk, the HUD chip "Settings", and the keys Space, M, Q, 1-3, B and Esc, with each key's effect taken from `src/ui/hud.ts` and `src/math/hudMath.ts`.
3. THE README SHALL list the URL parameters time (dawn, morning, noon, golden-hour, dusk, night, or hours 0 to 23.9999), weather (clear, overcast, mist, rain), wind (0 to 1), auto (off, day-cycle, real-clock) and the 6 moods, with names taken from the source code.
4. THE README SHALL state only figures present in the code, specs or build output, including three 0.187.0, the 800,000 / 260,000 triangle budgets, the 0.85 audio ceiling and the bundle size limit of 1,048,576 bytes.
5. THE README SHALL reference every Media_Set image by a relative path under `docs/media/`.

### Requirement 3: GitHub Pages deployment

**User Story:** As a maintainer, I want every push to `main` to deploy the App, so that the live demo stays current.

#### Acceptance Criteria

1. WHEN a commit is pushed to `main` or the workflow is dispatched manually, THE Pages_Workflow SHALL run `npm ci`, `npm run typecheck`, `npm run test`, `npm run build` and `npm run check:size` on a Node LTS runner.
2. WHEN all Pages_Workflow build steps pass, THE Pages_Workflow SHALL upload `dist/` with `actions/upload-pages-artifact` and deploy the artifact with `actions/deploy-pages`.
3. THE Pages_Workflow SHALL declare only the permissions `contents: read`, `pages: write` and `id-token: write`, and a concurrency group for Pages.
4. THE Pages_Workflow SHALL run no Playwright verifier.
5. IF any Pages_Workflow build step fails, THEN THE Pages_Workflow SHALL skip the deploy job.
6. WHEN the Pages_Workflow deployment completes, THE Pages_Site SHALL answer HTTP 200 with a body containing `<title>Little Nature</title>`.

### Requirement 4: Submission draft

**User Story:** As the author, I want a factual submission draft, so that I can submit to Kiroween quickly.

#### Acceptance Criteria

1. THE Submission_Draft SHALL contain, in English, the Frankenstein category rationale, a description of the App, how Kiro was used (10 specs (01–09 including 04b), steering files, property-based tests mapped to EARS requirements, sub-agent orchestration), technical challenges, the budgets met and links to the repository and the Pages_Site.
2. THE Submission_Draft SHALL state only figures present in the code, specs or build output.

### Requirement 5: Release check

**User Story:** As a maintainer, I want one final gate, so that the released build is verified.

#### Acceptance Criteria

1. WHEN all release files are written and before the release commit is pushed, THE Release_Check SHALL run its commands sequentially and finish with exit code 0 for every command.
2. WHEN the release commit is pushed to `main`, THE Pages_Workflow run for that commit SHALL conclude with success and the Pages_Site SHALL satisfy Requirement 3.6.
