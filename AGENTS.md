# Repository Guidelines

## Product and Source-of-Truth Documents

GitHub Activity Graph is a self-hosted HTTP service that renders SVG contribution
cards for a single pinned GitHub account so they can be embedded in a profile
README. It is not a public multi-user graph-as-a-service: the GitHub username
and token come strictly from the server environment, and `/graph` and `/streak`
ignore any `?username=` parameter so callers cannot spend the host's GitHub API
quota.

The service exposes four routes:

- `GET /graph`: 840×320 SVG line chart over a recent contribution window.
- `GET /streak`: 840×280 SVG streak rail over the account's full contribution
  history, displaying current streak, longest streak, lifetime total, jade day
  ticks, and dimension-line calipers.
- `GET /`: HTML preview workbench for both cards with window, theme, border
  toggles, and copyable Markdown snippets.
- `GET /health`: JSON health check returning `{ "ok": true }`.

Use these documents as the detailed sources of truth:

- `README.md`: local setup, GitHub classic PAT requirements, query parameters,
  Docker profiles, caching behavior, and VPS deployment bootstrap.
- `DESIGN.md`: visual system, palette roles, typography, card geometry, layout,
  motion/reduced-motion behavior, hover scope cursor, and banned anti-patterns.

Keep this file as the canonical day-to-day engineering guide. Update it when
repository structure, commands, or cross-cutting invariants change rather than
allowing agent-specific instructions to drift.

## Repository Structure

This is a single-package Bun + TypeScript ESM project (`"type": "module"`).
Bun runs `src/*.ts` directly: there is no compile step and no `dist/`. `bun.lock`
is the only package-manager lockfile, and `packageManager` in `package.json`
pins the Bun version used locally, in CI, and in the Docker image.

- `src/server.ts`: process entrypoint that relies on Bun's automatic `.env`
  loading, warns when credentials are missing, serves `createApp()` with
  `Bun.serve` (explicit `idleTimeout`), and drains in-flight requests on
  `SIGTERM`/`SIGINT`.
- `src/app.ts`: Hono application factory (`createApp`), environment config
  reader (`readConfig`), query-parameter parsing and clamping, SVG response
  headers, and sanitized error logging (`formatSanitizedError`).
- `src/github.ts`: GitHub GraphQL client factory (`createGitHubClient`),
  typed `GitHubApiError` classification, in-memory TTL cache, in-flight request
  deduplication, retry cooldowns, request timeouts, and batched-with-fallback
  full-history fetching.
- `src/streak.ts`: pure UTC calendar streak calculation (`computeStreak`,
  `addUtcDays`).
- `src/render.ts`: pure SVG renderer for `/graph` (`renderGraph`) and error
  cards (`renderErrorGraph`), including smooth Catmull-Rom path generation,
  draw-on stroke length bounds, peak markers, and hover readout columns.
- `src/renderStreak.ts`: pure SVG renderer for `/streak` (`renderStreak`),
  including adaptive rail windowing, reveal mask, and non-overlapping calipers.
- `src/preview.ts`: pure HTML/CSS/inline-JS renderer for the `/` preview
  workbench (`previewPage`).
- `src/themes.ts`: `dark` and `light` card palettes and `themeFromQuery()`.
- `src/svg.ts`: shared XML escaping (`escapeXml`), coordinate rounding, and
  date/count formatting helpers.
- `test/`: `bun:test` suites (`app.test.js`, `github.test.js`,
  `render.test.js`) importing the TypeScript sources in `src/` directly.
- `Dockerfile` and `docker-compose.yml`: multi-stage `oven/bun` Alpine image with
  `dev` (bind-mounted `bun --watch`) and `prod` (hardened non-root container
  behind Traefik on the external `edge` network) profiles.
- `deploy/vps/deploy.sh`: VPS rollout script validating the checked-out commit
  SHA and running `docker rollout activity-graph-prod`.
- `.github/workflows/`: CI (`ci.yml`), weekly and PR dependency auditing
  (`security.yml`), and main-branch build/GHCR push/VPS deploy (`deploy.yml`).

`tsc` is a typecheck only (`noEmit: true`) with `strict: true`,
`module: "Preserve"`, `moduleResolution: "bundler"`, `types: ["bun"]`,
`verbatimModuleSyntax: true`, and `isolatedModules: true`. Keep explicit `.js`
extensions on all relative imports inside `src/` (for example,
`import { computeStreak } from "./streak.js";`); Bun and bundler resolution map
them to the `.ts` sources. Use `import type` for type-only imports.

## Commands and Local Workflows

Use Bun for installs, scripts, and the runtime. Do not introduce npm, pnpm, or
Yarn lockfiles. Local development requires Bun 1.4.5+ (see `packageManager`).

```bash
bun install                               # install dependencies (CI: --frozen-lockfile)
bun run dev                               # bun --watch src/server.ts (live reload)
bun run start                             # bun src/server.ts (no build step)
bun run typecheck                         # tsc (noEmit)
bun run test                              # typecheck + bun --no-env-file test
bun audit --audit-level=moderate          # dependency security audit (matches CI)
```

Use `bun run test`, not bare `bun test`: the bare command skips the typecheck
and auto-loads `.env`, which can leak a real `GITHUB_TOKEN` into tests. Run a
focused test file or pattern with `.env` loading disabled:

```bash
bun --no-env-file test ./test/github.test.js
bun --no-env-file test --test-name-pattern="rate-limit" ./test/github.test.js
```

Docker development runs with:

```bash
docker compose --profile dev up --build
```

The `dev` profile publishes `127.0.0.1:3000`, bind-mounts `src/` and
`tsconfig.json`, and serves SVGs with `Cache-Control: no-store`. The `prod`
profile (`docker compose --profile prod ...`) joins an external `edge` Docker
network with Traefik and is intended for the VPS host rather than a local
laptop.

## Architecture Invariants

### Single-Account Pinning, Environment, and HTTP Layer (`src/app.ts`, `src/server.ts`)

- Environment variables live in the repository-root `.env` (gitignored; start
  from `.env.example`). Bun loads `.env` automatically at startup; there is no
  dotenv dependency. Tests and the production container run with
  `--no-env-file`, so only explicit environment reaches them.
- `Bun.serve` resets any connection idle for `idleTimeout` seconds (Bun's
  default is 10), including requests whose handler is still awaiting GitHub
  and has not written a byte. Keep `IDLE_TIMEOUT_SECONDS` in `src/server.ts`
  well above the cold `/streak` path (`createdAt` query + batched history +
  optional per-year fallback, each bounded by the 10s request timeout).
- Keep the `SIGTERM`/`SIGINT` handler in `src/server.ts`: as container PID 1
  the runtime has no default signal handling, and `docker rollout` relies on
  the old container draining and exiting cleanly.
- `GITHUB_USERNAME` and `GITHUB_TOKEN` are read only from server config. Never
  accept a username or token from query parameters or headers.
- Missing `GITHUB_TOKEN` or `GITHUB_USERNAME` must not crash startup. `/health`
  still returns `{ "ok": true }`, while `/graph` and `/streak` return a 200
  error SVG instructing the operator to set those variables (`max-age=60`).
- Keep `src/server.ts` as a thin bootstrap wrapper and inject dependencies
  through `createApp(deps)` so routes remain testable without real network calls
  or process env mutation.
- Preserve query-parameter parsing and bounds:
  - `theme`: `"light"` or default `"dark"`;
  - `hide_border`: `"true"` or `"1"` enables borderless cards;
  - `days` (`/graph`): default `31`, rounded and clamped to `7–365`;
  - `rail_days` (`/streak`): default `180`, rounded and clamped to `30–3650`;
  - non-finite or empty numeric inputs fall back to defaults.
- All SVG responses return HTTP 200 with:
  - `Content-Type: image/svg+xml; charset=utf-8`;
  - `X-Content-Type-Options: nosniff` (also set on `/`);
  - `Cache-Control: no-store` when `NODE_ENV !== "production"`, otherwise
    `public, max-age=3600` on success and `public, max-age=60` on error cards.
- **Error redaction:** never expose upstream GitHub messages, tokens, or raw
  error text in public SVGs or server logs. Public error cards display only
  `PUBLIC_ERROR_MESSAGE`, and server logs go through `formatSanitizedError`
  (route, category, and optional HTTP status or error class name).

### GitHub GraphQL Client, Caching, and Resilience (`src/github.ts`)

- Construct client behavior inside `createGitHubClient(options)` with injectable
  `fetch`, `now`, TTL, retry cooldown, and timeout options. Keep the module-level
  `getContributions` and `getContributionHistory` exports as thin wrappers around
  the default instance.
- Preserve the caching and resilience semantics:
  - in-memory TTL cache (1 hour default) keyed by `<username>:<days>` for
    `/graph` and `<username>:history` for `/streak`;
  - in-flight deduplication (`inFlight` map) so concurrent cold or stale reads
    issue a single upstream request;
  - stale-while-error fallback: when an upstream refresh fails and cached data
    exists, serve the stale payload and set a retry cooldown;
  - cold-failure cooldown: cache failed cold reads briefly so errors do not
    hammer GitHub on every request;
  - cooldown honors numeric `Retry-After` headers clamped between
    `retryCooldownMs` (30s) and `maxRetryCooldownMs` (5m);
  - `AbortController` request timeout (10s default) covering both fetch and JSON
    body reads;
  - non-JSON upstream error responses (such as HTML 502/504 pages) are classified
    cleanly as `GitHubApiError` without leaking parse errors.
- Full-history fetching (`/streak`) queries `createdAt`, partitions UTC dates
  into 1-year windows, and sends one aliased GraphQL document (`y0`, `y1`, …).
  Sequential year-by-year fallback runs **only** when `error.batchRetryable` is
  true (complexity/node-limit/internal errors or HTTP 502/504). Never fall back
  to sequential fan-out on `rate_limit` or `auth` errors.

### Pure Domain Logic and SVG Rendering

- Keep `src/streak.ts`, `src/render.ts`, `src/renderStreak.ts`, `src/svg.ts`,
  `src/themes.ts`, and `src/preview.ts` pure, synchronous, and deterministic
  (no network I/O, no `process.env` reads, no ambient mutable state).
- Always escape interpolated text with `escapeXml()` in SVGs and `escapeHtml()`
  in `src/preview.ts`.
- Streak computation operates on UTC `YYYY-MM-DD` strings. If today has zero
  contributions, the current streak still anchors on yesterday before breaking
  to zero.
- In `src/render.ts`, smooth Catmull-Rom control points must stay clamped within
  `[PAD.top, HEIGHT - PAD.bottom]` so curves cannot overshoot below the baseline
  or above the plot area. The draw-on `stroke-dasharray` must use an upper bound
  on path length (`cubicLengthBound`) so the stroke always reaches the terminal
  marker.
- In `src/renderStreak.ts`, the visible rail window is
  `max(rail_days, current.length + 30)` clamped to history length so the active
  streak is always in frame, and colliding `CURRENT` / `LONGEST` calipers stack
  vertically instead of overlapping.

## Visual and Design System Rules

`DESIGN.md` is authoritative for both SVG cards and the `/` preview workbench.
Preserve these constraints on every UI or SVG change:

- Dark cards (`#0D1117`) and light cards (`#FFFFFF`) match GitHub's README
  surfaces with a single accent (`#5B9E7E`, Jade Signal) and zinc neutrals.
- Never load webfonts inside SVGs: GitHub Camo serves README SVGs as `<img>`
  tags where webfonts will not load. Use the system sans and monospace stacks
  specified in `DESIGN.md`.
- Preview page typography uses Satoshi (display/body) and JetBrains Mono
  (snippets/numerals).
- Respect `prefers-reduced-motion: reduce` in both SVGs and the preview page
  (render paths/rails complete without animation, disable pulse/shimmer and
  button active `translateY`).
- Keep the graph hover scope cursor purely CSS-driven on document-embedded SVGs
  (preview `<object>` and direct `/graph` views); README `<img>` embeds remain
  clean static snapshots.
- Maintain responsive single-column collapse below 768px, no horizontal
  overflow, and 44px minimum interactive touch targets on the preview page.
- Follow the anti-patterns list in `DESIGN.md` strictly: no emojis, no Inter or
  Geist, no serifs, no `#000000`, no neon/outer glows, no second accent or
  GitHub blue, no custom mouse cursors, and no invented/fake metrics.

## Generated and Ignored Files

Do not hand-edit:

- `node_modules/`;
- `bun.lock` (change it only through `bun install`/`bun add`/`bun remove`).

Never commit `.env`, `.playwright-mcp/`, or ad-hoc scratch captures.

## Code Quality and Validation

Write strict TypeScript with clear naming, small focused functions, and explicit
error handling. Avoid `any`, keep domain and rendering logic independently
testable, and add tests in `test/*.test.js` using `bun:test` and
`node:assert/strict`, importing from `../src/*.ts`.

Validation should be proportional to the change:

- run focused tests while iterating (`bun --no-env-file test ./test/<file>.test.js`);
- run `bun run test` (typecheck + entire test suite) before committing code
  changes;
- run `bun audit --audit-level=moderate` when adding, removing, or upgrading
  dependencies;
- visually verify `/`, `/graph`, and `/streak` (dark and light themes,
  `hide_border=true`, 31/90/365 day windows, `prefers-reduced-motion`, and
  narrow mobile widths) when changing SVG rendering, themes, or preview markup;
- documentation-only changes need link/path verification and diff review, not
  the full code test suite.

## Security, Commits, and Pull Requests

Never commit `.env`, `GITHUB_TOKEN`, SSH keys, or credentials. Keep GitHub
Actions workflow `uses:` references pinned to full 40-character commit SHAs
(matching `.github/workflows/*.yml`). Preserve container hardening in
`Dockerfile` and `docker-compose.yml` (`USER bun`, `no-new-privileges:true`,
`cap_drop: [ALL]`), and preserve SHA verification in `deploy/vps/deploy.sh`.

### Checkpoint commit workflow

Use concise, imperative Conventional Commit subjects in the form
`type(scope): summary`, such as `fix(github): guard batch fallback on rate limits`
or `docs(agents): align commit guidance`. Keep each commit to one logical
change. Use a commit body when the reason or implementation details need
explanation.

This workflow is the user's standing authorization to commit locally. Commit
each checkpoint as soon as its focused checks pass, without asking again. Use
the current branch, including `main`. Get explicit authorization before pushing,
force-pushing, or rewriting published history.

Before editing, list the checkpoints in the plan or todo list and give each its
intended commit subject. If the user approves a plan, that approval covers its
checkpoint commits. Make each checkpoint independently reviewable and verifiable.
A one-step change needs one checkpoint.

For each checkpoint, in order:

1. Implement one logical change with its required tests and documentation.
2. Run the focused checks and fix failures. Use `bun run test` (or affected
   files via `bun --no-env-file test ./test/<file>.test.js`) for code, visual verification for
   SVG/preview changes, and diff review and link verification for docs-only
   changes.
3. Stage only the checkpoint's files or hunks with `git add <paths>` or
   `git add -p`. Keep pre-existing and unrelated changes out of the commit.
4. Commit before starting the next checkpoint. If a hook fails, fix the issue
   and retry with the hook enabled. Update any matching task checkbox or status
   in the commit that completes the task.

Run the broader checks required under Code Quality and Validation at the end of
the work. Commit any fixes they uncover in a new checkpoint. Before marking the
task complete, use `git status` to confirm your changes are committed and list
the commits you created in the final reply.

### Pull requests

State the user-visible result, list the validation performed, link relevant
issues, and include before/after screenshots for visual SVG or preview changes.
Call out environment, Docker, workflow, or deployment changes when they affect
the review or rollout.

## Rules

- Do not preserve backward compatibility. Remove obsolete paths instead of
  adding compatibility layers, fallbacks, or migrations.
- Choose the simplest implementation that fully meets the current requirements.
  Avoid speculative abstractions, configurations, and indirection.
- Grow the system in layers. Start from the smallest version that works end to
  end, and add each new capability on top of a product that already works. Never
  trade a working product for unfinished complexity.
- Keep components modular and concerns clearly separated.
- Prefer established, well-maintained libraries when they reduce overall
  complexity or improve reliability. Do not reimplement common functionality
  without a clear reason.
- Lean on the dependencies already in the project before writing your own
  implementation or adding packages. Do not assume a library lacks a capability
  without checking its documentation and types.
- Make architectural decisions for the long term. Do not accept a stopgap that
  only works for now and is meant to be replaced later.
