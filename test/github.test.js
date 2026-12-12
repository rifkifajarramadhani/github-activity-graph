import assert from "node:assert/strict";
import { test } from "bun:test";
import { GitHubApiError, createGitHubClient } from "../src/github.ts";

function calendarPayload(days) {
  return {
    data: {
      user: {
        contributionsCollection: {
          contributionCalendar: {
            weeks: [{ contributionDays: days }],
          },
        },
      },
    },
  };
}

function jsonResponse(body, init = {}) {
  return new Response(JSON.stringify(body), {
    status: init.status ?? 200,
    headers: {
      "Content-Type": "application/json",
      ...(init.headers ?? {}),
    },
  });
}

test("simultaneous cold reads share a single GitHub request", async () => {
  let fetchCount = 0;
  let releaseFetch;
  const gate = new Promise((resolve) => {
    releaseFetch = resolve;
  });

  const client = createGitHubClient({
    fetch: async () => {
      fetchCount += 1;
      await gate;
      return jsonResponse(
        calendarPayload([
          { date: "2026-01-01", contributionCount: 4 },
          { date: "2026-01-02", contributionCount: 7 },
        ]),
      );
    },
  });

  const pending = Array.from({ length: 5 }, () =>
    client.getContributions({ username: "octocat", token: "tok", days: 31 }),
  );
  releaseFetch();
  const results = await Promise.all(pending);

  assert.equal(fetchCount, 1);
  for (const result of results) {
    assert.equal(result.total, 11);
    assert.equal(result.days.length, 2);
  }
});

test("stale cache deduplicates refresh, enforces retry cooldown, and recovers after cooldown", async () => {
  let now = 1_000_000;
  let fetchCount = 0;
  let mode = "initial";

  const client = createGitHubClient({
    now: () => now,
    cacheTtlMs: 10_000,
    retryCooldownMs: 5_000,
    fetch: async () => {
      fetchCount += 1;
      if (mode === "initial") {
        return jsonResponse(calendarPayload([{ date: "2026-01-01", contributionCount: 3 }]));
      }
      if (mode === "rate_limit") {
        return jsonResponse(
          { message: "API rate limit exceeded" },
          { status: 429, headers: { "Retry-After": "8" } },
        );
      }
      return jsonResponse(calendarPayload([{ date: "2026-01-01", contributionCount: 9 }]));
    },
  });

  const initial = await client.getContributions({ username: "octocat", token: "tok", days: 31 });
  assert.equal(initial.total, 3);
  assert.equal(fetchCount, 1);

  // Expire cache and simulate concurrent requests during upstream rate limit.
  now += 15_000;
  mode = "rate_limit";
  const staleResults = await Promise.all([
    client.getContributions({ username: "octocat", token: "tok", days: 31 }),
    client.getContributions({ username: "octocat", token: "tok", days: 31 }),
    client.getContributions({ username: "octocat", token: "tok", days: 31 }),
  ]);
  assert.equal(fetchCount, 2);
  for (const result of staleResults) {
    assert.equal(result.total, 3);
  }

  // Still inside Retry-After (8s) cooldown: serves stale without calling GitHub.
  now += 4_000;
  const duringCooldown = await client.getContributions({
    username: "octocat",
    token: "tok",
    days: 31,
  });
  assert.equal(duringCooldown.total, 3);
  assert.equal(fetchCount, 2);

  // Past Retry-After cooldown: retries and recovers fresh data.
  now += 5_000;
  mode = "recovered";
  const recovered = await client.getContributions({ username: "octocat", token: "tok", days: 31 });
  assert.equal(recovered.total, 9);
  assert.equal(fetchCount, 3);
});

test("cold failure enforces brief cooldown and recovers after cooldown", async () => {
  let now = 2_000_000;
  let fetchCount = 0;
  let shouldFail = true;

  const client = createGitHubClient({
    now: () => now,
    retryCooldownMs: 5_000,
    fetch: async () => {
      fetchCount += 1;
      if (shouldFail) {
        return jsonResponse({ message: "Bad credentials" }, { status: 401 });
      }
      return jsonResponse(calendarPayload([{ date: "2026-01-01", contributionCount: 6 }]));
    },
  });

  await assert.rejects(
    () => client.getContributions({ username: "octocat", token: "bad", days: 31 }),
    (error) => error instanceof GitHubApiError && error.category === "auth" && error.status === 401,
  );
  assert.equal(fetchCount, 1);

  // Cooldown prevents repeating failing request immediately.
  now += 2_000;
  await assert.rejects(
    () => client.getContributions({ username: "octocat", token: "bad", days: 31 }),
    (error) => error instanceof GitHubApiError && error.category === "auth",
  );
  assert.equal(fetchCount, 1);

  // After cooldown, request retries and recovers.
  now += 4_000;
  shouldFail = false;
  const recovered = await client.getContributions({ username: "octocat", token: "good", days: 31 });
  assert.equal(recovered.total, 6);
  assert.equal(fetchCount, 2);
});

test("aborts stalled GitHub requests at the configured timeout", async () => {
  const client = createGitHubClient({
    requestTimeoutMs: 25,
    fetch: (_url, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          const err = new Error("aborted");
          err.name = "AbortError";
          reject(err);
        });
      }),
  });

  await assert.rejects(
    () => client.getContributions({ username: "octocat", token: "tok", days: 31 }),
    (error) => error instanceof GitHubApiError && error.category === "timeout",
  );
});

test("history query does not fall back to sequential requests on rate-limit errors", async () => {
  let fetchCount = 0;
  const client = createGitHubClient({
    now: () => Date.UTC(2026, 5, 1),
    fetch: async (_url, init) => {
      fetchCount += 1;
      const body = JSON.parse(String(init?.body ?? "{}"));
      if (String(body.query).includes("createdAt")) {
        return jsonResponse({ data: { user: { createdAt: "2022-01-01T00:00:00Z" } } });
      }
      return jsonResponse(
        { errors: [{ type: "RATE_LIMITED", message: "API rate limit exceeded" }] },
        { status: 200 },
      );
    },
  });

  await assert.rejects(
    () => client.getContributionHistory({ username: "octocat", token: "tok" }),
    (error) => error instanceof GitHubApiError && error.category === "rate_limit",
  );
  // 1 createdAt query + 1 batched query; no sequential per-year fan-out.
  assert.equal(fetchCount, 2);
});

test("history query falls back to sequential requests on batch complexity errors", async () => {
  let fetchCount = 0;
  const client = createGitHubClient({
    now: () => Date.UTC(2026, 0, 15),
    fetch: async (_url, init) => {
      fetchCount += 1;
      const body = JSON.parse(String(init?.body ?? "{}"));
      const query = String(body.query);
      if (query.includes("createdAt")) {
        return jsonResponse({ data: { user: { createdAt: "2025-01-01T00:00:00Z" } } });
      }
      if (query.includes("y0:")) {
        return jsonResponse(
          { errors: [{ type: "MAX_NODE_LIMIT_EXCEEDED", message: "Query too complex" }] },
          { status: 200 },
        );
      }
      const fromDate = String(body.variables.from).slice(0, 10);
      return jsonResponse(calendarPayload([{ date: fromDate, contributionCount: 2 }]));
    },
  });

  const history = await client.getContributionHistory({ username: "octocat", token: "tok" });
  // 1 createdAt + 1 rejected batched query + 2 sequential yearly windows (2025, 2026).
  assert.equal(fetchCount, 4);
  assert.equal(history.total, 4);
  assert.equal(history.days.length, 2);
});

test("handles non-JSON upstream error responses cleanly", async () => {
  const client = createGitHubClient({
    fetch: async () =>
      new Response("<html><body>Bad Gateway</body></html>", {
        status: 502,
        headers: { "Content-Type": "text/html" },
      }),
  });

  await assert.rejects(
    () => client.getContributions({ username: "octocat", token: "tok", days: 31 }),
    (error) =>
      error instanceof GitHubApiError && error.category === "http_error" && error.status === 502,
  );
});
