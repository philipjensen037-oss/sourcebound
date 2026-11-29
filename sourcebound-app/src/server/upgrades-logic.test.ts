import bs58 from "bs58";
import { describe, expect, it } from "vitest";

import { findProgramAddress, formatRaw, isOnCurve, parseMetaplexMetadata, toRawAmount } from "./chain.ts";
import { createMemoryDb, migrate, migrationStatements } from "./db.ts";
import { linksFromMetadata, linksInText } from "./house.ts";
import { migrations } from "./schema.ts";
import { assessClaims, closeMatchScore, normalizeForMatch } from "./text.ts";
import { signWebhook } from "./webhooks.ts";
import { checkRequestWording } from "./wording.ts";

describe("wording filter", () => {
  const blocked = [
    "Is this token safe?",
    "is it legit or a scam",
    "Is this a honeypot?",
    "Will it rug?",
    "Should I buy this?",
    "Is it worth buying now",
    "What is the price target?",
    "What's the market cap going to be",
    "Will it moon",
    "Can it do a 100x",
    "What returns can I expect",
    "guaranteed profit?",
    "did the dev rug pull",
    "any red flags in the holders?",
    "Is the mint authority setup risky",
  ];
  for (const text of blocked) it(`blocks: ${text}`, () => expect(checkRequestWording(text).ok).toBe(false));
  const allowed = [
    "Did the creator wallet sell tokens in the first hour?",
    "When did the pump.fun bonding curve complete?",
    "Which wallets bought in the first block after launch?",
    "Who holds the freeze authority?",
    "Is the upgrade authority a Safe multisig?",
  ];
  for (const text of allowed) it(`allows: ${text}`, () => expect(checkRequestWording(text).ok).toBe(true));
});

describe("quote matching", () => {
  it("normalizes quotes, dashes, and spaces", () => {
    expect(normalizeForMatch("It’s “done” — really…\u00a0ok")).toBe("it's \"done\" - really... ok");
    const [hit] = assessClaims("The team said it\u2019s live \u2014 today.", true, ["the team said it's live - today"]);
    expect(hit?.match).toBe("normalized");
    expect(hit?.found).toBe(true);
  });
  it("scores close matches but never auto-passes them", () => {
    expect(closeMatchScore("the mint authority was revoked at launch by the team", "the mint authority was revoked at the launch")).toBeGreaterThanOrEqual(0.85);
    const [hit] = assessClaims("the mint authority was revoked at launch by the team", true, ["the mint authority was revoked at the launch"]);
    expect(hit).toMatchObject({ match: "close", found: null });
  });
});

describe("chain helpers", () => {
  it("converts amounts exactly", () => {
    expect(toRawAmount("25", 6)).toBe(25_000_000n);
    expect(toRawAmount("0.000001", 6)).toBe(1n);
    expect(toRawAmount("0.0000001", 6)).toBeNull();
    expect(formatRaw(1_500_000n, 6)).toBe("1.5");
  });
  it("derives the known USDC metadata PDA", () => {
    const meta = "metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s";
    const usdc = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
    const pda = findProgramAddress([Buffer.from("metadata"), bs58.decode(meta), bs58.decode(usdc)], meta);
    expect(pda).toBe("5x38Kp4hvdomTCnCrAny4UtMUt5rQBdB6px2K1Ui45Wq");
    expect(isOnCurve(bs58.decode(pda as string))).toBe(false);
    expect(isOnCurve(bs58.decode(usdc))).toBe(true);
  });
  it("parses Metaplex metadata", () => {
    const str = (s: string, pad: number) => {
      const body = Buffer.alloc(pad);
      body.write(s);
      const len = Buffer.alloc(4);
      len.writeUInt32LE(pad);
      return Buffer.concat([len, body]);
    };
    const authority = Buffer.from(bs58.decode("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"));
    const data = Buffer.concat([
      Buffer.from([4]),
      authority,
      authority,
      str("Test Coin", 32),
      str("TST", 10),
      str("https://example.com/m.json", 200),
      Buffer.from([0, 0]), // seller fee
      Buffer.from([0]), // no creators
      Buffer.from([1]), // primary sale
      Buffer.from([1]), // mutable
    ]);
    expect(parseMetaplexMetadata(data)).toMatchObject({ name: "Test Coin", symbol: "TST", uri: "https://example.com/m.json", isMutable: true });
  });
});

describe("house helpers and webhooks", () => {
  it("picks project links but not social links", () => {
    expect(linksFromMetadata(JSON.stringify({ website: "https://proj.example", extensions: { twitter: "https://x.com/p" } }))).toEqual(["https://proj.example"]);
    expect(linksInText("see https://proj.example/docs and https://t.me/group")).toEqual(["https://proj.example/docs"]);
  });
  it("signs with t and v1", () => {
    expect(signWebhook("whsec_x", "{}", 1_700_000_000_000)).toMatch(/^t=1700000000,v1=[0-9a-f]{64}$/);
  });
});

describe("migrations", () => {
  it("upgrades a database that only has 001, keeping old rows", async () => {
    const db = await createMemoryDb();
    await db.exec("CREATE TABLE schema_migrations (id text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())");
    for (const statement of migrationStatements(migrations[0]!.sql)) await db.exec(statement);
    await db.query("INSERT INTO schema_migrations (id) VALUES ('001')");
    await db.query(
      "INSERT INTO bounties (id, title, brief, deliverable, citation_standard, reward_amount, status) VALUES ('b1', 't', 'brief', 'd', 'c', '5', 'open')",
    );
    await db.query(
      "INSERT INTO submissions (id, bounty_id, answer, claims_json, source_urls_json, handle, payout_address, status) VALUES ('s1', 'b1', 'a', '[]', '[]', 'ada', 'x', 'paid')",
    );
    await migrate(db);
    await migrate(db);
    const ids = (await db.query<{ id: string }>("SELECT id FROM schema_migrations ORDER BY id")).map((r) => r.id);
    expect(ids).toEqual(migrations.map((m) => m.id));
    const [bounty] = await db.query<{ max_winners: number }>("SELECT max_winners FROM bounties WHERE id = 'b1'");
    expect(bounty?.max_winners).toBe(1);
    const [sub] = await db.query<{ is_house: boolean; flags_json: string }>("SELECT is_house, flags_json FROM submissions WHERE id = 's1'");
    expect(sub).toEqual({ is_house: false, flags_json: "[]" });
    await db.query("UPDATE submissions SET status = 'published' WHERE id = 's1'");
  });
});
