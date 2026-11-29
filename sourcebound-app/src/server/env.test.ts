import { afterEach, describe, expect, it } from "vitest";

import { readEnv } from "./env.ts";
import { draftHouseAnswer, gatewayLlm, HOUSE_SYSTEM_PROMPT, houseSelfTestReport } from "./house.ts";
import { requestOidcToken, resolveGatewayToken, runWithOidc } from "./oidc.ts";

describe("readEnv house AI flags", () => {
  it("treats an API key as the only stored credential and enables the house model", () => {
    const env = readEnv({ AI_GATEWAY_API_KEY: " gw-key ", VERCEL_OIDC_TOKEN: "oidc-token" });
    expect(env.aiGatewayKey).toBe("gw-key");
    expect(env.houseAiEnabled).toBe(true);
  });

  it("enables the house model from Vercel OIDC without storing the token as a key", () => {
    const fromOidc = readEnv({ VERCEL_OIDC_TOKEN: " oidc-token " });
    expect(fromOidc.aiGatewayKey).toBe("");
    expect(fromOidc.houseAiEnabled).toBe(true);
    const fromVercel = readEnv({ VERCEL: "1" });
    expect(fromVercel.aiGatewayKey).toBe("");
    expect(fromVercel.houseAiEnabled).toBe(true);
    const off = readEnv({});
    expect(off.houseAiEnabled).toBe(false);
  });
});

describe("resolveGatewayToken", () => {
  const previous = process.env.VERCEL_OIDC_TOKEN;
  afterEach(() => {
    if (previous === undefined) delete process.env.VERCEL_OIDC_TOKEN;
    else process.env.VERCEL_OIDC_TOKEN = previous;
  });

  it("prefers an API key, then the request OIDC token, then the env token", async () => {
    process.env.VERCEL_OIDC_TOKEN = "env-oidc";
    expect(await resolveGatewayToken(" explicit-key ")).toBe("explicit-key");
    expect(await runWithOidc("request-oidc", () => resolveGatewayToken(""))).toBe("request-oidc");
    expect(requestOidcToken()).toBe("");
    expect(await resolveGatewayToken("")).toBe("env-oidc");
  });
});

describe("house system prompt", () => {
  it("forbids safety, scam, buy/sell, and price wording", () => {
    const prompt = HOUSE_SYSTEM_PROMPT.toLowerCase();
    expect(prompt).toContain("use only the documents provided");
    expect(prompt).toMatch(/never say a token is safe/);
    expect(prompt).toMatch(/scam/);
    expect(prompt).toMatch(/\bbuy\b/);
    expect(prompt).toMatch(/price/);
    expect(prompt).toMatch(/predictions/);
    expect(prompt).toMatch(/exact quote/);
  });
});

describe("gatewayLlm", () => {
  it("throws a billing-aware error when AI Gateway needs a payment method", async () => {
    const original = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: { type: "customer_verification_required", message: "Add a payment method" } }), {
        status: 403,
        headers: { "content-type": "application/json" },
      })) as typeof fetch;
    try {
      const llm = gatewayLlm("test-key", "google/gemini-2.5-flash-lite");
      await expect(llm({ system: "s", user: "u" })).rejects.toThrow(/payment method/);
    } finally {
      globalThis.fetch = original;
    }
  });
});

describe("house self-test snapshot", () => {
  it("drafts facts-only when no model is set, and keeps quoted facts when a model is set", async () => {
    const report = houseSelfTestReport();
    const evidence = "Mint authority: None (revoked)\nFreeze authority: None (revoked)";
    const factsOnly = await draftHouseAnswer({
      question: "What does this snapshot say about mint authority?",
      details: "",
      report,
      evidenceUrl: "https://sourcebound.test/api/evidence/self-test",
      evidenceBody: evidence,
      docs: [],
      llm: null,
      solscanBase: "https://solscan.io",
    });
    expect(factsOnly.mode).toBe("facts_only");
    expect(factsOnly.answer).toMatch(/Mint authority: None \(revoked\)/);
    expect(factsOnly.answer).not.toMatch(/\b(safe|scam|buy|price)\b/i);

    const llm = async () => ({
      text: JSON.stringify({
        answer: "The snapshot says the mint authority is None (revoked).",
        quotes: [{ doc: "D1", quote: "Mint authority: None (revoked)" }],
      }),
      inputTokens: 100,
      outputTokens: 40,
      costUsd: 0.0001,
      model: "google/gemini-2.5-flash-lite",
    });
    const drafted = await draftHouseAnswer({
      question: "What does this snapshot say about mint authority?",
      details: "",
      report,
      evidenceUrl: "https://sourcebound.test/api/evidence/self-test",
      evidenceBody: evidence,
      docs: [],
      llm,
      solscanBase: "https://solscan.io",
    });
    expect(drafted.mode).toBe("facts_and_sources");
    expect(drafted.detail).toContain("1 quote(s) kept");
    expect(drafted.answer).toContain("The snapshot says the mint authority is None (revoked).");
    expect(drafted.answer).toMatch(/facts with sources, not a rating/);
  });
});
