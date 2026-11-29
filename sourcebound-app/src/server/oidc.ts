/**
 * Resolve AI Gateway auth at call time.
 *
 * An API key, if set, always wins. On Vercel, the OIDC token arrives on each
 * request as the x-vercel-oidc-token header and is short-lived, so it must
 * not be read once at process start and reused.
 */
import { AsyncLocalStorage } from "node:async_hooks";

const oidcStore = new AsyncLocalStorage<string>();

export function runWithOidc<T>(token: string | undefined, fn: () => T): T {
  const trimmed = token?.trim() ?? "";
  return trimmed ? oidcStore.run(trimmed, fn) : fn();
}

export function requestOidcToken(): string {
  return oidcStore.getStore()?.trim() ?? "";
}

export async function resolveGatewayToken(apiKey = ""): Promise<string> {
  const key = apiKey.trim();
  if (key) return key;
  const fromRequest = requestOidcToken();
  if (fromRequest) return fromRequest;
  try {
    const oidc = (await import("@vercel/oidc")) as { getVercelOidcToken?: () => Promise<string> };
    const token = String((await oidc.getVercelOidcToken?.()) ?? "").trim();
    if (token) return token;
  } catch {
    // Optional: available on some Vercel runtimes and after `vercel env pull`.
  }
  return (process.env.VERCEL_OIDC_TOKEN ?? "").trim();
}
