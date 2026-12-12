# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

**GitHub Activity Graph**: a self-hosted Hono + Bun service that renders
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

Bun is both the runtime and the package manager. `packageManager` in
[package.json](package.json) pins the version (1.4.5) for local, CI
(`oven-sh/setup-bun` reads it), and the `oven/bun` Docker image. To bump Bun,
change `packageManager`, `engines.bun`, and both `FROM oven/bun:` lines in the
[Dockerfile](Dockerfile) together. `bun.lock` is the only lockfile; never mix in npm/pnpm/yarn.

```bash
bun install                               # CI uses --frozen-lockfile
bun run dev                               # bun --watch src/server.ts
bun run start                             # bun src/server.ts (no build step, no dist/)
bun run typecheck                         # tsc, noEmit
bun run test                              # typecheck + bun --no-env-file test
bun audit --audit-level=moderate          # security audit matching CI
docker compose --profile dev up --build   # local containerized live reload
```

Tests import the TypeScript sources directly (`../src/*.ts`) with `bun:test`.
Use `bun run test`, never bare `bun test`: the bare command skips `tsc` and
auto-loads `.env` into the test process. For a single file or pattern:

```bash
bun --no-env-file test ./test/github.test.js
bun --no-env-file test --test-name-pattern="cooldown" ./test/github.test.js
```

## Module boundaries and TypeScript ESM rules

The runtime is intentionally small: `hono` is the only production dependency.

- [src/server.ts](src/server.ts) starts `Bun.serve` (Bun loads `.env` itself)
  and installs a `SIGTERM`/`SIGINT` drain via `server.stop()`. Keep HTTP logic
  out of this file. Keep its explicit `idleTimeout`: Bun's 10s default resets
  connections whose handler has not written yet, which a cold `/streak`
  (`createdAt` + batched history + per-year fallback, each with a 10s timeout)
  can exceed.
- [src/app.ts](src/app.ts) exports `createApp(deps)` and `readConfig()`. All
  external dependencies (`readConfig`, `getContributions`,
  `getContributionHistory`, `isDev`, `logError`) are injectable so
  [test/app.test.js](test/app.test.js) exercises the real Hono router over
  `Bun.serve` without touching GitHub or `process.env`.
- [src/github.ts](src/github.ts) exports `createGitHubClient(options)` with
  injectable `fetch`, `now`, TTL, cooldown, and timeout, plus module-level
  wrappers (`getContributions`, `getContributionHistory`) over a default
  singleton.
- [src/streak.ts](src/streak.ts), [src/render.ts](src/render.ts),
  [src/renderStreak.ts](src/renderStreak.ts), [src/preview.ts](src/preview.ts),
  [src/themes.ts](src/themes.ts), and [src/svg.ts](src/svg.ts) are pure modules
  with no I/O or environment access.

[tsconfig.json](tsconfig.json) is typecheck-only (`noEmit: true`) with
`module: "Preserve"`, `moduleResolution: "bundler"`, `types: ["bun"]`,
`strict: true`, `verbatimModuleSyntax: true`, and `isolatedModules: true`.
Every relative import in `src/*.ts` keeps an explicit `.js` extension (e.g.,
`./github.js`; Bun resolves it to the `.ts` file) and uses `import type` for
type-only imports.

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

- [Dockerfile](Dockerfile) is based on `oven/bun:<version>-alpine` with targets
  `dev` (`bun --watch` over the bind-mounted `src/`),
  `production-dependencies` (`bun install --frozen-lockfile --production`), and
  `production` (copies `src/` with no compile step, runs as `USER bun`, starts
  with `bun --no-env-file src/server.ts`).
- [docker-compose.yml](docker-compose.yml) defines `dev` (local `127.0.0.1:3000`)
  and `prod` (`ghcr.io/rifkifajarramadhani/github-activity-graph:${IMAGE_TAG:-latest}`,
  hardened with `no-new-privileges:true` and `cap_drop: [ALL]`, Traefik labels
  for `github-stats.rifkiramadhani.my.id`, external `edge` network, `bun -e`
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

`node_modules/`, and `bun.lock` (change it only via `bun install`/`add`/`remove`).
