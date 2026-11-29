import { createHmac, randomBytes } from "node:crypto";

import type { Db } from "./db.ts";
import { assertPublicHttpUrl, type LookupFn } from "./net.ts";

export const WEBHOOK_EVENTS = ["bounty.opened", "bounty.closed", "submission.status"] as const;
export type WebhookEvent = (typeof WEBHOOK_EVENTS)[number];

export type WebhookPost = (
  url: string,
  body: string,
  headers: Record<string, string>,
) => Promise<{ status: number | null; error: string | null }>;

export function newWebhookSecret(): string {
  return `whsec_${randomBytes(24).toString("base64url")}`;
}

/** Signature header value: t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<body>"> */
export function signWebhook(secret: string, body: string, timestamp: number): string {
  const t = Math.floor(timestamp / 1000);
  const v1 = createHmac("sha256", secret).update(`${t}.${body}`).digest("hex");
  return `t=${t},v1=${v1}`;
}

/** Webhook targets must be https and resolve to public addresses (same SSRF rules as source checks). */
export async function assertWebhookUrl(raw: string, lookup: LookupFn): Promise<{ ok: true; href: string } | { ok: false; error: string }> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, error: "The webhook URL is not valid." };
  }
  if (url.protocol !== "https:") return { ok: false, error: "Webhook URLs must use https." };
  const gate = await assertPublicHttpUrl(url.href, lookup);
  if (!gate.ok) return { ok: false, error: gate.error.replace("source", "webhook") };
  return gate;
}

export const defaultWebhookPost: WebhookPost = async (url, body, headers) => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4000);
  try {
    const response = await fetch(url, {
      method: "POST",
      body,
      headers: { "content-type": "application/json", "user-agent": "SourceboundWebhook/1.0", ...headers },
      redirect: "manual",
      signal: controller.signal,
    });
    await response.body?.cancel().catch(() => undefined);
    return { status: response.status, error: response.ok ? null : `HTTP ${response.status}` };
  } catch (error) {
    return { status: null, error: error instanceof Error && error.name === "AbortError" ? "timeout" : "unreachable" };
  } finally {
    clearTimeout(timer);
  }
};

type HookRow = { id: string; api_key_id: string; url: string; secret: string; events_json: string; failures: number };

/**
 * Delivers one event. `apiKeyId` limits delivery to that key's hooks (for
 * submission status); otherwise every subscribed hook gets it. Hooks that
 * fail 10 times in a row are disabled.
 */
export async function deliver(
  deps: { db: Db; lookup: LookupFn; postWebhook: WebhookPost; now: () => number },
  event: WebhookEvent,
  data: Record<string, unknown>,
  apiKeyId?: string | null,
): Promise<void> {
  const rows = await deps.db.query<HookRow>(
    `SELECT w.id, w.api_key_id, w.url, w.secret, w.events_json, w.failures
     FROM webhooks w JOIN api_keys k ON k.id = w.api_key_id
     WHERE w.disabled_at IS NULL AND k.revoked_at IS NULL ${apiKeyId ? "AND w.api_key_id = $1" : ""}`,
    apiKeyId ? [apiKeyId] : [],
  );
  const targets = rows.filter((row) => {
    try {
      return (JSON.parse(row.events_json) as string[]).includes(event);
    } catch {
      return false;
    }
  });
  await Promise.all(
    targets.map(async (hook) => {
      const id = crypto.randomUUID();
      const body = JSON.stringify({ id, event, createdAt: new Date(deps.now()).toISOString(), data });
      // Re-check the target at delivery time in case DNS changed since registration.
      const gate = await assertWebhookUrl(hook.url, deps.lookup);
      const result = gate.ok
        ? await deps.postWebhook(gate.href, body, {
            "x-sourcebound-event": event,
            "x-sourcebound-delivery": id,
            "x-sourcebound-signature": signWebhook(hook.secret, body, deps.now()),
          })
        : { status: null, error: gate.error };
      const ok = result.status !== null && result.status >= 200 && result.status < 300;
      const failures = ok ? 0 : hook.failures + 1;
      await deps.db.query(
        `UPDATE webhooks SET last_status = $2, last_attempt_at = now(), failures = $3,
           disabled_at = CASE WHEN $3 >= 10 THEN now() ELSE disabled_at END
         WHERE id = $1`,
        [hook.id, ok ? `ok ${result.status}` : (result.error ?? "failed"), failures],
      );
      await deps.db.query(
        "INSERT INTO webhook_deliveries (id, webhook_id, event, status, http_status) VALUES ($1, $2, $3, $4, $5)",
        [id, hook.id, event, ok ? "delivered" : (result.error ?? "failed"), result.status],
      );
    }),
  );
}
