export type AppEnv = {
  adminPassword: string;
  sessionSecret: string;
  solscanBaseUrl: string;
  contractAddress: string;
  bountyWallet: string;
  /** Public Solana JSON-RPC endpoint used for read-only checks. */
  solanaRpcUrl: string;
  /** Ask the Internet Archive to snapshot each cited source when it is checked. */
  archiveSources: boolean;
  /** Public origin of this site, used for evidence links and feeds. */
  siteUrl: string;
  /** Explicit AI Gateway API key. OIDC tokens are resolved per request and are not stored here. */
  aiGatewayKey: string;
  /**
   * When true, the house agent calls the model. True if an API key is set,
   * a local OIDC token is present, or the process is running on Vercel,
   * where OIDC is injected on each request.
   */
  houseAiEnabled?: boolean;
  houseModel: string;
  limits: {
    webPerHour: number;
    apiPerHour: number;
    loginPer15Min: number;
    requestsPerHour: number;
    disputesPerHour: number;
    walletPerHour: number;
    trustedApiPerHour: number;
  };
};

export const DEFAULT_SOLSCAN = "https://solscan.io";
export const DEFAULT_SITE = "https://sourcebound-ten.vercel.app";
export const DEFAULT_RPC = "https://api.mainnet-beta.solana.com";

function httpsUrl(value: string): string {
  if (!value) return "";
  try {
    const url = new URL(value);
    return url.protocol === "https:" ? url.href : "";
  } catch {
    return "";
  }
}

function clean(value: string | undefined): string {
  return (value ?? "").trim();
}

function httpsOrigin(value: string): string {
  if (!value) return "";
  try {
    const url = new URL(value);
    if (url.protocol !== "https:") return "";
    return url.origin;
  } catch {
    return "";
  }
}

export function readEnv(source: NodeJS.ProcessEnv): AppEnv {
  return {
    adminPassword: clean(source.ADMIN_PASSWORD),
    sessionSecret: clean(source.ADMIN_SESSION_SECRET),
    solscanBaseUrl: httpsOrigin(clean(source.SOLSCAN_BASE_URL)) || DEFAULT_SOLSCAN,
    contractAddress: clean(source.TOKEN_MINT),
    bountyWallet: clean(source.BOUNTY_WALLET),
    solanaRpcUrl: httpsUrl(clean(source.SOLANA_RPC_URL)) || DEFAULT_RPC,
    archiveSources: clean(source.ARCHIVE_SOURCES) !== "0",
    siteUrl: httpsOrigin(clean(source.SITE_URL)) || DEFAULT_SITE,
    aiGatewayKey: clean(source.AI_GATEWAY_API_KEY),
    houseAiEnabled: Boolean(clean(source.AI_GATEWAY_API_KEY) || clean(source.VERCEL_OIDC_TOKEN) || source.VERCEL === "1"),
    houseModel: clean(source.HOUSE_AGENT_MODEL) || "google/gemini-2.5-flash-lite",
    limits: {
      webPerHour: 20,
      apiPerHour: 60,
      loginPer15Min: 8,
      requestsPerHour: 5,
      disputesPerHour: 5,
      walletPerHour: 10,
      trustedApiPerHour: 120,
    },
  };
}
