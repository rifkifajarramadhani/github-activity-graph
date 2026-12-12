import "dotenv/config";

import { serve } from "@hono/node-server";

import { createApp, readConfig } from "./app.js";

const app = createApp();
const config = readConfig();

if (!config.token || !config.username) {
  console.error(
    "Warning: GITHUB_TOKEN and GITHUB_USERNAME must be set before /graph and /streak can render.",
  );
}

serve(
  {
    fetch: app.fetch,
    port: config.port,
    hostname: config.hostname,
  },
  (info) => {
    console.error(`Listening on http://${info.address}:${info.port}`);
  },
);
