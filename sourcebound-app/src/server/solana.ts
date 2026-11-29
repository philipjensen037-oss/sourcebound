import bs58 from "bs58";

export function isSolanaAddress(value: string): boolean {
  return decodedLength(value.trim()) === 32;
}

export function parseTxSignature(input: string): string | null {
  const trimmed = input.trim();
  const fromUrl = trimmed.match(/\/tx\/([1-9A-HJ-NP-Za-km-z]{64,100})/);
  const candidate = fromUrl?.[1] ?? trimmed;
  if (decodedLength(candidate) !== 64) return null;
  return candidate;
}

function decodedLength(value: string): number | null {
  if (!/^[1-9A-HJ-NP-Za-km-z]+$/.test(value)) return null;
  try {
    return bs58.decode(value).length;
  } catch {
    return null;
  }
}
