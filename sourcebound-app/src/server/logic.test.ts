import bs58 from "bs58";
import { describe, expect, it } from "vitest";

import { createSession, readSession } from "./auth.ts";
import { assertPublicHttpUrl, isBlockedIp } from "./net.ts";
import { isSolanaAddress, parseTxSignature } from "./solana.ts";
import { assessClaims, compareSubmissions, csvCell, htmlToText, parseReward } from "./text.ts";

const ADDRESS = bs58.encode(Uint8Array.from({ length: 32 }, (_, index) => index + 1));

describe("solana format", () => {
  it("accepts a 32-byte address and rejects an email", () => {
    expect(isSolanaAddress(ADDRESS)).toBe(true);
    expect(isSolanaAddress("not-an-address")).toBe(false);
    expect(isSolanaAddress("")).toBe(false);
  });

  it("accepts a 64-byte signature and a solscan url", () => {
    expect(parseTxSignature("5".repeat(20))).toBeNull();
    const real = bs58.encode(Uint8Array.from({ length: 64 }, (_, index) => (index % 50) + 1));
    expect(parseTxSignature(real)).toBe(real);
    expect(parseTxSignature(`https://solscan.io/tx/${real}`)).toBe(real);
  });
});

describe("citation checks", () => {
  it("strips markup and finds a quoted claim", () => {
    const text = htmlToText("<style>hide</style><p>The price was 12 dollars.</p>");
    const [hit] = assessClaims(text, true, ["The price was 12 dollars."]);
    expect(hit?.found).toBe(true);
  });

  it("records a miss and skips claims that are too short", () => {
    const hits = assessClaims("nothing relevant here at all", true, ["this exact sentence is absent", "short"]);
    expect(hits[0]?.found).toBe(false);
    expect(hits[1]?.found).toBeNull();
  });

  it("compares shared sources and overlapping words", () => {
    const rows = compareSubmissions([
      { id: "a", answer: "alpha beta gamma extra", sourceUrls: ["https://a.example/1", "https://b.example/2"] },
      { id: "b", answer: "alpha beta other words", sourceUrls: ["https://b.example/2"] },
    ]);
    expect(rows[0]?.sharedUrls).toEqual(["https://b.example/2"]);
    expect(rows[0]?.wordOverlap).toBeGreaterThan(0);
  });

  it("escapes spreadsheet formulas", () => {
    expect(csvCell("=cmd")).toBe("'=cmd");
    expect(csvCell('say "hi"')).toBe('"say ""hi"""');
  });

  it("parses a token amount", () => {
    expect(parseReward("10.50")).toBe("10.5");
    expect(parseReward("0")).toBeNull();
    expect(parseReward("$10")).toBeNull();
  });
});

describe("source fetching guard", () => {
  it("blocks loopback and private addresses", () => {
    expect(isBlockedIp("127.0.0.1")).toBe(true);
    expect(isBlockedIp("10.1.2.3")).toBe(true);
    expect(isBlockedIp("8.8.8.8")).toBe(false);
  });

  it("rejects localhost before DNS", async () => {
    const result = await assertPublicHttpUrl("http://127.0.0.1/secret", async () => ["1.1.1.1"]);
    expect(result.ok).toBe(false);
  });

  it("rejects a public name that resolves privately", async () => {
    const result = await assertPublicHttpUrl("https://evil.example/a", async () => ["127.0.0.1"]);
    expect(result.ok).toBe(false);
  });

  it("accepts a public https URL", async () => {
    const result = await assertPublicHttpUrl("https://example.com/report", async () => ["93.184.216.34"]);
    expect(result).toEqual({ ok: true, href: "https://example.com/report" });
  });
});

describe("sessions", () => {
  it("round-trips a valid cookie and rejects tampering", () => {
    const token = createSession("test-secret-value-123", 1_000);
    expect(readSession(token, "test-secret-value-123", 1_000 + 1000)).toBe(true);
    expect(readSession(token, "other-secret-value-123", 1_000 + 1000)).toBe(false);
    expect(readSession(`${token}x`, "test-secret-value-123", 1_000)).toBe(false);
  });
});
