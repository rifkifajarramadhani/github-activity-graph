import assert from "node:assert/strict";
import test from "node:test";
import { serve } from "@hono/node-server";
import { createApp } from "../dist/app.js";
import { GitHubApiError } from "../dist/github.js";

const SAMPLE_DAYS = [
  { date: "2026-01-01", contributionCount: 2 },
  { date: "2026-01-02", contributionCount: 5 },
  { date: "2026-01-03", contributionCount: 1 },
];

const TEST_CONFIG = {
  token: "test-token",
  username: "octocat",
  port: 0,
  hostname: "127.0.0.1",
};

test("/graph and /streak redact internal error details from public SVGs and private logs", async () => {
  const sentinel = "SENTINEL_INTERNAL_UPSTREAM_DIAGNOSTIC_9f3c2a";
  const logs = [];
  const app = createApp({
    readConfig: () => TEST_CONFIG,
    getContributions: async () => {
      throw new GitHubApiError({
        message: `GitHub said: ${sentinel}`,
        category: "rate_limit",
        status: 429,
      });
    },
    getContributionHistory: async () => {
      throw new Error(`Unexpected parser detail: ${sentinel}`);
    },
    logError: (line) => logs.push(line),
  });

  const graphRes = await app.request("/graph");
  assert.equal(graphRes.status, 200);
  assert.equal(graphRes.headers.get("x-content-type-options"), "nosniff");
  const graphSvg = await graphRes.text();
  assert.ok(graphSvg.includes("Unable to load GitHub contribution data."));
  assert.equal(graphSvg.includes(sentinel), false);

  const streakRes = await app.request("/streak");
  assert.equal(streakRes.status, 200);
  assert.equal(streakRes.headers.get("x-content-type-options"), "nosniff");
  const streakSvg = await streakRes.text();
  assert.ok(streakSvg.includes("Unable to load GitHub contribution data."));
  assert.equal(streakSvg.includes(sentinel), false);

  assert.equal(logs.length, 2);
  assert.equal(logs[0], "[/graph] GitHub fetch failed (category=rate_limit, status=429)");
  assert.equal(logs[1], "[/streak] GitHub fetch failed (category=unexpected, error=Error)");
  assert.equal(logs.join("\n").includes(sentinel), false);
});

test("all four routes work over @hono/node-server", async () => {
  const app = createApp({
    readConfig: () => TEST_CONFIG,
    getContributions: async () => ({ days: SAMPLE_DAYS, total: 8 }),
    getContributionHistory: async () => ({ days: SAMPLE_DAYS, total: 8 }),
    isDev: false,
  });

  const server = serve({
    fetch: app.fetch,
    port: 0,
    hostname: "127.0.0.1",
  });

  await new Promise((resolve) => server.once("listening", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const baseUrl = `http://127.0.0.1:${address.port}`;

  try {
    const health = await fetch(`${baseUrl}/health`);
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { ok: true });

    const preview = await fetch(`${baseUrl}/`);
    assert.equal(preview.status, 200);
    assert.match(preview.headers.get("content-type") ?? "", /text\/html/);
    assert.equal(preview.headers.get("x-content-type-options"), "nosniff");
    const html = await preview.text();
    assert.ok(html.includes("/graph"));
    assert.ok(html.includes("/streak"));

    const graph = await fetch(`${baseUrl}/graph?days=30&theme=light`);
    assert.equal(graph.status, 200);
    assert.match(graph.headers.get("content-type") ?? "", /image\/svg\+xml/);
    assert.equal(graph.headers.get("cache-control"), "public, max-age=3600");
    const graphSvg = await graph.text();
    assert.ok(graphSvg.includes("<svg"));

    const streak = await fetch(`${baseUrl}/streak?hide_border=true`);
    assert.equal(streak.status, 200);
    assert.match(streak.headers.get("content-type") ?? "", /image\/svg\+xml/);
    assert.equal(streak.headers.get("cache-control"), "public, max-age=3600");
    const streakSvg = await streak.text();
    assert.ok(streakSvg.includes("<svg"));
  } finally {
    await new Promise((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve(undefined))),
    );
  }
});
