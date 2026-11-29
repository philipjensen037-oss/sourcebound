/**
 * Check fee: a small fee paid in $SOURCE with every check request.
 *
 * The owner sets the fee in USD (default 0.50). At request time it is turned
 * into a $SOURCE amount from a public quote (Jupiter, then DexScreener) and
 * held for 15 minutes. Without a quote (always the case before launch) the
 * owner's flat $SOURCE amount is used instead.
 */

export type PriceQuote = { usdPerToken: number; source: "jupiter" | "dexscreener"; change24h?: number | null };
export type PriceFn = (mint: string) => Promise<PriceQuote | null>;

export const QUOTE_TTL_MS = 15 * 60 * 1000;
export const DEFAULT_FEE_USD = "0.50";
export const DEFAULT_FEE_FLAT = "100000";

async function getJson(url: string, timeoutMs: number): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { headers: { accept: "application/json" }, signal: controller.signal, redirect: "error" });
    if (!response.ok) return null;
    return await response.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function positive(value: unknown): number | null {
  const n = typeof value === "string" ? Number(value) : typeof value === "number" ? value : NaN;
  return Number.isFinite(n) && n > 0 ? n : null;
}

function change24(value: unknown): number | null {
  const n = typeof value === "string" ? Number(value) : typeof value === "number" ? value : NaN;
  return Number.isFinite(n) ? n : null;
}

/** Public quote lookups. Each returns null on any failure. */
export const publicPrice: PriceFn = async (mint) => {
  const jup = (await getJson(`https://lite-api.jup.ag/price/v3?ids=${encodeURIComponent(mint)}`, 3000)) as Record<string, { usdPrice?: unknown; priceChange24h?: unknown }> | null;
  const fromJup = positive(jup?.[mint]?.usdPrice);
  if (fromJup) return { usdPerToken: fromJup, source: "jupiter", change24h: change24(jup?.[mint]?.priceChange24h) };
  const dex = (await getJson(`https://api.dexscreener.com/latest/dex/tokens/${encodeURIComponent(mint)}`, 3000)) as {
    pairs?: { chainId?: string; baseToken?: { address?: string }; priceUsd?: unknown; liquidity?: { usd?: number }; priceChange?: { h24?: unknown } }[];
  } | null;
  const pairs = (dex?.pairs ?? [])
    .filter((pair) => pair.chainId === "solana" && pair.baseToken?.address === mint && positive(pair.priceUsd))
    .sort((a, b) => (b.liquidity?.usd ?? 0) - (a.liquidity?.usd ?? 0));
  const fromDex = positive(pairs[0]?.priceUsd);
  return fromDex ? { usdPerToken: fromDex, source: "dexscreener", change24h: change24(pairs[0]?.priceChange?.h24) } : null;
};

const SCALE = 6;

/** Exact decimal add of two non-negative amounts with up to 6 decimals. */
export function addAmounts(a: string, b: string): string {
  const raw = (value: string) => {
    const [whole = "0", fraction = ""] = value.split(".");
    return BigInt(whole + fraction.padEnd(SCALE, "0").slice(0, SCALE));
  };
  const total = raw(a) + raw(b);
  const digits = total.toString().padStart(SCALE + 1, "0");
  const whole = digits.slice(0, -SCALE);
  const fraction = digits.slice(-SCALE).replace(/0+$/, "");
  return fraction ? `${whole}.${fraction}` : whole;
}

/** Turns a USD fee into a $SOURCE amount, rounded up so the fee is never short. */
export function feeFromQuote(feeUsd: number, usdPerToken: number): string {
  const tokens = feeUsd / usdPerToken;
  if (tokens >= 10) return String(Math.ceil(tokens));
  const scaled = Math.ceil(tokens * 10 ** SCALE);
  return addAmounts("0", (scaled / 10 ** SCALE).toFixed(SCALE));
}

export type FeeSettings = { feeUsd: string; feeFlatSource: string; autoPublishFacts: boolean };

export type FeeQuote = {
  feeAmount: string;
  feeUsd: string;
  usdPerToken: string | null;
  source: "jupiter" | "dexscreener" | "flat";
  expiresAt: string | null;
};

export async function quoteFee(settings: FeeSettings, mint: string, price: PriceFn | null, now: number): Promise<FeeQuote> {
  const usd = Number(settings.feeUsd);
  if (Number(settings.feeFlatSource) === 0 && usd === 0) {
    return { feeAmount: "0", feeUsd: settings.feeUsd, usdPerToken: null, source: "flat", expiresAt: null };
  }
  const quote = mint && price && usd > 0 ? await price(mint).catch(() => null) : null;
  if (quote) {
    return {
      feeAmount: feeFromQuote(usd, quote.usdPerToken),
      feeUsd: settings.feeUsd,
      usdPerToken: String(quote.usdPerToken),
      source: quote.source,
      expiresAt: new Date(now + QUOTE_TTL_MS).toISOString(),
    };
  }
  return { feeAmount: settings.feeFlatSource, feeUsd: settings.feeUsd, usdPerToken: null, source: "flat", expiresAt: null };
}
