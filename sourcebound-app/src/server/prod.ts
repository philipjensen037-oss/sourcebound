import { Hono } from "hono";

import { createApp } from "./app.ts";
import { createPostgres, migrate } from "./db.ts";
import { readEnv } from "./env.ts";
import { fetchPage, systemLookup } from "./net.ts";

let pending: Promise<Hono> | null = null;

export function getProductionApp(): Promise<Hono> {
  if (pending) return pending;
  pending = build().catch((error: unknown) => {
    pending = null;
    throw error;
  });
  return pending;
}

async function build(): Promise<Hono> {
  const databaseUrl = process.env.DATABASE_URL?.trim() ?? "";
  if (!databaseUrl) {
    const app = new Hono();
    app.get("/api/health", (c) => c.json({ ok: false }));
    app.all("/api/*", (c) =>
      c.json({ error: "DATABASE_URL is not set. Connect a Postgres database before using the API." }, 503),
    );
    return app;
  }
  const db = await createPostgres(databaseUrl);
  await migrate(db);
  return createApp({
    db,
    env: readEnv(process.env),
    fetchPage: (url) => fetchPage(url, systemLookup),
    lookup: systemLookup,
    now: () => Date.now(),
  });
}
