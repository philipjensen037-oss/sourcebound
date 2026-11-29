/**
 * Read-only Solana helpers. Everything here uses public JSON-RPC reads.
 * Nothing signs, sends, or holds keys.
 *
 * Chain facts are raw values with labels and timestamps. They are never
 * combined into a score or a verdict.
 */
import { createHash } from "node:crypto";

import bs58 from "bs58";

export type SolanaRpc = (method: string, params: unknown[]) => Promise<unknown>;

export class RpcUnavailable extends Error {}

export function httpRpc(url: string, timeoutMs = 8000): SolanaRpc {
  return async (method, params) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        signal: controller.signal,
      });
      if (!response.ok) throw new RpcUnavailable(`Solana RPC returned HTTP ${response.status}.`);
      const body = (await response.json()) as { result?: unknown; error?: { message?: string } };
      if (body.error) throw new RpcUnavailable(`Solana RPC error: ${body.error.message ?? "unknown"}`);
      return body.result;
    } catch (error) {
      if (error instanceof RpcUnavailable) throw error;
      throw new RpcUnavailable(error instanceof Error && error.name === "AbortError" ? "Solana RPC timed out." : "Solana RPC could not be reached.");
    } finally {
      clearTimeout(timer);
    }
  };
}

export function rpcHost(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return "";
  }
}

// ---------- amounts ----------

export function toRawAmount(amount: string, decimals: number): bigint | null {
  const value = amount.trim();
  const match = value.match(/^(\d+)(?:\.(\d+))?$/);
  if (!match) return null;
  const whole = match[1] ?? "0";
  const fraction = (match[2] ?? "").replace(/0+$/, "");
  if (fraction.length > decimals) return null;
  return BigInt(whole + fraction.padEnd(decimals, "0"));
}

export function formatRaw(raw: bigint, decimals: number): string {
  const negative = raw < 0n;
  const digits = (negative ? -raw : raw).toString().padStart(decimals + 1, "0");
  const whole = digits.slice(0, digits.length - decimals);
  const fraction = decimals > 0 ? digits.slice(digits.length - decimals).replace(/0+$/, "") : "";
  return `${negative ? "-" : ""}${whole}${fraction ? `.${fraction}` : ""}`;
}

function percentOf(part: bigint, whole: bigint): string {
  if (whole <= 0n) return "n/a";
  const basis = (part * 1_000_000n) / whole; // 4 decimal places of percent
  const text = (Number(basis) / 10_000).toFixed(2);
  return `${text}%`;
}

// ---------- transfer verification ----------

type TokenBalance = {
  accountIndex: number;
  mint: string;
  owner?: string;
  uiTokenAmount: { amount: string; decimals: number };
};

type ParsedInstruction = { program?: string; programId?: string; parsed?: unknown };

type ParsedTransaction = {
  blockTime?: number | null;
  meta: {
    err: unknown;
    preTokenBalances?: TokenBalance[];
    postTokenBalances?: TokenBalance[];
    innerInstructions?: { instructions: ParsedInstruction[] }[];
  } | null;
  transaction: { message: { instructions: ParsedInstruction[] } };
};

export type TransferCheckStatus = "verified" | "mismatch" | "not_found" | "unavailable" | "not_configured";

export type TransferCheck = {
  status: TransferCheckStatus;
  detail: string;
  amount?: string;
  from?: string | null;
  memo?: string | null;
  blockTime?: string | null;
};

const MEMO_PROGRAMS = new Set([
  "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr",
  "Memo1UhkJRfHyvLMcVucJwxXeuD728EqVDDwQDxFMNo",
]);

function memoOf(tx: ParsedTransaction): string | null {
  const all = [
    ...tx.transaction.message.instructions,
    ...(tx.meta?.innerInstructions ?? []).flatMap((group) => group.instructions),
  ];
  const memos = all
    .filter((ix) => ix.program === "spl-memo" || (ix.programId && MEMO_PROGRAMS.has(ix.programId)))
    .map((ix) => (typeof ix.parsed === "string" ? ix.parsed : ""))
    .filter(Boolean);
  return memos.length ? memos.join(" ") : null;
}

function ownerDeltas(tx: ParsedTransaction, mint: string): { deltas: Map<string, bigint>; decimals: number | null } {
  const deltas = new Map<string, bigint>();
  let decimals: number | null = null;
  const apply = (rows: TokenBalance[] | undefined, sign: bigint) => {
    for (const row of rows ?? []) {
      if (row.mint !== mint || !row.owner) continue;
      decimals = row.uiTokenAmount.decimals;
      const amount = BigInt(row.uiTokenAmount.amount || "0");
      deltas.set(row.owner, (deltas.get(row.owner) ?? 0n) + sign * amount);
    }
  };
  apply(tx.meta?.preTokenBalances, -1n);
  apply(tx.meta?.postTokenBalances, 1n);
  return { deltas, decimals };
}

/**
 * Confirms that a transaction moved `mint` tokens into `toOwner`'s token
 * account(s). With `fromOwner`, it must also have left that owner's account(s).
 * With `exactAmount`, the received amount must match exactly; with
 * `minAmount`, it must be at least that much.
 */
export async function verifyTokenTransfer(
  rpc: SolanaRpc,
  input: { signature: string; mint: string; toOwner: string; fromOwner?: string; exactAmount?: string; minAmount?: string },
): Promise<TransferCheck> {
  if (!input.mint || !input.toOwner) {
    return { status: "not_configured", detail: "The $SOURCE mint or the receiving wallet is not set yet." };
  }
  let tx: ParsedTransaction | null;
  try {
    tx = (await rpc("getTransaction", [
      input.signature,
      { encoding: "jsonParsed", maxSupportedTransactionVersion: 0, commitment: "confirmed" },
    ])) as ParsedTransaction | null;
  } catch (error) {
    return { status: "unavailable", detail: error instanceof Error ? error.message : "Solana RPC could not be reached." };
  }
  if (!tx || !tx.meta) {
    return { status: "not_found", detail: "The transaction was not found yet. It may still be confirming. Retry in a minute." };
  }
  const blockTime = tx.blockTime ? new Date(tx.blockTime * 1000).toISOString() : null;
  const memo = memoOf(tx);
  if (tx.meta.err) return { status: "mismatch", detail: "The transaction failed on-chain.", blockTime, memo };
  const { deltas, decimals } = ownerDeltas(tx, input.mint);
  if (decimals === null) {
    return { status: "mismatch", detail: "The transaction did not move $SOURCE.", blockTime, memo };
  }
  const received = deltas.get(input.toOwner) ?? 0n;
  if (received <= 0n) {
    return { status: "mismatch", detail: "No $SOURCE arrived at the expected address in this transaction.", blockTime, memo };
  }
  let sender: string | null = null;
  let lowest = 0n;
  for (const [owner, delta] of deltas) {
    if (delta < lowest) {
      lowest = delta;
      sender = owner;
    }
  }
  const amount = formatRaw(received, decimals);
  if (input.fromOwner) {
    const sent = -(deltas.get(input.fromOwner) ?? 0n);
    if (sent < received) {
      return { status: "mismatch", detail: "The $SOURCE did not come from the bounty wallet.", amount, from: sender, blockTime, memo };
    }
  }
  if (input.exactAmount !== undefined) {
    const expected = toRawAmount(input.exactAmount, decimals);
    if (expected === null || expected !== received) {
      return {
        status: "mismatch",
        detail: `The transaction sent ${amount} $SOURCE, but ${input.exactAmount} $SOURCE was owed.`,
        amount,
        from: sender,
        blockTime,
        memo,
      };
    }
  }
  if (input.minAmount !== undefined) {
    const minimum = toRawAmount(input.minAmount, decimals);
    if (minimum === null || received < minimum) {
      return {
        status: "mismatch",
        detail: `The transaction sent ${amount} $SOURCE, less than the ${input.minAmount} $SOURCE needed.`,
        amount,
        from: sender,
        blockTime,
        memo,
      };
    }
  }
  return { status: "verified", detail: `Verified on-chain: ${amount} $SOURCE received.`, amount, from: sender, blockTime, memo };
}

// ---------- funding memo scan ----------

export const REFERENCE_PATTERN = /SB-[A-HJ-NP-Z2-9]{8}/g;

export type FundingCandidate = { code: string; signature: string };

/**
 * Lists recent transactions on the bounty wallet's $SOURCE token account(s)
 * whose memo carries a Sourcebound reference code.
 */
export async function findMemoFunding(rpc: SolanaRpc, wallet: string, mint: string, limit = 100): Promise<FundingCandidate[]> {
  const accounts = (await rpc("getTokenAccountsByOwner", [wallet, { mint }, { encoding: "jsonParsed" }])) as {
    value: { pubkey: string }[];
  };
  const found: FundingCandidate[] = [];
  for (const account of accounts.value ?? []) {
    const signatures = (await rpc("getSignaturesForAddress", [account.pubkey, { limit }])) as {
      signature: string;
      memo: string | null;
      err: unknown;
    }[];
    for (const entry of signatures ?? []) {
      if (entry.err || !entry.memo) continue;
      for (const code of entry.memo.toUpperCase().match(REFERENCE_PATTERN) ?? []) {
        found.push({ code, signature: entry.signature });
      }
    }
  }
  return found;
}

// ---------- chain facts ----------

export const PROGRAM_LABELS: Record<string, string> = {
  "11111111111111111111111111111111": "Wallet (system account)",
  "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P": "pump.fun bonding-curve program account",
  pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA: "PumpSwap pool program account",
  "675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8": "Raydium AMM program account",
  CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C: "Raydium CPMM program account",
  CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK: "Raydium CLMM program account",
  LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo: "Meteora DLMM program account",
  whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc: "Orca Whirlpool program account",
};

const SPECIAL_HOLDERS: Record<string, string> = {
  "1nc1nerator11111111111111111111111111111111": "Incinerator (burn address)",
};

const TOKEN_PROGRAMS: Record<string, string> = {
  TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA: "SPL Token",
  TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb: "Token-2022",
};

const METADATA_PROGRAM = "metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s";
const PUMP_PROGRAM = "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P";

export type ChainFact = {
  key: string;
  label: string;
  value: string;
  /** Plain-language note on what the raw value means. Never a verdict. */
  note?: string;
  address?: string;
};

export type HolderRow = {
  rank: number;
  tokenAccount: string;
  holder: string | null;
  holderType: string;
  amount: string;
  shareOfSupply: string;
};

export type ChainFactsReport = {
  mint: string;
  fetchedAt: string;
  source: string;
  facts: ChainFact[];
  largestAccounts: HolderRow[];
  notes: string[];
};

export class NotAMint extends Error {}

type ParsedMintInfo = {
  mintAuthority: string | null;
  freezeAuthority: string | null;
  supply: string;
  decimals: number;
  isInitialized?: boolean;
  extensions?: { extension: string; state?: Record<string, unknown> }[];
};

export async function readChainFacts(rpc: SolanaRpc, mint: string, now: number, rpcUrl: string): Promise<ChainFactsReport> {
  const account = (await rpc("getAccountInfo", [mint, { encoding: "jsonParsed", commitment: "confirmed" }])) as {
    value: { owner: string; data: { parsed?: { type?: string; info?: ParsedMintInfo } } } | null;
  };
  const parsed = account?.value?.data?.parsed;
  if (!account?.value || parsed?.type !== "mint" || !parsed.info) {
    throw new NotAMint("That address is not a Solana token mint.");
  }
  const info = parsed.info;
  const supply = BigInt(info.supply);
  const program = TOKEN_PROGRAMS[account.value.owner] ?? account.value.owner;
  const facts: ChainFact[] = [
    {
      key: "mintAuthority",
      label: "Mint authority",
      value: info.mintAuthority ?? "None (revoked)",
      address: info.mintAuthority ?? undefined,
      note: info.mintAuthority ? "This address can create new tokens." : "No address can create new tokens.",
    },
    {
      key: "freezeAuthority",
      label: "Freeze authority",
      value: info.freezeAuthority ?? "None (revoked)",
      address: info.freezeAuthority ?? undefined,
      note: info.freezeAuthority ? "This address can freeze token accounts." : "No address can freeze token accounts.",
    },
    { key: "supply", label: "Total supply", value: formatRaw(supply, info.decimals) },
    { key: "decimals", label: "Decimals", value: String(info.decimals) },
    { key: "tokenProgram", label: "Token program", value: program },
  ];
  const notes: string[] = [];

  const extensions = info.extensions ?? [];
  if (extensions.length) {
    facts.push({
      key: "extensions",
      label: "Token-2022 extensions",
      value: extensions.map((item) => item.extension).join(", "),
      note: "Extensions can change how transfers work. Read each one in the mint account.",
    });
    for (const ext of extensions) {
      const state = ext.state ?? {};
      if (ext.extension === "permanentDelegate" && typeof state.delegate === "string") {
        facts.push({ key: "permanentDelegate", label: "Permanent delegate", value: state.delegate, address: state.delegate, note: "This address can move tokens from any holder's account." });
      }
      if (ext.extension === "transferFeeConfig") {
        const newer = state.newerTransferFee as { transferFeeBasisPoints?: number } | undefined;
        if (newer && typeof newer.transferFeeBasisPoints === "number") {
          facts.push({ key: "transferFee", label: "Transfer fee", value: `${newer.transferFeeBasisPoints} basis points` });
        }
      }
      if (ext.extension === "tokenMetadata") {
        if (typeof state.name === "string") facts.push({ key: "name", label: "Name (on-chain metadata)", value: state.name });
        if (typeof state.symbol === "string") facts.push({ key: "symbol", label: "Symbol (on-chain metadata)", value: state.symbol });
        if (typeof state.updateAuthority === "string") {
          facts.push({ key: "metadataUpdateAuthority", label: "Metadata update authority", value: state.updateAuthority, address: state.updateAuthority });
        }
      }
    }
  }

  // Metaplex metadata (classic SPL tokens)
  try {
    const pda = findProgramAddress([Buffer.from("metadata"), bs58.decode(METADATA_PROGRAM), bs58.decode(mint)], METADATA_PROGRAM);
    if (pda) {
      const meta = (await rpc("getAccountInfo", [pda, { encoding: "base64" }])) as { value: { data: [string, string] } | null };
      const decoded = meta?.value ? parseMetaplexMetadata(Buffer.from(meta.value.data[0], "base64")) : null;
      if (decoded) {
        facts.push({ key: "name", label: "Name (metadata)", value: decoded.name });
        facts.push({ key: "symbol", label: "Symbol (metadata)", value: decoded.symbol });
        facts.push({
          key: "metadataUpdateAuthority",
          label: "Metadata update authority",
          value: decoded.updateAuthority,
          address: decoded.updateAuthority,
        });
        facts.push({
          key: "metadataMutable",
          label: "Metadata mutable",
          value: decoded.isMutable ? "Yes" : "No",
          note: decoded.isMutable ? "The update authority can change the name, symbol, and links." : "The name, symbol, and links can no longer be changed.",
        });
        if (decoded.uri) facts.push({ key: "metadataUri", label: "Metadata URI", value: decoded.uri });
      }
    }
  } catch {
    notes.push("Token metadata could not be read.");
  }

  // pump.fun bonding curve (only present for tokens launched there)
  try {
    const curve = findProgramAddress([Buffer.from("bonding-curve"), bs58.decode(mint)], PUMP_PROGRAM);
    if (curve) {
      const acct = (await rpc("getAccountInfo", [curve, { encoding: "base64" }])) as {
        value: { owner: string; data: [string, string] } | null;
      };
      if (acct?.value && acct.value.owner === PUMP_PROGRAM) {
        const data = Buffer.from(acct.value.data[0], "base64");
        if (data.length >= 49) {
          const complete = data[48] === 1;
          facts.push({
            key: "pumpCurve",
            label: "pump.fun bonding curve",
            value: complete ? "Complete (trading moved to a pool)" : "Active (still trading on the bonding curve)",
            address: curve,
            note: "Read from the bonding-curve account's completion flag.",
          });
        }
      }
    }
  } catch {
    notes.push("The pump.fun bonding-curve account could not be read.");
  }

  // Largest token accounts and who owns them
  const largestAccounts: HolderRow[] = [];
  try {
    const largest = (await rpc("getTokenLargestAccounts", [mint, { commitment: "confirmed" }])) as {
      value: { address: string; amount: string }[];
    };
    const rows = (largest?.value ?? []).slice(0, 20);
    const tokenAccounts = rows.length
      ? ((await rpc("getMultipleAccounts", [rows.map((row) => row.address), { encoding: "jsonParsed" }])) as {
          value: ({ data: { parsed?: { info?: { owner?: string } } } } | null)[];
        })
      : { value: [] };
    const holders = rows.map((_, index) => tokenAccounts.value?.[index]?.data?.parsed?.info?.owner ?? null);
    const unique = [...new Set(holders.filter((item): item is string => Boolean(item)))];
    const holderTypes = new Map<string, string>();
    if (unique.length) {
      const owners = (await rpc("getMultipleAccounts", [unique, { encoding: "base64", dataSlice: { offset: 0, length: 0 } }])) as {
        value: ({ owner: string; executable?: boolean } | null)[];
      };
      unique.forEach((address, index) => {
        const special = SPECIAL_HOLDERS[address];
        const row = owners.value?.[index];
        if (special) holderTypes.set(address, special);
        else if (!row) holderTypes.set(address, "No account data (empty wallet or program-derived address)");
        else holderTypes.set(address, PROGRAM_LABELS[row.owner] ?? `Account owned by program ${row.owner}`);
      });
    }
    let total = 0n;
    let walletTotal = 0n;
    rows.forEach((row, index) => {
      const amount = BigInt(row.amount);
      const holder = holders[index] ?? null;
      const holderType = holder ? (holderTypes.get(holder) ?? "Unknown") : "Unknown";
      total += amount;
      if (holderType === "Wallet (system account)") walletTotal += amount;
      largestAccounts.push({
        rank: index + 1,
        tokenAccount: row.address,
        holder,
        holderType,
        amount: formatRaw(amount, info.decimals),
        shareOfSupply: percentOf(amount, supply),
      });
    });
    if (rows.length) {
      facts.push({
        key: "largestCombined",
        label: `Largest ${rows.length} token accounts, combined`,
        value: `${percentOf(total, supply)} of supply`,
        note: "Includes pools, bonding curves, and program accounts. Listed below with who owns each one.",
      });
      facts.push({
        key: "largestWalletCombined",
        label: "Of those, held by wallet (system) accounts",
        value: `${percentOf(walletTotal, supply)} of supply`,
      });
    }
  } catch (error) {
    if (error instanceof RpcUnavailable) notes.push(`Largest accounts could not be read: ${error.message}`);
    else notes.push("Largest accounts could not be read.");
  }

  notes.push("Raw on-chain data read from public Solana RPC at the time shown. Not a rating; Sourcebound does not rate tokens.");
  return {
    mint,
    fetchedAt: new Date(now).toISOString(),
    source: `Solana JSON-RPC (${rpcHost(rpcUrl) || "public"})`,
    facts,
    largestAccounts,
    notes,
  };
}

// ---------- Metaplex metadata parsing ----------

export function parseMetaplexMetadata(data: Buffer): { updateAuthority: string; name: string; symbol: string; uri: string; isMutable: boolean } | null {
  try {
    let offset = 1; // key
    const updateAuthority = bs58.encode(data.subarray(offset, offset + 32));
    offset += 32;
    offset += 32; // mint
    const readString = () => {
      const length = data.readUInt32LE(offset);
      offset += 4;
      const value = data.subarray(offset, offset + length).toString("utf8").replace(/\0+$/g, "").trim();
      offset += length;
      return value;
    };
    const name = readString();
    const symbol = readString();
    const uri = readString();
    offset += 2; // seller fee basis points
    const hasCreators = data[offset] === 1;
    offset += 1;
    if (hasCreators) {
      const count = data.readUInt32LE(offset);
      offset += 4 + count * 34;
    }
    offset += 1; // primary sale happened
    const isMutable = data[offset] === 1;
    if (offset >= data.length) return null;
    return { updateAuthority, name, symbol, uri, isMutable };
  } catch {
    return null;
  }
}

// ---------- program-derived addresses ----------

const P = 2n ** 255n - 19n;
const D = (-121665n * modInverse(121666n)) % P;

function mod(value: bigint): bigint {
  const result = value % P;
  return result >= 0n ? result : result + P;
}

function modPow(base: bigint, exponent: bigint): bigint {
  let result = 1n;
  let b = mod(base);
  let e = exponent;
  while (e > 0n) {
    if (e & 1n) result = (result * b) % P;
    b = (b * b) % P;
    e >>= 1n;
  }
  return result;
}

function modInverse(value: bigint): bigint {
  return modPow(((value % P) + P) % P, P - 2n);
}

/** True when 32 bytes decode to a point on the ed25519 curve. */
export function isOnCurve(bytes: Uint8Array): boolean {
  if (bytes.length !== 32) return false;
  const copy = Uint8Array.from(bytes);
  copy[31] = (copy[31] ?? 0) & 0x7f;
  let y = 0n;
  for (let i = 31; i >= 0; i -= 1) y = (y << 8n) + BigInt(copy[i] ?? 0);
  if (y >= P) return false;
  const y2 = mod(y * y);
  const u = mod(y2 - 1n);
  const v = mod(D * y2 + 1n);
  const x2 = mod(u * modInverse(v));
  if (x2 === 0n) return true;
  // Euler's criterion: x2 is a square mod P
  return modPow(x2, (P - 1n) / 2n) === 1n;
}

export function findProgramAddress(seeds: Uint8Array[], programId: string): string | null {
  const program = bs58.decode(programId);
  for (let bump = 255; bump >= 0; bump -= 1) {
    const hash = createHash("sha256");
    for (const seed of seeds) hash.update(seed);
    hash.update(Uint8Array.of(bump));
    hash.update(program);
    hash.update(Buffer.from("ProgramDerivedAddress"));
    const candidate = hash.digest();
    if (!isOnCurve(candidate)) return bs58.encode(candidate);
  }
  return null;
}
