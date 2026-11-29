import { Hono } from "hono";
import { handle } from "hono/vercel";

import { runWithOidc } from "./oidc.ts";
import { getProductionApp } from "./prod.ts";

const gateway = new Hono();

gateway.all("*", async (c) => {
  const app = await getProductionApp();
  return runWithOidc(c.req.header("x-vercel-oidc-token"), () => app.fetch(c.req.raw));
});

// Vercel Node functions treat a bare default-export function as (req, res).
// Export the Web fetch-style handler instead.
export default { fetch: handle(gateway) };
