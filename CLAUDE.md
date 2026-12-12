# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

**GitHub Activity Graph**: a self-hosted Hono + Node.js service that renders
SVG contribution cards for a single pinned GitHub account
(`github-stats.rifkiramadhani.my.id`). `/graph` draws an 840×320 smooth line
chart over a recent window; `/streak` draws an 840×280 day-rail over the full
account history; `/` serves a local/hosted workbench preview of both cards;
`/health` returns `{ "ok": true }`.

Companion docs, in the order you will need them:

| Doc | Covers |
| --- | --- |
| [AGENTS.md](AGENTS.md) | Repository conventions: invariants, validation, commits, PRs, rules |
| [README.md](README.md) | First-run setup, token creation, query params, Docker, VPS deploy |
| [DESIGN.md](DESIGN.md) | Visual system, palette roles, typography, card geometry, motion, banned patterns |

This file covers the cross-cutting architecture and sharp edges those don't.

## Commit checkpoints

Follow the [checkpoint commit workflow in AGENTS.md](AGENTS.md#checkpoint-commit-workflow).
The user gives standing authorization to commit locally on the current branch,
including `main`. Get explicit authorization before pushing, force-pushing, or
rewriting published history.

- List checkpoints and their intended `type(scope): summary` subjects before
  editing. Keep each checkpoint to one logical change.
- Run the focused checks, stage only that checkpoint's changes, and commit it
  before starting the next one. Update task status in the commit that completes
  the task.
- Before marking the work complete, confirm with `git status` that your changes
  are committed and list the commits in your final reply.

## Commands

Node.js 20+ with npm (`package-lock.json` is the only lockfile; never mix in
bun/pnpm/yarn). Docker and CI run Node 22.

```bash
npm run dev                               # tsx watch src/server.ts
npm run build                             # tsc -> dist/
npm start                                 # node dist/server.js
npm test                                  # npm run build && node --test test/*.test.js
npm audit --audit-level=moderate          # security audit matching CI
docker compose --profile dev up --build   # local containerized live reload
```

Tests run against compiled JS in `dist/`, not TypeScript sources directly.
Always run `npm run build` before invoking `node --test` on a single file:

```bash
npm run build && node --test test/github.test.js
npm run build && node --test --test-name-pattern="cooldown" test/github.test.js
```

## Module boundaries and TypeScript ESM rules

The runtime is intentionally small and dependency-light (`hono`,
`@hono/node-server`, `dotenv`):

- [src/server.ts](src/server.ts) loads `.env` via `dotenv/config` and starts
  `@hono/node-server`. Keep HTTP logic out of this file.
- [src/app.ts](src/app.ts) exports `createApp(deps)` and `readConfig()`. All
  external dependencies (`readConfig`, `getContributions`,
  `getContributionHistory`, `isDev`, `logError`) are injectable so
  [test/app.test.js](test/app.test.js) exercises the real Hono router and
  `@hono/node-server` without touching GitHub or `process.env`.
- [src/github.ts](src/github.ts) exports `createGitHubClient(options)` with
  injectable `fetch`, `now`, TTL, cooldown, and timeout, plus module-level
  wrappers (`getContributions`, `getContributionHistory`) over a default
  singleton.
- [src/streak.ts](src/streak.ts), [src/render.ts](src/render.ts),
  [src/renderStreak.ts](src/renderStreak.ts), [src/preview.ts](src/preview.ts),
  [src/themes.ts](src/themes.ts), and [src/svg.ts](src/svg.ts) are pure modules
  with no I/O or environment access.

[tsconfig.json](tsconfig.json) sets `module: "Node16"`,
`moduleResolution: "Node16"`, `strict: true`, `verbatimModuleSyntax: true`,
`isolatedModules: true`, and `noEmitOnError: true`. Every relative import in
`src/*.ts` must use an explicit `.js` extension (e.g., `./github.js`) and
`import type` for type-only imports.

## Single-account security and error redaction

- `GITHUB_USERNAME` and `GITHUB_TOKEN` are server-pinned. `/graph` and
  `/streak` deliberately ignore `?username=` so third parties cannot burn the
  owner's GraphQL rate limit.
- Missing `GITHUB_TOKEN` or `GITHUB_USERNAME` must degrade gracefully: the
  server still listens, `/health` still returns `{ "ok": true }`, and the image
  routes return an error SVG with `max-age=60`.
- Upstream failures must never leak raw GitHub error messages, tokens, or stack
  traces into either public SVGs or server logs. Public error cards emit only
  `PUBLIC_ERROR_MESSAGE`, and `formatSanitizedError()` in
  [src/app.ts](src/app.ts) logs only the route, `GitHubApiError.category`, and
  optional HTTP status (or error class name for unexpected errors).
  [test/app.test.js](test/app.test.js) enforces this with a sentinel string test.
- Every SVG response returns HTTP 200 with
  `Content-Type: image/svg+xml; charset=utf-8` and
  `X-Content-Type-Options: nosniff` (also set on `/`). `Cache-Control` is
  `no-store` when `NODE_ENV !== "production"`, `public, max-age=3600` on
  success, and `public, max-age=60` on error SVGs.

## GitHub GraphQL client invariants ([src/github.ts](src/github.ts))

- **Single-flight deduplication:** concurrent cold or expired-cache reads for
  the same cache key share one promise via `inFlight`.
- **Stale fallback + cooldown:** on upstream error, if cached data exists, serve
  the stale payload and set a retry cooldown (`retryCooldownMs` default 30s, or
  `Retry-After` clamped to `maxRetryCooldownMs` 5m). Cold failures also record
  a cooldown in `failures` so repeated hits during an outage do not flood
  GitHub.
- **Timeouts and non-JSON errors:** `githubGraphql` aborts requests after
  `requestTimeoutMs` (10s default) covering both fetch and `.json()` parsing.
  HTML error pages (502/504) are classified cleanly as `http_error`.
- **Full-history batching vs. fallback:** `fetchContributionHistory` fetches
  `createdAt`, splits UTC history into 1-year windows, and sends one aliased
  GraphQL query (`y0`, `y1`, …). Sequential per-year fallback triggers **only**
  when `error.batchRetryable` is true (`MAX_NODE_LIMIT_EXCEEDED`,
  `RESOURCE_LIMITS_EXCEEDED`, `INTERNAL`, timeout/complexity messages, or HTTP
  502/504). Never fan out sequentially on `rate_limit` or `auth` errors.

## SVG rendering and design invariants

Follow [DESIGN.md](DESIGN.md) as the visual source of truth:

- **No webfonts inside SVGs.** GitHub Camo embeds README SVGs via `<img>`, where
  external webfonts do not load. Keep SVGs on system sans/monospace stacks;
  Satoshi and JetBrains Mono belong only in [src/preview.ts](src/preview.ts).
- **Document vs. `<img>` interaction.** In [src/preview.ts](src/preview.ts),
  `/graph` is mounted as `<object type="image/svg+xml">` so CSS hover readouts
  (`.ag-hit:hover .ag-readout` and `svg:has(.ag-hit:hover) .ag-peak`) work in
  the workbench and when `/graph` is opened directly, while README `<img>`
  embeds stay static snapshots. `/streak` uses `<img>`.
- **Smooth curve & dash-length safety ([src/render.ts](src/render.ts)).**
  Catmull-Rom control points are clamped vertically to
  `[PAD.top, HEIGHT - PAD.bottom]` so peaks and zeros never overshoot the plot
  frame. `stroke-dasharray` uses `cubicLengthBound` (control polygon upper
  bound) so the 1.1s draw-on stroke never stops short of the terminal dot
  (verified by [test/render.test.js](test/render.test.js)).
- **UTC streak and rail framing ([src/streak.ts](src/streak.ts),
  [src/renderStreak.ts](src/renderStreak.ts)).** Streak dates are UTC
  `YYYY-MM-DD`; if today has 0 contributions, the live streak still checks
  yesterday before breaking. The visible rail window is
  `max(rail_days, current.length + 30)` clamped to history length, so the live
  streak is always in frame; colliding `CURRENT` and `LONGEST` calipers stack
  vertically.
- **Escaping.** Every string interpolated into SVG markup must pass through
  `escapeXml()` ([src/svg.ts](src/svg.ts)), and HTML strings in
  [src/preview.ts](src/preview.ts) through `escapeHtml()`.

## Docker and CI/CD deployment

- [Dockerfile](Dockerfile) has three targets: `build`, `dev`, and `production`
  (runs as `USER node`, installs with `npm ci --omit=dev`).
- [docker-compose.yml](docker-compose.yml) defines `dev` (local `127.0.0.1:3000`)
  and `prod` (`ghcr.io/rifkifajarramadhani/github-activity-graph:${IMAGE_TAG:-latest}`,
  hardened with `no-new-privileges:true` and `cap_drop: [ALL]`, Traefik labels
  for `github-stats.rifkiramadhani.my.id`, external `edge` network, Node
  `fetch('/health')` healthcheck). Do not expect `--profile prod` to boot on a
  machine without the external `edge` network and Traefik.
- [.github/workflows/deploy.yml](.github/workflows/deploy.yml) runs on push to
  `main`: test -> build/push GHCR (`latest` + commit SHA) -> SSH into VPS,
  `git reset --hard "$DEPLOY_SHA"` (preserving gitignored `.env`), and run
  [deploy/vps/deploy.sh](deploy/vps/deploy.sh), which validates the 40-char
  HEAD SHA and calls `docker rollout activity-graph-prod`.
- Keep all GitHub Actions in [.github/workflows/](.github/workflows/) pinned to
  full commit SHAs.

## Do not hand-edit

`dist/`, `node_modules/`.
