import bs58 from "bs58";
import { beforeAll, describe, expect, it } from "vitest";

import { createApp } from "./app.ts";
import { createMemoryDb, migrate } from "./db.ts";
import type { AppEnv } from "./env.ts";
import type { PageFetch } from "./net.ts";

const address = bs58.encode(Uint8Array.from({ length: 32 }, (_, index) => index + 1));
const signature = bs58.encode(Uint8Array.from({ length: 64 }, (_, index) => (index % 40) + 2));

const env: AppEnv = {
  adminPassword: "correct-horse",
  sessionSecret: "session-secret-value",
  solscanBaseUrl: "https://solscan.io",
  contractAddress: "",
  bountyWallet: "",
  solanaRpcUrl: "https://rpc.test",
  archiveSources: false,
  siteUrl: "https://sourcebound.test",
  aiGatewayKey: "",
  houseModel: "google/gemini-2.5-flash-lite",
  limits: { webPerHour: 20, apiPerHour: 2, loginPer15Min: 8, requestsPerHour: 50, disputesPerHour: 5, walletPerHour: 50, trustedApiPerHour: 120 },
};

const pageText = "The cited report says the reservoir was at 12 meters.";

function fetched(): PageFetch {
  return {
    url: "https://example.com/report",
    finalUrl: "https://example.com/report",
    httpStatus: 200,
    text: pageText,
    searchable: true,
    error: null,
  };
}

async function build() {
  const db = await createMemoryDb();
  await migrate(db);
  const app = createApp({
    db,
    env,
    fetchPage: async () => fetched(),
    lookup: async () => ["93.184.216.34"],
    now: () => Date.UTC(2026, 10, 27, 12, 0, 0),
    rpc: async () => {
      throw new Error("rpc not available in this test");
    },
    houseLlm: null,
  });
  return { app, db };
}

async function login(app: ReturnType<typeof createApp>): Promise<string> {
  const response = await app.request("http://localhost/api/admin/login", {
    method: "POST",
    headers: { "content-type": "application/json", "x-forwarded-for": "198.51.100.10" },
    body: JSON.stringify({ password: "correct-horse" }),
  });
  expect(response.status).toBe(200);
  return (response.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
}

function admin(cookie: string, method: string, body?: unknown) {
  return {
    method,
    headers: {
      "content-type": "application/json",
      cookie,
      "x-sourcebound-admin": "1",
      "x-forwarded-for": "198.51.100.10",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  };
}

describe("bounty flow", () => {
  let app: ReturnType<typeof createApp>;
  let cookie = "";

  beforeAll(async () => {
    const ready = await build();
    app = ready.app;
    cookie = await login(app);
  });

  it("requires the owner to create a bounty and hides planted fakes", async () => {
    const anonymous = await app.request("http://localhost/api/admin/bounties", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "Nope" }),
    });
    expect(anonymous.status).toBe(401);

    const created = await app.request(
      "http://localhost/api/admin/bounties",
      admin(cookie, "POST", {
        title: "Reservoir reading",
        brief: "Read the public water report and cite the page.",
        deliverable: "A short fact pack.",
        citationStandard: "Quote the sentence and link the page.",
        rewardAmount: "25",
        deadline: "2026-12-20T00:00:00.000Z",
      }),
    );
    expect(created.status).toBe(201);
    const createdBody = (await created.json()) as { bounty: { id: string } };

    await app.request(
      "http://localhost/api/admin/bounties",
      admin(cookie, "POST", {
        title: "Planted fake",
        brief: "This task exists to test the checks and is not a real bounty.",
        deliverable: "Any answer.",
        citationStandard: "Cite a page.",
        rewardAmount: "1",
        plantedFake: true,
      }),
    );

    const board = (await (await app.request("http://localhost/api/bounties")).json()) as {
      bounties: { title: string }[];
    };
    expect(board.bounties.map((item) => item.title)).toEqual(["Reservoir reading"]);

    const bad = await app.request("http://localhost/api/submissions", {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": "203.0.113.8" },
      body: JSON.stringify({
        bountyId: createdBody.bounty.id,
        handle: "ada",
        payoutAddress: "not-solana",
        answer: "A long enough answer that should still fail the address check.",
        sourceUrls: ["https://example.com/report"],
        claims: [pageText],
      }),
    });
    expect(bad.status).toBe(400);

    const web = await app.request("http://localhost/api/submissions", {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": "203.0.113.8" },
      body: JSON.stringify({
        bountyId: createdBody.bounty.id,
        handle: "ada",
        payoutAddress: address,
        answer: "The reservoir level in the cited report is the figure I am submitting for review.",
        sourceUrls: ["https://example.com/report"],
        claims: [pageText],
      }),
    });
    expect(web.status).toBe(201);
    const webBody = (await web.json()) as { submission: { id: string } };

    const keyResponse = await app.request(
      "http://localhost/api/admin/api-keys",
      admin(cookie, "POST", { handle: "agent_one" }),
    );
    const keyBody = (await keyResponse.json()) as { token: string };
    const agent = await app.request("http://localhost/api/agent/submissions", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${keyBody.token}`,
        "x-forwarded-for": "203.0.113.9",
      },
      body: JSON.stringify({
        bountyId: createdBody.bounty.id,
        handle: "agent_one",
        payoutAddress: address,
        answer: "Independent agent answer citing the same public report for the reservoir.",
        sourceUrls: ["https://example.com/report"],
        claims: ["this sentence is not in the page at all"],
      }),
    });
    expect(agent.status).toBe(201);

    const missingKey = await app.request("http://localhost/api/agent/submissions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ bountyId: createdBody.bounty.id }),
    });
    expect(missingKey.status).toBe(401);

    const queue = (await (await app.request("http://localhost/api/admin/queue", admin(cookie, "GET"))).json()) as {
      submissions: { id: string; checks: { httpStatus: number; result: { hits: { found: boolean | null }[] } }[] }[];
    };
    const human = queue.submissions.find((item) => item.id === webBody.submission.id);
    expect(human?.checks[0]?.httpStatus).toBe(200);
    expect(human?.checks[0]?.result.hits[0]?.found).toBe(true);

    const passed = await app.request(
      `http://localhost/api/admin/submissions/${webBody.submission.id}/review`,
      admin(cookie, "POST", { decision: "pass", notes: "The quote is in the page." }),
    );
    expect(passed.status).toBe(200);

    const csv = await app.request("http://localhost/api/admin/payouts.csv", admin(cookie, "GET"));
    const text = await csv.text();
    expect(text).toContain(address);
    expect(text).toContain("25");
    expect(text).not.toContain("agent_one");

    const before = (await (await app.request("http://localhost/api/payouts")).json()) as { payouts: unknown[] };
    expect(before.payouts).toEqual([]);

    const paid = await app.request(
      `http://localhost/api/admin/submissions/${webBody.submission.id}/payment`,
      admin(cookie, "POST", { txSignature: signature }),
    );
    // Before launch (TOKEN_MINT and BOUNTY_WALLET unset) the signature is held for verification, never marked paid blind.
    expect(paid.status).toBe(202);
    const pending = (await paid.json()) as { status: string; verification: { status: string } };
    expect(pending.status).toBe("pending_verification");
    expect(pending.verification.status).toBe("not_configured");

    const after = (await (await app.request("http://localhost/api/payouts")).json()) as { payouts: unknown[] };
    expect(after.payouts).toEqual([]);

    const agentId = queue.submissions.find((item) => item.id !== webBody.submission.id)?.id;
    const failed = await app.request(
      `http://localhost/api/admin/submissions/${agentId}/review`,
      admin(cookie, "POST", { decision: "fail", notes: "The quote is not in the source." }),
    );
    expect(failed.status).toBe(200);
    const csvAfter = await (await app.request("http://localhost/api/admin/payouts.csv", admin(cookie, "GET"))).text();
    // ada's payment is still waiting for on-chain verification, so it stays owed; the failed agent is never added.
    expect(csvAfter.trim().split("\n")).toHaveLength(2);
    expect(csvAfter).not.toContain("agent_one");
  });

  it("rate limits an API key", async () => {
    const created = await app.request(
      "http://localhost/api/admin/bounties",
      admin(cookie, "POST", {
        title: "Second task",
        brief: "Another public reading with a citation.",
        deliverable: "One sourced paragraph.",
        citationStandard: "Link the page you quote.",
        rewardAmount: "3",
      }),
    );
    const bountyId = ((await created.json()) as { bounty: { id: string } }).bounty.id;
    const keyResponse = await app.request(
      "http://localhost/api/admin/api-keys",
      admin(cookie, "POST", { handle: "busy_agent" }),
    );
    const token = ((await keyResponse.json()) as { token: string }).token;
    const send = () =>
      app.request("http://localhost/api/agent/submissions", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({
          bountyId,
          handle: "busy_agent",
          payoutAddress: address,
          answer: "A sufficiently long answer for the rate limit test case.",
          sourceUrls: ["https://example.com/report"],
          claims: [],
        }),
      });
    expect((await send()).status).toBe(201);
    expect((await send()).status).toBe(201);
    expect((await send()).status).toBe(429);
  });

  it("does not pay a planted fake", async () => {
    const created = await app.request(
      "http://localhost/api/admin/bounties",
      admin(cookie, "POST", {
        title: "Hidden test",
        brief: "Planted so the check can be tested.",
        deliverable: "Anything.",
        citationStandard: "A public page.",
        rewardAmount: "1",
        plantedFake: true,
      }),
    );
    const bountyId = ((await created.json()) as { bounty: { id: string } }).bounty.id;
    const hidden = await app.request(`http://localhost/api/bounties/${bountyId}`);
    expect(hidden.status).toBe(404);
    const planted = await app.request(
      "http://localhost/api/admin/submissions",
      admin(cookie, "POST", {
        bountyId,
        handle: "tester",
        payoutAddress: address,
        answer: "This known-fake answer should not become a payout.",
        sourceUrls: ["https://example.com/report"],
        claims: [pageText],
      }),
    );
    const submissionId = ((await planted.json()) as { submission: { id: string } }).submission.id;
    const review = await app.request(
      `http://localhost/api/admin/submissions/${submissionId}/review`,
      admin(cookie, "POST", { decision: "pass", notes: "Trying to pay a test." }),
    );
    expect(review.status).toBe(409);
  });
});
