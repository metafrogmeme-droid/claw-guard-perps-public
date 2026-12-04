// Base58 (the Bitcoin alphabet Solana uses for addresses, hashes and signatures). Small and exact; no
// dependency. Leading zero bytes map to leading '1' characters and back.

const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const INDEX: ReadonlyMap<string, bigint> = new Map(ALPHABET.split('').map((c, i) => [c, BigInt(i)]));

export function encodeBase58(bytes: Uint8Array): string {
  let n = 0n;
  for (const b of bytes) n = (n << 8n) | BigInt(b);
  let out = '';
  while (n > 0n) {
    out = ALPHABET.charAt(Number(n % 58n)) + out;
    n /= 58n;
  }
  let zeros = 0;
  while (zeros < bytes.length && bytes[zeros] === 0) zeros += 1;
  return '1'.repeat(zeros) + out;
}

/** Undefined for an empty string or any character outside the alphabet. */
export function decodeBase58(text: string): Uint8Array | undefined {
  if (text.length === 0) return undefined;
  let n = 0n;
  for (const c of text) {
    const digit = INDEX.get(c);
    if (digit === undefined) return undefined;
    n = n * 58n + digit;
  }
  const body: number[] = [];
  while (n > 0n) {
    body.push(Number(n & 0xffn));
    n >>= 8n;
  }
  let zeros = 0;
  while (zeros < text.length && text.charAt(zeros) === '1') zeros += 1;
  const out = new Uint8Array(zeros + body.length);
  body.reverse().forEach((b, i) => {
    out[zeros + i] = b;
  });
  return out;
}

/** The 32 bytes of an address or hash, or undefined when the text is not base58 of exactly 32 bytes. */
export function decodeKey(text: string): Uint8Array | undefined {
  const bytes = decodeBase58(text);
  return bytes?.length === 32 ? bytes : undefined;
}

export function isKey(text: unknown): text is string {
  return typeof text === 'string' && decodeKey(text) !== undefined;
}
