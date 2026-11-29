/**
 * The Sourcebound house answer: a first, facts-only answer drafted
 * automatically for an approved and funded check request so the requester
 * does not wait for outside researchers.
 *
 * - It always starts from raw chain facts, published as an immutable evidence
 *   snapshot that the normal quote check can verify.
 * - With an AI Gateway API key, or with Vercel OIDC on a Vercel deployment,
 *   it also reads public pages linked from the token's metadata or the
 *   request, and asks a small model to answer using exact quotes only.
 *   Quotes that are not in the fetched text are dropped before the answer
 *   is saved, and the saved answer then goes through the same quote check
 *   as everyone else.
 * - It is never paid from the bounty and does not count toward max winners.
 *   The owner still approves it before it is published.
 */
import type { ChainFactsReport } from "./chain.ts";
import { normalizeForMatch } from "./text.ts";
import { checkRequestWording } from "./wording.ts";

export const HOUSE_HANDLE = "sourcebound-house";

export type HouseLlm = (input: {
  system: string;
  user: string;
}) => Promise<{ text: string; inputTokens: number; outputTokens: number; costUsd: number | null; model: string }>;

export type HouseDoc = { id: string; url: string; text: string };

export type HouseDraft = {
  answer: string;
  claims: string[];
  sourceUrls: string[];
  mode: "facts_only" | "facts_and_sources";
  model: string | null;
  costUsd: number | null;
  detail: string;
};

/** USD per token for models we know the price of (from the AI Gateway model list, Nov 2026). */
const PRICES: Record<string, { input: number; output: number }> = {
  "google/gemini-2.5-flash-lite": { input: 0.0000001, output: 0.0000004 },
  "openai/gpt-5-nano": { input: 0.00000005, output: 0.0000004 },
  "openai/gpt-4.1-nano": { input: 0.0000001, output: 0.0000004 },
};

export const DEFAULT_HOUSE_MODEL = "google/gemini-2.5-flash-lite";

export type GatewayToken = string | (() => Promise<string> | string);

export function gatewayLlm(apiKeyOrGetToken: GatewayToken, model: string, timeoutMs = 40_000): HouseLlm {
  return async ({ system, user }) => {
    const apiKey = (typeof apiKeyOrGetToken === "function" ? await apiKeyOrGetToken() : apiKeyOrGetToken).trim();
    if (!apiKey) throw new Error("AI Gateway auth is not available.");
    const response = await fetch("https://ai-gateway.vercel.sh/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        model,
        temperature: 0,
        max_tokens: 1500,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: system },
          { role: "user", content: user },
        ],
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) throw new Error(await gatewayError(response));
    const body = (await response.json()) as {
      model?: string;
      choices?: { message?: { content?: string } }[];
      usage?: { prompt_tokens?: number; completion_tokens?: number; cost?: number };
    };
    const inputTokens = body.usage?.prompt_tokens ?? 0;
    const outputTokens = body.usage?.completion_tokens ?? 0;
    const price = PRICES[model];
    const costUsd =
      typeof body.usage?.cost === "number"
        ? body.usage.cost
        : price
          ? inputTokens * price.input + outputTokens * price.output
          : null;
    return { text: body.choices?.[0]?.message?.content ?? "", inputTokens, outputTokens, costUsd, model: body.model ?? model };
  };
}

/** Plain-text evidence page. Each line is a quotable fact. */
export function evidenceText(report: ChainFactsReport, solscanBase: string): string {
  const lines = [
    `Sourcebound chain-facts snapshot`,
    `Token mint: ${report.mint}`,
    `Read at: ${report.fetchedAt}`,
    `Source: ${report.source}`,
    `Explorer: ${solscanBase}/token/${report.mint}`,
    ``,
    ...report.facts.map((fact) => `${fact.label}: ${fact.value}`),
  ];
  if (report.largestAccounts.length) {
    lines.push("", "Largest token accounts (rank, token account, holder, holder type, amount, share of supply):");
    for (const row of report.largestAccounts) {
      lines.push(
        `#${row.rank} token account ${row.tokenAccount} held by ${row.holder ?? "unknown"} (${row.holderType}): ${row.amount} tokens, ${row.shareOfSupply} of supply`,
      );
    }
  }
  lines.push("", ...report.notes);
  return lines.join("\n");
}

/** Public links a house answer may read: metadata JSON, its website, and links in the request. */
export function linksFromMetadata(json: string): string[] {
  try {
    const parsed = JSON.parse(json) as Record<string, unknown>;
    const out: string[] = [];
    const push = (value: unknown) => {
      if (typeof value === "string" && /^https?:\/\//i.test(value)) out.push(value);
    };
    push(parsed.website);
    push(parsed.external_url);
    const ext = parsed.extensions as Record<string, unknown> | undefined;
    if (ext) push(ext.website);
    return out.filter(notSocial);
  } catch {
    return [];
  }
}

/** Social pages need a login or render with scripts, so the house agent skips them. */
function notSocial(url: string): boolean {
  try {
    return !/(^|\.)(x\.com|twitter\.com|t\.me|telegram\.(me|org)|discord\.(gg|com))$/i.test(new URL(url).hostname);
  } catch {
    return false;
  }
}

export function linksInText(text: string): string[] {
  return [...new Set(text.match(/https?:\/\/[^\s<>"')\]]+/gi) ?? [])].filter(notSocial).slice(0, 3);
}


async function gatewayError(response: Response): Promise<string> {
  const fallback = `AI Gateway returned HTTP ${response.status}.`;
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return fallback;
  }
  const err = (body && typeof body === "object" && "error" in body ? (body as { error: unknown }).error : body) as
    | { type?: string; code?: string; message?: string }
    | undefined;
  const type = typeof err?.type === "string" ? err.type : typeof err?.code === "string" ? err.code : "";
  const message = typeof err?.message === "string" ? err.message : "";
  if (response.status === 401) return "AI Gateway rejected the OIDC token or API key.";
  if (response.status === 402 && type === "quota_for_entity_exceeded") return "An AI Gateway budget has been reached.";
  if (response.status === 402) return "The Vercel team has no AI Gateway credit balance.";
  if (response.status === 403 && (type === "customer_verification_required" || /payment method|verification/i.test(message))) {
    return "AI Gateway needs a payment method on the Vercel team before credits can be used.";
  }
  if (response.status === 403 && /free tier/i.test(message)) {
    return "This model is not in the AI Gateway free-tier set; purchased credits are required.";
  }
  return fallback;
}

/** Synthetic chain-facts snapshot used only for admin self-tests. Not a live request. */
export function houseSelfTestReport(fetchedAt = "2026-11-27T22:00:00.000Z"): ChainFactsReport {
  return {
    mint: "HouseSelfTest11111111111111111111111111111",
    fetchedAt,
    source: "sourcebound-self-test",
    facts: [
      { key: "mintAuthority", label: "Mint authority", value: "None (revoked)", note: "No address can create new tokens." },
      { key: "freezeAuthority", label: "Freeze authority", value: "None (revoked)", note: "No address can freeze token accounts." },
      { key: "supply", label: "Current supply", value: "1000000000" },
      { key: "decimals", label: "Decimals", value: "6" },
    ],
    largestAccounts: [],
    notes: ["This is a Sourcebound self-test snapshot, not a live token check."],
  };
}

function factsOnly(question: string, report: ChainFactsReport, evidenceUrl: string, solscanBase: string): HouseDraft {
  const quotable = report.facts.map((fact) => `${fact.label}: ${fact.value}`).filter((line) => line.length >= 12);
  const answer = [
    `Sourcebound house answer (automatic, facts only).`,
    `Question: ${question}`,
    `Raw on-chain facts for ${report.mint}, read at ${report.fetchedAt} from ${report.source}:`,
    ...report.facts.map((fact) => `- ${fact.label}: ${fact.value}${fact.note ? ` (${fact.note})` : ""}`),
    `Evidence snapshot: ${evidenceUrl}`,
    `Explorer: ${solscanBase}/token/${report.mint}`,
    `These are raw facts, not a rating. They may not answer every part of the question; outside researchers can still submit sourced work and win the bounty.`,
  ].join("\n");
  return {
    answer,
    claims: quotable.slice(0, 20),
    sourceUrls: [evidenceUrl],
    mode: "facts_only",
    model: null,
    costUsd: 0,
    detail: "Drafted from chain facts only.",
  };
}

export const HOUSE_SYSTEM_PROMPT = `You draft a facts-only research answer for Sourcebound, a desk that answers questions about Solana tokens with cited sources.
Rules:
- Use ONLY the documents provided. Do not use outside knowledge.
- Every factual statement must be backed by an exact quote copied character for character from one document.
- Never say a token is safe, unsafe, legit, a scam, a rug, a buy, or a sell. Never mention price, market cap, returns, profit, or predictions. No advice.
- If the documents do not answer part of the question, say so plainly.
- Reply as JSON: {"answer": string (under 1800 characters, plain text), "quotes": [{"doc": "D1", "quote": string (12 to 300 characters, exact)}]}. At most 12 quotes.`;

export async function draftHouseAnswer(input: {
  question: string;
  details: string;
  report: ChainFactsReport;
  evidenceUrl: string;
  evidenceBody: string;
  docs: HouseDoc[];
  llm: HouseLlm | null;
  solscanBase: string;
}): Promise<HouseDraft> {
  const base = factsOnly(input.question, input.report, input.evidenceUrl, input.solscanBase);
  if (!input.llm) return { ...base, detail: "Drafted from chain facts only (no AI Gateway key set)." };
  const docs: HouseDoc[] = [{ id: "D1", url: input.evidenceUrl, text: input.evidenceBody }, ...input.docs.map((doc, index) => ({ ...doc, id: `D${index + 2}` }))];
  const user = [
    `Question: ${input.question}`,
    input.details ? `Details: ${input.details}` : "",
    "",
    ...docs.map((doc) => `<${doc.id} url="${doc.url}">\n${doc.text.slice(0, 12_000)}\n</${doc.id}>`),
  ].join("\n");
  let reply: Awaited<ReturnType<HouseLlm>>;
  try {
    reply = await input.llm({ system: HOUSE_SYSTEM_PROMPT, user });
  } catch (error) {
    return { ...base, detail: `Model call failed (${error instanceof Error ? error.message : "error"}); drafted from chain facts only.` };
  }
  let parsed: { answer?: unknown; quotes?: unknown };
  try {
    parsed = JSON.parse(reply.text.replace(/^```(json)?|```$/g, "").trim()) as typeof parsed;
  } catch {
    return { ...base, model: reply.model, costUsd: reply.costUsd, detail: "The model reply was not valid JSON; drafted from chain facts only." };
  }
  const answer = typeof parsed.answer === "string" ? parsed.answer.trim() : "";
  const wording = checkRequestWording(answer);
  if (!answer || !wording.ok) {
    return {
      ...base,
      model: reply.model,
      costUsd: reply.costUsd,
      detail: !answer ? "The model returned no answer; drafted from chain facts only." : `The model used ${wording.ok ? "" : wording.topic} wording; discarded and drafted from chain facts only.`,
    };
  }
  const quotes = Array.isArray(parsed.quotes) ? parsed.quotes : [];
  const kept: { doc: HouseDoc; quote: string }[] = [];
  let dropped = 0;
  for (const item of quotes.slice(0, 12)) {
    const entry = item as { doc?: unknown; quote?: unknown };
    const doc = docs.find((d) => d.id === entry.doc);
    const quote = typeof entry.quote === "string" ? entry.quote.trim() : "";
    if (!doc || quote.length < 12 || quote.length > 500 || !normalizeForMatch(doc.text).includes(normalizeForMatch(quote))) {
      dropped += 1;
      continue;
    }
    kept.push({ doc, quote });
  }
  const urls = [...new Set([input.evidenceUrl, ...kept.map((item) => item.doc.url)])].slice(0, 8);
  const claims = [...new Set([...kept.map((item) => item.quote), ...base.claims])].slice(0, 20);
  const text = [
    `Sourcebound house answer (automatic, facts only).`,
    answer,
    ``,
    `Raw chain facts: ${input.evidenceUrl}`,
    `These are facts with sources, not a rating. Outside researchers can still submit sourced work and win the bounty.`,
  ].join("\n");
  return {
    answer: text.slice(0, 20_000),
    claims,
    sourceUrls: urls,
    mode: "facts_and_sources",
    model: reply.model,
    costUsd: reply.costUsd,
    detail: `Drafted with ${reply.model} from ${docs.length} document(s). ${kept.length} quote(s) kept${dropped ? `, ${dropped} dropped because they were not in the text` : ""}.`,
  };
}
