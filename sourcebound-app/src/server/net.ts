import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";

import { htmlToText } from "./text.ts";

const blocked = new BlockList();
blocked.addSubnet("0.0.0.0", 8, "ipv4");
blocked.addSubnet("10.0.0.0", 8, "ipv4");
blocked.addSubnet("100.64.0.0", 10, "ipv4");
blocked.addSubnet("127.0.0.0", 8, "ipv4");
blocked.addSubnet("169.254.0.0", 16, "ipv4");
blocked.addSubnet("172.16.0.0", 12, "ipv4");
blocked.addSubnet("192.168.0.0", 16, "ipv4");
blocked.addSubnet("198.18.0.0", 15, "ipv4");
blocked.addAddress("::1", "ipv6");
blocked.addSubnet("fc00::", 7, "ipv6");
blocked.addSubnet("fe80::", 10, "ipv6");

export type LookupFn = (hostname: string) => Promise<string[]>;

export function isBlockedIp(ip: string): boolean {
  const kind = isIP(ip);
  if (kind === 0) return true;
  const lower = ip.toLowerCase();
  if (kind === 6 && lower.startsWith("::ffff:")) {
    const mapped = ip.slice(ip.lastIndexOf(":") + 1);
    if (isIP(mapped) === 4) return isBlockedIp(mapped);
  }
  return blocked.check(ip, kind === 4 ? "ipv4" : "ipv6");
}

export async function systemLookup(hostname: string): Promise<string[]> {
  const records = await lookup(hostname, { all: true, verbatim: true });
  return records.map((record) => record.address);
}

export async function assertPublicHttpUrl(
  raw: string,
  lookupFn: LookupFn,
): Promise<{ ok: true; href: string } | { ok: false; error: string }> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, error: "The source is not a valid URL." };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { ok: false, error: "Only http and https sources can be checked." };
  }
  if (url.username || url.password) {
    return { ok: false, error: "Source URLs cannot include a username or password." };
  }
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host === "metadata.google.internal"
  ) {
    return { ok: false, error: "That host is not a public source." };
  }
  if (isIP(host)) {
    if (isBlockedIp(host)) return { ok: false, error: "That address is not a public source." };
    return { ok: true, href: url.href };
  }
  let addresses: string[];
  try {
    addresses = await lookupFn(host);
  } catch {
    return { ok: false, error: "The source host did not resolve." };
  }
  if (addresses.length === 0 || addresses.some((address) => isBlockedIp(address))) {
    return { ok: false, error: "The source host does not resolve to a public address." };
  }
  return { ok: true, href: url.href };
}

export type PageFetch = {
  url: string;
  finalUrl: string;
  httpStatus: number | null;
  text: string | null;
  searchable: boolean;
  error: string | null;
};

const MAX_BYTES = 500_000;

export async function fetchPage(raw: string, lookupFn: LookupFn = systemLookup): Promise<PageFetch> {
  let current = raw.trim();
  for (let hop = 0; hop < 3; hop += 1) {
    const gate = await assertPublicHttpUrl(current, lookupFn);
    if (!gate.ok) {
      return { url: raw, finalUrl: current, httpStatus: null, text: null, searchable: false, error: gate.error };
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4000);
    try {
      const response = await fetch(gate.href, {
        redirect: "manual",
        signal: controller.signal,
        headers: { accept: "text/html,text/plain;q=0.9,*/*;q=0.1", "user-agent": "SourceboundCheck/1.0" },
      });
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get("location");
        if (!location) {
          return {
            url: raw,
            finalUrl: gate.href,
            httpStatus: response.status,
            text: null,
            searchable: false,
            error: "The source redirected without a location.",
          };
        }
        current = new URL(location, gate.href).href;
        continue;
      }
      const type = (response.headers.get("content-type") ?? "").toLowerCase();
      const isJson = type.includes("application/json") || type.includes("+json");
      const searchable =
        type.includes("text/html") || type.startsWith("text/") || type.includes("application/xhtml") || isJson;
      const text = await readCapped(response);
      return {
        url: raw,
        finalUrl: gate.href,
        httpStatus: response.status,
        text: searchable ? (isJson ? text : htmlToText(text)) : null,
        searchable: searchable && response.ok,
        error: response.ok ? null : `HTTP ${response.status}`,
      };
    } catch (error) {
      const message = error instanceof Error && error.name === "AbortError" ? "The fetch timed out." : "The source could not be fetched.";
      return { url: raw, finalUrl: current, httpStatus: null, text: null, searchable: false, error: message };
    } finally {
      clearTimeout(timer);
    }
  }
  return {
    url: raw,
    finalUrl: current,
    httpStatus: null,
    text: null,
    searchable: false,
    error: "The source redirected too many times.",
  };
}

async function readCapped(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (total < MAX_BYTES) {
    const step = await reader.read();
    if (step.done) break;
    total += step.value.byteLength;
    chunks.push(step.value);
  }
  await reader.cancel().catch(() => undefined);
  const merged = new Uint8Array(Math.min(total, MAX_BYTES));
  let offset = 0;
  for (const chunk of chunks) {
    const slice = chunk.subarray(0, Math.max(0, MAX_BYTES - offset));
    merged.set(slice, offset);
    offset += slice.byteLength;
    if (offset >= MAX_BYTES) break;
  }
  return new TextDecoder().decode(merged);
}

export type ArchiveResult = { status: "archived" | "existing" | "failed"; url: string | null; error: string | null };
export type ArchiveFn = (url: string) => Promise<ArchiveResult>;

/**
 * Asks the Internet Archive's Save Page Now to capture a public URL, falling
 * back to the closest existing snapshot. Anonymous captures are rate-limited
 * by the Archive, so callers should run this off the request path.
 */
export async function archiveWithWayback(url: string): Promise<ArchiveResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 25_000);
  try {
    const response = await fetch(`https://web.archive.org/save/${url}`, {
      redirect: "manual",
      signal: controller.signal,
      headers: { "user-agent": "SourceboundCheck/1.0 (+https://sourcebound-ten.vercel.app)" },
    });
    await response.body?.cancel().catch(() => undefined);
    const location = response.headers.get("content-location") ?? response.headers.get("location");
    if (location && /\/web\/\d{14}/.test(location)) {
      return { status: "archived", url: new URL(location, "https://web.archive.org").href, error: null };
    }
  } catch {
    // fall through to the availability lookup
  } finally {
    clearTimeout(timer);
  }
  try {
    const lookup = await fetch(`https://archive.org/wayback/available?url=${encodeURIComponent(url)}`, {
      signal: AbortSignal.timeout(8000),
    });
    const body = (await lookup.json()) as { archived_snapshots?: { closest?: { available?: boolean; url?: string } } };
    const closest = body.archived_snapshots?.closest;
    if (closest?.available && closest.url) return { status: "existing", url: closest.url.replace(/^http:/, "https:"), error: null };
    return { status: "failed", url: null, error: "The Internet Archive did not return a snapshot." };
  } catch {
    return { status: "failed", url: null, error: "The Internet Archive could not be reached." };
  }
}
