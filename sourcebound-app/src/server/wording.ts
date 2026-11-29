/**
 * Wording filter for public check requests.
 *
 * Sourcebound answers factual, sourceable questions about a token. It never
 * rates a token safe, a scam, or a buy, and never talks about price or returns.
 * This filter rejects requests that ask for those things and explains how to
 * rephrase. It is deliberately conservative; the owner still reviews every
 * request before it reaches the board.
 */

type Rule = { pattern: RegExp; topic: string };

const RULES: Rule[] = [
  { pattern: /\b(safe|safer|safest|unsafe|legit|legitimate|trustworthy|trusted|sketchy|shady|risky|riskiest|red\s+flags?)\b/i, topic: "a safety or legitimacy verdict" },
  { pattern: /\bsafety\s+(rating|score|check|verdict)\b/i, topic: "a safety rating" },
  { pattern: /\b(scam|scammy|scammer|ponzi|honeypot|fraud|fraudulent)\b/i, topic: "a scam verdict" },
  { pattern: /\brug(s|ged|ging)?\b|\brug\s*pull/i, topic: "a scam verdict" },
  { pattern: /\b(should\s+i|worth\s+(buying|it|holding)|good\s+(buy|investment|entry)|buy\s+or\s+sell|buy\s+signal|sell\s+signal)\b/i, topic: "buy or sell advice" },
  { pattern: /\b(ape\s+in(to)?|invest\s+in|investing\s+in|time\s+to\s+(buy|sell)|when\s+to\s+(buy|sell)|(buy|sell)\s+now|(buy|sell)\s+(it|this))\b/i, topic: "buy or sell advice" },
  { pattern: /\b(price|prices|pricing|market\s*cap|mcap|valuation|ath|all[-\s]time\s+high|price\s+target|pump\s+it)\b/i, topic: "price talk" },
  { pattern: /\b(moon|mooning|\d+\s*x\b|\d+x\b|go(es|ing)?\s+up|go(es|ing)?\s+down|bullish|bearish|undervalued|overvalued)\b/i, topic: "price predictions" },
  { pattern: /\b(returns?|profits?|profitable|gains?|roi|apy|apr|yield|make\s+money|get\s+rich)\b/i, topic: "returns" },
  { pattern: /\b(guaranteed?|risk[-\s]?free|no\s+risk)\b/i, topic: "guarantees" },
];

export type WordingResult = { ok: true } | { ok: false; topic: string; error: string };

const HINT =
  "Ask for facts that a source can show instead, for example: who holds the mint authority, whether freeze authority is set, what share the largest accounts hold, or whether the team's public claims match on-chain records.";

export function checkRequestWording(...parts: string[]): WordingResult {
  // "pump.fun" is the launch venue, not price talk.
  // A Safe (Gnosis) multisig is a wallet type, not a verdict.
  const text = parts
    .join(" \n ")
    .replace(/pump\.fun|pumpswap|pump\s*swap/gi, "launchpad")
    .replace(/\b(gnosis\s+)?safe\s*(\{wallet\}|multisig|multi-sig|wallet|app)\b/gi, "multisig");
  for (const rule of RULES) {
    if (rule.pattern.test(text)) {
      return {
        ok: false,
        topic: rule.topic,
        error: `Sourcebound does not take requests for ${rule.topic}. ${HINT}`,
      };
    }
  }
  return { ok: true };
}
