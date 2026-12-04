// Byte-level builder for Solana messages and Velocity instruction data, used only by tests.
// It is written against the wire format and the published Velocity IDL (v2.169.0), not against the code under
// test, so the decoder and the transaction guard are checked by an independent encoder.
import { createHash } from 'node:crypto';

const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

export function b58(bytes: Uint8Array): string {
  let n = 0n;
  for (const b of bytes) n = n * 256n + BigInt(b);
  let out = '';
  while (n > 0n) {
    out = (ALPHABET[Number(n % 58n)] ?? '') + out;
    n /= 58n;
  }
  for (const b of bytes) {
    if (b !== 0) break;
    out = `1${out}`;
  }
  return out;
}

export function unb58(text: string): Uint8Array {
  let n = 0n;
  for (const c of text) {
    const i = ALPHABET.indexOf(c);
    if (i < 0) throw new Error(`not base58: ${c}`);
    n = n * 58n + BigInt(i);
  }
  const bytes: number[] = [];
  while (n > 0n) {
    bytes.unshift(Number(n % 256n));
    n /= 256n;
  }
  for (const c of text) {
    if (c !== '1') break;
    bytes.unshift(0);
  }
  return Uint8Array.from(bytes);
}

/** A deterministic 32-byte stand-in for a public key. Not a real key; nothing can sign for it. */
export function key(label: string): Uint8Array {
  return new Uint8Array(createHash('sha256').update(`cgp-test:${label}`).digest());
}

export const hex = (s: string): Uint8Array => Uint8Array.from(Buffer.from(s, 'hex'));
export const cat = (...parts: readonly (Uint8Array | readonly number[])[]): Uint8Array =>
  Uint8Array.from(parts.flatMap((p) => [...p]));

export function shortvec(n: number): number[] {
  const out: number[] = [];
  let v = n;
  for (;;) {
    const b = v & 0x7f;
    v >>= 7;
    if (v === 0) {
      out.push(b);
      return out;
    }
    out.push(b | 0x80);
  }
}

export function u16(n: number): number[] {
  return [n & 0xff, (n >> 8) & 0xff];
}
export function u32(n: number): number[] {
  return [n & 0xff, (n >> 8) & 0xff, (n >> 16) & 0xff, (n >>> 24) & 0xff];
}
export function u64(n: bigint): number[] {
  const v = BigInt.asUintN(64, n);
  return Array.from({ length: 8 }, (_, i) => Number((v >> BigInt(8 * i)) & 0xffn));
}
export const i64 = u64;

export interface RawInstruction {
  readonly program: Uint8Array;
  readonly accounts: readonly Uint8Array[];
  readonly data: Uint8Array;
}

export interface RawMessage {
  /** 'legacy' (default), or a version number written as 0x80 | version. */
  readonly version?: 'legacy' | number;
  /** Writable signers; the first one pays the fee. */
  readonly signers: readonly Uint8Array[];
  readonly readonlySigners?: readonly Uint8Array[];
  readonly writable?: readonly Uint8Array[];
  readonly readonly?: readonly Uint8Array[];
  readonly blockhash: Uint8Array;
  readonly instructions: readonly RawInstruction[];
  /** Address lookup tables (v0 only). */
  readonly lookups?: readonly {
    readonly table: Uint8Array;
    readonly writable: readonly number[];
    readonly readonly: readonly number[];
  }[];
}

const same = (a: Uint8Array, b: Uint8Array): boolean => Buffer.from(a).equals(Buffer.from(b));

/** Message bytes: exactly what a signer signs. */
export function buildMessage(m: RawMessage): Uint8Array {
  const ro = m.readonlySigners ?? [];
  const w = m.writable ?? [];
  const r = m.readonly ?? [];
  const keys = [...m.signers, ...ro, ...w, ...r];
  const index = (k: Uint8Array): number => {
    const i = keys.findIndex((x) => same(x, k));
    if (i < 0) throw new Error('instruction uses a key that is not in the message');
    return i;
  };
  const ixs = m.instructions.flatMap((ix) => [
    index(ix.program),
    ...shortvec(ix.accounts.length),
    ...ix.accounts.map(index),
    ...shortvec(ix.data.length),
    ...ix.data,
  ]);
  const version = m.version ?? 'legacy';
  const lookups =
    version === 'legacy'
      ? []
      : [
          ...shortvec((m.lookups ?? []).length),
          ...(m.lookups ?? []).flatMap((l) => [
            ...l.table,
            ...shortvec(l.writable.length),
            ...l.writable,
            ...shortvec(l.readonly.length),
            ...l.readonly,
          ]),
        ];
  return cat(
    version === 'legacy' ? [] : [0x80 | version],
    [m.signers.length + ro.length, ro.length, r.length],
    shortvec(keys.length),
    ...keys,
    m.blockhash,
    shortvec(m.instructions.length),
    ixs,
    lookups,
  );
}

// ---- Velocity instruction data (IDL v2.169.0) ----

/** Instruction discriminators as the IDL lists them (hex). */
export const DISC = {
  place_perp_order: '45a15dca787e4cb9',
  place_orders: '3c3f327b0cc53cbe',
  place_and_take_perp_order: 'd53301bb6cdce6e0',
  place_signed_msg_taker_order: '204f658b1906620f',
  modify_order: '2f7c75ffc9c5825e',
  cancel_order: '5f81edf00831df84',
  cancel_orders: 'eee15f9ee36708c2',
  withdraw: 'b712469c946da122',
  transfer_deposit_by_delegate: '8dabf1a1111f871d',
  update_user_delegate: '8bcd8d8d71245ebb',
} as const;

export interface RawOrderParams {
  readonly orderType: number; // 0 Market, 1 Limit, 2 TriggerMarket, 3 TriggerLimit, 4 Oracle
  readonly marketType: number; // 0 Spot, 1 Perp
  readonly direction: number; // 0 Long, 1 Short
  readonly userOrderId: number;
  readonly baseAssetAmount: bigint;
  readonly price: bigint;
  readonly marketIndex: number;
  readonly reduceOnly: boolean;
  readonly postOnly: number; // 0 None, 1 MustPostOnly, 2 TryPostOnly, 3 Slide
  readonly bitFlags: number;
  readonly maxTs?: bigint;
  readonly triggerPrice?: bigint;
  readonly triggerCondition: number;
  readonly oraclePriceOffset?: bigint;
  readonly auctionDuration?: number;
  readonly auctionStartPrice?: bigint;
  readonly auctionEndPrice?: bigint;
  readonly builderIdx?: number;
  readonly builderFeeTenthBps?: number;
}

const opt = <T>(v: T | undefined, enc: (x: T) => number[]): number[] =>
  v === undefined ? [0] : [1, ...enc(v)];

export function orderParamsBytes(p: RawOrderParams): Uint8Array {
  return cat(
    [p.orderType, p.marketType, p.direction, p.userOrderId],
    u64(p.baseAssetAmount),
    u64(p.price),
    u16(p.marketIndex),
    [p.reduceOnly ? 1 : 0, p.postOnly, p.bitFlags],
    opt(p.maxTs, i64),
    opt(p.triggerPrice, u64),
    [p.triggerCondition],
    opt(p.oraclePriceOffset, i64),
    opt(p.auctionDuration, (x) => [x]),
    opt(p.auctionStartPrice, i64),
    opt(p.auctionEndPrice, i64),
    opt(p.builderIdx, (x) => [x]),
    opt(p.builderFeeTenthBps, u16),
  );
}

/** A plain post-only limit bid: the shape the adapter sends for a `post_only` intent. */
export const PLAIN_ORDER: RawOrderParams = {
  orderType: 1,
  marketType: 1,
  direction: 0,
  userOrderId: 0,
  baseAssetAmount: 100_000_000n, // 0.1 SOL
  price: 91_000_000n, // 91 USD
  marketIndex: 0,
  reduceOnly: false,
  postOnly: 1,
  bitFlags: 0,
  triggerCondition: 0,
};

export const placeData = (p: RawOrderParams): Uint8Array =>
  cat(hex(DISC.place_perp_order), orderParamsBytes(p));
export const cancelData = (orderId: number | undefined): Uint8Array =>
  cat(hex(DISC.cancel_order), opt(orderId, u32));

export interface RawModifyParams {
  readonly direction?: number;
  readonly baseAssetAmount?: bigint;
  readonly price?: bigint;
  readonly reduceOnly?: boolean;
  readonly postOnly?: number;
  readonly bitFlags?: number;
  readonly maxTs?: bigint;
  readonly triggerPrice?: bigint;
  readonly triggerCondition?: number;
  readonly oraclePriceOffset?: bigint;
  readonly auctionDuration?: number;
  readonly auctionStartPrice?: bigint;
  readonly auctionEndPrice?: bigint;
  readonly policy?: number;
}

export function modifyData(orderId: number | undefined, p: RawModifyParams): Uint8Array {
  const one = (x: number): number[] => [x];
  return cat(
    hex(DISC.modify_order),
    opt(orderId, u32),
    opt(p.direction, one),
    opt(p.baseAssetAmount, u64),
    opt(p.price, u64),
    opt(p.reduceOnly, (x) => [x ? 1 : 0]),
    opt(p.postOnly, one),
    opt(p.bitFlags, one),
    opt(p.maxTs, i64),
    opt(p.triggerPrice, u64),
    opt(p.triggerCondition, one),
    opt(p.oraclePriceOffset, i64),
    opt(p.auctionDuration, one),
    opt(p.auctionStartPrice, i64),
    opt(p.auctionEndPrice, i64),
    opt(p.policy, one),
  );
}

// ---- Well-known programs (addresses from the Solana docs) ----
export const PROGRAMS = {
  velocity: unb58('vELoC1audYbSYVRXn1vPaV8Axoa9oU6BYmNGZZBDZ1P'),
  computeBudget: unb58('ComputeBudget111111111111111111111111111111'),
  system: new Uint8Array(32),
  token: unb58('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'),
  token2022: unb58('TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb'),
} as const;

export const computeUnitLimit = (units: number): Uint8Array => cat([2], u32(units));
export const computeUnitPrice = (microLamports: bigint): Uint8Array => cat([3], u64(microLamports));
/** System program AdvanceNonceAccount: u32 LE tag 4 (the first instruction of a durable-nonce transaction). */
export const advanceNonce = (): Uint8Array => Uint8Array.from(u32(4));
/** SPL Token: Transfer 3, Approve 4 (tag + u64 amount); SetAuthority 6 (tag, authority type, optional key). */
export const tokenTransfer = (amount: bigint): Uint8Array => cat([3], u64(amount));
export const tokenApprove = (amount: bigint): Uint8Array => cat([4], u64(amount));
export const tokenSetAuthority = (to: Uint8Array): Uint8Array => cat([6, 2, 1], to);
