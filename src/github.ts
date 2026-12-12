export type ContributionDay = {
  date: string;
  contributionCount: number;
};

export type Contributions = {
  days: ContributionDay[];
  total: number;
};

export type GitHubErrorCategory =
  | "timeout"
  | "network"
  | "rate_limit"
  | "auth"
  | "http_error"
  | "graphql_error"
  | "invalid_response";

export class GitHubApiError extends Error {
  readonly category: GitHubErrorCategory;
  readonly status?: number;
  readonly batchRetryable: boolean;
  readonly retryAfterMs?: number;

  constructor(args: {
    message: string;
    category: GitHubErrorCategory;
    status?: number;
    batchRetryable?: boolean;
    retryAfterMs?: number;
  }) {
    super(args.message);
    this.name = "GitHubApiError";
    this.category = args.category;
    this.status = args.status;
    this.batchRetryable = args.batchRetryable ?? false;
    this.retryAfterMs = args.retryAfterMs;
  }
}

export type GitHubClientOptions = {
  fetch?: typeof fetch;
  now?: () => number;
  cacheTtlMs?: number;
  retryCooldownMs?: number;
  maxRetryCooldownMs?: number;
  requestTimeoutMs?: number;
};

const DEFAULT_CACHE_TTL_MS = 60 * 60 * 1000;
const DEFAULT_RETRY_COOLDOWN_MS = 30 * 1000;
const DEFAULT_MAX_RETRY_COOLDOWN_MS = 5 * 60 * 1000;
const DEFAULT_REQUEST_TIMEOUT_MS = 10 * 1000;

type CacheEntry = {
  contributions: Contributions;
  fetchedAt: number;
  retryAfter: number;
};

type FailureEntry = {
  error: unknown;
  retryAfter: number;
};

const QUERY = `query ($login: String!, $from: DateTime!, $to: DateTime!) {
  user(login: $login) {
    contributionsCollection(from: $from, to: $to) {
      contributionCalendar {
        weeks {
          contributionDays {
            date
            contributionCount
          }
        }
      }
    }
  }
}`;

const CREATED_AT_QUERY = `query ($login: String!) {
  user(login: $login) {
    createdAt
  }
}`;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function utcDateString(date: Date): string {
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  const day = String(date.getUTCDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function startOfUtcDay(date: Date): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
}

function parseContributionDays(weeks: unknown): ContributionDay[] {
  if (!Array.isArray(weeks)) {
    return [];
  }

  const days: ContributionDay[] = [];
  for (const week of weeks) {
    if (!isRecord(week) || !Array.isArray(week.contributionDays)) {
      continue;
    }
    for (const day of week.contributionDays) {
      if (!isRecord(day)) {
        continue;
      }
      if (typeof day.date !== "string" || typeof day.contributionCount !== "number") {
        continue;
      }
      days.push({ date: day.date, contributionCount: day.contributionCount });
    }
  }
  return days;
}

function userRecord(payload: unknown): Record<string, unknown> {
  if (!isRecord(payload) || !isRecord(payload.data) || !isRecord(payload.data.user)) {
    throw new GitHubApiError({
      message: "GitHub user not found",
      category: "invalid_response",
    });
  }
  return payload.data.user;
}

function flattenCalendar(payload: unknown, dayCount: number): Contributions {
  const collection = userRecord(payload).contributionsCollection;
  if (!isRecord(collection) || !isRecord(collection.contributionCalendar)) {
    throw new GitHubApiError({
      message: "GitHub contribution calendar missing",
      category: "invalid_response",
    });
  }

  const parsed = parseContributionDays(collection.contributionCalendar.weeks);
  parsed.sort((a, b) => a.date.localeCompare(b.date));
  const days = parsed.slice(-dayCount);
  const total = days.reduce((sum, day) => sum + day.contributionCount, 0);
  return { days, total };
}

function flattenHistory(
  user: Record<string, unknown>,
  fromDate: string,
  toDate: string,
): Contributions {
  const byDate = new Map<string, number>();
  for (const [key, value] of Object.entries(user)) {
    if (!/^y\d+$/.test(key) || !isRecord(value) || !isRecord(value.contributionCalendar)) {
      continue;
    }
    for (const day of parseContributionDays(value.contributionCalendar.weeks)) {
      if (day.date < fromDate || day.date > toDate) {
        continue;
      }
      byDate.set(day.date, day.contributionCount);
    }
  }
  const days = [...byDate.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, contributionCount]) => ({ date, contributionCount }));
  const total = days.reduce((sum, day) => sum + day.contributionCount, 0);
  return { days, total };
}

function firstGraphqlError(payload: unknown): { message: string; type?: string } | undefined {
  if (!isRecord(payload) || !Array.isArray(payload.errors) || payload.errors.length === 0) {
    return undefined;
  }
  const first = payload.errors[0];
  if (isRecord(first)) {
    const message = typeof first.message === "string" ? first.message : "GitHub GraphQL error";
    const type = typeof first.type === "string" ? first.type : undefined;
    return { message, type };
  }
  return { message: "GitHub GraphQL error" };
}

function parseRetryAfterMs(header: string | null): number | undefined {
  if (!header) {
    return undefined;
  }
  const seconds = Number(header.trim());
  if (Number.isFinite(seconds) && seconds > 0) {
    return Math.round(seconds * 1000);
  }
  return undefined;
}

function classifyGraphqlError(
  error: { message: string; type?: string },
  status: number,
  retryAfterMs?: number,
): GitHubApiError {
  const upperType = error.type?.toUpperCase();
  if (upperType === "RATE_LIMITED" || /rate limit/i.test(error.message)) {
    return new GitHubApiError({
      message: error.message,
      category: "rate_limit",
      status,
      batchRetryable: false,
      retryAfterMs,
    });
  }
  if (
    upperType === "FORBIDDEN" ||
    upperType === "UNAUTHORIZED" ||
    /bad credentials|forbidden/i.test(error.message)
  ) {
    return new GitHubApiError({
      message: error.message,
      category: "auth",
      status,
      batchRetryable: false,
    });
  }
  if (upperType === "NOT_FOUND") {
    return new GitHubApiError({
      message: error.message,
      category: "graphql_error",
      status,
      batchRetryable: false,
    });
  }

  const batchRetryable =
    upperType === "MAX_NODE_LIMIT_EXCEEDED" ||
    upperType === "RESOURCE_LIMITS_EXCEEDED" ||
    upperType === "INTERNAL" ||
    /timeout|timed out|too complex|max node|resource limits|something went wrong/i.test(
      error.message,
    );

  return new GitHubApiError({
    message: error.message,
    category: "graphql_error",
    status,
    batchRetryable,
  });
}

function yearWindows(createdAt: Date, today: Date): { from: Date; to: Date }[] {
  const windows: { from: Date; to: Date }[] = [];
  const end = startOfUtcDay(today);
  let from = startOfUtcDay(createdAt);
  while (from <= end) {
    const next = new Date(from);
    next.setUTCFullYear(next.getUTCFullYear() + 1);
    next.setUTCDate(next.getUTCDate() - 1);
    const to = next > end ? end : next;
    windows.push({ from, to });
    from = new Date(to);
    from.setUTCDate(from.getUTCDate() + 1);
  }
  return windows;
}

function historyDocument(windowCount: number): string {
  const decls = ["$login: String!"];
  const fields: string[] = [];
  for (let i = 0; i < windowCount; i++) {
    decls.push(`$from${i}: DateTime!`, `$to${i}: DateTime!`);
    fields.push(`y${i}: contributionsCollection(from: $from${i}, to: $to${i}) {
      contributionCalendar {
        weeks {
          contributionDays {
            date
            contributionCount
          }
        }
      }
    }`);
  }
  return `query (${decls.join(", ")}) {
  user(login: $login) {
    ${fields.join("\n    ")}
  }
}`;
}

function cacheKey(args: { username: string; days: number }): string {
  return `${args.username}:${args.days}`;
}

export function createGitHubClient(options: GitHubClientOptions = {}) {
  const fetchImpl = options.fetch ?? fetch;
  const now = options.now ?? (() => Date.now());
  const cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
  const retryCooldownMs = options.retryCooldownMs ?? DEFAULT_RETRY_COOLDOWN_MS;
  const maxRetryCooldownMs = options.maxRetryCooldownMs ?? DEFAULT_MAX_RETRY_COOLDOWN_MS;
  const requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;

  const cache = new Map<string, CacheEntry>();
  const failures = new Map<string, FailureEntry>();
  const inFlight = new Map<string, Promise<Contributions>>();

  async function githubGraphql(args: {
    token: string;
    query: string;
    variables: Record<string, unknown>;
  }): Promise<unknown> {
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, requestTimeoutMs);

    try {
      let response: Response;
      try {
        response = await fetchImpl("https://api.github.com/graphql", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${args.token}`,
            "Content-Type": "application/json",
            "User-Agent": "github-activity-graph",
          },
          body: JSON.stringify({
            query: args.query,
            variables: args.variables,
          }),
          signal: controller.signal,
        });
      } catch (error) {
        if (
          timedOut ||
          (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError"))
        ) {
          throw new GitHubApiError({
            message: "GitHub API request timed out",
            category: "timeout",
          });
        }
        throw new GitHubApiError({
          message: "GitHub API network error",
          category: "network",
        });
      }

      let payload: unknown;
      let jsonError = false;
      try {
        payload = await response.json();
      } catch (error) {
        if (
          timedOut ||
          (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError"))
        ) {
          throw new GitHubApiError({
            message: "GitHub API response timed out",
            category: "timeout",
            status: response.status,
          });
        }
        jsonError = true;
      }

      const retryAfterMs = parseRetryAfterMs(response.headers.get("retry-after"));
      const graphqlError = firstGraphqlError(payload);

      if (!response.ok) {
        const message = graphqlError?.message ?? `GitHub API HTTP ${response.status}`;
        const rateLimited =
          response.status === 429 ||
          (response.status === 403 &&
            (response.headers.get("x-ratelimit-remaining") === "0" ||
              retryAfterMs !== undefined ||
              /rate limit/i.test(message)));

        if (rateLimited) {
          throw new GitHubApiError({
            message,
            category: "rate_limit",
            status: response.status,
            batchRetryable: false,
            retryAfterMs,
          });
        }
        if (response.status === 401 || response.status === 403) {
          throw new GitHubApiError({
            message,
            category: "auth",
            status: response.status,
            batchRetryable: false,
          });
        }
        throw new GitHubApiError({
          message,
          category: "http_error",
          status: response.status,
          batchRetryable: response.status === 502 || response.status === 504,
        });
      }

      if (jsonError) {
        throw new GitHubApiError({
          message: "GitHub API returned invalid JSON",
          category: "invalid_response",
          status: response.status,
        });
      }

      if (graphqlError) {
        throw classifyGraphqlError(graphqlError, response.status, retryAfterMs);
      }

      return payload;
    } finally {
      clearTimeout(timer);
    }
  }

  async function fetchCreatedAt(args: { username: string; token: string }): Promise<Date> {
    const payload = await githubGraphql({
      token: args.token,
      query: CREATED_AT_QUERY,
      variables: { login: args.username },
    });
    const createdAt = userRecord(payload).createdAt;
    if (typeof createdAt !== "string") {
      throw new GitHubApiError({
        message: "GitHub account createdAt missing",
        category: "invalid_response",
      });
    }
    const parsed = new Date(createdAt);
    if (Number.isNaN(parsed.getTime())) {
      throw new GitHubApiError({
        message: "GitHub account createdAt invalid",
        category: "invalid_response",
      });
    }
    return parsed;
  }

  async function fetchContributions(args: {
    username: string;
    token: string;
    days: number;
  }): Promise<Contributions> {
    const to = startOfUtcDay(new Date(now()));
    const from = new Date(to);
    from.setUTCDate(from.getUTCDate() - (args.days - 1));

    const payload = await githubGraphql({
      token: args.token,
      query: QUERY,
      variables: {
        login: args.username,
        from: from.toISOString(),
        to: `${utcDateString(to)}T23:59:59Z`,
      },
    });
    return flattenCalendar(payload, args.days);
  }

  async function fetchHistoryBatched(args: {
    username: string;
    token: string;
    windows: { from: Date; to: Date }[];
  }): Promise<Record<string, unknown>> {
    const variables: Record<string, unknown> = { login: args.username };
    for (let i = 0; i < args.windows.length; i++) {
      const window = args.windows[i];
      if (!window) {
        continue;
      }
      variables[`from${i}`] = window.from.toISOString();
      variables[`to${i}`] = `${utcDateString(window.to)}T23:59:59Z`;
    }
    const payload = await githubGraphql({
      token: args.token,
      query: historyDocument(args.windows.length),
      variables,
    });
    return userRecord(payload);
  }

  async function fetchHistorySequential(args: {
    username: string;
    token: string;
    windows: { from: Date; to: Date }[];
  }): Promise<Record<string, unknown>> {
    const user: Record<string, unknown> = {};
    for (let i = 0; i < args.windows.length; i++) {
      const window = args.windows[i];
      if (!window) {
        continue;
      }
      const payload = await githubGraphql({
        token: args.token,
        query: QUERY,
        variables: {
          login: args.username,
          from: window.from.toISOString(),
          to: `${utcDateString(window.to)}T23:59:59Z`,
        },
      });
      user[`y${i}`] = userRecord(payload).contributionsCollection;
    }
    return user;
  }

  async function fetchContributionHistory(args: {
    username: string;
    token: string;
  }): Promise<Contributions> {
    const createdAt = await fetchCreatedAt(args);
    const today = startOfUtcDay(new Date(now()));
    const windows = yearWindows(createdAt, today);
    if (windows.length === 0) {
      return { days: [], total: 0 };
    }

    let user: Record<string, unknown>;
    if (windows.length === 1) {
      user = await fetchHistoryBatched({ ...args, windows });
    } else {
      try {
        user = await fetchHistoryBatched({ ...args, windows });
      } catch (error) {
        if (!(error instanceof GitHubApiError) || !error.batchRetryable) {
          throw error;
        }
        user = await fetchHistorySequential({ ...args, windows });
      }
    }
    return flattenHistory(user, utcDateString(createdAt), utcDateString(today));
  }

  function cooldownForError(error: unknown): number {
    if (error instanceof GitHubApiError && error.retryAfterMs !== undefined) {
      return Math.min(maxRetryCooldownMs, Math.max(retryCooldownMs, error.retryAfterMs));
    }
    return retryCooldownMs;
  }

  async function cachedContributions(
    key: string,
    load: () => Promise<Contributions>,
  ): Promise<Contributions> {
    const currentTime = now();
    const cached = cache.get(key);
    if (cached && currentTime - cached.fetchedAt < cacheTtlMs) {
      return cached.contributions;
    }
    if (cached && currentTime < cached.retryAfter) {
      return cached.contributions;
    }
    const recentFailure = failures.get(key);
    if (!cached && recentFailure && currentTime < recentFailure.retryAfter) {
      throw recentFailure.error;
    }

    const existing = inFlight.get(key);
    if (existing) {
      return existing;
    }

    const refresh = (async () => {
      try {
        const contributions = await load();
        cache.set(key, { contributions, fetchedAt: now(), retryAfter: 0 });
        failures.delete(key);
        return contributions;
      } catch (error) {
        const retryAfter = now() + cooldownForError(error);
        if (cached) {
          cache.set(key, { ...cached, retryAfter });
          return cached.contributions;
        }
        failures.set(key, { error, retryAfter });
        throw error;
      } finally {
        inFlight.delete(key);
      }
    })();

    inFlight.set(key, refresh);
    return refresh;
  }

  return {
    getContributions(args: {
      username: string;
      token: string;
      days: number;
    }): Promise<Contributions> {
      return cachedContributions(cacheKey(args), () => fetchContributions(args));
    },
    getContributionHistory(args: { username: string; token: string }): Promise<Contributions> {
      return cachedContributions(`${args.username}:history`, () => fetchContributionHistory(args));
    },
  };
}

const defaultClient = createGitHubClient();

export async function getContributions(args: {
  username: string;
  token: string;
  days: number;
}): Promise<Contributions> {
  return defaultClient.getContributions(args);
}

export async function getContributionHistory(args: {
  username: string;
  token: string;
}): Promise<Contributions> {
  return defaultClient.getContributionHistory(args);
}
