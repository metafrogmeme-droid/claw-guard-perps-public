// The delegate key: ed25519 with node:crypto, no dependency. A signer only signs bytes handed to it by the
// guarded sender (src/chain/solana/sender.ts); nothing else in the repo holds one. Keys come from a keypair file
// outside the repo and are never logged.
import { createPrivateKey, createPublicKey, sign } from 'node:crypto';

import { encodeBase58 } from './base58.js';

export interface DelegateSigner {
  /** The public key, base58. */
  readonly address: string;
  /** A 64-byte ed25519 signature over exactly `message`. */
  sign(message: Uint8Array): Uint8Array;
}

/** DER header of a PKCS#8 ed25519 private key; the 32-byte seed follows it. */
const PKCS8_ED25519_HEADER = Uint8Array.from([
  0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20,
]);

export function signerFromSeed(seed: Uint8Array): DelegateSigner {
  if (seed.length !== 32) throw new Error('an ed25519 seed is 32 bytes');
  const key = createPrivateKey({
    key: Buffer.concat([PKCS8_ED25519_HEADER, seed]),
    format: 'der',
    type: 'pkcs8',
  });
  const spki = createPublicKey(key).export({ format: 'der', type: 'spki' });
  const address = encodeBase58(new Uint8Array(spki.subarray(spki.length - 32)));
  return {
    address,
    sign: (message) => new Uint8Array(sign(null, message, key)),
  };
}

/**
 * A signer from the text of a Solana keypair file: a JSON array of 64 byte values, the seed followed by the
 * public key. Refused unless it is exactly that and the public key matches the seed. The error never quotes
 * the content.
 */
export function signerFromKeypairJson(text: string): DelegateSigner {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error('the keypair file is not JSON');
  }
  const ok =
    Array.isArray(parsed) &&
    parsed.length === 64 &&
    parsed.every((b) => typeof b === 'number' && Number.isInteger(b) && b >= 0 && b <= 255);
  if (!ok) throw new Error('the keypair file is not an array of 64 byte values');
  const bytes = Uint8Array.from(parsed as number[]);
  const signer = signerFromSeed(bytes.subarray(0, 32));
  if (signer.address !== encodeBase58(bytes.subarray(32))) {
    throw new Error('the keypair file does not hold a matching public key');
  }
  return signer;
}
