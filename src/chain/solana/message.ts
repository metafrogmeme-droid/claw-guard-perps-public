// Solana transaction messages: the bytes a signer signs. Decodes legacy and v0 messages strictly; encodes
// legacy only (what the adapter builds). Pure, no SDK.
//
// Layout (docs.anza.xyz, solana-sdk message/src):
//   [0x80 | version]            only for a versioned message; a legacy message starts with the header
//   header                      3 x u8: required signatures, read-only signed, read-only unsigned
//   account keys                compact-u16 count, then 32 bytes each
//   recent blockhash            32 bytes
//   instructions                compact-u16 count; each: program id index u8, compact-u16 account indexes (u8
//                               each), compact-u16 data length, data
//   address table lookups       v0 only: compact-u16 count; each: table key 32 bytes, compact-u16 writable
//                               indexes, compact-u16 read-only indexes
//
// The decoder refuses anything it cannot account for byte by byte: a version other than legacy or 0, counts that
// do not fit, a length written the long way, a repeated account key, an index past the key list, and bytes
// left over at the end.
import { decodeKey, encodeBase58 } from './base58.js';
import { ByteReader, ByteWriter } from './bytes.js';

export interface MessageHeader {
  readonly numRequiredSignatures: number;
  readonly numReadonlySigned: number;
  readonly numReadonlyUnsigned: number;
}

export interface CompiledInstruction {
  readonly programIdIndex: number;
  /** Indexes into the account keys. */
  readonly accounts: readonly number[];
  readonly data: Uint8Array;
}

export interface AddressTableLookup {
  readonly accountKey: string;
  readonly writableIndexes: readonly number[];
  readonly readonlyIndexes: readonly number[];
}

export interface DecodedMessage {
  readonly version: 'legacy' | 0;
  readonly header: MessageHeader;
  /** Static account keys, base58. Index 0 pays the fee. */
  readonly accountKeys: readonly string[];
  readonly recentBlockhash: string;
  readonly instructions: readonly CompiledInstruction[];
  /** Always empty for a legacy message. */
  readonly addressTableLookups: readonly AddressTableLookup[];
}

export type DecodeResult =
  { readonly ok: true; readonly message: DecodedMessage } | { readonly ok: false; readonly error: string };

const VERSION_PREFIX = 0x80;
/** The first bytes of an off-chain signed message (a "signed message" order is one of these, not a transaction). */
const OFFCHAIN_PREFIX = [0xff, ...Buffer.from('solana offchain')];

export function isOffchainMessage(bytes: Uint8Array): boolean {
  return bytes.length >= OFFCHAIN_PREFIX.length && OFFCHAIN_PREFIX.every((b, i) => bytes[i] === b);
}

export function decodeMessage(bytes: Uint8Array): DecodeResult {
  const fail = (error: string): DecodeResult => ({ ok: false, error });
  if (isOffchainMessage(bytes)) return fail('an off-chain signed message, not a transaction');
  const r = new ByteReader(bytes);
  let version: 'legacy' | 0 = 'legacy';
  if (((bytes[0] ?? 0) & VERSION_PREFIX) !== 0) {
    const v = r.u8() & 0x7f;
    if (v !== 0) return fail(`message version ${String(v)} is not supported (legacy and v0 only)`);
    version = 0;
  }
  const header: MessageHeader = {
    numRequiredSignatures: r.u8(),
    numReadonlySigned: r.u8(),
    numReadonlyUnsigned: r.u8(),
  };
  const keyCount = r.compactU16();
  const accountKeys: string[] = [];
  for (let i = 0; i < keyCount && !r.bad; i++) accountKeys.push(encodeBase58(r.take(32)));
  const recentBlockhash = encodeBase58(r.take(32));
  const instructions: CompiledInstruction[] = [];
  const instructionCount = r.compactU16();
  for (let i = 0; i < instructionCount && !r.bad; i++) {
    const programIdIndex = r.u8();
    const accounts = [...r.take(r.compactU16())];
    const data = Uint8Array.from(r.take(r.compactU16()));
    instructions.push({ programIdIndex, accounts, data });
  }
  const addressTableLookups: AddressTableLookup[] = [];
  if (version === 0) {
    const lookupCount = r.compactU16();
    for (let i = 0; i < lookupCount && !r.bad; i++) {
      const accountKey = encodeBase58(r.take(32));
      const writableIndexes = [...r.take(r.compactU16())];
      const readonlyIndexes = [...r.take(r.compactU16())];
      addressTableLookups.push({ accountKey, writableIndexes, readonlyIndexes });
    }
  }
  if (!r.done()) return fail(r.error);

  const {
    numRequiredSignatures: signed,
    numReadonlySigned: roSigned,
    numReadonlyUnsigned: roUnsigned,
  } = header;
  if (signed < 1) return fail('no required signature: a message needs a fee payer');
  if (signed > keyCount) return fail('more required signatures than account keys');
  if (roSigned >= signed) return fail('the fee payer is read-only: every signer is marked read-only');
  if (roUnsigned > keyCount - signed) return fail('more read-only unsigned keys than unsigned keys');
  if (new Set(accountKeys).size !== accountKeys.length) return fail('an account key appears twice');
  // a v0 instruction may index into the looked-up addresses, which follow the static keys
  const loaded = addressTableLookups.reduce(
    (n, l) => n + l.writableIndexes.length + l.readonlyIndexes.length,
    0,
  );
  for (const ix of instructions) {
    if (ix.programIdIndex >= keyCount) return fail('a program id index is past the account keys');
    if (ix.accounts.some((a) => a >= keyCount + loaded))
      return fail('an account index is past the account keys');
  }
  return {
    ok: true,
    message: { version, header, accountKeys, recentBlockhash, instructions, addressTableLookups },
  };
}

/** True when the static key at `index` signs. */
export function isSigner(m: DecodedMessage, index: number): boolean {
  return index < m.header.numRequiredSignatures;
}

/** True when the static key at `index` is writable, by the header's layout. */
export function isWritable(m: DecodedMessage, index: number): boolean {
  const { numRequiredSignatures: signed, numReadonlySigned, numReadonlyUnsigned } = m.header;
  if (index < signed) return index < signed - numReadonlySigned;
  return index < m.accountKeys.length - numReadonlyUnsigned;
}

export interface AccountMeta {
  readonly pubkey: string;
  readonly signer: boolean;
  readonly writable: boolean;
}

export interface Instruction {
  readonly programId: string;
  readonly accounts: readonly AccountMeta[];
  readonly data: Uint8Array;
}

export interface LegacyMessageInput {
  /** Pays the fee and signs: always the first key, writable. */
  readonly payer: string;
  readonly recentBlockhash: string;
  readonly instructions: readonly Instruction[];
}

function keyBytes(text: string, what: string): Uint8Array {
  const bytes = decodeKey(text);
  if (bytes === undefined) throw new Error(`${what} is not a base58 key of 32 bytes`);
  return bytes;
}

/**
 * Compile and encode a legacy message. Keys are ordered as the format requires: writable signers (payer
 * first), read-only signers, writable non-signers, read-only non-signers. A key used more than once keeps the
 * strongest of its flags. Program ids are read-only non-signers unless an instruction also passes them as
 * something more.
 */
export function encodeLegacyMessage(input: LegacyMessageInput): Uint8Array {
  const metas = new Map<string, { signer: boolean; writable: boolean }>();
  const add = (pubkey: string, signer: boolean, writable: boolean): void => {
    const seen = metas.get(pubkey);
    metas.set(pubkey, {
      signer: signer || seen?.signer === true,
      writable: writable || seen?.writable === true,
    });
  };
  add(input.payer, true, true);
  for (const ix of input.instructions) {
    for (const a of ix.accounts) add(a.pubkey, a.signer, a.writable);
    add(ix.programId, false, false);
  }
  const rank = (m: { signer: boolean; writable: boolean }): number =>
    (m.signer ? 0 : 2) + (m.writable ? 0 : 1);
  const keys = [...metas.entries()]
    .filter(([k]) => k !== input.payer)
    .sort(([, a], [, b]) => rank(a) - rank(b))
    .map(([k]) => k);
  keys.unshift(input.payer);
  const flags = keys.map((k) => metas.get(k) ?? { signer: false, writable: false });
  const index = new Map(keys.map((k, i) => [k, i]));
  const w = new ByteWriter()
    .u8(flags.filter((f) => f.signer).length)
    .u8(flags.filter((f) => f.signer && !f.writable).length)
    .u8(flags.filter((f) => !f.signer && !f.writable).length)
    .compactU16(keys.length);
  for (const k of keys) w.bytes(keyBytes(k, 'an account key'));
  w.bytes(keyBytes(input.recentBlockhash, 'the recent blockhash')).compactU16(input.instructions.length);
  for (const ix of input.instructions) {
    w.u8(index.get(ix.programId) ?? 0).compactU16(ix.accounts.length);
    for (const a of ix.accounts) w.u8(index.get(a.pubkey) ?? 0);
    w.compactU16(ix.data.length).bytes(ix.data);
  }
  return w.done();
}

/** The wire transaction for one signature: 0x01, the 64-byte signature, then the message it signs. */
export function encodeTransaction(signature: Uint8Array, message: Uint8Array): Uint8Array {
  if (signature.length !== 64) throw new Error('a signature is 64 bytes');
  return new ByteWriter().compactU16(1).bytes(signature).bytes(message).done();
}
