// Bun loads `.env` automatically; no dotenv import is needed.
import { createApp, readConfig } from "./app.js";

// Bun.serve closes a connection after 10s without traffic by default, and a
// handler that is still awaiting GitHub counts as idle. A cold /streak can make
// a createdAt query, a batched history query, and per-year fallbacks, each with
// its own 10s timeout, so keep the socket open well past that budget.
const IDLE_TIMEOUT_SECONDS = 120;

const app = createApp();
const config = readConfig();

if (!config.token || !config.username) {
  console.error(
    "Warning: GITHUB_TOKEN and GITHUB_USERNAME must be set before /graph and /streak can render.",
  );
}

const server = Bun.serve({
  fetch: app.fetch,
  port: config.port,
  hostname: config.hostname,
  idleTimeout: IDLE_TIMEOUT_SECONDS,
});

console.error(`Listening on ${server.url}`);

// As PID 1 in a container, the runtime installs no default signal handlers.
// Drain in-flight requests so `docker rollout` and `docker stop` exit cleanly.
let shuttingDown = false;
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => {
    if (shuttingDown) return;
    shuttingDown = true;
    void server.stop().then(() => process.exit(0));
  });
}
