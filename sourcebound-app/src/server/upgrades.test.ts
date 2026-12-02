import bs58 from "bs58";
import { createHmac } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";

import { createApp, type Deps } from "./app.ts";
import { createMemoryDb, migrate } from "./db.ts";
import type { AppEnv } from "./env.ts";
import type { HouseLlm } from "./house.ts";
import type { PageFetch } from "./net.ts";

const key = (seed: number) => bs58.encode(Uint8Array.from({ length: 32 }, (_, i) => (i * 7 + seed) % 251 + 1));
const sig = (seed: number) => bs58.encode(Uint8Array.from({ length: 64 }, (_, i) => (i * 3 + seed) % 200 + 2));

const MINT = key(1); // $SOURCE
const WALLET = "AK7WNQT2QzfgpiwPPaubwidtGZeoUZ6wGRdnXoDdRMZF";
const PAYEE = key(2);
const FUNDER = key(3);
const TOKEN = key(4); // token being researched
const MINT_AUTH = key(5);

const baseEnv: AppEnv = {
  adminPassword: "correct-horse",
  sessionSecret: "session-secret-value",
  solscanBaseUrl: "https://solscan.io",
  contractAddress: MINT,
  bountyWallet: WALLET,
  solanaRpcUrl: "https://rpc.test",
  archiveSources: true,
  siteUrl: "https://sourcebound.test",
  aiGatewayKey: "",
  houseModel: "google/gemini-2.5-flash-lite",
  limits: { webPerHour: 50, apiPerHour: 50, loginPer15Min: 20, requestsPerHour: 50, disputesPerHour: 5, walletPerHour: 50, trustedApiPerHour: 120 },
};

const pageText = "The project page says the team wallet was created in March 2024 and the mint authority was revoked at launch.";

type Tx = { from: string; to: string; raw: string; memo?: string; err?: boolean; mint?: string; blockTime?: number };

function parsedTx(tx: Tx) {
  const mint = tx.mint ?? MINT;
  const start = 10_000_000_000n;
  const raw = BigInt(tx.raw);
  return {
    blockTime: tx.blockTime ?? 1_795_000_000,
    meta: {
      err: tx.err ? { InstructionError: [0, "x"] } : null,
      preTokenBalances: [
        { accountIndex: 1, mint, owner: tx.from, uiTokenAmount: { amount: start.toString(), decimals: 6 } },
        { accountIndex: 2, mint, owner: tx.to, uiTokenAmount: { amount: "0", decimals: 6 } },
      ],
      postTokenBalances: [
        { accountIndex: 1, mint, owner: tx.from, uiTokenAmount: { amount: (start - raw).toString(), decimals: 6 } },
        { accountIndex: 2, mint, owner: tx.to, uiTokenAmount: { amount: raw.toString(), decimals: 6 } },
      ],
    },
    transaction: { message: { instructions: tx.memo ? [{ program: "spl-memo", parsed: tx.memo }] : [] } },
  };
}

function makeChain() {
  const txs = new Map<string, Tx>();
  const memos: { signature: string; memo: string }[] = [];
  let down = false;
  let factsDown = false;
  const calls: string[] = [];
  const rpc = async (method: string, params: unknown[]): Promise<unknown> => {
    calls.push(method);
    if (down) throw new Error("rpc down");
    if (factsDown && method === "getAccountInfo") throw new Error("rpc down");
    switch (method) {
      case "getTransaction": {
        const tx = txs.get(params[0] as string);
        return tx ? parsedTx(tx) : null;
      }
      case "getAccountInfo": {
        const [address, opts] = params as [string, { encoding: string }];
        if (opts.encoding === "jsonParsed" && address === TOKEN) {
          return {
            value: {
              owner: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
              data: { parsed: { type: "mint", info: { mintAuthority: MINT_AUTH, freezeAuthority: null, supply: "1000000000000", decimals: 6 } } },
            },
          };
        }
        return { value: null };
      }
      case "getTokenLargestAccounts":
        return { value: [{ address: key(20), amount: "300000000000" }, { address: key(21), amount: "100000000000" }] };
      case "getMultipleAccounts": {
        const [addresses, opts] = params as [string[], { encoding: string }];
        if (opts.encoding === "jsonParsed") return { value: addresses.map((_, i) => ({ data: { parsed: { info: { owner: key(30 + i) } } } })) };
        return { value: addresses.map(() => ({ owner: "11111111111111111111111111111111" })) };
      }
      case "getTokenAccountsByOwner":
        return { value: [{ pubkey: key(40) }] };
      case "getSignaturesForAddress": {
        const [address] = params as [string];
        if (address === key(40)) return memos.map((m) => ({ signature: m.signature, memo: `[${m.memo.length}] ${m.memo}`, err: null }));
        return [{ signature: sig(99), memo: null, err: null }];
      }
      default:
        throw new Error(`unexpected ${method}`);
    }
  };
  return {
    rpc,
    txs,
    memos,
    calls,
    setDown: (value: boolean) => {
      down = value;
    },
    setFactsDown: (value: boolean) => {
      factsDown = value;
    },
  };
}

type Posted = { url: string; body: string; headers: Record<string, string> };

async function build(overrides: Partial<Deps> = {}, envOverrides: Partial<AppEnv> = {}) {
  const db = await createMemoryDb();
  await migrate(db);
  const chain = makeChain();
  const posted: Posted[] = [];
  const archived: string[] = [];
  let clock = Date.UTC(2026, 11, 4, 12, 0, 0);
  const pages: Record<string, string> = { "https://example.com/report": pageText };
  const fetchPage = async (url: string): Promise<PageFetch> => ({
    url,
    finalUrl: url,
    httpStatus: pages[url] ? 200 : 404,
    text: pages[url] ?? null,
    searchable: Boolean(pages[url]),
    error: pages[url] ? null : "not found",
  });
  const app = createApp({
    db,
    env: { ...baseEnv, ...envOverrides },
    fetchPage,
    lookup: async (host) => (host.endsWith(".internal") ? ["10.0.0.5"] : ["93.184.216.34"]),
    now: () => clock,
    rpc: chain.rpc,
    postWebhook: async (url, body, headers) => {
      posted.push({ url, body, headers });
      return { status: 200, error: null };
    },
    archive: async (url) => {
      archived.push(url);
      return { status: "archived", url: `https://web.archive.org/web/2026/${url}`, error: null };
    },
    houseLlm: null,
    price: async () => ({ usdPerToken: 0.01, source: "jupiter" as const }),
    ...overrides,
  });
  const login = await app.request("http://localhost/api/admin/login", {
    method: "POST",
    headers: { "content-type": "application/json", "x-forwarded-for": "198.51.100.10" },
    body: JSON.stringify({ password: "correct-horse" }),
  });
  const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  const call = async (method: string, path: string, body?: unknown, extra: Record<string, string> = {}) => {
    const response = await app.request(`http://localhost${path}`, {
      method,
      headers: {
        "content-type": "application/json",
        cookie,
        "x-sourcebound-admin": "1",
        "x-forwarded-for": "198.51.100.10",
        ...extra,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    let json: any = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = text;
    }
    return { status: response.status, json, headers: response.headers };
  };
  const pub = async (method: string, path: string, body?: unknown, ip = "203.0.113.8", extra: Record<string, string> = {}) => {
    const response = await app.request(`http://localhost${path}`, {
      method,
      headers: { "content-type": "application/json", "x-forwarded-for": ip, ...extra },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    let json: any = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = text;
    }
    return { status: response.status, json, headers: response.headers };
  };
  return {
    app,
    db,
    chain,
    posted,
    archived,
    pages,
    call,
    pub,
    tick: (ms: number) => {
      clock += ms;
    },
  };
}

const bountyBody = (extra: Record<string, unknown> = {}) => ({
  title: "Team wallet history",
  brief: "When was the team wallet created? Cite the project page.",
  deliverable: "A short sourced answer.",
  citationStandard: "Quote the sentence and link the page.",
  rewardAmount: "25",
  ...extra,
});

const answerBody = (bountyId: string, extra: Record<string, unknown> = {}) => ({
  bountyId,
  handle: "ada",
  payoutAddress: PAYEE,
  answer: "The project page states when the team wallet was created and that minting was switched off.",
  sourceUrls: ["https://example.com/report"],
  claims: ["the team wallet was created in March 2024"],
  ...extra,
});

describe("payout guardrails", () => {
  let t: Awaited<ReturnType<typeof build>>;
  beforeEach(async () => {
    t = await build();
  });

  it("enforces max winners and closes the bounty at the limit", async () => {
    const created = await t.call("POST", "/api/admin/bounties", bountyBody({ maxWinners: 2 }));
    expect(created.status).toBe(201);
    const id = created.json.bounty.id;
    expect(created.json.bounty.maxWinners).toBe(2);
    expect((await t.call("POST", "/api/admin/bounties", bountyBody({ maxWinners: 0 }))).status).toBe(400);

    const subs = [];
    for (const [i, handle] of ["ada", "bob", "cy"].entries()) {
      const r = await t.pub("POST", "/api/submissions", answerBody(id, { handle, payoutAddress: key(50 + i) }), `203.0.113.${20 + i}`);
      expect(r.status).toBe(201);
      subs.push(r.json.submission.id);
    }
    const first = await t.call("POST", `/api/admin/submissions/${subs[0]}/review`, { decision: "pass" });
    expect(first.json.bountyClosed).toBe(false);
    const second = await t.call("POST", `/api/admin/submissions/${subs[1]}/review`, { decision: "pass" });
    expect(second.json.bountyClosed).toBe(true);
    const third = await t.call("POST", `/api/admin/submissions/${subs[2]}/review`, { decision: "pass" });
    expect(third.status).toBe(409);

    const detail = await t.pub("GET", `/api/bounties/${id}`);
    expect(detail.json.bounty.status).toBe("closed");
    expect(detail.json.bounty.closedReason).toBe("winners_reached");
    expect(detail.json.bounty.winners).toBe(2);
    const reopen = await t.call("PATCH", `/api/admin/bounties/${id}`, { status: "open" });
    expect(reopen.status).toBe(409);
    const raise = await t.call("PATCH", `/api/admin/bounties/${id}`, { ...bountyBody(), maxWinners: 3, status: "open" });
    expect(raise.status).toBe(200);
    expect((await t.call("POST", `/api/admin/submissions/${subs[2]}/review`, { decision: "pass" })).status).toBe(200);
  });

  it("verifies mark-paid on-chain: verified, wrong amount, not found then retry", async () => {
    const id = (await t.call("POST", "/api/admin/bounties", bountyBody())).json.bounty.id;
    const sub = (await t.pub("POST", "/api/submissions", answerBody(id))).json.submission.id;
    await t.call("POST", `/api/admin/submissions/${sub}/review`, { decision: "pass" });

    t.chain.txs.set(sig(1), { from: WALLET, to: PAYEE, raw: "24000000" });
    const wrong = await t.call("POST", `/api/admin/submissions/${sub}/payment`, { txSignature: sig(1) });
    expect(wrong.status).toBe(409);
    expect(wrong.json.error).toContain("25 $SOURCE was owed");

    t.chain.txs.set(sig(2), { from: FUNDER, to: PAYEE, raw: "25000000" });
    const notFromWallet = await t.call("POST", `/api/admin/submissions/${sub}/payment`, { txSignature: sig(2) });
    expect(notFromWallet.status).toBe(409);
    expect(notFromWallet.json.error).toContain("bounty wallet");

    const pending = await t.call("POST", `/api/admin/submissions/${sub}/payment`, { txSignature: sig(3) });
    expect(pending.status).toBe(202);
    expect(pending.json.verification.status).toBe("not_found");
    const listed = await t.call("GET", "/api/admin/payouts");
    expect(listed.json.payouts[0].pendingTxSignature).toBe(sig(3));
    expect((await t.pub("GET", "/api/payouts")).json.payouts).toEqual([]);

    t.chain.txs.set(sig(3), { from: WALLET, to: PAYEE, raw: "25000000" });
    const retried = await t.call("POST", `/api/admin/submissions/${sub}/payment/retry`);
    expect(retried.status).toBe(200);
    expect(retried.json.status).toBe("paid");
    const log = await t.pub("GET", "/api/payouts");
    expect(log.json.payouts).toHaveLength(1);
    expect(log.json.payouts[0].verifiedOnChain).toBe(true);
    expect(log.json.payouts[0].txUrl).toBe(`https://solscan.io/tx/${sig(3)}`);
  });

  it("rejects reusing one signature for two payouts and holds payouts when RPC is down", async () => {
    const id = (await t.call("POST", "/api/admin/bounties", bountyBody({ maxWinners: 2 }))).json.bounty.id;
    const a = (await t.pub("POST", "/api/submissions", answerBody(id), "203.0.113.30")).json.submission.id;
    const b = (await t.pub("POST", "/api/submissions", answerBody(id, { handle: "bob", payoutAddress: key(60) }), "203.0.113.31")).json.submission.id;
    await t.call("POST", `/api/admin/submissions/${a}/review`, { decision: "pass" });
    await t.call("POST", `/api/admin/submissions/${b}/review`, { decision: "pass" });
    t.chain.txs.set(sig(4), { from: WALLET, to: PAYEE, raw: "25000000" });
    expect((await t.call("POST", `/api/admin/submissions/${a}/payment`, { txSignature: sig(4) })).status).toBe(200);
    expect((await t.call("POST", `/api/admin/submissions/${b}/payment`, { txSignature: sig(4) })).status).toBe(409);
    t.chain.setDown(true);
    const down = await t.call("POST", `/api/admin/submissions/${b}/payment`, { txSignature: sig(5) });
    expect(down.status).toBe(202);
    expect(down.json.verification.status).toBe("unavailable");
    expect((await t.call("POST", `/api/admin/submissions/${b}/payment/clear`)).status).toBe(200);
    expect((await t.call("GET", "/api/admin/payouts")).json.payouts[0].pendingTxSignature).toBeNull();
  });
});

describe("request a check", () => {
  it("blocks verdict and price wording and keeps requests off the board until approved", async () => {
    const t = await build();
    for (const question of ["Is this token safe to buy?", "Is this a scam or legit?", "What will the price be next week?", "Will it 10x by Friday?", "Should I ape in?"]) {
      const r = await t.pub("POST", "/api/requests", { tokenMint: TOKEN, question, rewardAmount: "50" });
      expect(r.status, question).toBe(422);
    }
    const ok = await t.pub("POST", "/api/requests", {
      tokenMint: TOKEN,
      question: "Did the creator wallet sell tokens in the first day after the pump.fun launch?",
      rewardAmount: "50",
    });
    expect(ok.status).toBe(201);
    const code = ok.json.request.code as string;
    expect(code).toMatch(/^SB-[A-HJ-NP-Z2-9]{8}$/);
    // 0.50 USD fee at 0.01 USD per token = 50 $SOURCE, plus the 50 $SOURCE reward.
    expect(ok.json.request.fee).toMatchObject({ amount: "50", label: "Check fee, paid in $SOURCE", quoted: true, heldUntil: "2026-12-04T12:15:00.000Z" });
    expect(ok.json.request.fundingInstructions).toMatchObject({ open: true, bountyWallet: WALLET, tokenMint: MINT, memo: code, amount: "100" });
    expect((await t.pub("GET", "/api/bounties")).json.bounties).toEqual([]);
    const status = await t.pub("GET", `/api/requests/${code.toLowerCase()}`);
    expect(status.json.request.timeline.map((s: { key: string; state: string }) => `${s.key}:${s.state}`)).toEqual([
      "received:done",
      "funded:waiting",
      "facts:waiting",
      "house_drafted:waiting",
      "approved:waiting",
      "house_published:waiting",
      "paid_answer:waiting",
    ]);
  });

  it("requires funding before approval and accepts a requester signature with the right memo", async () => {
    const t = await build();
    const code = (await t.pub("POST", "/api/requests", { tokenMint: TOKEN, question: "When was the mint authority last changed?", rewardAmount: "50" })).json
      .request.code;
    const id = (await t.call("GET", "/api/admin/requests")).json.requests[0].id;
    expect((await t.call("POST", `/api/admin/requests/${id}/approve`, {})).status).toBe(409);

    t.chain.txs.set(sig(10), { from: FUNDER, to: WALLET, raw: "99000000", memo: code });
    const short = await t.pub("POST", `/api/requests/${code}/funding`, { txSignature: sig(10) });
    expect(short.status).toBe(409);
    t.chain.txs.set(sig(11), { from: FUNDER, to: WALLET, raw: "100000000", memo: "SB-ZZZZZZZZ" });
    expect((await t.pub("POST", `/api/requests/${code}/funding`, { txSignature: sig(11) })).status).toBe(409);
    t.chain.txs.set(sig(12), { from: FUNDER, to: WALLET, raw: "110000000", memo: code });
    const funded = await t.pub("POST", `/api/requests/${code}/funding`, { txSignature: sig(12) });
    expect(funded.status).toBe(200);
    expect(funded.json.verified).toBe(true);
    const view = (await t.pub("GET", `/api/requests/${code}`)).json.request;
    expect(view.funding).toMatchObject({ status: "funded", amount: "110", verifiedOnChain: true });
    expect(view.timeline[1].state).toBe("done");
    // Paying starts the house answer at once; the bounty stays off the board until the owner approves.
    expect(funded.json.house.status).toBe("drafted");
    expect(view.timeline.find((step: { key: string }) => step.key === "house_drafted").state).toBe("done");
    expect(view.bountyId).toBeTruthy();
    expect((await t.pub("GET", `/api/bounties/${view.bountyId}`)).status).toBe(404);
    expect((await t.pub("GET", "/api/bounties")).json.bounties).toEqual([]);
    expect(view.chainFacts).toBeNull();
    const approved = await t.call("POST", `/api/admin/requests/${id}/approve`, {});
    expect(approved.status).toBe(200);
    expect(approved.json.house).toBeNull();
    expect((await t.pub("GET", `/api/bounties/${view.bountyId}`)).json.bounty.status).toBe("open");
    expect((await t.pub("GET", `/api/requests/${code}`)).json.request.chainFacts.report.mint).toBe(TOKEN);
  });

  it("lets the owner match or force funding, and finds memo transfers", async () => {
    const t = await build();
    const one = (await t.pub("POST", "/api/requests", { tokenMint: TOKEN, question: "Who holds the update authority today?", rewardAmount: "20" })).json.request;
    const two = (await t.pub("POST", "/api/requests", { tokenMint: TOKEN, question: "Which pools hold the largest balances?", rewardAmount: "20" })).json.request;
    const three = (await t.pub("POST", "/api/requests", { tokenMint: TOKEN, question: "Is the metadata still mutable on chain?", rewardAmount: "20" })).json.request;
    const ids = Object.fromEntries((await t.call("GET", "/api/admin/requests")).json.requests.map((r: { code: string; id: string }) => [r.code, r.id]));

    t.chain.txs.set(sig(20), { from: FUNDER, to: WALLET, raw: "70000000" });
    const matched = await t.call("POST", `/api/admin/requests/${ids[one.code]}/match-funding`, { txSignature: `https://solscan.io/tx/${sig(20)}` });
    expect(matched.status).toBe(200);

    const unverified = await t.call("POST", `/api/admin/requests/${ids[two.code]}/match-funding`, { txSignature: sig(21) });
    expect(unverified.status).toBe(202);
    const forced = await t.call("POST", `/api/admin/requests/${ids[two.code]}/match-funding`, { txSignature: sig(21), force: true });
    expect(forced.status).toBe(200);
    expect((await t.pub("GET", `/api/requests/${two.code}`)).json.request.funding.verifiedOnChain).toBe(false);

    t.chain.txs.set(sig(22), { from: FUNDER, to: WALLET, raw: "70000000", memo: three.code });
    t.chain.memos.push({ signature: sig(22), memo: three.code });
    const scan = await t.call("POST", "/api/admin/requests/scan-funding");
    expect(scan.json.matched).toEqual([{ code: three.code, status: 200, detail: expect.stringContaining("Verified") }]);
    expect((await t.pub("GET", `/api/requests/${three.code}`)).json.request.funding.status).toBe("funded");
  });

  it("before launch, takes requests but holds funding", async () => {
    const t = await build({}, { contractAddress: "", bountyWallet: "" });
    const r = await t.pub("POST", "/api/requests", { tokenMint: TOKEN, question: "When was this token created on chain?", rewardAmount: "5" });
    expect(r.status).toBe(201);
    expect(r.json.request.fundingInstructions.open).toBe(false);
    expect((await t.pub("POST", `/api/requests/${r.json.request.code}/funding`, { txSignature: sig(1) })).status).toBe(409);
    expect((await t.call("POST", "/api/admin/requests/scan-funding")).json.scanned).toBe(false);
    expect((await t.pub("GET", "/api/public-config")).json.fundingOpen).toBe(false);
  });

  it("owner can decline a request; the timeline says so", async () => {
    const t = await build();
    const code = (await t.pub("POST", "/api/requests", { tokenMint: TOKEN, question: "How many holders does the token have?", rewardAmount: "5" })).json.request.code;
    const id = (await t.call("GET", "/api/admin/requests")).json.requests[0].id;
    expect((await t.call("POST", `/api/admin/requests/${id}/reject`, { notes: "Duplicate of an open question." })).status).toBe(200);
    const view = (await t.pub("GET", `/api/requests/${code}`)).json.request;
    expect(view.status).toBe("rejected");
    expect(view.timeline.find((step: { key: string }) => step.key === "approved")).toMatchObject({ state: "stopped", detail: "Duplicate of an open question." });
  });
});

async function fundedApproved(t: Awaited<ReturnType<typeof build>>, approveBody: Record<string, unknown> = {}) {
  const code = (
    await t.pub("POST", "/api/requests", {
      tokenMint: TOKEN,
      question: "Who controls the mint authority, and is it revoked?",
      details: "Project site: https://example.com/report",
      rewardAmount: "40",
    })
  ).json.request.code;
  const id = (await t.call("GET", "/api/admin/requests")).json.requests[0].id;
  t.chain.txs.set(sig(30), { from: FUNDER, to: WALLET, raw: "90000000", memo: code });
  const funded = await t.pub("POST", `/api/requests/${code}/funding`, { txSignature: sig(30) });
  expect(funded.status).toBe(200);
  const approved = await t.call("POST", `/api/admin/requests/${id}/approve`, approveBody);
  return { code, id, approved, funded };
}

describe("house answer", () => {
  it("drafts a facts-only answer on approval, needs owner approval, and is never paid", async () => {
    const t = await build();
    const { code, approved, funded } = await fundedApproved(t);
    expect(approved.status).toBe(200);
    expect(funded.json.house.status).toBe("drafted");
    expect(funded.json.house.costUsd).toBe(0);
    const bountyId = approved.json.bounty.id;
    expect(approved.json.bounty.tokenMint).toBe(TOKEN);

    const queue = (await t.call("GET", "/api/admin/queue")).json.submissions;
    const house = queue[0];
    expect(house.isHouse).toBe(true);
    expect(house.answer).toMatch(/^Sourcebound house answer/);
    expect(house.answer).not.toMatch(/\b(safe|scam|rug|price)\b/i);
    expect(house.checks[0].url).toMatch(/^https:\/\/sourcebound\.test\/api\/evidence\//);
    expect(house.checks[0].result.hits.every((h: { found: boolean | null }) => h.found === true)).toBe(true);

    const evidence = await t.app.request(house.checks[0].url.replace("https://sourcebound.test", "http://localhost"));
    expect(evidence.status).toBe(200);
    expect(await evidence.text()).toContain(`Mint authority: ${MINT_AUTH}`);

    expect((await t.pub("GET", `/api/bounties/${bountyId}`)).json.bounty.houseAnswer).toBeNull();
    let timeline = (await t.pub("GET", `/api/requests/${code}`)).json.request.timeline;
    expect(timeline.find((s: { key: string }) => s.key === "house_drafted").state).toBe("done");
    expect(timeline.find((s: { key: string }) => s.key === "house_published").state).toBe("waiting");

    const publish = await t.call("POST", `/api/admin/submissions/${house.id}/review`, { decision: "pass" });
    expect(publish.json.status).toBe("published");
    const detail = (await t.pub("GET", `/api/bounties/${bountyId}`)).json.bounty;
    expect(detail.houseAnswer).toMatchObject({ label: "Sourcebound house answer", paidFromBounty: false });
    expect(detail.status).toBe("open");
    expect(detail.winners).toBe(0);
    timeline = (await t.pub("GET", `/api/requests/${code}`)).json.request.timeline;
    expect(timeline.find((s: { key: string }) => s.key === "house_published").state).toBe("done");

    expect((await t.call("GET", "/api/admin/payouts")).json.payouts).toEqual([]);
    expect((await t.call("POST", `/api/admin/submissions/${house.id}/payment`, { txSignature: sig(31) })).status).toBe(409);

    // An outside researcher can still win the full bounty.
    const outside = (await t.pub("POST", "/api/submissions", answerBody(bountyId))).json.submission.id;
    const passed = await t.call("POST", `/api/admin/submissions/${outside}/review`, { decision: "pass" });
    expect(passed.json.bountyClosed).toBe(true);
    // Nobody can submit as the house.
    expect((await t.pub("POST", "/api/submissions", answerBody(bountyId, { handle: "sourcebound-house" }))).status).toBe(400);
  });

  it("with a model, keeps only quotes that are really in the documents and falls back on verdict wording", async () => {
    let reply = "";
    const llm: HouseLlm = async ({ user }) => {
      expect(user).toContain(pageText);
      return { text: reply, inputTokens: 12000, outputTokens: 900, costUsd: 0.00156, model: "google/gemini-2.5-flash-lite" };
    };
    const t = await build({ houseLlm: llm });
    reply = JSON.stringify({
      answer: "The mint authority is still set to one address; the project page says it was revoked at launch.",
      quotes: [
        { doc: "D2", quote: "the mint authority was revoked at launch" },
        { doc: "D2", quote: "the team promises the token will never be sold" },
      ],
    });
    const { funded } = await fundedApproved(t);
    expect(funded.json.house.status).toBe("drafted");
    expect(funded.json.house.detail).toContain("1 quote(s) kept, 1 dropped");
    expect(funded.json.house.costUsd).toBeCloseTo(0.00156);
    const house = (await t.call("GET", "/api/admin/queue")).json.submissions[0];
    expect(house.claims).toContain("the mint authority was revoked at launch");
    expect(house.claims).not.toContain("the team promises the token will never be sold");
    expect(house.sourceUrls).toContain("https://example.com/report");
    const requests = (await t.call("GET", "/api/admin/requests")).json.requests;
    expect(requests[0].house).toMatchObject({ status: "drafted", mode: "facts_and_sources", costUsd: "0.001560" });

    reply = JSON.stringify({ answer: "This token is safe and legit.", quotes: [] });
    const rerun = await t.call("POST", `/api/admin/requests/${requests[0].id}/house`);
    expect(rerun.json.house.detail).toContain("discarded");
  });

  it("marks the house draft failed when chain facts cannot be read, and approval or a retry runs it again", async () => {
    const t = await build();
    t.chain.setFactsDown(true);
    const { approved, funded, id } = await fundedApproved(t, { runHouse: false });
    expect(funded.json.house.status).toBe("failed");
    expect(approved.status).toBe(200);
    expect((await t.call("POST", "/api/admin/house/run-pending")).json.ran).toBe(1);
    t.chain.setFactsDown(false);
    const retry = await t.call("POST", `/api/admin/requests/${id}/house`);
    expect(retry.json.house.status).toBe("drafted");
  });

  it("runs an admin self-test without saving a request or publishing an answer", async () => {
    const llm: HouseLlm = async () => ({
      text: JSON.stringify({
        answer: "The snapshot says the mint authority is None (revoked).",
        quotes: [{ doc: "D1", quote: "Mint authority: None (revoked)" }],
      }),
      inputTokens: 80,
      outputTokens: 30,
      costUsd: 0.00008,
      model: "google/gemini-2.5-flash-lite",
    });
    const t = await build({ houseLlm: llm });
    const before = (await t.call("GET", "/api/admin/requests")).json.requests.length;
    const result = await t.call("POST", "/api/admin/house/self-test");
    expect(result.status).toBe(200);
    expect(result.json.saved).toBe(false);
    expect(result.json.mode).toBe("facts_and_sources");
    expect(result.json.answer).toContain("The snapshot says the mint authority is None (revoked).");
    expect(result.json.answer).not.toMatch(/\b(safe|scam|buy|price)\b/i);
    expect((await t.call("GET", "/api/admin/requests")).json.requests.length).toBe(before);
    expect((await t.call("GET", "/api/admin/queue")).json.submissions).toEqual([]);
  });
});

describe("check fee", () => {
  it("uses the flat $SOURCE fee before launch and lets the owner edit it", async () => {
    const t = await build({}, { contractAddress: "", bountyWallet: "" });
    expect((await t.call("GET", "/api/admin/settings")).json.settings).toEqual({ feeUsd: "0.50", feeFlatSource: "100000", autoPublishFacts: false });
    expect((await t.call("PATCH", "/api/admin/settings", { feeUsd: "500" })).status).toBe(400);
    const saved = await t.call("PATCH", "/api/admin/settings", { feeUsd: "0.75", feeFlatSource: "2500", autoPublishFacts: true });
    expect(saved.json.settings).toEqual({ feeUsd: "0.75", feeFlatSource: "2500", autoPublishFacts: true });
    const r = await t.pub("POST", "/api/requests", { tokenMint: TOKEN, question: "When was this token created on chain?" });
    expect(r.status).toBe(201);
    expect(r.json.request.fee).toMatchObject({ amount: "2500", quoted: false, heldUntil: null });
    expect(r.json.request.totalAmount).toBe("2500");
    expect(r.json.request.rewardAmount).toBe("0");
    const config = (await t.pub("GET", "/api/public-config")).json.checkFee;
    expect(config.note).toContain("paid in $SOURCE");
    expect(JSON.stringify(config)).not.toMatch(/value|price|invest/i);
  });

  it("falls back to the flat fee when no public quote is available", async () => {
    const t = await build({ price: async () => null });
    const r = await t.pub("POST", "/api/requests", { tokenMint: TOKEN, question: "Who holds the freeze authority now?", rewardAmount: "10" });
    expect(r.json.request.fee).toMatchObject({ amount: "100000", quoted: false });
    expect(r.json.request.totalAmount).toBe("100010");
  });

  it("re-quotes a transfer sent after the 15-minute hold", async () => {
    let usd = 0.01;
    const t = await build({ price: async () => ({ usdPerToken: usd, source: "dexscreener" as const }) });
    const req = (await t.pub("POST", "/api/requests", { tokenMint: TOKEN, question: "Who holds the freeze authority now?" })).json.request;
    expect(req.totalAmount).toBe("50");
    t.tick(20 * 60 * 1000);
    usd = 0.005; // the fee now needs 100 $SOURCE
    const late = Date.UTC(2026, 11, 4, 12, 20) / 1000; // sent 20 minutes after the quote
    t.chain.txs.set(sig(40), { from: FUNDER, to: WALLET, raw: "50000000", memo: req.code, blockTime: late });
    const short = await t.pub("POST", `/api/requests/${req.code}/funding`, { txSignature: sig(40) });
    expect(short.status).toBe(409);
    expect(short.json.error).toContain("new quote");
    t.chain.txs.set(sig(41), { from: FUNDER, to: WALLET, raw: "100000000", memo: req.code, blockTime: late });
    expect((await t.pub("POST", `/api/requests/${req.code}/funding`, { txSignature: sig(41) })).status).toBe(200);
    expect((await t.pub("GET", `/api/requests/${req.code}`)).json.request.fee.amount).toBe("100");
  });

  it("shows a real zero paid-service count and an empty ledger CSV before any payment", async () => {
    const t = await build();
    expect((await t.pub("GET", "/api/public-config")).json.paidServices).toMatchObject({
      paidCount: 0,
      amountSource: "0",
      unit: "$SOURCE",
      fundingOpen: true,
    });
    const closed = await build({}, { contractAddress: "", bountyWallet: "" });
    expect((await closed.pub("GET", "/api/public-config")).json.paidServices).toMatchObject({
      paidCount: 0,
      amountSource: "0",
      fundingOpen: false,
    });
    expect((await t.pub("GET", "/api/admin/transactions.csv")).status).toBe(401);
    const csv = await t.call("GET", "/api/admin/transactions.csv");
    expect(csv.status).toBe(200);
    expect(csv.headers.get("content-disposition")).toMatch(/sourcebound-transactions\.csv/);
    const lines = String(csv.json).trim().split("\n");
    expect(lines[0]).toMatch(/^datetime_utc,service,amount_source,payer_wallet,solscan_tx_url,status,request_id/);
    expect(lines).toHaveLength(1);
  });

  it("auto-publishes raw chain facts on payment when the owner turns it on, keeps the written answer for approval, and totals fee revenue", async () => {
    const t = await build();
    await t.call("PATCH", "/api/admin/settings", { autoPublishFacts: true });
    const req = (await t.pub("POST", "/api/requests", { tokenMint: TOKEN, question: "Who holds the mint authority today?" })).json.request;
    t.chain.txs.set(sig(50), { from: FUNDER, to: WALLET, raw: "50000000" });
    t.chain.memos.push({ signature: sig(50), memo: req.code });
    const scan = await t.call("POST", "/api/admin/requests/scan-funding");
    expect(scan.json.matched[0].status).toBe(200);
    const view = (await t.pub("GET", `/api/requests/${req.code}`)).json.request;
    expect(view.status).toBe("pending_review");
    expect(view.chainFacts.report.facts.find((f: { key: string }) => f.key === "mintAuthority").value).toBe(MINT_AUTH);
    expect(view.timeline.find((s: { key: string }) => s.key === "facts").state).toBe("done");
    expect(view.houseAnswer).toBeNull();
    const overview = (await t.call("GET", "/api/admin/overview")).json;
    expect(overview.fees).toMatchObject({ fundedChecks: 1, feesVerified: "50", feesTotal: "50" });
    expect(overview.houseDrafts).toBe(1);
    const fees = (await t.call("GET", "/api/admin/fees")).json;
    expect(fees.recent[0]).toMatchObject({ code: req.code, fee: "50", quoteSource: "jupiter", verified: true });
    expect((await t.pub("GET", "/api/public-config")).json.paidServices).toMatchObject({
      paidCount: 1,
      amountSource: "50",
      unit: "$SOURCE",
      fundingOpen: true,
    });
    expect(fees.transactions[0]).toMatchObject({
      service: "Token Check Desk fee",
      amountSource: "50",
      payerWallet: FUNDER,
      status: "verified",
      code: req.code,
    });
    expect(fees.transactions[0].txUrl).toMatch(/^https:\/\/solscan\.io\/tx\//);
    const csv = await t.call("GET", "/api/admin/transactions.csv");
    expect(csv.status).toBe(200);
    expect(csv.headers.get("content-type")).toMatch(/text\/csv/);
    expect(csv.headers.get("content-disposition")).toMatch(/sourcebound-transactions\.csv/);
    expect(csv.json).toContain("datetime_utc,service,amount_source,payer_wallet,solscan_tx_url,status,request_id");
    expect(csv.json).toContain("Token Check Desk fee");
    expect(csv.json).toContain(req.code);
    expect(csv.json).toContain("verified");
    expect(csv.json).toContain(" UTC");
    expect(csv.json).toContain(FUNDER);

    // A check with no reward is not posted for outside answers.
    const id = (await t.call("GET", "/api/admin/requests")).json.requests[0].id;
    const approved = await t.call("POST", `/api/admin/requests/${id}/approve`, {});
    expect(approved.json.bounty).toMatchObject({ status: "closed", closedReason: "fee_only", rewardAmount: "0" });
    expect((await t.pub("GET", "/api/bounties")).json.bounties).toEqual([]);
    const house = (await t.call("GET", "/api/admin/queue")).json.submissions[0];
    await t.call("POST", `/api/admin/submissions/${house.id}/review`, { decision: "pass" });
    expect((await t.pub("GET", `/api/requests/${req.code}`)).json.request.houseAnswer.label).toBe("Sourcebound house answer");
  });
});

describe("chain facts", () => {
  it("returns labeled raw facts with a timestamp and no scores, and caches them", async () => {
    const t = await build();
    const id = (await t.call("POST", "/api/admin/bounties", bountyBody({ tokenMint: TOKEN }))).json.bounty.id;
    const r = await t.pub("GET", `/api/bounties/${id}/chain-facts`);
    expect(r.status).toBe(200);
    const report = r.json.report;
    expect(report.fetchedAt).toBe(new Date(Date.UTC(2026, 11, 4, 12)).toISOString());
    const byKey = Object.fromEntries(report.facts.map((f: { key: string; value: string }) => [f.key, f.value]));
    expect(byKey.mintAuthority).toBe(MINT_AUTH);
    expect(byKey.freezeAuthority).toBe("None (revoked)");
    expect(byKey.supply).toBe("1000000");
    expect(byKey.largestCombined).toBe("40.00% of supply");
    expect(report.largestAccounts[0]).toMatchObject({ rank: 1, holderType: "Wallet (system account)", shareOfSupply: "30.00%" });
    const text = JSON.stringify(report).toLowerCase();
    for (const word of ["score", "risk", "safe", "scam", "rating:"]) expect(text).not.toContain(word);
    const before = t.chain.calls.length;
    const again = await t.pub("GET", `/api/bounties/${id}/chain-facts`);
    expect(again.json.cached).toBe(true);
    expect(t.chain.calls.length).toBe(before);
    const notMint = await t.call("GET", `/api/admin/chain-facts/${key(70)}?refresh=1`);
    expect(notMint.status).toBe(503);
    expect(notMint.json.error).toContain("not a Solana token mint");
  });
});

describe("sources, flags, reputation", () => {
  it("records close matches, rechecks, and archives sources", async () => {
    const t = await build();
    const id = (await t.call("POST", "/api/admin/bounties", bountyBody())).json.bounty.id;
    const sub = (
      await t.pub(
        "POST",
        "/api/submissions",
        answerBody(id, { claims: ["the team wallet was created in March 2024", "the mint authority was revoked at the launch", "“the team wallet was created in March 2024”"] }),
      )
    ).json.submission.id;
    const queued = (await t.call("GET", "/api/admin/queue")).json.submissions[0];
    const kinds = queued.checks[0].result.hits.map((h: { match: string }) => h.match);
    expect(kinds).toEqual(["exact", "close", "normalized"]);
    expect(queued.checks[0].archive.status).toBe("pending");

    const run = await t.call("POST", "/api/admin/archive/run-pending");
    expect(run.json.archived).toBe(1);
    expect(t.archived).toEqual(["https://example.com/report"]);

    t.pages["https://example.com/report"] = "This page was edited and no longer says anything about wallets.";
    const rechecked = await t.call("POST", `/api/admin/submissions/${sub}/recheck`);
    expect(rechecked.json.submission.checkRun).toBe(2);
    expect(rechecked.json.submission.checks[0].changedSinceFirstCheck).toBe(true);
    expect(rechecked.json.submission.checks[0].result.hits[0].match).toBe("none");
  });

  it("flags shared wallets and many handles from one network without rejecting", async () => {
    const t = await build();
    const id = (await t.call("POST", "/api/admin/bounties", bountyBody({ maxWinners: 5 }))).json.bounty.id;
    for (const handle of ["h1", "h2", "h3"]) {
      expect((await t.pub("POST", "/api/submissions", answerBody(id, { handle }), "203.0.113.77")).status).toBe(201);
    }
    const queue = (await t.call("GET", "/api/admin/queue")).json.submissions;
    const codes = new Set(queue.flatMap((s: { flags: { code: string }[] }) => s.flags.map((f) => f.code)));
    expect(codes.has("wallet_shared")).toBe(true);
    expect(codes.has("network_many_handles")).toBe(true);
    expect(codes.has("high_overlap")).toBe(true);
    const honeypot = await t.pub("POST", "/api/submissions", answerBody(id, { handle: "h4", payoutAddress: key(80), website: "x" }), "203.0.113.78");
    expect(honeypot.status).toBe(201);
  });

  it("shows plain-count reputation and a public submission status", async () => {
    const t = await build();
    const id = (await t.call("POST", "/api/admin/bounties", bountyBody({ maxWinners: 3 }))).json.bounty.id;
    const a = (await t.pub("POST", "/api/submissions", answerBody(id), "203.0.113.90")).json.submission.id;
    const b = (await t.pub("POST", "/api/submissions", answerBody(id, { claims: ["words that are nowhere on that page"] }), "203.0.113.91")).json.submission.id;
    await t.call("POST", `/api/admin/submissions/${a}/review`, { decision: "pass" });
    await t.call("POST", `/api/admin/submissions/${b}/review`, { decision: "fail", notes: "Quote not found." });
    const record = (await t.pub("GET", "/api/agents/ada")).json.agent;
    expect(record).toMatchObject({ handle: "ada", submitted: 2, passed: 1, failed: 1, paid: 0, quotesChecked: 2, quotesMatched: 1 });
    expect(JSON.stringify(record)).not.toMatch(/score|rank|rating/i);
    const status = (await t.pub("GET", `/api/submissions/${b}`)).json.submission;
    expect(status).toMatchObject({ status: "failed", reviewNotes: "Quote not found.", canDispute: true });
    expect((await t.pub("GET", `/api/submissions/${a}`)).json.submission.status).toBe("passed");
  });
});

describe("disputes", () => {
  it("lets the submitter contest a rejection once and the owner reopen it", async () => {
    const t = await build();
    const id = (await t.call("POST", "/api/admin/bounties", bountyBody())).json.bounty.id;
    const sub = (await t.pub("POST", "/api/submissions", answerBody(id))).json.submission.id;
    await t.call("POST", `/api/admin/submissions/${sub}/review`, { decision: "fail", notes: "Wrong page." });
    const reason = "The quote is on the page; it loads after the cookie banner.";
    expect((await t.pub("POST", "/api/disputes", { submissionId: sub, payoutAddress: key(81), reason })).status).toBe(403);
    expect((await t.pub("POST", "/api/disputes", { submissionId: sub, payoutAddress: PAYEE, reason })).status).toBe(201);
    expect((await t.pub("POST", "/api/disputes", { submissionId: sub, payoutAddress: PAYEE, reason })).status).toBe(409);
    const list = (await t.call("GET", "/api/admin/disputes")).json.disputes;
    expect(list[0]).toMatchObject({ submissionId: sub, status: "open" });
    const resolved = await t.call("POST", `/api/admin/disputes/${list[0].id}/resolve`, { decision: "reopen", notes: "Will re-read." });
    expect(resolved.status).toBe(200);
    expect((await t.pub("GET", `/api/submissions/${sub}`)).json.submission.status).toBe("in_review");
  });
});

describe("agents: webhooks and feeds", () => {
  it("signs webhook deliveries and blocks private targets", async () => {
    const t = await build();
    const token = (await t.call("POST", "/api/admin/api-keys", { handle: "agent_one" })).json.token as string;
    const auth = { authorization: `Bearer ${token}` };
    expect((await t.pub("POST", "/api/agent/webhooks", { url: "http://hooks.example.com/x" }, "203.0.113.5", auth)).status).toBe(400);
    expect((await t.pub("POST", "/api/agent/webhooks", { url: "https://hooks.internal/x" }, "203.0.113.5", auth)).status).toBe(400);
    expect((await t.pub("POST", "/api/agent/webhooks", { url: "https://127.0.0.1/x" }, "203.0.113.5", auth)).status).toBe(400);
    const hook = await t.pub("POST", "/api/agent/webhooks", { url: "https://hooks.example.com/x" }, "203.0.113.5", auth);
    expect(hook.status).toBe(201);
    const secret = hook.json.webhook.secret as string;
    expect(secret).toMatch(/^whsec_/);

    const id = (await t.call("POST", "/api/admin/bounties", bountyBody())).json.bounty.id;
    const opened = t.posted.find((p) => JSON.parse(p.body).event === "bounty.opened");
    expect(opened).toBeTruthy();
    const header = opened!.headers["x-sourcebound-signature"] as string;
    const [, ts, v1] = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(header) ?? [];
    expect(createHmac("sha256", secret).update(`${ts}.${opened!.body}`).digest("hex")).toBe(v1);

    const sub = (await t.pub("POST", "/api/agent/submissions", answerBody(id, { handle: "agent_one" }), "203.0.113.5", auth)).json.submission.id;
    await t.call("POST", `/api/admin/submissions/${sub}/review`, { decision: "pass" });
    const events = t.posted.map((p) => JSON.parse(p.body).event);
    expect(events).toEqual(expect.arrayContaining(["bounty.opened", "submission.status", "bounty.closed"]));
    const me = await t.pub("GET", "/api/agent/me", undefined, "203.0.113.5", auth);
    expect(me.json.record.passed).toBe(1);
  });

  it("serves JSON and RSS feeds of open bounties", async () => {
    const t = await build();
    await t.call("POST", "/api/admin/bounties", bountyBody({ title: "Feed <test> & more" }));
    await t.call("POST", "/api/admin/bounties", bountyBody({ title: "Hidden", plantedFake: true }));
    const json = await t.pub("GET", "/api/feed.json");
    const titles = json.json.items.map((i: { title: string }) => i.title);
    expect(titles).toHaveLength(1);
    expect(titles[0]).toContain("Feed <test> & more");
    const rss = await t.app.request("http://localhost/api/feed.xml");
    const text = await rss.text();
    expect(rss.headers.get("content-type")).toContain("xml");
    expect(text).toContain("Feed &lt;test&gt; &amp; more");
    expect(text).not.toContain("Hidden");
  });
});

describe("admin price ticker", () => {
  it("shows waiting for launch when no mint is set", async () => {
    const t = await build({}, { contractAddress: "" });
    const anon = await t.app.request("http://localhost/api/admin/price");
    expect(anon.status).toBe(401);
    const res = await t.call("GET", "/api/admin/price");
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({
      status: "waiting",
      message: "Price: waiting for launch (Dec 3)",
      usdPerToken: null,
      change24h: null,
      source: null,
    });
    const pub = await t.pub("GET", "/api/public-config");
    expect(JSON.stringify(pub.json)).not.toMatch(/usdPerToken|change24h|"waiting for launch"/);
  });

  it("stays up when the quote fetch fails", async () => {
    const thrown = await build({
      price: async () => {
        throw new Error("quote down");
      },
    });
    const res = await thrown.call("GET", "/api/admin/price");
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ status: "unavailable", usdPerToken: null, change24h: null, source: null });
    const empty = await build({ price: async () => null });
    const res2 = await empty.call("GET", "/api/admin/price");
    expect(res2.status).toBe(200);
    expect(res2.json.status).toBe("unavailable");
    expect(res2.json.usdPerToken).toBeNull();
  });
});
