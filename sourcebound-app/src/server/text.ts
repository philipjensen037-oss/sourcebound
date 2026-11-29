export function parseReward(raw: string): string | null {
  const value = raw.trim();
  if (!/^\d{1,9}(\.\d{1,6})?$/.test(value)) return null;
  if (Number(value) <= 0) return null;
  return value.replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, "");
}

export function parseHandle(raw: string): string | null {
  const value = raw.trim();
  if (!/^[A-Za-z0-9_][A-Za-z0-9_-]{1,31}$/.test(value)) return null;
  return value;
}

export function htmlToText(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\s+/g, " ")
    .trim();
}

export function normalizeText(value: string): string {
  return value.toLowerCase().replace(/\s+/g, " ").trim();
}

/**
 * Looser normalization for quote matching: Unicode compatibility forms,
 * curly quotes, dashes, ellipses, zero-width and non-breaking spaces.
 */
export function normalizeForMatch(value: string): string {
  return value
    .normalize("NFKC")
    .replace(/[\u200b-\u200d\u2060\ufeff\u00ad]/g, "")
    .replace(/[\u2018\u2019\u201a\u201b\u2032\u00b4`]/g, "'")
    .replace(/[\u201c\u201d\u201e\u201f\u2033\u00ab\u00bb]/g, '"')
    .replace(/[\u2010-\u2015\u2212\u2043]/g, "-")
    .replace(/\u2026/g, "...")
    .replace(/[\u00a0\u2000-\u200a\u202f\u205f\u3000]/g, " ")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

function matchWords(value: string): string[] {
  return normalizeForMatch(value)
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .split(/\s+/)
    .filter((word) => word.length > 0);
}

/**
 * Share of the claim's words that appear in order inside the best window of
 * the page (longest common subsequence over a sliding window). 0 to 1.
 */
export function closeMatchScore(pageText: string, claim: string): number {
  const want = matchWords(claim);
  if (want.length === 0) return 0;
  const page = matchWords(pageText);
  if (page.length === 0) return 0;
  // A close match should start near the claim's first words. Limiting window
  // starts to those words (and capping the count) keeps this cheap on big pages.
  const starts = new Set(want.slice(0, 3));
  const windowSize = Math.ceil(want.length * 1.5) + 2;
  let best = 0;
  let evaluated = 0;
  for (let start = 0; start < page.length && evaluated < 3000; start += 1) {
    const first = page[start];
    if (!first || !starts.has(first)) continue;
    evaluated += 1;
    const slice = page.slice(start, start + windowSize);
    const score = lcs(want, slice) / want.length;
    if (score > best) best = score;
    if (best === 1) break;
  }
  return Math.round(best * 1000) / 1000;
}

function lcs(left: string[], right: string[]): number {
  const row = new Array<number>(right.length + 1).fill(0);
  for (let i = 1; i <= left.length; i += 1) {
    let previous = 0;
    for (let j = 1; j <= right.length; j += 1) {
      const saved = row[j] ?? 0;
      row[j] = left[i - 1] === right[j - 1] ? previous + 1 : Math.max(row[j] ?? 0, row[j - 1] ?? 0);
      previous = saved;
    }
  }
  return row[right.length] ?? 0;
}

export type MatchKind = "exact" | "normalized" | "close" | "none" | "unchecked";

export type ClaimHit = {
  claim: string;
  /** true: the quote is in the page. false: it is not. null: a person has to look. */
  found: boolean | null;
  match: MatchKind;
  /** Close-match share of words in order, 0 to 1. Only set when it was computed. */
  similarity?: number;
  reason: string;
};

const MIN_CLAIM = 12;
export const CLOSE_MATCH = 0.85;

export function assessClaims(pageText: string | null, searchable: boolean, claims: string[]): ClaimHit[] {
  const exactPage = pageText === null ? "" : normalizeText(pageText);
  const loosePage = pageText === null ? "" : normalizeForMatch(pageText);
  return claims.map((claim) => {
    const trimmed = claim.trim();
    if (trimmed.length < MIN_CLAIM) {
      return { claim: trimmed, found: null, match: "unchecked", reason: "Too short for an automatic check. A person still reviews it." };
    }
    if (!searchable || pageText === null) {
      return { claim: trimmed, found: null, match: "unchecked", reason: "The page text could not be searched." };
    }
    if (exactPage.includes(normalizeText(trimmed))) {
      return { claim: trimmed, found: true, match: "exact", reason: "The quoted text appears in the page." };
    }
    const loose = normalizeForMatch(trimmed).replace(/^["'\s]+|["'\s]+$/g, "");
    if (loose.length >= MIN_CLAIM && loosePage.includes(loose)) {
      return {
        claim: trimmed,
        found: true,
        match: "normalized",
        reason: "The quoted text appears in the page after quote marks, dashes, and spacing are normalized.",
      };
    }
    const similarity = closeMatchScore(pageText, trimmed);
    if (similarity >= CLOSE_MATCH) {
      return {
        claim: trimmed,
        found: null,
        match: "close",
        similarity,
        reason: `Close match, needs review: ${Math.round(similarity * 100)}% of the quoted words appear in order, but not word for word.`,
      };
    }
    return { claim: trimmed, found: false, match: "none", similarity, reason: "The quoted text does not appear in the page." };
  });
}

export type CompareRow = {
  a: string;
  b: string;
  sharedUrls: string[];
  wordOverlap: number;
};

export function compareSubmissions(
  items: { id: string; answer: string; sourceUrls: string[] }[],
): CompareRow[] {
  const rows: CompareRow[] = [];
  for (let i = 0; i < items.length; i += 1) {
    for (let j = i + 1; j < items.length; j += 1) {
      const left = items[i];
      const right = items[j];
      if (!left || !right) continue;
      const rightUrls = new Set(right.sourceUrls);
      rows.push({
        a: left.id,
        b: right.id,
        sharedUrls: left.sourceUrls.filter((url) => rightUrls.has(url)),
        wordOverlap: jaccard(words(left.answer), words(right.answer)),
      });
    }
  }
  return rows;
}

function words(value: string): Set<string> {
  return new Set(
    normalizeText(value)
      .split(" ")
      .filter((word) => word.length >= 3),
  );
}

function jaccard(left: Set<string>, right: Set<string>): number {
  if (left.size === 0 && right.size === 0) return 0;
  let shared = 0;
  for (const word of left) if (right.has(word)) shared += 1;
  const union = left.size + right.size - shared;
  if (union === 0) return 0;
  return Math.round((shared / union) * 1000) / 1000;
}

export function csvCell(value: string): string {
  const safe = /^[=+\-@]/.test(value) ? `'${value}` : value;
  if (/[",\n\r]/.test(safe)) return `"${safe.replaceAll('"', '""')}"`;
  return safe;
}
