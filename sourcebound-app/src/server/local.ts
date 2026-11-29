import { serve } from "@hono/node-server";

import { createApp } from "./app.ts";
import { createLocalDb, migrate } from "./db.ts";
import { readEnv } from "./env.ts";
import { fetchPage, systemLookup } from "./net.ts";

const db = await createLocalDb();
await migrate(db);
const app = createApp({
  db,
  env: readEnv(process.env),
  fetchPage: (url) => fetchPage(url, systemLookup),
  lookup: systemLookup,
  now: () => Date.now(),
});

const port = 4732;
serve({ fetch: app.fetch, port, hostname: "127.0.0.1" }, () => {
  console.log(`API http://127.0.0.1:${port}`);
});
