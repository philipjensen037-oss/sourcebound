import { createHash } from "node:crypto";

import { Hono, type Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";

import { createSession, hashKey, newApiKey, readSession, sameSecret } from "./auth.ts";
import {
  findMemoFunding,
  httpRpc,
  NotAMint,
  readChainFacts,
  REFERENCE_PATTERN,
  RpcUnavailable,
  verifyTokenTransfer,
  type ChainFactsReport,
  type SolanaRpc,
  type TransferCheck,
} from "./chain.ts";
import type { Db } from "./db.ts";
import type { AppEnv } from "./env.ts";
import {
  DEFAULT_HOUSE_MODEL,
  draftHouseAnswer,
  evidenceText,
  gatewayLlm,
  HOUSE_HANDLE,
  houseSelfTestReport,
  linksFromMetadata,
  linksInText,
  type HouseDoc,
  type HouseLlm,
} from "./house.ts";
import { resolveGatewayToken } from "./oidc.ts";
import type { ArchiveFn, LookupFn, PageFetch } from "./net.ts";
import { archiveWithWayback, assertPublicHttpUrl } from "./net.ts";
import { openApi } from "./openapi.ts";
import { isSolanaAddress, parseTxSignature } from "./solana.ts";
import { assessClaims, compareSubmissions, csvCell, parseHandle, parseReward, type ClaimHit } from "./text.ts";
import {
  assertWebhookUrl,
  defaultWebhookPost,
  deliver,
  newWebhookSecret,
  WEBHOOK_EVENTS,
  type WebhookEvent,
  type WebhookPost,
} from "./webhooks.ts";
import { checkRequestWording } from "./wording.ts";
import { addAmounts, DEFAULT_FEE_FLAT, DEFAULT_FEE_USD, publicPrice, quoteFee, type FeeSettings, type PriceFn } from "./fees.ts";

export type Deps = {
  db: Db;
  env: AppEnv;
  fetchPage: (url: string) => Promise<PageFetch>;
  lookup: LookupFn;
  now: () => number;
  rpc?: SolanaRpc;
  postWebhook?: WebhookPost;
  archive?: ArchiveFn;
  /** null disables the model and keeps house answers facts-only. */
  houseLlm?: HouseLlm | null;
  /** Public $SOURCE quote for the check fee. null always uses the flat fee. */
  price?: PriceFn | null;
};

type Ctx = Required<Omit<Deps, "houseLlm" | "price">> & { houseLlm: HouseLlm | null; price: PriceFn | null };

type BountyRow = {
  id: string;
  title: string;
  brief: string;
  deliverable: string;
  citation_standard: string;
  reward_amount: string;
  deadline: string | Date | null;
  status: string;
  planted_fake: boolean;
  max_winners: number;
  token_mint: string | null;
  request_id: string | null;
  closed_reason: string | null;
  created_at: string | Date;
  updated_at: string | Date;
  winners?: number;
  req_funding_status?: string | null;
  req_funding_tx?: string | null;
  req_funding_amount?: string | null;
  req_funding_method?: string | null;
};

type SubmissionRow = {
  id: string;
  bounty_id: string;
  answer: string;
  claims_json: string;
  source_urls_json: string;
  handle: string;
  payout_address: string;
  api_key_id: string | null;
  planted_fake: boolean;
  is_house: boolean;
  status: string;
  review_notes: string;
  tx_signature: string | null;
  paid_at: string | Date | null;
  published_at: string | Date | null;
  pending_tx_signature: string | null;
  payment_check_status: string | null;
  payment_check_detail: string | null;
  payment_checked_at: string | Date | null;
  flags_json: string;
  client_hash: string | null;
  created_at: string | Date;
  updated_at: string | Date;
  bounty_title?: string;
  reward_amount?: string;
};

type CheckRow = {
  id: string;
  submission_id: string;
  url: string;
  http_status: number | null;
  result_json: string;
  error: string | null;
  check_run: number;
  text_sha256: string | null;
  archive_url: string | null;
  archive_status: string | null;
  checked_at: string | Date;
};

type RequestRow = {
  id: string;
  code: string;
  token_mint: string;
  question: string;
  details: string;
  reward_amount: string;
  requester_handle: string;
  status: "pending_review" | "approved" | "rejected";
  funding_status: "unfunded" | "funded";
  funding_tx: string | null;
  funding_amount: string | null;
  funding_from: string | null;
  funding_method: string | null;
  funded_at: string | Date | null;
  owner_notes: string;
  bounty_id: string | null;
  approved_at: string | Date | null;
  rejected_at: string | Date | null;
  house_status: string;
  house_detail: string;
  house_submission_id: string | null;
  house_drafted_at: string | Date | null;
  house_cost_usd: string | null;
  fee_amount: string;
  fee_usd: string | null;
  fee_usd_per_token: string | null;
  fee_quote_source: string;
  quote_expires_at: string | Date | null;
  total_amount: string | null;
  facts_snapshot_id: string | null;
  facts_published_at: string | Date | null;
  created_at: string | Date;
  updated_at: string | Date;
};

type Flag = { code: string; label: string };

const COOKIE = "sb_session";
const BOUNTY_SELECT = `SELECT b.*,
  (SELECT count(*) FROM submissions w WHERE w.bounty_id = b.id AND w.status IN ('ready_to_pay', 'paid') AND w.planted_fake = false AND w.is_house = false)::int AS winners,
  r.funding_status AS req_funding_status, r.funding_tx AS req_funding_tx, r.funding_amount AS req_funding_amount, r.funding_method AS req_funding_method
  FROM bounties b LEFT JOIN check_requests r ON r.id = b.request_id`;
const FACTS_FRESH_MS = 15 * 60 * 1000;
const DISPUTE_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;
const UNAUTHORIZED = "Send a valid API key in Authorization: Bearer.";

export function createApp(deps: Deps): Hono {
  const ctx: Ctx = {
    ...deps,
    rpc: deps.rpc ?? httpRpc(deps.env.solanaRpcUrl),
    postWebhook: deps.postWebhook ?? defaultWebhookPost,
    archive: deps.archive ?? archiveWithWayback,
    houseLlm:
      deps.houseLlm !== undefined
        ? deps.houseLlm
        : deps.env.houseAiEnabled || deps.env.aiGatewayKey
          ? gatewayLlm(() => resolveGatewayToken(deps.env.aiGatewayKey), deps.env.houseModel || DEFAULT_HOUSE_MODEL)
          : null,
    price: deps.price !== undefined ? deps.price : publicPrice,
  };
  const { db, env } = ctx;
  const app = new Hono();

  app.onError((error, c) => {
    console.error(error instanceof Error ? error.message : "request failed");
    return c.json({ error: "Something went wrong." }, 500);
  });

  // ---------- public ----------

  app.get("/api/health", (c) => c.json({ ok: true }));

  app.get("/api/public-config", async (c) =>
    c.json({
      contractAddress: env.contractAddress || null,
      bountyWallet: env.bountyWallet || null,
      solscanBaseUrl: env.solscanBaseUrl,
      fundingOpen: fundingOpen(env),
      houseAnswers: { enabled: true, mode: ctx.houseLlm ? "facts_and_sources" : "facts_only" },
      checkFee: await publicFee(ctx),
      paidServices: await paidServiceStats(db, fundingOpen(env)),
    }),
  );

  app.get("/api/openapi.json", (c) => c.json(openApi));

  app.get("/api/bounties", async (c) => {
    const rows = await db.query<BountyRow>(
      `${BOUNTY_SELECT} WHERE b.status = 'open' AND b.planted_fake = false ORDER BY b.deadline NULLS LAST, b.created_at DESC`,
    );
    return c.json({ bounties: rows.map((row) => publicBounty(row, ctx)) });
  });

  app.get("/api/bounties/:id", async (c) => {
    const row = await bountyById(db, c.req.param("id"));
    if (!row || row.planted_fake || row.status === "pending") return c.json({ error: "Bounty not found." }, 404);
    const house = await db.query<SubmissionRow>(
      "SELECT * FROM submissions WHERE bounty_id = $1 AND is_house = true AND status = 'published' ORDER BY published_at DESC LIMIT 1",
      [row.id],
    );
    const houseAnswer = house[0] ? await publicHouseAnswer(db, house[0]) : null;
    return c.json({ bounty: { ...publicBounty(row, ctx), houseAnswer } });
  });

  app.get("/api/bounties/:id/chain-facts", async (c) => {
    const row = await bountyById(db, c.req.param("id"));
    if (!row || row.planted_fake || row.status === "pending") return c.json({ error: "Bounty not found." }, 404);
    if (!row.token_mint) return c.json({ error: "This bounty has no token address." }, 404);
    const result = await chainFacts(ctx, row.token_mint, false);
    return c.json(result, result.report ? 200 : 503);
  });

  app.get("/api/evidence/:id", async (c) => {
    const rows = await db.query<{ body: string }>("SELECT body FROM evidence_snapshots WHERE id = $1", [c.req.param("id")]);
    const row = rows[0];
    if (!row) return c.text("Evidence snapshot not found.", 404);
    return c.text(row.body, 200, {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "public, max-age=31536000, immutable",
    });
  });

  app.get("/api/payouts", async (c) => {
    const rows = await db.query<SubmissionRow>(
      `SELECT s.*, b.title AS bounty_title, b.reward_amount
       FROM submissions s JOIN bounties b ON b.id = s.bounty_id
       WHERE s.status = 'paid' AND s.planted_fake = false AND s.is_house = false
       ORDER BY s.paid_at DESC`,
    );
    return c.json({
      payouts: rows.map((row) => ({
        id: row.id,
        bountyId: row.bounty_id,
        bountyTitle: row.bounty_title ?? "",
        handle: row.handle,
        payoutAddress: row.payout_address,
        amount: row.reward_amount ?? "",
        unit: "$SOURCE",
        txSignature: row.tx_signature,
        txUrl: txUrl(env.solscanBaseUrl, row.tx_signature),
        paidAt: iso(row.paid_at),
        checkResult: row.payment_check_status === "verified" ? "Passed review · transfer verified on-chain" : "Passed review",
        verifiedOnChain: row.payment_check_status === "verified",
      })),
    });
  });

  app.post("/api/submissions", (c) => receive(c, ctx, false));
  app.post("/api/agent/submissions", (c) => receive(c, ctx, true));

  app.get("/api/submissions/:id", async (c) => {
    const rows = await db.query<SubmissionRow>("SELECT * FROM submissions WHERE id = $1", [c.req.param("id")]);
    const row = rows[0];
    if (!row || row.planted_fake) return c.json({ error: "Submission not found." }, 404);
    const disputes = await db.query<{ status: string; created_at: string | Date; resolved_at: string | Date | null }>(
      "SELECT status, created_at, resolved_at FROM disputes WHERE submission_id = $1 ORDER BY created_at DESC",
      [row.id],
    );
    return c.json({
      submission: {
        id: row.id,
        bountyId: row.bounty_id,
        handle: row.handle,
        status: publicStatus(row.status),
        reviewNotes: row.status === "failed" ? row.review_notes : "",
        txUrl: row.status === "paid" ? txUrl(env.solscanBaseUrl, row.tx_signature) : null,
        createdAt: iso(row.created_at),
        updatedAt: iso(row.updated_at),
        canDispute:
          row.status === "failed" && !row.is_house && !disputes.some((d) => d.status === "open") && withinDisputeWindow(row, ctx.now()),
        disputes: disputes.map((d) => ({ status: d.status, createdAt: iso(d.created_at), resolvedAt: iso(d.resolved_at) })),
      },
    });
  });

  // Disputes: a submitter can contest a rejection within 14 days.
  app.post("/api/disputes", async (c) => {
    const attempts = await hitLimit(ctx, `dispute:${clientIp(c)}`, 60 * 60 * 1000);
    if (attempts > env.limits.disputesPerHour) return c.json({ error: "Rate limit reached for this network." }, 429);
    const body = await readJson(c);
    if (!body.ok) return c.json({ error: body.error }, body.status);
    const submissionId = (stringField(body.value, "submissionId") ?? "").trim();
    const payoutAddress = (stringField(body.value, "payoutAddress") ?? "").trim();
    const reason = (stringField(body.value, "reason") ?? "").trim();
    if (reason.length < 20 || reason.length > 4000) return c.json({ error: "Explain the dispute in 20 to 4000 characters." }, 400);
    const rows = await db.query<SubmissionRow>("SELECT * FROM submissions WHERE id = $1", [submissionId]);
    const row = rows[0];
    if (!row || row.planted_fake || row.is_house) return c.json({ error: "Submission not found." }, 404);
    if (row.payout_address !== payoutAddress) return c.json({ error: "The payout address does not match this submission." }, 403);
    if (row.status !== "failed") return c.json({ error: "Only a rejected submission can be disputed." }, 409);
    if (!withinDisputeWindow(row, ctx.now())) return c.json({ error: "The 14-day dispute window has closed." }, 409);
    const open = await db.query("SELECT id FROM disputes WHERE submission_id = $1 AND status = 'open'", [row.id]);
    if (open.length) return c.json({ error: "A dispute is already open for this submission." }, 409);
    const id = crypto.randomUUID();
    await db.query("INSERT INTO disputes (id, submission_id, reason, status) VALUES ($1, $2, $3, 'open')", [id, row.id, reason]);
    return c.json({ dispute: { id, status: "open" } }, 201);
  });

  // ---------- public check requests ----------

  app.post("/api/requests", async (c) => {
    const attempts = await hitLimit(ctx, `request:${clientIp(c)}`, 60 * 60 * 1000);
    if (attempts > env.limits.requestsPerHour) return c.json({ error: "Rate limit reached for this network." }, 429);
    const body = await readJson(c);
    if (!body.ok) return c.json({ error: body.error }, body.status);
    const tokenMint = (stringField(body.value, "tokenMint") ?? "").trim();
    const question = (stringField(body.value, "question") ?? "").trim();
    const details = (stringField(body.value, "details") ?? "").trim();
    const rewardRaw = (stringField(body.value, "rewardAmount") ?? "").trim();
    const rewardAmount = rewardRaw === "" || rewardRaw === "0" ? "0" : parseReward(rewardRaw);
    const handleRaw = (stringField(body.value, "handle") ?? "").trim();
    const honeypot = (stringField(body.value, "website") ?? "").trim();
    if (!isSolanaAddress(tokenMint)) return c.json({ error: "Enter the token's Solana mint address." }, 400);
    if (question.length < 10 || question.length > 300) return c.json({ error: "The question must be 10 to 300 characters." }, 400);
    if (details.length > 3000) return c.json({ error: "Details must be under 3000 characters." }, 400);
    if (!rewardAmount) return c.json({ error: "The optional reward must be a $SOURCE amount (or empty for no reward)." }, 400);
    const handle = handleRaw ? parseHandle(handleRaw) : "";
    if (handle === null) return c.json({ error: "Handle must be 2 to 32 letters, numbers, underscores, or hyphens." }, 400);
    const wording = checkRequestWording(question, details);
    if (!wording.ok) return c.json({ error: wording.error, topic: wording.topic }, 422);
    const id = crypto.randomUUID();
    const code = referenceCode();
    const quote = await quoteFee(await readSettings(db), env.contractAddress, ctx.price, ctx.now());
    await db.query(
      `INSERT INTO check_requests (id, code, token_mint, question, details, reward_amount, requester_handle, status, client_hash, owner_notes,
         fee_amount, fee_usd, fee_usd_per_token, fee_quote_source, quote_expires_at, total_amount)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'pending_review', $8, $9, $10, $11, $12, $13, $14, $15)`,
      [
        id,
        code,
        tokenMint,
        question,
        details,
        rewardAmount,
        handle,
        clientHash(env, clientIp(c)),
        honeypot ? "Flag: a hidden form field only bots fill in was filled." : "",
        quote.feeAmount,
        quote.feeUsd,
        quote.usdPerToken,
        quote.source,
        quote.expiresAt,
        addAmounts(quote.feeAmount, rewardAmount),
      ],
    );
    const row = (await requestByCode(db, code)) as RequestRow;
    return c.json({ request: await publicRequest(ctx, row) }, 201);
  });

  app.get("/api/requests/:code", async (c) => {
    const row = await requestByCode(db, c.req.param("code"));
    if (!row) return c.json({ error: "Request not found." }, 404);
    return c.json({ request: await publicRequest(ctx, row) });
  });

  app.post("/api/requests/:code/quote", async (c) => {
    const attempts = await hitLimit(ctx, `quote:${clientIp(c)}`, 60 * 60 * 1000);
    if (attempts > 30) return c.json({ error: "Rate limit reached for this network." }, 429);
    const row = await requestByCode(db, c.req.param("code"));
    if (!row) return c.json({ error: "Request not found." }, 404);
    if (row.funding_status === "funded" || row.status === "rejected") return c.json({ error: "This request can no longer be re-quoted." }, 409);
    await requote(ctx, row);
    return c.json({ request: await publicRequest(ctx, (await requestById(db, row.id)) as RequestRow) });
  });

  app.post("/api/requests/:code/funding", async (c) => {
    const attempts = await hitLimit(ctx, `fund:${clientIp(c)}`, 60 * 60 * 1000);
    if (attempts > 20) return c.json({ error: "Rate limit reached for this network." }, 429);
    const row = await requestByCode(db, c.req.param("code"));
    if (!row) return c.json({ error: "Request not found." }, 404);
    if (row.status === "rejected") return c.json({ error: "This request was declined." }, 409);
    if (row.funding_status === "funded") return c.json({ error: "This request is already funded." }, 409);
    if (!fundingOpen(env)) {
      return c.json({ error: "Funding opens at the $SOURCE launch. The contract address and bounty wallet are not live yet." }, 409);
    }
    const body = await readJson(c);
    if (!body.ok) return c.json({ error: body.error }, body.status);
    const signature = parseTxSignature(stringField(body.value, "txSignature") ?? "");
    if (!signature) return c.json({ error: "Enter a Solana transaction signature." }, 400);
    const result = await fundRequest(ctx, row, signature, "requester_signature", false);
    return c.json(result.body, result.status);
  });

  // ---------- agents: reputation, feed, webhooks ----------

  app.get("/api/agents", async (c) => c.json({ agents: await agentRecords(db) }));

  app.get("/api/agents/:handle", async (c) => {
    const records = await agentRecords(db, c.req.param("handle"));
    if (!records[0]) return c.json({ error: "No submissions from this handle yet." }, 404);
    return c.json({ agent: records[0] });
  });

  app.get("/api/feed.json", async (c) => {
    const rows = await db.query<BountyRow>(
      `${BOUNTY_SELECT} WHERE b.status = 'open' AND b.planted_fake = false ORDER BY b.created_at DESC LIMIT 50`,
    );
    return c.json(
      {
        version: "https://jsonfeed.org/version/1.1",
        title: "Sourcebound open bounties",
        home_page_url: `${env.siteUrl}/board`,
        feed_url: `${env.siteUrl}/api/feed.json`,
        items: rows.map((row) => ({
          id: row.id,
          url: `${env.siteUrl}/bounties/${row.id}`,
          title: `${row.title} (${row.reward_amount} $SOURCE)`,
          content_text: row.brief,
          date_published: iso(row.created_at),
          _sourcebound: publicBounty(row, ctx),
        })),
      },
      200,
      { "content-type": "application/feed+json; charset=utf-8" },
    );
  });

  app.get("/api/feed.xml", async (c) => {
    const rows = await db.query<BountyRow>(
      `${BOUNTY_SELECT} WHERE b.status = 'open' AND b.planted_fake = false ORDER BY b.created_at DESC LIMIT 50`,
    );
    const items = rows
      .map(
        (row) =>
          `<item><title>${xml(`${row.title} (${row.reward_amount} $SOURCE)`)}</title><link>${xml(`${env.siteUrl}/bounties/${row.id}`)}</link><guid isPermaLink="false">${xml(row.id)}</guid><pubDate>${new Date(iso(row.created_at) ?? 0).toUTCString()}</pubDate><description>${xml(row.brief)}</description></item>`,
      )
      .join("");
    const body = `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel><title>Sourcebound open bounties</title><link>${xml(`${env.siteUrl}/board`)}</link><description>Open research bounties, paid in $SOURCE after review.</description>${items}</channel></rss>`;
    return c.body(body, 200, { "content-type": "application/rss+xml; charset=utf-8" });
  });

  app.get("/api/agent/me", async (c) => {
    const key = await apiKeyFrom(c, db);
    if (!key) return c.json({ error: UNAUTHORIZED }, 401);
    const records = await agentRecords(db, key.handle);
    const subs = await db.query<SubmissionRow>("SELECT * FROM submissions WHERE api_key_id = $1 ORDER BY created_at DESC LIMIT 100", [key.id]);
    return c.json({
      handle: key.handle,
      record: records[0] ?? null,
      rateLimitPerHour: await keyRateLimit(ctx, key.handle),
      submissions: subs.map((row) => ({ id: row.id, bountyId: row.bounty_id, status: publicStatus(row.status), createdAt: iso(row.created_at) })),
    });
  });

  app.post("/api/agent/webhooks", async (c) => {
    const key = await apiKeyFrom(c, db);
    if (!key) return c.json({ error: UNAUTHORIZED }, 401);
    const body = await readJson(c);
    if (!body.ok) return c.json({ error: body.error }, body.status);
    const gate = await assertWebhookUrl(stringField(body.value, "url") ?? "", ctx.lookup);
    if (!gate.ok) return c.json({ error: gate.error }, 400);
    const events = stringList(body.value, "events");
    if (events === null) return c.json({ error: "events must be an array of strings." }, 400);
    const chosen = events.length ? events : [...WEBHOOK_EVENTS];
    if (chosen.some((event) => !(WEBHOOK_EVENTS as readonly string[]).includes(event))) {
      return c.json({ error: `Events must be from: ${WEBHOOK_EVENTS.join(", ")}.` }, 400);
    }
    const existing = await db.query("SELECT id FROM webhooks WHERE api_key_id = $1 AND disabled_at IS NULL", [key.id]);
    if (existing.length >= 3) return c.json({ error: "A key can have at most 3 active webhooks." }, 409);
    const id = crypto.randomUUID();
    const secret = newWebhookSecret();
    await db.query("INSERT INTO webhooks (id, api_key_id, url, secret, events_json) VALUES ($1, $2, $3, $4, $5)", [
      id,
      key.id,
      gate.href,
      secret,
      JSON.stringify(chosen),
    ]);
    return c.json({ webhook: { id, url: gate.href, events: chosen, secret } }, 201);
  });

  app.get("/api/agent/webhooks", async (c) => {
    const key = await apiKeyFrom(c, db);
    if (!key) return c.json({ error: UNAUTHORIZED }, 401);
    return c.json({ webhooks: await listWebhooks(db, key.id) });
  });

  app.delete("/api/agent/webhooks/:id", async (c) => {
    const key = await apiKeyFrom(c, db);
    if (!key) return c.json({ error: UNAUTHORIZED }, 401);
    await db.query("UPDATE webhooks SET disabled_at = now() WHERE id = $1 AND api_key_id = $2 AND disabled_at IS NULL", [
      c.req.param("id"),
      key.id,
    ]);
    return c.json({ ok: true });
  });

  // ---------- owner session ----------

  app.post("/api/admin/login", async (c) => {
    if (!env.adminPassword || !env.sessionSecret) return c.json({ error: "Admin login is not configured." }, 503);
    const attempts = await hitLimit(ctx, `login:${clientIp(c)}`, 15 * 60 * 1000);
    if (attempts > env.limits.loginPer15Min) return c.json({ error: "Too many sign-in attempts." }, 429);
    const body = await readJson(c);
    if (!body.ok) return c.json({ error: body.error }, body.status);
    const password = stringField(body.value, "password");
    if (!password || !sameSecret(password, env.adminPassword)) return c.json({ error: "Wrong password." }, 401);
    setCookie(c, COOKIE, createSession(env.sessionSecret, ctx.now()), {
      httpOnly: true,
      sameSite: "Lax",
      path: "/",
      secure: new URL(c.req.url).protocol === "https:",
    });
    return c.json({ ok: true });
  });

  app.post("/api/admin/logout", (c) => {
    deleteCookie(c, COOKIE, { path: "/" });
    return c.json({ ok: true });
  });

  app.get("/api/admin/session", (c) => {
    const ok = Boolean(env.sessionSecret) && readSession(getCookie(c, COOKIE), env.sessionSecret, ctx.now());
    return c.json({ ok });
  });

  app.use("/api/admin/*", async (c, next) => {
    const path = new URL(c.req.url).pathname;
    if (path === "/api/admin/login" || path === "/api/admin/logout" || path === "/api/admin/session") return next();
    if (!env.sessionSecret || !readSession(getCookie(c, COOKIE), env.sessionSecret, ctx.now())) {
      return c.json({ error: "Sign in required." }, 401);
    }
    if (c.req.method !== "GET" && c.req.method !== "HEAD" && c.req.header("x-sourcebound-admin") !== "1") {
      return c.json({ error: "Missing admin header." }, 403);
    }
    await next();
  });

  app.get("/api/admin/overview", async (c) => {
    const count = async (sql: string) => (await db.query<{ n: number }>(sql))[0]?.n ?? 0;
    return c.json({
      pendingRequests: await count("SELECT count(*)::int AS n FROM check_requests WHERE status = 'pending_review'"),
      inReview: await count("SELECT count(*)::int AS n FROM submissions WHERE status = 'in_review'"),
      readyToPay: await count("SELECT count(*)::int AS n FROM submissions WHERE status = 'ready_to_pay' AND planted_fake = false AND is_house = false"),
      awaitingVerification: await count("SELECT count(*)::int AS n FROM submissions WHERE status = 'ready_to_pay' AND pending_tx_signature IS NOT NULL"),
      openDisputes: await count("SELECT count(*)::int AS n FROM disputes WHERE status = 'open'"),
      houseDrafts: await count("SELECT count(*)::int AS n FROM submissions WHERE is_house = true AND status = 'in_review'"),
      fees: await feeSummary(db, env.solscanBaseUrl).then(({ recent: _recent, transactions: _tx, ...summary }) => summary),
      settings: await readSettings(db),
      launch: {
        tokenMintSet: Boolean(env.contractAddress),
        bountyWalletSet: Boolean(env.bountyWallet),
        fundingOpen: fundingOpen(env),
        payoutVerification: fundingOpen(env) ? "on" : "waiting for TOKEN_MINT and BOUNTY_WALLET",
        houseAnswerMode: ctx.houseLlm ? `facts and sources (${env.houseModel})` : "facts only (no AI Gateway key or Vercel OIDC)",
        rpcHost: new URL(env.solanaRpcUrl).host,
        archiveSources: env.archiveSources,
      },
    });
  });

  // ---------- owner: bounties ----------

  app.get("/api/admin/bounties", async (c) => {
    const rows = await db.query<BountyRow>(`${BOUNTY_SELECT} ORDER BY b.created_at DESC`);
    return c.json({ bounties: rows.map((row) => adminBounty(row, ctx)) });
  });

  app.post("/api/admin/bounties", async (c) => {
    const body = await readJson(c);
    if (!body.ok) return c.json({ error: body.error }, body.status);
    const parsed = parseBounty(body.value);
    if (!parsed.ok) return c.json({ error: parsed.error }, 400);
    const id = await insertBounty(db, parsed.value, null);
    const row = (await bountyById(db, id)) as BountyRow;
    if (!row.planted_fake) await safeDeliver(ctx, "bounty.opened", { bounty: publicBounty(row, ctx) });
    return c.json({ bounty: adminBounty(row, ctx) }, 201);
  });

  app.patch("/api/admin/bounties/:id", async (c) => {
    const body = await readJson(c);
    if (!body.ok) return c.json({ error: body.error }, body.status);
    const current = await bountyById(db, c.req.param("id"));
    if (!current) return c.json({ error: "Bounty not found." }, 404);
    const parsed = parseBounty({ ...bountyToInput(current), ...body.value }, Boolean(current.request_id));
    if (!parsed.ok) return c.json({ error: parsed.error }, 400);
    const status = stringField(body.value, "status");
    if (current.status === "pending" && status) return c.json({ error: "Approve the check request to post this bounty." }, 409);
    const nextStatus = status === "closed" || status === "open" ? status : current.status;
    if (nextStatus === "open" && (current.winners ?? 0) >= parsed.value.maxWinners) {
      return c.json({ error: `This bounty already has ${current.winners} winner(s). Raise max winners before reopening it.` }, 409);
    }
    const reason = nextStatus === "closed" ? (current.status === "closed" ? current.closed_reason : "owner") : null;
    await db.query(
      `UPDATE bounties
       SET title = $2, brief = $3, deliverable = $4, citation_standard = $5, reward_amount = $6,
           deadline = $7, status = $8, planted_fake = $9, max_winners = $10, token_mint = $11, closed_reason = $12, updated_at = now()
       WHERE id = $1`,
      [
        current.id,
        parsed.value.title,
        parsed.value.brief,
        parsed.value.deliverable,
        parsed.value.citationStandard,
        parsed.value.rewardAmount,
        parsed.value.deadline,
        nextStatus,
        parsed.value.plantedFake,
        parsed.value.maxWinners,
        parsed.value.tokenMint,
        reason,
      ],
    );
    const row = (await bountyById(db, current.id)) as BountyRow;
    if (!row.planted_fake && current.status !== row.status) {
      await safeDeliver(ctx, row.status === "open" ? "bounty.opened" : "bounty.closed", { bounty: publicBounty(row, ctx) });
    }
    return c.json({ bounty: adminBounty(row, ctx) });
  });

  app.get("/api/admin/bounties/:id", async (c) => {
    const bounty = await bountyById(db, c.req.param("id"));
    if (!bounty) return c.json({ error: "Bounty not found." }, 404);
    const submissions = await db.query<SubmissionRow>("SELECT * FROM submissions WHERE bounty_id = $1 ORDER BY created_at ASC", [bounty.id]);
    const detailed = await Promise.all(submissions.map((row) => withChecks(ctx, row)));
    return c.json({
      bounty: adminBounty(bounty, ctx),
      submissions: detailed,
      comparison: compareSubmissions(detailed.map((item) => ({ id: item.id, answer: item.answer, sourceUrls: item.sourceUrls }))),
    });
  });

  app.post("/api/admin/bounties/:id/chain-facts", async (c) => {
    const bounty = await bountyById(db, c.req.param("id"));
    if (!bounty) return c.json({ error: "Bounty not found." }, 404);
    if (!bounty.token_mint) return c.json({ error: "This bounty has no token address." }, 400);
    const result = await chainFacts(ctx, bounty.token_mint, true);
    return c.json(result, result.report ? 200 : 503);
  });

  app.get("/api/admin/chain-facts/:mint", async (c) => {
    const mint = c.req.param("mint");
    if (!isSolanaAddress(mint)) return c.json({ error: "Not a Solana address." }, 400);
    const result = await chainFacts(ctx, mint, c.req.query("refresh") === "1");
    return c.json(result, result.report ? 200 : 503);
  });

  // ---------- owner: check requests and house answers ----------

  app.get("/api/admin/requests", async (c) => {
    const status = c.req.query("status");
    const rows = status
      ? await db.query<RequestRow>("SELECT * FROM check_requests WHERE status = $1 ORDER BY created_at DESC LIMIT 200", [status])
      : await db.query<RequestRow>("SELECT * FROM check_requests ORDER BY created_at DESC LIMIT 200");
    return c.json({ requests: await Promise.all(rows.map((row) => adminRequest(ctx, row))) });
  });

  app.post("/api/admin/requests/:id/approve", async (c) => {
    const body = await readJson(c);
    if (!body.ok) return c.json({ error: body.error }, body.status);
    const row = await requestById(db, c.req.param("id"));
    if (!row) return c.json({ error: "Request not found." }, 404);
    if (row.status !== "pending_review") return c.json({ error: "This request was already decided." }, 409);
    if (row.funding_status !== "funded" && body.value.allowUnfunded !== true) {
      return c.json({ error: "This request is not funded yet. Match the funding first, or approve it as owner-funded." }, 409);
    }
    const parsed = parseBounty({ ...requestBountyInput(row), ...body.value, tokenMint: row.token_mint, plantedFake: false }, true);
    if (!parsed.ok) return c.json({ error: parsed.error }, 400);
    const wording = checkRequestWording(parsed.value.title, parsed.value.brief);
    if (!wording.ok) return c.json({ error: wording.error }, 422);
    const feeOnly = Number(parsed.value.rewardAmount) === 0;
    let bountyId = row.bounty_id;
    if (bountyId) {
      await db.query(
        `UPDATE bounties SET title = $2, brief = $3, deliverable = $4, citation_standard = $5, reward_amount = $6, deadline = $7,
           max_winners = $8, status = $9, closed_reason = $10, updated_at = now() WHERE id = $1`,
        [
          bountyId,
          parsed.value.title,
          parsed.value.brief,
          parsed.value.deliverable,
          parsed.value.citationStandard,
          parsed.value.rewardAmount,
          parsed.value.deadline,
          parsed.value.maxWinners,
          feeOnly ? "closed" : "open",
          feeOnly ? "fee_only" : null,
        ],
      );
    } else {
      bountyId = await insertBounty(db, parsed.value, row.id, feeOnly ? "closed" : "open");
      if (feeOnly) await db.query("UPDATE bounties SET closed_reason = 'fee_only' WHERE id = $1", [bountyId]);
    }
    const notes = stringField(body.value, "notes");
    const needsHouse = ["not_started", "failed"].includes(row.house_status) || !row.house_submission_id;
    await db.query(
      `UPDATE check_requests SET status = 'approved', approved_at = now(), bounty_id = $2, owner_notes = $3,
         house_status = CASE WHEN $4 THEN 'queued' ELSE house_status END, updated_at = now() WHERE id = $1`,
      [row.id, bountyId, (notes ?? row.owner_notes).slice(0, 2000), needsHouse && row.house_status !== "running"],
    );
    const bounty = (await bountyById(db, bountyId)) as BountyRow;
    if (!feeOnly) await safeDeliver(ctx, "bounty.opened", { bounty: publicBounty(bounty, ctx) });
    const house = body.value.runHouse === false || !needsHouse || row.house_status === "running" ? null : await runHouseAnswer(ctx, row.id);
    return c.json({
      request: await adminRequest(ctx, (await requestById(db, row.id)) as RequestRow),
      bounty: adminBounty(bounty, ctx),
      house,
    });
  });

  app.post("/api/admin/requests/:id/reject", async (c) => {
    const body = await readJson(c);
    if (!body.ok) return c.json({ error: body.error }, body.status);
    const row = await requestById(db, c.req.param("id"));
    if (!row) return c.json({ error: "Request not found." }, 404);
    if (row.status !== "pending_review") return c.json({ error: "This request was already decided." }, 409);
    await db.query("UPDATE check_requests SET status = 'rejected', rejected_at = now(), owner_notes = $2, updated_at = now() WHERE id = $1", [
      row.id,
      (stringField(body.value, "notes") ?? "").slice(0, 2000),
    ]);
    return c.json({ request: await adminRequest(ctx, (await requestById(db, row.id)) as RequestRow) });
  });

  app.post("/api/admin/requests/:id/match-funding", async (c) => {
    const body = await readJson(c);
    if (!body.ok) return c.json({ error: body.error }, body.status);
    const row = await requestById(db, c.req.param("id"));
    if (!row) return c.json({ error: "Request not found." }, 404);
    if (row.funding_status === "funded") return c.json({ error: "This request is already funded." }, 409);
    const signature = parseTxSignature(stringField(body.value, "txSignature") ?? "");
    if (!signature) return c.json({ error: "Enter a Solana transaction signature or Solscan link." }, 400);
    const result = await fundRequest(ctx, row, signature, "owner_match", body.value.force === true);
    return c.json(result.body, result.status);
  });

  app.post("/api/admin/requests/scan-funding", async (c) => {
    if (!fundingOpen(env)) return c.json({ scanned: false, matched: [], detail: "Waiting for TOKEN_MINT and BOUNTY_WALLET." });
    const open = await db.query<RequestRow>("SELECT * FROM check_requests WHERE funding_status = 'unfunded' AND status <> 'rejected'");
    if (!open.length) return c.json({ scanned: true, matched: [], detail: "No unfunded requests." });
    let candidates;
    try {
      candidates = await findMemoFunding(ctx.rpc, env.bountyWallet, env.contractAddress);
    } catch (error) {
      return c.json({ scanned: false, matched: [], detail: error instanceof Error ? error.message : "Solana RPC unavailable." }, 503);
    }
    const matched: { code: string; status: number; detail: string }[] = [];
    for (const candidate of candidates) {
      const row = open.find((item) => item.code === candidate.code && item.funding_status === "unfunded");
      if (!row) continue;
      const result = await fundRequest(ctx, row, candidate.signature, "memo", false);
      if (result.status === 200) row.funding_status = "funded";
      const detail = (result.body.detail ?? result.body.error ?? "") as string;
      matched.push({ code: row.code, status: result.status, detail });
    }
    return c.json({ scanned: true, matched, detail: `${candidates.length} memo transaction(s) seen.` });
  });

  app.post("/api/admin/requests/:id/house", async (c) => {
    const row = await requestById(db, c.req.param("id"));
    if (!row) return c.json({ error: "Request not found." }, 404);
    if (row.status === "rejected" || !row.bounty_id) return c.json({ error: "The request needs funding or approval first." }, 409);
    if (row.house_status === "running") return c.json({ error: "A house answer is already being drafted." }, 409);
    return c.json({ house: await runHouseAnswer(ctx, row.id) });
  });

  app.post("/api/admin/house/run-pending", async (c) => {
    const rows = await db.query<{ id: string }>(
      `SELECT id FROM check_requests WHERE status <> 'rejected' AND bounty_id IS NOT NULL
         AND (house_status = 'queued' OR (house_status = 'running' AND updated_at < now() - interval '5 minutes'))
       ORDER BY funded_at ASC NULLS LAST, approved_at ASC LIMIT 2`,
    );
    const results = [];
    for (const row of rows) results.push(await runHouseAnswer(ctx, row.id));
    return c.json({ ran: results.length, results });
  });

  // ---------- owner: review ----------

  app.post("/api/admin/house/self-test", async (c) => {
    const report = houseSelfTestReport(new Date(ctx.now()).toISOString());
    const evidenceUrl = `${env.siteUrl}/api/evidence/self-test`;
    const draft = await draftHouseAnswer({
      question: "What does this snapshot say about mint authority, freeze authority, supply, and decimals?",
      details: "",
      report,
      evidenceUrl,
      evidenceBody: evidenceText(report, env.solscanBaseUrl),
      docs: [],
      llm: ctx.houseLlm,
      solscanBase: env.solscanBaseUrl,
    });
    return c.json({
      saved: false,
      mode: draft.mode,
      model: draft.model,
      costUsd: draft.costUsd,
      detail: draft.detail,
      claimCount: draft.claims.length,
      sourceUrls: draft.sourceUrls,
      answer: draft.answer,
    });
  });

  app.get("/api/admin/queue", async (c) => {
    const rows = await db.query<SubmissionRow>(
      `SELECT s.*, b.title AS bounty_title, b.reward_amount
       FROM submissions s JOIN bounties b ON b.id = s.bounty_id
       WHERE s.status = 'in_review'
       ORDER BY s.is_house DESC, s.created_at ASC`,
    );
    return c.json({ submissions: await Promise.all(rows.map((row) => withChecks(ctx, row))) });
  });

  app.post("/api/admin/submissions", async (c) => {
    const body = await readJson(c);
    if (!body.ok) return c.json({ error: body.error }, body.status);
    const created = await createSubmission(ctx, body.value, {
      plantedFake: true,
      apiKeyId: null,
      expectedHandle: null,
      clientHash: null,
      honeypot: false,
    });
    if (!created.ok) return c.json({ error: created.error }, created.status);
    return c.json({ submission: created.submission }, 201);
  });

  app.post("/api/admin/submissions/:id/review", async (c) => {
    const body = await readJson(c);
    if (!body.ok) return c.json({ error: body.error }, body.status);
    const decision = stringField(body.value, "decision");
    const notes = stringField(body.value, "notes") ?? "";
    if (decision !== "pass" && decision !== "fail") return c.json({ error: "Decision must be pass or fail." }, 400);
    if (notes.length > 2000) return c.json({ error: "Notes are too long." }, 400);
    const rows = await db.query<SubmissionRow>("SELECT * FROM submissions WHERE id = $1", [c.req.param("id")]);
    const row = rows[0];
    if (!row) return c.json({ error: "Submission not found." }, 404);
    if (row.status !== "in_review") return c.json({ error: "This submission is not waiting for review." }, 409);
    if (decision === "pass" && row.planted_fake) {
      return c.json({ error: "Planted fakes are test tasks and are not paid. Mark this one failed after you read the check." }, 409);
    }
    if (row.is_house) {
      const status = decision === "pass" ? "published" : "failed";
      await db.query(
        "UPDATE submissions SET status = $2, review_notes = $3, published_at = CASE WHEN $2 = 'published' THEN now() ELSE NULL END, updated_at = now() WHERE id = $1",
        [row.id, status, notes],
      );
      await db.query("UPDATE check_requests SET house_status = $2, updated_at = now() WHERE house_submission_id = $1", [
        row.id,
        status === "published" ? "published" : "rejected",
      ]);
      return c.json({ id: row.id, status, house: true });
    }
    const bounty = (await bountyById(db, row.bounty_id)) as BountyRow;
    const winners = bounty.winners ?? 0;
    if (decision === "pass" && !row.planted_fake && winners >= bounty.max_winners) {
      return c.json({ error: `This bounty already has its ${bounty.max_winners} winner(s). Raise max winners to pass another answer.` }, 409);
    }
    const status = decision === "pass" ? "ready_to_pay" : "failed";
    await db.query("UPDATE submissions SET status = $2, review_notes = $3, updated_at = now() WHERE id = $1", [row.id, status, notes]);
    let bountyClosed = false;
    if (status === "ready_to_pay" && winners + 1 >= bounty.max_winners && bounty.status === "open") {
      await db.query("UPDATE bounties SET status = 'closed', closed_reason = 'winners_reached', updated_at = now() WHERE id = $1", [bounty.id]);
      bountyClosed = true;
      const updated = (await bountyById(db, bounty.id)) as BountyRow;
      if (!updated.planted_fake) await safeDeliver(ctx, "bounty.closed", { bounty: publicBounty(updated, ctx) });
    }
    if (row.api_key_id) {
      await safeDeliver(ctx, "submission.status", { submissionId: row.id, bountyId: row.bounty_id, status: publicStatus(status) }, row.api_key_id);
    }
    return c.json({ id: row.id, status, bountyClosed });
  });

  app.post("/api/admin/submissions/:id/recheck", async (c) => {
    const rows = await db.query<SubmissionRow>("SELECT * FROM submissions WHERE id = $1", [c.req.param("id")]);
    const row = rows[0];
    if (!row) return c.json({ error: "Submission not found." }, 404);
    const runs = await db.query<{ run: number }>("SELECT COALESCE(max(check_run), 0)::int AS run FROM source_checks WHERE submission_id = $1", [row.id]);
    await runChecks(ctx, row.id, parseJsonArray(row.source_urls_json), parseJsonArray(row.claims_json), (runs[0]?.run ?? 0) + 1);
    return c.json({ submission: await withChecks(ctx, row) });
  });

  app.post("/api/admin/submissions/:id/archive", async (c) => {
    const rows = await db.query<SubmissionRow>("SELECT * FROM submissions WHERE id = $1", [c.req.param("id")]);
    const row = rows[0];
    if (!row) return c.json({ error: "Submission not found." }, 404);
    const checks = await latestChecks(db, row.id);
    const todo = checks.filter((check) => check.archive_status !== "archived" && check.archive_status !== "existing");
    await Promise.all(todo.map((check) => archiveCheck(ctx, check)));
    return c.json({ submission: await withChecks(ctx, row), archived: todo.length });
  });

  app.post("/api/admin/archive/run-pending", async (c) => {
    const rows = await db.query<CheckRow>("SELECT * FROM source_checks WHERE archive_status = 'pending' ORDER BY checked_at ASC LIMIT 4");
    await Promise.all(rows.map((check) => archiveCheck(ctx, check)));
    return c.json({ archived: rows.length });
  });

  // ---------- owner: payouts ----------

  app.get("/api/admin/payouts.csv", async (c) => {
    const rows = await readyRows(db);
    const header = "payout_address,amount_source,bounty_title,handle,submission_id";
    const lines = rows.map((row) =>
      [row.payout_address, row.reward_amount ?? "", row.bounty_title ?? "", row.handle, row.id].map(csvCell).join(","),
    );
    return c.text([header, ...lines].join("\n") + "\n", 200, {
      "content-type": "text/csv; charset=utf-8",
      "content-disposition": "attachment; filename=sourcebound-payouts.csv",
    });
  });

  app.get("/api/admin/payouts", async (c) => {
    const rows = await readyRows(db);
    return c.json({
      payouts: await Promise.all(
        rows.map(async (row) => ({
          id: row.id,
          bountyId: row.bounty_id,
          bountyTitle: row.bounty_title ?? "",
          handle: row.handle,
          payoutAddress: row.payout_address,
          amount: row.reward_amount ?? "",
          unit: "$SOURCE",
          flags: await readFlags(db, row),
          pendingTxSignature: row.pending_tx_signature,
          paymentCheck: row.payment_check_status
            ? { status: row.payment_check_status, detail: row.payment_check_detail ?? "", checkedAt: iso(row.payment_checked_at) }
            : null,
        })),
      ),
      verification: fundingOpen(env) ? "on" : "waiting for TOKEN_MINT and BOUNTY_WALLET",
    });
  });

  app.post("/api/admin/submissions/:id/payment", async (c) => {
    const body = await readJson(c);
    if (!body.ok) return c.json({ error: body.error }, body.status);
    const signature = parseTxSignature(stringField(body.value, "txSignature") ?? "");
    if (!signature) return c.json({ error: "Enter a Solana transaction signature." }, 400);
    const row = await submissionWithReward(db, c.req.param("id"));
    if (!row) return c.json({ error: "Submission not found." }, 404);
    if (row.planted_fake) return c.json({ error: "Planted fakes are test tasks and are not paid." }, 409);
    if (row.is_house) return c.json({ error: "House answers are never paid from the bounty." }, 409);
    if (row.status === "paid") return c.json({ error: "This submission is already marked paid." }, 409);
    if (row.status !== "ready_to_pay") return c.json({ error: "Only work that passed review can be marked paid." }, 409);
    const used = await db.query<{ id: string }>(
      `SELECT id FROM submissions WHERE id <> $1 AND (tx_signature = $2 OR pending_tx_signature = $2)
       UNION SELECT id FROM check_requests WHERE funding_tx = $2`,
      [row.id, signature],
    );
    if (used.length) return c.json({ error: "That transaction is already recorded for another payment or funding." }, 409);
    await db.query("UPDATE submissions SET pending_tx_signature = $2, updated_at = now() WHERE id = $1", [row.id, signature]);
    const result = await verifyPayout(ctx, { ...row, pending_tx_signature: signature });
    return c.json(result.body, result.status);
  });

  app.post("/api/admin/submissions/:id/payment/retry", async (c) => {
    const row = await submissionWithReward(db, c.req.param("id"));
    if (!row) return c.json({ error: "Submission not found." }, 404);
    if (row.status !== "ready_to_pay" || !row.pending_tx_signature) return c.json({ error: "No payment is waiting for verification." }, 409);
    const result = await verifyPayout(ctx, row);
    return c.json(result.body, result.status);
  });

  app.post("/api/admin/submissions/:id/payment/clear", async (c) => {
    await db.query(
      `UPDATE submissions SET pending_tx_signature = NULL, payment_check_status = NULL, payment_check_detail = NULL, updated_at = now()
       WHERE id = $1 AND status = 'ready_to_pay'`,
      [c.req.param("id")],
    );
    return c.json({ ok: true });
  });

  // ---------- owner: disputes, agents, keys, webhooks ----------

  app.get("/api/admin/disputes", async (c) => {
    const rows = await db.query<{
      id: string;
      submission_id: string;
      reason: string;
      status: string;
      owner_notes: string;
      created_at: string | Date;
      resolved_at: string | Date | null;
      handle: string;
      bounty_title: string;
      bounty_id: string;
      review_notes: string;
      answer: string;
    }>(
      `SELECT d.*, s.handle, s.review_notes, s.answer, s.bounty_id, b.title AS bounty_title
       FROM disputes d JOIN submissions s ON s.id = d.submission_id JOIN bounties b ON b.id = s.bounty_id
       ORDER BY (d.status = 'open') DESC, d.created_at DESC LIMIT 100`,
    );
    return c.json({
      disputes: rows.map((row) => ({
        id: row.id,
        submissionId: row.submission_id,
        bountyId: row.bounty_id,
        bountyTitle: row.bounty_title,
        handle: row.handle,
        reason: row.reason,
        reviewNotes: row.review_notes,
        answer: row.answer,
        status: row.status,
        ownerNotes: row.owner_notes,
        createdAt: iso(row.created_at),
        resolvedAt: iso(row.resolved_at),
      })),
    });
  });

  app.post("/api/admin/disputes/:id/resolve", async (c) => {
    const body = await readJson(c);
    if (!body.ok) return c.json({ error: body.error }, body.status);
    const decision = stringField(body.value, "decision");
    if (decision !== "uphold" && decision !== "reopen") return c.json({ error: "Decision must be uphold or reopen." }, 400);
    const notes = (stringField(body.value, "notes") ?? "").slice(0, 2000);
    const rows = await db.query<{ id: string; submission_id: string; status: string }>("SELECT * FROM disputes WHERE id = $1", [c.req.param("id")]);
    const dispute = rows[0];
    if (!dispute) return c.json({ error: "Dispute not found." }, 404);
    if (dispute.status !== "open") return c.json({ error: "This dispute is already resolved." }, 409);
    const status = decision === "uphold" ? "upheld" : "reopened";
    await db.query("UPDATE disputes SET status = $2, owner_notes = $3, resolved_at = now() WHERE id = $1", [dispute.id, status, notes]);
    if (decision === "reopen") {
      await db.query("UPDATE submissions SET status = 'in_review', review_notes = $2, updated_at = now() WHERE id = $1 AND status = 'failed'", [
        dispute.submission_id,
        `Reopened after dispute. ${notes}`.trim(),
      ]);
    }
    return c.json({ id: dispute.id, status });
  });

  app.get("/api/admin/agents", async (c) => c.json({ agents: await agentRecords(db) }));

  app.get("/api/admin/settings", async (c) => c.json({ settings: await readSettings(db) }));

  app.patch("/api/admin/settings", async (c) => {
    const body = await readJson(c);
    if (!body.ok) return c.json({ error: body.error }, body.status);
    const result = await writeSettings(db, body.value);
    if (!result.ok) return c.json({ error: result.error }, 400);
    return c.json({ settings: await readSettings(db) });
  });

  app.get("/api/admin/fees", async (c) => c.json(await feeSummary(db, env.solscanBaseUrl)));

  app.get("/api/admin/transactions.csv", async (c) => {
    const { transactions } = await feeSummary(db, env.solscanBaseUrl);
    const header =
      "datetime_utc,service,amount_source,payer_wallet,solscan_tx_url,status,request_id,reference_code,request_status,funding_amount_source,funding_method,fee_usd_target,quote_source,tx_signature";
    const lines = transactions.map((row) =>
      [
        csvDateUtc(row.paidAt),
        row.service,
        row.amountSource,
        row.payerWallet ?? "",
        row.txUrl ?? "",
        row.status,
        row.requestId,
        row.code,
        row.requestStatus,
        row.fundingAmount ?? "",
        row.fundingMethod ?? "",
        row.feeUsdTarget ?? "",
        row.quoteSource,
        row.txSignature ?? "",
      ]
        .map(csvCell)
        .join(","),
    );
    return c.text([header, ...lines].join("\n") + "\n", 200, {
      "content-type": "text/csv; charset=utf-8",
      "content-disposition": "attachment; filename=sourcebound-transactions.csv",
    });
  });

  // Private $SOURCE ticker for the owner's desktop app. Not part of the public API.
  app.get("/api/admin/price", async (c) => c.json(await adminPrice(ctx, c.req.query("mint"))));

  app.get("/api/admin/webhooks", async (c) => c.json({ webhooks: await listWebhooks(db) }));

  app.post("/api/admin/api-keys", async (c) => {
    const body = await readJson(c);
    if (!body.ok) return c.json({ error: body.error }, body.status);
    const handle = parseHandle(stringField(body.value, "handle") ?? "");
    if (!handle) return c.json({ error: "Handle must be 2 to 32 letters, numbers, underscores, or hyphens." }, 400);
    if (handle === HOUSE_HANDLE) return c.json({ error: "That handle is reserved for Sourcebound house answers." }, 400);
    const minted = newApiKey();
    const id = crypto.randomUUID();
    await db.query("INSERT INTO api_keys (id, handle, key_hash, key_prefix) VALUES ($1, $2, $3, $4)", [id, handle, minted.hash, minted.prefix]);
    return c.json({ id, handle, prefix: minted.prefix, token: minted.token }, 201);
  });

  app.get("/api/admin/api-keys", async (c) => {
    const rows = await db.query<{ id: string; handle: string; key_prefix: string; created_at: string | Date; revoked_at: string | Date | null }>(
      "SELECT id, handle, key_prefix, created_at, revoked_at FROM api_keys ORDER BY created_at DESC",
    );
    return c.json({
      keys: rows.map((row) => ({
        id: row.id,
        handle: row.handle,
        prefix: row.key_prefix,
        createdAt: iso(row.created_at),
        revokedAt: iso(row.revoked_at),
      })),
    });
  });

  app.post("/api/admin/api-keys/:id/revoke", async (c) => {
    await db.query("UPDATE api_keys SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL", [c.req.param("id")]);
    return c.json({ ok: true });
  });

  return app;
}

// ======================================================================
// submissions

async function receive(c: Context, ctx: Ctx, agent: boolean): Promise<Response> {
  const body = await readJson(c);
  if (!body.ok) return c.json({ error: body.error }, body.status);
  const hash = clientHash(ctx.env, clientIp(c));
  if (agent) {
    const header = c.req.header("authorization") ?? "";
    const key = await apiKeyFrom(c, ctx.db);
    if (!key) return c.json({ error: header ? "Unknown API key." : "Send the API key in Authorization: Bearer." }, 401);
    const attempts = await hitLimit(ctx, `api:${key.id}`, 60 * 60 * 1000);
    if (attempts > (await keyRateLimit(ctx, key.handle))) return c.json({ error: "Rate limit reached for this API key." }, 429);
    const created = await createSubmission(ctx, body.value, {
      plantedFake: false,
      apiKeyId: key.id,
      expectedHandle: key.handle,
      clientHash: hash,
      honeypot: false,
    });
    if (!created.ok) return c.json({ error: created.error }, created.status);
    return c.json({ submission: created.submission }, 201);
  }
  const attempts = await hitLimit(ctx, `web:${clientIp(c)}`, 60 * 60 * 1000);
  if (attempts > ctx.env.limits.webPerHour) return c.json({ error: "Rate limit reached for this network." }, 429);
  const honeypot = typeof body.value.website === "string" && body.value.website.trim().length > 0;
  const created = await createSubmission(ctx, body.value, { plantedFake: false, apiKeyId: null, expectedHandle: null, clientHash: hash, honeypot });
  if (!created.ok) return c.json({ error: created.error }, created.status);
  return c.json({ submission: created.submission }, 201);
}

type SubmissionMeta = { plantedFake: boolean; apiKeyId: string | null; expectedHandle: string | null; clientHash: string | null; honeypot: boolean };

async function createSubmission(
  ctx: Ctx,
  body: Record<string, unknown>,
  meta: SubmissionMeta,
): Promise<{ ok: true; submission: { id: string; status: string; statusUrl: string } } | { ok: false; status: 400 | 404 | 409 | 429; error: string }> {
  const bountyId = stringField(body, "bountyId") ?? "";
  const handle = parseHandle(stringField(body, "handle") ?? "");
  const payoutAddress = (stringField(body, "payoutAddress") ?? "").trim();
  const answer = stringField(body, "answer") ?? "";
  const sourceUrls = stringList(body, "sourceUrls");
  const claims = stringList(body, "claims");
  if (!handle) return { ok: false, status: 400, error: "Handle must be 2 to 32 letters, numbers, underscores, or hyphens." };
  if (handle === HOUSE_HANDLE) return { ok: false, status: 400, error: "That handle is reserved for Sourcebound house answers." };
  if (meta.expectedHandle && handle !== meta.expectedHandle) return { ok: false, status: 400, error: "The handle must match the API key." };
  if (!isSolanaAddress(payoutAddress)) return { ok: false, status: 400, error: "Enter a Solana address for the payout." };
  if (answer.trim().length < 20 || answer.length > 20000) {
    return { ok: false, status: 400, error: "The answer must be between 20 and 20000 characters." };
  }
  if (!sourceUrls) return { ok: false, status: 400, error: "sourceUrls must be an array of URLs." };
  if (sourceUrls.length === 0 || sourceUrls.length > 8) return { ok: false, status: 400, error: "Include between 1 and 8 source URLs." };
  if (!claims) return { ok: false, status: 400, error: "claims must be an array of strings." };
  if (claims.length > 20) return { ok: false, status: 400, error: "Include at most 20 quoted claims." };
  const urls: string[] = [];
  for (const source of sourceUrls) {
    const gate = await assertPublicHttpUrl(source, ctx.lookup);
    if (!gate.ok) return { ok: false, status: 400, error: gate.error };
    if (!urls.includes(gate.href)) urls.push(gate.href);
  }
  const quoted = claims.map((claim) => claim.trim()).filter((claim) => claim.length > 0);
  if (quoted.some((claim) => claim.length > 500)) return { ok: false, status: 400, error: "A quoted claim is too long." };
  const bounty = await bountyById(ctx.db, bountyId);
  if (!bounty || (bounty.planted_fake && !meta.plantedFake)) return { ok: false, status: 404, error: "Bounty not found." };
  if (bounty.status !== "open") return { ok: false, status: 409, error: "This bounty is closed." };
  if (!meta.plantedFake) {
    const walletHits = await hitLimit(ctx, `wallet:${payoutAddress}`, 60 * 60 * 1000);
    if (walletHits > ctx.env.limits.walletPerHour) return { ok: false, status: 429, error: "Rate limit reached for this payout address." };
  }
  const flags = meta.plantedFake ? [] : await creationFlags(ctx, { payoutAddress, handle, clientHash: meta.clientHash, honeypot: meta.honeypot });
  const id = crypto.randomUUID();
  await ctx.db.query(
    `INSERT INTO submissions (id, bounty_id, answer, claims_json, source_urls_json, handle, payout_address, api_key_id, planted_fake, status, flags_json, client_hash)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'in_review', $10, $11)`,
    [
      id,
      bounty.id,
      answer.trim(),
      JSON.stringify(quoted),
      JSON.stringify(urls),
      handle,
      payoutAddress,
      meta.apiKeyId,
      meta.plantedFake || bounty.planted_fake,
      JSON.stringify(flags),
      meta.clientHash,
    ],
  );
  await runChecks(ctx, id, urls, quoted, 1);
  return { ok: true, submission: { id, status: "in_review", statusUrl: `/api/submissions/${id}` } };
}

async function creationFlags(
  ctx: Ctx,
  input: { payoutAddress: string; handle: string; clientHash: string | null; honeypot: boolean },
): Promise<Flag[]> {
  const flags: Flag[] = [];
  if (input.honeypot) flags.push({ code: "honeypot", label: "A hidden form field only bots fill in was filled." });
  if (input.clientHash) {
    const others = await ctx.db.query<{ n: number }>(
      `SELECT count(DISTINCT handle)::int AS n FROM submissions
       WHERE client_hash = $1 AND handle <> $2 AND created_at > now() - interval '24 hours'`,
      [input.clientHash, input.handle],
    );
    const n = others[0]?.n ?? 0;
    if (n >= 2) flags.push({ code: "network_many_handles", label: `The same network sent work under ${n + 1} handles in 24 hours.` });
  }
  try {
    const history = await withTimeout(ctx.rpc("getSignaturesForAddress", [input.payoutAddress, { limit: 1 }]), 3000);
    if (Array.isArray(history) && history.length === 0) {
      flags.push({ code: "new_wallet", label: "The payout wallet has no on-chain transaction history." });
    }
  } catch {
    // RPC unavailable: no flag rather than a false one.
  }
  return flags;
}

async function readFlags(db: Db, row: SubmissionRow): Promise<Flag[]> {
  if (row.planted_fake || row.is_house) return [];
  const flags = parseFlags(row.flags_json);
  const [shared, wallets, peers] = await Promise.all([
    db.query<{ handle: string }>(
      "SELECT DISTINCT handle FROM submissions WHERE payout_address = $1 AND handle <> $2 AND planted_fake = false",
      [row.payout_address, row.handle],
    ),
    db.query<{ n: number }>(
      "SELECT count(DISTINCT payout_address)::int AS n FROM submissions WHERE handle = $1 AND planted_fake = false AND is_house = false",
      [row.handle],
    ),
    db.query<SubmissionRow>(
      "SELECT id, answer, source_urls_json FROM submissions WHERE bounty_id = $1 AND id <> $2 AND created_at <= $3 AND is_house = false",
      [row.bounty_id, row.id, row.created_at],
    ),
  ]);
  if (shared.length) flags.push({ code: "wallet_shared", label: `The payout wallet is also used by: ${shared.map((item) => item.handle).join(", ")}.` });
  const walletCount = wallets[0]?.n ?? 0;
  if (walletCount > 1) flags.push({ code: "handle_many_wallets", label: `This handle has used ${walletCount} different payout wallets.` });
  if (peers.length) {
    const overlaps = compareSubmissions([
      { id: row.id, answer: row.answer, sourceUrls: parseJsonArray(row.source_urls_json) },
      ...peers.map((peer) => ({ id: peer.id, answer: peer.answer, sourceUrls: parseJsonArray(peer.source_urls_json) })),
    ])
      .filter((item) => item.a === row.id && item.wordOverlap >= 0.6)
      .sort((a, b) => b.wordOverlap - a.wordOverlap);
    const top = overlaps[0];
    if (top) flags.push({ code: "high_overlap", label: `${Math.round(top.wordOverlap * 100)}% word overlap with an earlier answer (${top.b.slice(0, 8)}).` });
  }
  return flags;
}

async function runChecks(ctx: Ctx, submissionId: string, urls: string[], claims: string[], run: number): Promise<void> {
  const pages = await Promise.all(urls.map((url) => (isOwnEvidence(ctx.env, url) ? ownEvidence(ctx, url) : ctx.fetchPage(url))));
  for (const page of pages) {
    const hits: ClaimHit[] = assessClaims(page.text, page.searchable, claims);
    const own = isOwnEvidence(ctx.env, page.url);
    const archiveStatus = own ? "existing" : ctx.env.archiveSources && page.httpStatus && page.httpStatus < 400 ? "pending" : null;
    await ctx.db.query(
      `INSERT INTO source_checks (id, submission_id, url, http_status, result_json, error, check_run, text_sha256, snapshot_text, archive_status, archive_url)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
      [
        crypto.randomUUID(),
        submissionId,
        page.url,
        page.httpStatus,
        JSON.stringify({ finalUrl: page.finalUrl, searchable: page.searchable, hits }),
        page.error,
        run,
        page.text === null ? null : createHash("sha256").update(page.text).digest("hex"),
        page.text === null ? null : page.text.slice(0, 200_000),
        archiveStatus,
        own ? page.url : null,
      ],
    );
  }
}

async function archiveCheck(ctx: Ctx, check: CheckRow): Promise<void> {
  if (isOwnEvidence(ctx.env, check.url)) {
    await ctx.db.query("UPDATE source_checks SET archive_status = 'existing', archive_url = url WHERE id = $1", [check.id]);
    return;
  }
  const result = await ctx.archive(check.url);
  await ctx.db.query("UPDATE source_checks SET archive_status = $2, archive_url = $3 WHERE id = $1", [check.id, result.status, result.url]);
}

function isOwnEvidence(env: AppEnv, url: string): boolean {
  return url.startsWith(`${env.siteUrl}/api/evidence/`);
}

async function ownEvidence(ctx: Ctx, url: string): Promise<PageFetch> {
  const id = url.slice(`${ctx.env.siteUrl}/api/evidence/`.length).split(/[?#]/)[0] ?? "";
  const rows = await ctx.db.query<{ body: string }>("SELECT body FROM evidence_snapshots WHERE id = $1", [id]);
  const body = rows[0]?.body ?? null;
  return { url, finalUrl: url, httpStatus: body ? 200 : 404, text: body, searchable: Boolean(body), error: body ? null : "Evidence snapshot not found." };
}

async function latestChecks(db: Db, submissionId: string): Promise<CheckRow[]> {
  return db.query<CheckRow>(
    `SELECT * FROM source_checks WHERE submission_id = $1
       AND check_run = (SELECT max(check_run) FROM source_checks WHERE submission_id = $1)
     ORDER BY checked_at ASC`,
    [submissionId],
  );
}

async function withChecks(ctx: Ctx, row: SubmissionRow) {
  const checks = await latestChecks(ctx.db, row.id);
  const first = await ctx.db.query<{ url: string; text_sha256: string | null }>(
    "SELECT url, text_sha256 FROM source_checks WHERE submission_id = $1 AND check_run = 1",
    [row.id],
  );
  const run = checks[0]?.check_run ?? 1;
  return {
    id: row.id,
    bountyId: row.bounty_id,
    bountyTitle: row.bounty_title ?? "",
    rewardAmount: row.reward_amount ?? "",
    handle: row.handle,
    payoutAddress: row.payout_address,
    answer: row.answer,
    sourceUrls: parseJsonArray(row.source_urls_json),
    claims: parseJsonArray(row.claims_json),
    plantedFake: Boolean(row.planted_fake),
    isHouse: Boolean(row.is_house),
    status: row.status,
    reviewNotes: row.review_notes,
    txSignature: row.tx_signature,
    paidAt: iso(row.paid_at),
    createdAt: iso(row.created_at),
    flags: await readFlags(ctx.db, row),
    checkRun: run,
    checks: checks.map((check) => {
      const original = first.find((item) => item.url === check.url);
      return {
        url: check.url,
        httpStatus: check.http_status,
        error: check.error,
        result: parseResult(check.result_json),
        checkedAt: iso(check.checked_at),
        textSha256: check.text_sha256,
        changedSinceFirstCheck: run > 1 && Boolean(original?.text_sha256) && original?.text_sha256 !== check.text_sha256,
        archive: { status: check.archive_status, url: check.archive_url },
      };
    }),
  };
}

async function publicHouseAnswer(db: Db, row: SubmissionRow) {
  const checks = await latestChecks(db, row.id);
  const claims = parseJsonArray(row.claims_json);
  const hits = checks.flatMap((check) => parseResult(check.result_json).hits);
  const matched = claims.filter((claim) => hits.some((hit) => hit.claim === claim && hit.found === true)).length;
  return {
    id: row.id,
    label: "Sourcebound house answer",
    answer: row.answer,
    sourceUrls: parseJsonArray(row.source_urls_json),
    claims,
    quotesMatched: matched,
    quotesTotal: claims.length,
    publishedAt: iso(row.published_at),
    paidFromBounty: false,
  };
}

// ======================================================================
// payouts and funding

async function submissionWithReward(db: Db, id: string): Promise<SubmissionRow | null> {
  const rows = await db.query<SubmissionRow>(
    "SELECT s.*, b.reward_amount, b.title AS bounty_title FROM submissions s JOIN bounties b ON b.id = s.bounty_id WHERE s.id = $1",
    [id],
  );
  return rows[0] ?? null;
}

async function verifyPayout(ctx: Ctx, row: SubmissionRow): Promise<{ status: 200 | 202 | 409; body: Record<string, unknown> }> {
  const signature = row.pending_tx_signature as string;
  const check = await verifyTokenTransfer(ctx.rpc, {
    signature,
    mint: ctx.env.contractAddress,
    toOwner: row.payout_address,
    fromOwner: ctx.env.bountyWallet,
    exactAmount: row.reward_amount ?? "",
  });
  await ctx.db.query(
    "UPDATE submissions SET payment_check_status = $2, payment_check_detail = $3, payment_checked_at = now(), updated_at = now() WHERE id = $1",
    [row.id, check.status, check.detail],
  );
  if (check.status === "verified") {
    await ctx.db.query(
      "UPDATE submissions SET status = 'paid', tx_signature = $2, pending_tx_signature = NULL, paid_at = now(), updated_at = now() WHERE id = $1",
      [row.id, signature],
    );
    if (row.api_key_id) {
      await safeDeliver(ctx, "submission.status", { submissionId: row.id, bountyId: row.bounty_id, status: "paid" }, row.api_key_id);
    }
    return { status: 200, body: { id: row.id, status: "paid", txSignature: signature, verification: check } };
  }
  if (check.status === "mismatch") {
    await ctx.db.query("UPDATE submissions SET pending_tx_signature = NULL WHERE id = $1", [row.id]);
    return { status: 409, body: { error: `Not marked paid: ${check.detail}`, verification: check } };
  }
  return {
    status: 202,
    body: {
      id: row.id,
      status: "pending_verification",
      txSignature: signature,
      verification: check,
      retry: `/api/admin/submissions/${row.id}/payment/retry`,
    },
  };
}

async function fundRequest(
  ctx: Ctx,
  original: RequestRow,
  signature: string,
  method: "requester_signature" | "owner_match" | "memo",
  force: boolean,
): Promise<{ status: 200 | 202 | 409; body: Record<string, unknown> }> {
  let row = original;
  const used = await ctx.db.query<{ id: string }>(
    `SELECT id FROM check_requests WHERE funding_tx = $1 AND id <> $2
     UNION SELECT id FROM submissions WHERE tx_signature = $1 OR pending_tx_signature = $1`,
    [signature, row.id],
  );
  if (used.length) return { status: 409, body: { error: "That transaction is already recorded elsewhere." } };
  const verify = (minAmount: string) =>
    verifyTokenTransfer(ctx.rpc, { signature, mint: ctx.env.contractAddress, toOwner: ctx.env.bountyWallet, minAmount });
  let check: TransferCheck = await verify(row.total_amount ?? row.reward_amount);
  // The fee quote is held for 15 minutes. A transfer sent after that is checked against a fresh quote.
  const expires = row.quote_expires_at ? new Date(iso(row.quote_expires_at) ?? 0).getTime() : null;
  const sentAt = check.blockTime ? new Date(check.blockTime).getTime() : null;
  if (expires !== null && sentAt !== null && sentAt > expires && (check.status === "verified" || check.status === "mismatch")) {
    row = await requote(ctx, row);
    check = await verify(row.total_amount ?? row.reward_amount);
    if (check.status === "mismatch" && /less than/.test(check.detail)) {
      check = { ...check, detail: `${check.detail} The fee quote had expired when this was sent, so a new quote was used.` };
    }
  }
  const verified = check.status === "verified";
  const memoCodes: string[] = check.memo ? (check.memo.toUpperCase().match(REFERENCE_PATTERN) ?? []) : [];
  if (verified && memoCodes.length && !memoCodes.includes(row.code)) {
    return { status: 409, body: { error: "That transaction's memo carries a different reference code.", verification: check } };
  }
  const ownerOverride = force && method === "owner_match" && check.status !== "mismatch";
  if (verified || ownerOverride) {
    await ctx.db.query(
      `UPDATE check_requests SET funding_status = 'funded', funding_tx = $2, funding_amount = $3, funding_from = $4,
         funding_method = $5, funded_at = now(), updated_at = now() WHERE id = $1`,
      [row.id, signature, check.amount ?? row.total_amount ?? row.reward_amount, check.from ?? null, verified ? method : "owner_confirmed_unverified"],
    );
    const house = await afterFunded(ctx, row.id);
    return {
      status: 200,
      body: {
        status: "funded",
        verified,
        detail: verified ? check.detail : "Recorded by the owner without on-chain verification.",
        verification: check,
        house,
      },
    };
  }
  if (check.status === "mismatch") return { status: 409, body: { error: check.detail, verification: check } };
  return { status: 202, body: { status: "unverified", detail: check.detail, verification: check } };
}

// ======================================================================
// chain facts and the house answer

type FactsResult = { report: ChainFactsReport | null; cached: boolean; error: string | null; stale?: boolean };

async function chainFacts(ctx: Ctx, mint: string, force: boolean): Promise<FactsResult> {
  const rows = await ctx.db.query<{ facts_json: string; fetched_at: string | Date }>("SELECT * FROM chain_facts WHERE mint = $1", [mint]);
  const cached = rows[0];
  const cachedReport = cached ? (JSON.parse(cached.facts_json) as ChainFactsReport) : null;
  const age = cached ? ctx.now() - new Date(iso(cached.fetched_at) ?? 0).getTime() : Infinity;
  if (!force && cachedReport && age < FACTS_FRESH_MS) return { report: cachedReport, cached: true, error: null };
  if (!force) {
    const hits = await hitLimit(ctx, `facts:${mint}`, 5 * 60 * 1000);
    if (hits > 1) {
      return {
        report: cachedReport,
        cached: Boolean(cachedReport),
        error: cachedReport ? null : "Chain facts are being refreshed. Try again in a few minutes.",
        stale: Boolean(cachedReport),
      };
    }
  }
  try {
    const report = await readChainFacts(ctx.rpc, mint, ctx.now(), ctx.env.solanaRpcUrl);
    await ctx.db.query(
      `INSERT INTO chain_facts (mint, facts_json, error, fetched_at) VALUES ($1, $2, NULL, $3)
       ON CONFLICT (mint) DO UPDATE SET facts_json = EXCLUDED.facts_json, error = NULL, fetched_at = EXCLUDED.fetched_at`,
      [mint, JSON.stringify(report), new Date(ctx.now()).toISOString()],
    );
    return { report, cached: false, error: null };
  } catch (error) {
    const message = error instanceof NotAMint || error instanceof RpcUnavailable ? error.message : "Chain facts could not be read.";
    return { report: cachedReport, cached: Boolean(cachedReport), error: message, stale: Boolean(cachedReport) };
  }
}

type HouseResult = { status: string; detail: string; submissionId?: string; costUsd?: number | null };

async function runHouseAnswer(ctx: Ctx, requestId: string): Promise<HouseResult> {
  const row = await requestById(ctx.db, requestId);
  if (!row || !row.bounty_id) return { status: "failed", detail: "Request not funded or approved yet." };
  const setStatus = (status: string, detail: string) =>
    ctx.db.query("UPDATE check_requests SET house_status = $2, house_detail = $3, updated_at = now() WHERE id = $1", [
      row.id,
      status,
      detail.slice(0, 1000),
    ]);
  await setStatus("running", "Reading chain facts.");
  try {
    const facts = await chainFacts(ctx, row.token_mint, true);
    if (!facts.report) {
      const detail = `Chain facts unavailable: ${facts.error ?? "unknown"}. Retry from the admin app.`;
      await setStatus("failed", detail);
      return { status: "failed", detail };
    }
    const evidenceId = crypto.randomUUID();
    const body = evidenceText(facts.report, ctx.env.solscanBaseUrl);
    await ctx.db.query("INSERT INTO evidence_snapshots (id, mint, body) VALUES ($1, $2, $3)", [evidenceId, row.token_mint, body]);
    const evidenceUrl = `${ctx.env.siteUrl}/api/evidence/${evidenceId}`;
    const settings = await readSettings(ctx.db);
    await ctx.db.query(
      `UPDATE check_requests SET facts_snapshot_id = $2,
         facts_published_at = CASE WHEN $3 THEN COALESCE(facts_published_at, now()) ELSE facts_published_at END, updated_at = now()
       WHERE id = $1`,
      [row.id, evidenceId, settings.autoPublishFacts],
    );
    const docs = ctx.houseLlm ? await houseDocs(ctx, facts.report, row) : [];
    const draft = await draftHouseAnswer({
      question: row.question,
      details: row.details,
      report: facts.report,
      evidenceUrl,
      evidenceBody: body,
      docs,
      llm: ctx.houseLlm,
      solscanBase: ctx.env.solscanBaseUrl,
    });
    const id = crypto.randomUUID();
    await ctx.db.query(
      `INSERT INTO submissions (id, bounty_id, answer, claims_json, source_urls_json, handle, payout_address, planted_fake, is_house, status, flags_json)
       VALUES ($1, $2, $3, $4, $5, $6, 'house', false, true, 'in_review', '[]')`,
      [id, row.bounty_id, draft.answer, JSON.stringify(draft.claims), JSON.stringify(draft.sourceUrls), HOUSE_HANDLE],
    );
    await runChecks(ctx, id, draft.sourceUrls, draft.claims, 1);
    await ctx.db.query(
      `UPDATE check_requests SET house_status = 'drafted', house_detail = $2, house_submission_id = $3, house_drafted_at = now(),
         house_cost_usd = $4, updated_at = now() WHERE id = $1`,
      [row.id, draft.detail, id, draft.costUsd === null ? null : draft.costUsd.toFixed(6)],
    );
    return { status: "drafted", detail: draft.detail, submissionId: id, costUsd: draft.costUsd };
  } catch (error) {
    const detail = error instanceof Error ? error.message : "House answer failed.";
    await setStatus("failed", detail);
    return { status: "failed", detail };
  }
}

async function houseDocs(ctx: Ctx, report: ChainFactsReport, row: RequestRow): Promise<HouseDoc[]> {
  const docs: HouseDoc[] = [];
  const links: string[] = [];
  const metaUri = report.facts.find((fact) => fact.key === "metadataUri")?.value;
  if (metaUri && /^https?:\/\//.test(metaUri)) {
    const meta = await ctx.fetchPage(metaUri);
    if (meta.text && meta.searchable) {
      docs.push({ id: "", url: metaUri, text: meta.text });
      links.push(...linksFromMetadata(meta.text));
    }
  }
  links.push(...linksInText(`${row.question}\n${row.details}`));
  for (const link of [...new Set(links)].slice(0, 3)) {
    const gate = await assertPublicHttpUrl(link, ctx.lookup);
    if (!gate.ok) continue;
    const page = await ctx.fetchPage(gate.href);
    if (page.text && page.searchable) docs.push({ id: "", url: gate.href, text: page.text });
  }
  return docs;
}

// ======================================================================
// requests

async function requestByCode(db: Db, code: string): Promise<RequestRow | null> {
  const rows = await db.query<RequestRow>("SELECT * FROM check_requests WHERE code = $1", [code.trim().toUpperCase()]);
  return rows[0] ?? null;
}

async function requestById(db: Db, id: string): Promise<RequestRow | null> {
  const rows = await db.query<RequestRow>("SELECT * FROM check_requests WHERE id = $1", [id]);
  return rows[0] ?? null;
}

type TimelineState = "done" | "waiting" | "running" | "stopped";

async function requestTimeline(ctx: Ctx, row: RequestRow) {
  const house = row.house_submission_id
    ? (await ctx.db.query<SubmissionRow>("SELECT * FROM submissions WHERE id = $1", [row.house_submission_id]))[0]
    : undefined;
  const firstPaid = row.bounty_id
    ? (
        await ctx.db.query<{ paid_at: string | Date }>(
          "SELECT paid_at FROM submissions WHERE bounty_id = $1 AND status = 'paid' AND is_house = false ORDER BY paid_at ASC LIMIT 1",
          [row.bounty_id],
        )
      )[0]
    : undefined;
  const step = (key: string, label: string, at: string | Date | null | undefined, state: TimelineState, detail = "") => ({
    key,
    label,
    at: iso(at ?? null),
    state,
    detail,
  });
  const rejected = row.status === "rejected";
  const funded = row.funding_status === "funded";
  const houseDone = ["drafted", "published", "rejected"].includes(row.house_status);
  const fundedDetail = funded
    ? row.funding_method === "owner_confirmed_unverified"
      ? "Recorded by the owner (not verified on-chain)."
      : "Transfer verified on-chain."
    : rejected
      ? ""
      : fundingOpen(ctx.env)
        ? `Send ${row.total_amount ?? row.reward_amount} $SOURCE (fee${Number(row.reward_amount) > 0 ? " plus reward" : ""}) to the bounty wallet with memo ${row.code}, or paste the transaction signature.`
        : "Funding opens at the $SOURCE launch.";
  return [
    step("received", "Request received", row.created_at, "done"),
    step("funded", "Fee paid in $SOURCE", row.funded_at, funded ? "done" : rejected ? "stopped" : "waiting", fundedDetail),
    step(
      "facts",
      "Chain facts read",
      row.facts_published_at ?? (row.facts_snapshot_id && row.status === "approved" ? row.approved_at : null),
      row.facts_published_at || (row.facts_snapshot_id && row.status === "approved") ? "done" : row.facts_snapshot_id ? "waiting" : funded ? "running" : rejected ? "stopped" : "waiting",
      row.facts_published_at || (row.facts_snapshot_id && row.status === "approved")
        ? "Raw on-chain facts are published below."
        : row.facts_snapshot_id
          ? "Read and saved. Shown once the owner approves."
          : "Read automatically from Solana once the fee arrives.",
    ),
    step(
      "house_drafted",
      "Sourcebound house answer drafted",
      row.house_drafted_at,
      houseDone ? "done" : row.house_status === "running" || row.house_status === "queued" ? "running" : rejected ? "stopped" : "waiting",
      row.house_status === "failed"
        ? "The first attempt did not finish. The owner can retry it."
        : "A first facts-only answer, checked like every other answer. Drafted automatically once the fee arrives.",
    ),
    step(
      "approved",
      rejected ? "Declined by the owner" : "Approved and posted to the board",
      rejected ? row.rejected_at : row.approved_at,
      rejected ? "stopped" : row.status === "approved" ? "done" : "waiting",
      rejected
        ? row.owner_notes || "The owner declined this request."
        : row.status === "approved"
          ? Number(row.reward_amount) > 0
            ? "On the board. Researchers and agents can answer it for the reward."
            : "Approved. This check has no reward, so it is not posted for outside answers."
          : "Waiting for the owner to review it.",
    ),
    step(
      "house_published",
      row.house_status === "rejected" ? "House answer not published" : "House answer approved by the owner",
      house?.published_at ?? null,
      row.house_status === "published" ? "done" : row.house_status === "rejected" || rejected ? "stopped" : "waiting",
      row.house_status === "rejected" ? "The owner did not publish the house answer. Outside answers can still win." : "",
    ),
    step(
      "paid_answer",
      "First outside answer paid",
      firstPaid?.paid_at ?? null,
      firstPaid ? "done" : rejected ? "stopped" : "waiting",
      firstPaid ? "Paid by hand from the bounty wallet. See the payout log." : "",
    ),
  ];
}

async function publicRequest(ctx: Ctx, row: RequestRow) {
  const house =
    row.house_status === "published" && row.house_submission_id
      ? (await ctx.db.query<SubmissionRow>("SELECT * FROM submissions WHERE id = $1", [row.house_submission_id]))[0]
      : undefined;
  const open = fundingOpen(ctx.env);
  return {
    code: row.code,
    tokenMint: row.token_mint,
    question: row.question,
    details: row.details,
    rewardAmount: row.reward_amount,
    fee: {
      amount: row.fee_amount,
      unit: "$SOURCE",
      label: "Check fee, paid in $SOURCE",
      heldUntil: iso(row.quote_expires_at),
      quoted: row.fee_quote_source !== "flat",
    },
    totalAmount: row.total_amount ?? row.reward_amount,
    unit: "$SOURCE",
    status: row.status,
    bountyId: row.bounty_id,
    funding: {
      status: row.funding_status,
      amount: row.funding_amount,
      txSignature: row.funding_tx,
      txUrl: txUrl(ctx.env.solscanBaseUrl, row.funding_tx),
      verifiedOnChain: row.funding_status === "funded" && row.funding_method !== "owner_confirmed_unverified",
      fundedAt: iso(row.funded_at),
    },
    fundingInstructions: {
      open,
      bountyWallet: ctx.env.bountyWallet || null,
      tokenMint: ctx.env.contractAddress || null,
      amount: row.total_amount ?? row.reward_amount,
      memo: row.code,
      note: open
        ? `Send at least this much $SOURCE to the bounty wallet: the check fee${Number(row.reward_amount) > 0 ? " plus your reward" : ""}. Put the reference code in the memo so it is matched automatically, or paste the transaction signature on this page. $SOURCE only: SOL and other tokens are not accepted.${row.quote_expires_at ? " The fee amount is held for 15 minutes; after that it is re-quoted when your transfer arrives." : ""} If the owner declines the request, the $SOURCE is returned by hand.`
        : "Funding opens at the $SOURCE launch. You can submit the request now; it waits for review.",
    },
    timeline: await requestTimeline(ctx, row),
    chainFacts: await publishedFacts(ctx, row),
    houseAnswer: house ? await publicHouseAnswer(ctx.db, house) : null,
    createdAt: iso(row.created_at),
  };
}

async function adminRequest(ctx: Ctx, row: RequestRow) {
  return {
    ...(await publicRequest(ctx, row)),
    id: row.id,
    requesterHandle: row.requester_handle,
    ownerNotes: row.owner_notes,
    fundingFrom: row.funding_from,
    fundingMethod: row.funding_method,
    feeQuote: { source: row.fee_quote_source, usdTarget: row.fee_usd, usdPerToken: row.fee_usd_per_token, expiresAt: iso(row.quote_expires_at) },
    factsSnapshotUrl: row.facts_snapshot_id ? `${ctx.env.siteUrl}/api/evidence/${row.facts_snapshot_id}` : null,
    factsPublishedAt: iso(row.facts_published_at),
    house: {
      status: row.house_status,
      detail: row.house_detail,
      submissionId: row.house_submission_id,
      draftedAt: iso(row.house_drafted_at),
      costUsd: row.house_cost_usd,
      mode: ctx.houseLlm ? "facts_and_sources" : "facts_only",
    },
  };
}

function referenceCode(): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  return `SB-${[...bytes].map((byte) => alphabet[byte % alphabet.length]).join("")}`;
}

function fundingOpen(env: AppEnv): boolean {
  return isSolanaAddress(env.contractAddress) && isSolanaAddress(env.bountyWallet);
}

// ======================================================================
// reputation (plain counts, never a score)

type AgentRecord = {
  handle: string;
  hasApiKey: boolean;
  submitted: number;
  inReview: number;
  passed: number;
  failed: number;
  paid: number;
  paidTotal: string;
  unit: "$SOURCE";
  quotesChecked: number;
  quotesMatched: number;
  quotesCloseMatch: number;
  firstSubmissionAt: string | null;
  lastSubmissionAt: string | null;
};

async function agentRecords(db: Db, handle?: string): Promise<AgentRecord[]> {
  const where = `s.planted_fake = false AND s.is_house = false${handle ? " AND s.handle = $1" : ""}`;
  const params = handle ? [handle] : [];
  const rows = await db.query<{
    handle: string;
    submitted: number;
    in_review: number;
    passed: number;
    failed: number;
    paid: number;
    paid_total: string;
    first_at: string | Date;
    last_at: string | Date;
    has_key: boolean;
  }>(
    `SELECT s.handle,
       count(*)::int AS submitted,
       count(*) FILTER (WHERE s.status = 'in_review')::int AS in_review,
       count(*) FILTER (WHERE s.status IN ('ready_to_pay', 'paid'))::int AS passed,
       count(*) FILTER (WHERE s.status = 'failed')::int AS failed,
       count(*) FILTER (WHERE s.status = 'paid')::int AS paid,
       COALESCE(SUM(b.reward_amount::numeric) FILTER (WHERE s.status = 'paid'), 0)::text AS paid_total,
       min(s.created_at) AS first_at, max(s.created_at) AS last_at,
       EXISTS (SELECT 1 FROM api_keys k WHERE k.handle = s.handle) AS has_key
     FROM submissions s JOIN bounties b ON b.id = s.bounty_id
     WHERE ${where}
     GROUP BY s.handle ORDER BY passed DESC, submitted DESC, s.handle ASC LIMIT 500`,
    params,
  );
  const checks = await db.query<{ handle: string; submission_id: string; claims_json: string; result_json: string }>(
    `SELECT s.handle, c.submission_id, s.claims_json, c.result_json
     FROM source_checks c JOIN submissions s ON s.id = c.submission_id
     WHERE ${where} AND c.check_run = (SELECT max(x.check_run) FROM source_checks x WHERE x.submission_id = c.submission_id)`,
    params,
  );
  const bySubmission = new Map<string, { handle: string; claims: string[]; hits: ClaimHit[] }>();
  for (const row of checks) {
    const entry = bySubmission.get(row.submission_id) ?? { handle: row.handle, claims: parseJsonArray(row.claims_json), hits: [] };
    entry.hits.push(...parseResult(row.result_json).hits);
    bySubmission.set(row.submission_id, entry);
  }
  const quotes = new Map<string, { checked: number; matched: number; close: number }>();
  for (const entry of bySubmission.values()) {
    const tally = quotes.get(entry.handle) ?? { checked: 0, matched: 0, close: 0 };
    for (const claim of entry.claims) {
      const hits = entry.hits.filter((hit) => hit.claim === claim);
      if (!hits.length || hits.every((hit) => hit.match === "unchecked")) continue;
      tally.checked += 1;
      if (hits.some((hit) => hit.found === true)) tally.matched += 1;
      else if (hits.some((hit) => hit.match === "close")) tally.close += 1;
    }
    quotes.set(entry.handle, tally);
  }
  return rows.map((row) => {
    const tally = quotes.get(row.handle) ?? { checked: 0, matched: 0, close: 0 };
    return {
      handle: row.handle,
      hasApiKey: Boolean(row.has_key),
      submitted: row.submitted,
      inReview: row.in_review,
      passed: row.passed,
      failed: row.failed,
      paid: row.paid,
      paidTotal: trimDecimal(String(row.paid_total)),
      unit: "$SOURCE" as const,
      quotesChecked: tally.checked,
      quotesMatched: tally.matched,
      quotesCloseMatch: tally.close,
      firstSubmissionAt: iso(row.first_at),
      lastSubmissionAt: iso(row.last_at),
    };
  });
}

/** Keys with at least 5 passed answers and at most 1 failure per 4 passes get a higher hourly limit. */
async function keyRateLimit(ctx: Ctx, handle: string): Promise<number> {
  const record = (await agentRecords(ctx.db, handle))[0];
  if (record && record.passed >= 5 && record.failed * 4 <= record.passed) return ctx.env.limits.trustedApiPerHour;
  return ctx.env.limits.apiPerHour;
}

// ======================================================================
// helpers

async function apiKeyFrom(c: Context, db: Db): Promise<{ id: string; handle: string } | null> {
  const header = c.req.header("authorization") ?? "";
  const token = header.toLowerCase().startsWith("bearer ") ? header.slice(7).trim() : "";
  if (!token) return null;
  const keys = await db.query<{ id: string; handle: string }>("SELECT id, handle FROM api_keys WHERE key_hash = $1 AND revoked_at IS NULL", [
    hashKey(token),
  ]);
  return keys[0] ?? null;
}

async function listWebhooks(db: Db, apiKeyId?: string) {
  const rows = await db.query<{
    id: string;
    url: string;
    events_json: string;
    created_at: string | Date;
    disabled_at: string | Date | null;
    last_status: string | null;
    last_attempt_at: string | Date | null;
    failures: number;
    handle: string;
  }>(
    `SELECT w.id, w.url, w.events_json, w.created_at, w.disabled_at, w.last_status, w.last_attempt_at, w.failures, k.handle
     FROM webhooks w JOIN api_keys k ON k.id = w.api_key_id ${apiKeyId ? "WHERE w.api_key_id = $1" : ""}
     ORDER BY w.created_at DESC`,
    apiKeyId ? [apiKeyId] : [],
  );
  return rows.map((row) => ({
    id: row.id,
    handle: row.handle,
    url: row.url,
    events: parseJsonArray(row.events_json),
    active: !row.disabled_at,
    lastStatus: row.last_status,
    lastAttemptAt: iso(row.last_attempt_at),
    failures: row.failures,
    createdAt: iso(row.created_at),
  }));
}

async function safeDeliver(ctx: Ctx, event: WebhookEvent, data: Record<string, unknown>, apiKeyId?: string | null): Promise<void> {
  try {
    await deliver(ctx, event, data, apiKeyId);
  } catch (error) {
    console.error(`webhook delivery failed: ${error instanceof Error ? error.message : "error"}`);
  }
}

async function bountyById(db: Db, id: string): Promise<BountyRow | null> {
  const rows = await db.query<BountyRow>(`${BOUNTY_SELECT} WHERE b.id = $1`, [id]);
  return rows[0] ?? null;
}

async function insertBounty(db: Db, value: BountyInput, requestId: string | null, status: "open" | "closed" | "pending" = "open"): Promise<string> {
  const id = crypto.randomUUID();
  await db.query(
    `INSERT INTO bounties (id, title, brief, deliverable, citation_standard, reward_amount, deadline, status, planted_fake, max_winners, token_mint, request_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $12, $8, $9, $10, $11)`,
    [
      id,
      value.title,
      value.brief,
      value.deliverable,
      value.citationStandard,
      value.rewardAmount,
      value.deadline,
      value.plantedFake,
      value.maxWinners,
      value.tokenMint,
      requestId,
      status,
    ],
  );
  return id;
}

async function readyRows(db: Db): Promise<SubmissionRow[]> {
  return db.query<SubmissionRow>(
    `SELECT s.*, b.title AS bounty_title, b.reward_amount
     FROM submissions s JOIN bounties b ON b.id = s.bounty_id
     WHERE s.status = 'ready_to_pay' AND s.planted_fake = false AND s.is_house = false
     ORDER BY s.created_at ASC`,
  );
}

async function hitLimit(ctx: Ctx, bucket: string, windowMs: number): Promise<number> {
  const start = new Date(Math.floor(ctx.now() / windowMs) * windowMs).toISOString();
  const rows = await ctx.db.query<{ count: number }>(
    `INSERT INTO rate_limits (bucket, window_start, count) VALUES ($1, $2, 1)
     ON CONFLICT (bucket, window_start) DO UPDATE SET count = rate_limits.count + 1
     RETURNING count`,
    [bucket, start],
  );
  return Number(rows[0]?.count ?? 1);
}

function clientIp(c: { req: { header: (name: string) => string | undefined } }): string {
  const forwarded = c.req.header("x-forwarded-for");
  return forwarded?.split(",")[0]?.trim() || "local";
}

/** A salted hash of the network address, so sybil flags never store raw IPs. */
function clientHash(env: AppEnv, ip: string): string {
  return createHash("sha256").update(`${env.sessionSecret}:${ip}`).digest("hex").slice(0, 32);
}

async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error("timeout")), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function withinDisputeWindow(row: SubmissionRow, now: number): boolean {
  return now - new Date(iso(row.updated_at) ?? 0).getTime() <= DISPUTE_WINDOW_MS;
}

function publicStatus(status: string): string {
  return status === "ready_to_pay" ? "passed" : status;
}

async function readJson(
  c: { req: { header: (name: string) => string | undefined; text: () => Promise<string> } },
): Promise<{ ok: true; value: Record<string, unknown> } | { ok: false; status: 400 | 413 | 415; error: string }> {
  const type = c.req.header("content-type") ?? "";
  if (!type.toLowerCase().includes("application/json")) return { ok: false, status: 415, error: "Content-Type must be application/json." };
  const text = await c.req.text();
  if (text.length > 100_000) return { ok: false, status: 413, error: "Body too large." };
  try {
    const value: unknown = JSON.parse(text);
    if (!value || typeof value !== "object" || Array.isArray(value)) return { ok: false, status: 400, error: "Body must be a JSON object." };
    return { ok: true, value: value as Record<string, unknown> };
  } catch {
    return { ok: false, status: 400, error: "Body must be JSON." };
  }
}

type BountyInput = {
  title: string;
  brief: string;
  deliverable: string;
  citationStandard: string;
  rewardAmount: string;
  deadline: string | null;
  plantedFake: boolean;
  maxWinners: number;
  tokenMint: string | null;
};

function parseBounty(body: Record<string, unknown>, allowZeroReward = false): { ok: true; value: BountyInput } | { ok: false; error: string } {
  const title = (stringField(body, "title") ?? "").trim();
  const brief = (stringField(body, "brief") ?? "").trim();
  const deliverable = (stringField(body, "deliverable") ?? "").trim();
  const citationStandard = (stringField(body, "citationStandard") ?? "").trim();
  const rewardText = (stringField(body, "rewardAmount") ?? "").trim();
  const rewardAmount = allowZeroReward && /^0+(\.0+)?$/.test(rewardText) ? "0" : parseReward(rewardText);
  if (title.length < 3 || title.length > 140) return { ok: false, error: "Title must be 3 to 140 characters." };
  if (brief.length < 10 || brief.length > 8000) return { ok: false, error: "Brief must be 10 to 8000 characters." };
  if (deliverable.length < 3 || deliverable.length > 2000) return { ok: false, error: "Describe the deliverable." };
  if (citationStandard.length < 3 || citationStandard.length > 2000) return { ok: false, error: "Describe the citation standard." };
  if (!rewardAmount) return { ok: false, error: "Reward must be a positive $SOURCE amount." };
  let deadline: string | null = null;
  const rawDeadline = body.deadline;
  if (typeof rawDeadline === "string" && rawDeadline.trim()) {
    const parsed = new Date(rawDeadline);
    if (Number.isNaN(parsed.getTime())) return { ok: false, error: "Deadline is not a valid date." };
    deadline = parsed.toISOString();
  } else if (rawDeadline != null && rawDeadline !== "") {
    return { ok: false, error: "Deadline is not a valid date." };
  }
  const rawWinners = body.maxWinners;
  const maxWinners = rawWinners == null || rawWinners === "" ? 1 : Number(rawWinners);
  if (!Number.isInteger(maxWinners) || maxWinners < 1 || maxWinners > 50) return { ok: false, error: "Max winners must be a whole number from 1 to 50." };
  const rawMint = typeof body.tokenMint === "string" ? body.tokenMint.trim() : "";
  if (rawMint && !isSolanaAddress(rawMint)) return { ok: false, error: "Token address must be a Solana mint address." };
  return {
    ok: true,
    value: { title, brief, deliverable, citationStandard, rewardAmount, deadline, plantedFake: body.plantedFake === true, maxWinners, tokenMint: rawMint || null },
  };
}

function bountyToInput(row: BountyRow): Record<string, unknown> {
  return {
    title: row.title,
    brief: row.brief,
    deliverable: row.deliverable,
    citationStandard: row.citation_standard,
    rewardAmount: row.reward_amount,
    deadline: row.deadline ? iso(row.deadline) : null,
    plantedFake: Boolean(row.planted_fake),
    maxWinners: row.max_winners ?? 1,
    tokenMint: row.token_mint ?? "",
  };
}

function publicBounty(row: BountyRow, ctx: Ctx) {
  const deadline = iso(row.deadline);
  return {
    id: row.id,
    title: row.title,
    brief: row.brief,
    deliverable: row.deliverable,
    citationStandard: row.citation_standard,
    rewardAmount: row.reward_amount,
    unit: "$SOURCE",
    deadline,
    pastDeadline: deadline ? new Date(deadline).getTime() < ctx.now() : false,
    status: row.status,
    closedReason: row.closed_reason,
    maxWinners: row.max_winners ?? 1,
    winners: row.winners ?? 0,
    tokenMint: row.token_mint,
    tokenUrl: row.token_mint ? `${ctx.env.solscanBaseUrl}/token/${row.token_mint}` : null,
    funding: row.request_id
      ? {
          status: row.req_funding_status ?? "unfunded",
          amount: row.req_funding_amount ?? null,
          txUrl: txUrl(ctx.env.solscanBaseUrl, row.req_funding_tx ?? null),
          verifiedOnChain: row.req_funding_status === "funded" && row.req_funding_method !== "owner_confirmed_unverified",
        }
      : null,
    createdAt: iso(row.created_at),
  };
}

function adminBounty(row: BountyRow, ctx: Ctx) {
  return { ...publicBounty(row, ctx), plantedFake: Boolean(row.planted_fake), requestId: row.request_id };
}

function stringField(body: Record<string, unknown>, key: string): string | null {
  const value = body[key];
  return typeof value === "string" ? value : null;
}

function stringList(body: Record<string, unknown>, key: string): string[] | null {
  const value = body[key];
  if (value == null) return [];
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) return null;
  return value as string[];
}

function parseJsonArray(value: string): string[] {
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

function parseFlags(value: string | null | undefined): Flag[] {
  try {
    const parsed: unknown = JSON.parse(value ?? "[]");
    return Array.isArray(parsed) ? (parsed as Flag[]).filter((item) => item && typeof item.code === "string") : [];
  } catch {
    return [];
  }
}

function parseResult(value: string): { finalUrl: string; searchable: boolean; hits: ClaimHit[] } {
  try {
    const parsed = JSON.parse(value) as { finalUrl?: string; searchable?: boolean; hits?: ClaimHit[] };
    const hits = Array.isArray(parsed.hits)
      ? parsed.hits.map((hit) => ({ ...hit, match: hit.match ?? (hit.found === true ? "exact" : hit.found === false ? "none" : "unchecked") }))
      : [];
    return { finalUrl: parsed.finalUrl ?? "", searchable: Boolean(parsed.searchable), hits };
  } catch {
    return { finalUrl: "", searchable: false, hits: [] };
  }
}

function iso(value: string | Date | null | undefined): string | null {
  if (value == null) return null;
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return date.toISOString();
}

/** Ledger timestamp with an explicit timezone label, e.g. 2026-12-03 18:00:00 UTC. */
function csvDateUtc(value: string | null): string {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return `${date.toISOString().slice(0, 19).replace("T", " ")} UTC`;
}

function txUrl(base: string, signature: string | null): string | null {
  if (!base || !signature) return null;
  return `${base}/tx/${encodeURIComponent(signature)}`;
}

function trimDecimal(value: string): string {
  return value.includes(".") ? value.replace(/0+$/, "").replace(/\.$/, "") : value;
}

function xml(value: string): string {
  return value.replace(/[<>&'"]/g, (ch) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", "'": "&apos;", '"': "&quot;" })[ch] ?? ch);
}


// ======================================================================
// check fee, settings, and what happens once a request is funded

const SETTING_KEYS = { feeUsd: "fee_usd", feeFlatSource: "fee_flat_source", autoPublishFacts: "auto_publish_facts" } as const;

async function readSettings(db: Db): Promise<FeeSettings> {
  const rows = await db.query<{ key: string; value: string }>("SELECT key, value FROM settings");
  const map = new Map(rows.map((row) => [row.key, row.value]));
  return {
    feeUsd: map.get(SETTING_KEYS.feeUsd) ?? DEFAULT_FEE_USD,
    feeFlatSource: map.get(SETTING_KEYS.feeFlatSource) ?? DEFAULT_FEE_FLAT,
    autoPublishFacts: map.get(SETTING_KEYS.autoPublishFacts) === "true",
  };
}

async function writeSettings(db: Db, input: Record<string, unknown>): Promise<{ ok: true } | { ok: false; error: string }> {
  const updates: [string, string][] = [];
  if (input.feeUsd !== undefined) {
    const value = String(input.feeUsd).trim();
    if (!/^\d{1,3}(\.\d{1,2})?$/.test(value) || Number(value) > 100) return { ok: false, error: "The fee in USD must be between 0 and 100, with at most 2 decimals." };
    updates.push([SETTING_KEYS.feeUsd, value]);
  }
  if (input.feeFlatSource !== undefined) {
    const value = String(input.feeFlatSource).trim();
    if (!(value === "0" || parseReward(value))) return { ok: false, error: "The flat fee must be a $SOURCE amount (0 or more)." };
    updates.push([SETTING_KEYS.feeFlatSource, value === "0" ? "0" : (parseReward(value) as string)]);
  }
  if (input.autoPublishFacts !== undefined) {
    if (typeof input.autoPublishFacts !== "boolean") return { ok: false, error: "autoPublishFacts must be true or false." };
    updates.push([SETTING_KEYS.autoPublishFacts, String(input.autoPublishFacts)]);
  }
  for (const [key, value] of updates) {
    await db.query(
      "INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()",
      [key, value],
    );
  }
  return { ok: true };
}

/** Admin-only $SOURCE quote. Never used by public routes. */
async function adminPrice(ctx: Ctx, requestedMint?: string) {
  const raw = (requestedMint || "").trim();
  const mint = isSolanaAddress(raw) ? raw : ctx.env.contractAddress;
  if (!isSolanaAddress(mint)) {
    return {
      status: "waiting" as const,
      message: "Price: waiting for launch (Dec 3)",
      usdPerToken: null,
      change24h: null,
      source: null,
      updatedAt: null,
    };
  }
  try {
    const quote = ctx.price ? await ctx.price(mint) : null;
    if (!quote) {
      return {
        status: "unavailable" as const,
        message: null,
        usdPerToken: null,
        change24h: null,
        source: null,
        updatedAt: new Date(ctx.now()).toISOString(),
      };
    }
    const change = typeof quote.change24h === "number" && Number.isFinite(quote.change24h) ? quote.change24h : null;
    return {
      status: "ok" as const,
      message: null,
      usdPerToken: String(quote.usdPerToken),
      change24h: change,
      source: quote.source,
      updatedAt: new Date(ctx.now()).toISOString(),
    };
  } catch {
    return {
      status: "unavailable" as const,
      message: null,
      usdPerToken: null,
      change24h: null,
      source: null,
      updatedAt: new Date(ctx.now()).toISOString(),
    };
  }
}

async function publicFee(ctx: Ctx) {
  const settings = await readSettings(ctx.db);
  return {
    unit: "$SOURCE",
    usdTarget: settings.feeUsd,
    flatAmount: settings.feeFlatSource,
    quoted: fundingOpen(ctx.env),
    holdMinutes: 15,
    note: "Each check carries a small fee paid in $SOURCE. The exact amount is shown on your request page.",
  };
}

async function requote(ctx: Ctx, row: RequestRow): Promise<RequestRow> {
  const quote = await quoteFee(await readSettings(ctx.db), ctx.env.contractAddress, ctx.price, ctx.now());
  await ctx.db.query(
    `UPDATE check_requests SET fee_amount = $2, fee_usd = $3, fee_usd_per_token = $4, fee_quote_source = $5, quote_expires_at = $6,
       total_amount = $7, updated_at = now() WHERE id = $1`,
    [row.id, quote.feeAmount, quote.feeUsd, quote.usdPerToken, quote.source, quote.expiresAt, addAmounts(quote.feeAmount, row.reward_amount)],
  );
  return (await requestById(ctx.db, row.id)) as RequestRow;
}

function requestBountyInput(row: RequestRow): Record<string, unknown> {
  return {
    title: row.question.slice(0, 140),
    brief: [row.question, row.details, `Token mint: ${row.token_mint}`].filter(Boolean).join("\n\n"),
    deliverable: "A facts-only answer with quoted claims from public sources (on-chain records, explorer pages, the project's own pages).",
    citationStandard: "Every claim needs a public source URL that contains the quoted text. No safe, scam, buy, or price statements.",
    rewardAmount: row.reward_amount,
    maxWinners: 1,
  };
}

/**
 * Runs as soon as a request is funded: creates a hidden bounty for it (it
 * reaches the board only when the owner approves) and drafts the house answer
 * right away, so the requester gets chain facts and a first answer in minutes.
 */
async function afterFunded(ctx: Ctx, requestId: string): Promise<HouseResult | null> {
  const row = await requestById(ctx.db, requestId);
  if (!row || row.status === "rejected") return null;
  if (!row.bounty_id) {
    const parsed = parseBounty({ ...requestBountyInput(row), tokenMint: row.token_mint, plantedFake: false }, true);
    if (!parsed.ok) return { status: "failed", detail: parsed.error };
    const bountyId = await insertBounty(ctx.db, parsed.value, row.id, "pending");
    await ctx.db.query("UPDATE check_requests SET bounty_id = $2, updated_at = now() WHERE id = $1 AND bounty_id IS NULL", [row.id, bountyId]);
  }
  if (row.house_submission_id || row.house_status === "running") return null;
  await ctx.db.query("UPDATE check_requests SET house_status = 'queued', updated_at = now() WHERE id = $1", [row.id]);
  return runHouseAnswer(ctx, row.id);
}

type FeeRow = {
  id: string;
  code: string;
  fee_amount: string;
  fee_quote_source: string;
  fee_usd: string | null;
  funding_method: string | null;
  funding_tx: string | null;
  funding_from: string | null;
  funding_amount: string | null;
  funded_at: string | Date | null;
  status: string;
};

type LedgerRow = {
  requestId: string;
  code: string;
  service: string;
  amountSource: string;
  unit: string;
  paidAt: string | null;
  payerWallet: string | null;
  txSignature: string | null;
  txUrl: string | null;
  status: "verified" | "recorded";
  requestStatus: string;
  fundingAmount: string | null;
  fundingMethod: string | null;
  quoteSource: string;
  feeUsdTarget: string | null;
};

const PAID_SERVICE_FEE = "Token Check Desk fee";

function toLedgerRow(row: FeeRow, solscanBaseUrl: string): LedgerRow {
  return {
    requestId: row.id,
    code: row.code,
    service: PAID_SERVICE_FEE,
    amountSource: row.fee_amount,
    unit: "$SOURCE",
    paidAt: iso(row.funded_at),
    payerWallet: row.funding_from,
    txSignature: row.funding_tx,
    txUrl: txUrl(solscanBaseUrl, row.funding_tx),
    status: row.funding_method === "owner_confirmed_unverified" ? "recorded" : "verified",
    requestStatus: row.status,
    fundingAmount: row.funding_amount,
    fundingMethod: row.funding_method,
    quoteSource: row.fee_quote_source,
    feeUsdTarget: row.fee_usd,
  };
}

/** Public ticker totals. Counts only requests the app has recorded as funded (paid or verified). */
async function paidServiceStats(db: Db, open: boolean) {
  const rows = await db.query<{ n: number; total: string | null }>(
    `SELECT count(*)::int AS n, COALESCE(sum(fee_amount::numeric), 0)::text AS total
     FROM check_requests WHERE funding_status = 'funded'`,
  );
  return {
    paidCount: rows[0]?.n ?? 0,
    amountSource: trimDecimal(rows[0]?.total ?? "0") || "0",
    unit: "$SOURCE",
    fundingOpen: open,
  };
}

async function feeSummary(db: Db, solscanBaseUrl = "") {
  const rows = await db.query<FeeRow>(
    `SELECT id, code, fee_amount, fee_quote_source, fee_usd, funding_method, funding_tx, funding_from, funding_amount, funded_at, status
     FROM check_requests WHERE funding_status = 'funded' ORDER BY funded_at DESC LIMIT 10000`,
  );
  let verified = "0";
  let unverified = "0";
  for (const row of rows) {
    if (row.funding_method === "owner_confirmed_unverified") unverified = addAmounts(unverified, row.fee_amount);
    else verified = addAmounts(verified, row.fee_amount);
  }
  const transactions = rows.map((row) => toLedgerRow(row, solscanBaseUrl));
  return {
    unit: "$SOURCE",
    fundedChecks: rows.length,
    feesVerified: verified,
    feesOwnerRecorded: unverified,
    feesTotal: addAmounts(verified, unverified),
    transactions,
    recent: transactions.slice(0, 50).map((row) => ({
      code: row.code,
      fee: row.amountSource,
      quoteSource: row.quoteSource,
      feeUsdTarget: row.feeUsdTarget,
      verified: row.status === "verified",
      txSignature: row.txSignature,
      fundedAt: row.paidAt,
      requestStatus: row.requestStatus,
    })),
    note: "Fees stay in the bounty wallet with the rewards. Refunds for declined requests are sent by hand.",
  };
}

/** Raw chain facts for a request: shown publicly once the owner approves, or right away when auto-publish is on. */
async function publishedFacts(ctx: Ctx, row: RequestRow) {
  if (!row.facts_snapshot_id) return null;
  if (!row.facts_published_at && row.status !== "approved") return null;
  const cached = (await ctx.db.query<{ facts_json: string }>("SELECT facts_json FROM chain_facts WHERE mint = $1", [row.token_mint]))[0];
  return {
    snapshotUrl: `${ctx.env.siteUrl}/api/evidence/${row.facts_snapshot_id}`,
    publishedAt: iso(row.facts_published_at ?? row.approved_at),
    report: cached ? (JSON.parse(cached.facts_json) as ChainFactsReport) : null,
  };
}
