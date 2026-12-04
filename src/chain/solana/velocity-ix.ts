// Velocity instruction data: the three order instructions the adapter may send, encoded and decoded by hand
// from the layout in the published IDL (velocity v2.169.0). Pure, no SDK.
//
// An Anchor instruction starts with an 8-byte discriminator, sha256("global:<snake_case name>")[0..8], followed
// by the borsh-encoded arguments. The decoders here are strict: an option or enum tag out of range, a flag byte
// that is not 0 or 1, or a byte left over is a decoding failure, not something to ignore.
import { createHash } from 'node:crypto';

import { ByteReader, ByteWriter } from './bytes.js';

/** The Velocity program. The same address on devnet and mainnet: it cannot tell the clusters apart. */
export const VELOCITY_PROGRAM_ID = 'vELoC1audYbSYVRXn1vPaV8Axoa9oU6BYmNGZZBDZ1P';
export const COMPUTE_BUDGET_PROGRAM_ID = 'ComputeBudget111111111111111111111111111111';

export function anchorDiscriminator(name: string): Uint8Array {
  return new Uint8Array(createHash('sha256').update(`global:${name}`).digest().subarray(0, 8));
}

const hexOf = (b: Uint8Array): string => Buffer.from(b).toString('hex');

/** The order instructions on the allowlist. */
export const ORDER_INSTRUCTIONS = ['place_perp_order', 'modify_order', 'cancel_order'] as const;
export type OrderInstruction = (typeof ORDER_INSTRUCTIONS)[number];

/**
 * Instructions of the program that are named when refused, so a receipt says what was attempted. Anything
 * else of the program is refused just the same, as an unknown instruction.
 */
export const REFUSED_INSTRUCTIONS = [
  'withdraw',
  'deposit',
  'transfer_deposit',
  'transfer_deposit_by_delegate',
  'update_user_delegate',
  'update_user_allow_delegate_transfer',
  'place_orders',
  'place_and_take_perp_order',
  'place_and_make_perp_order',
  'place_signed_msg_taker_order',
  'place_and_make_signed_msg_perp_order',
  'place_scale_orders',
  'modify_order_by_user_id',
  'cancel_order_by_user_id',
  'cancel_orders',
  'cancel_orders_by_ids',
  'transfer_perp_position',
  'update_user_equity_floor',
] as const;

const NAMES: ReadonlyMap<string, string> = new Map(
  [...ORDER_INSTRUCTIONS, ...REFUSED_INSTRUCTIONS].map((n) => [hexOf(anchorDiscriminator(n)), n]),
);

/** The instruction name for the first 8 bytes of `data`, when it is one this module knows. */
export function instructionName(data: Uint8Array): string | undefined {
  return data.length < 8 ? undefined : NAMES.get(hexOf(data.subarray(0, 8)));
}

// Borsh enum variant indexes, in IDL order.
export const ORDER_TYPE = { market: 0, limit: 1, triggerMarket: 2, triggerLimit: 3, oracle: 4 } as const;
export const MARKET_TYPE = { spot: 0, perp: 1 } as const;
export const DIRECTION = { long: 0, short: 1 } as const;
export const POST_ONLY = { none: 0, mustPostOnly: 1, tryPostOnly: 2, slide: 3 } as const;
export const TRIGGER_CONDITION = { above: 0, below: 1, triggeredAbove: 2, triggeredBelow: 3 } as const;
/** OrderParams.bit_flags bit 0. `place_perp_order` is expected to refuse it, so the adapter never sets it. */
export const IMMEDIATE_OR_CANCEL = 1;

/** `OrderParams`, field for field in IDL order. Amounts are in venue units (base 1e9, price 1e6). */
export interface OrderParams {
  readonly orderType: number;
  readonly marketType: number;
  readonly direction: number;
  readonly userOrderId: number;
  readonly baseAssetAmount: bigint;
  readonly price: bigint;
  readonly marketIndex: number;
  readonly reduceOnly: boolean;
  readonly postOnly: number;
  readonly bitFlags: number;
  readonly maxTs: bigint | null;
  readonly triggerPrice: bigint | null;
  readonly triggerCondition: number;
  readonly oraclePriceOffset: bigint | null;
  readonly auctionDuration: number | null;
  readonly auctionStartPrice: bigint | null;
  readonly auctionEndPrice: bigint | null;
  readonly builderIdx: number | null;
  readonly builderFeeTenthBps: number | null;
}

function writeOrderParams(w: ByteWriter, p: OrderParams): void {
  w.u8(p.orderType)
    .u8(p.marketType)
    .u8(p.direction)
    .u8(p.userOrderId)
    .u64(p.baseAssetAmount)
    .u64(p.price)
    .u16(p.marketIndex)
    .bool(p.reduceOnly)
    .u8(p.postOnly)
    .u8(p.bitFlags)
    .option(p.maxTs, (x) => w.i64(x))
    .option(p.triggerPrice, (x) => w.u64(x))
    .u8(p.triggerCondition)
    .option(p.oraclePriceOffset, (x) => w.i64(x))
    .option(p.auctionDuration, (x) => w.u8(x))
    .option(p.auctionStartPrice, (x) => w.i64(x))
    .option(p.auctionEndPrice, (x) => w.i64(x))
    .option(p.builderIdx, (x) => w.u8(x))
    .option(p.builderFeeTenthBps, (x) => w.u16(x));
}

function readOrderParams(r: ByteReader): OrderParams {
  return {
    orderType: r.tag(5, 'order type'),
    marketType: r.tag(2, 'market type'),
    direction: r.tag(2, 'direction'),
    userOrderId: r.u8(),
    baseAssetAmount: r.u64(),
    price: r.u64(),
    marketIndex: r.u16(),
    reduceOnly: r.bool(),
    postOnly: r.tag(4, 'post-only'),
    bitFlags: r.u8(),
    maxTs: r.option(() => r.i64()),
    triggerPrice: r.option(() => r.u64()),
    triggerCondition: r.tag(4, 'trigger condition'),
    oraclePriceOffset: r.option(() => r.i64()),
    auctionDuration: r.option(() => r.u8()),
    auctionStartPrice: r.option(() => r.i64()),
    auctionEndPrice: r.option(() => r.i64()),
    builderIdx: r.option(() => r.u8()),
    builderFeeTenthBps: r.option(() => r.u16()),
  };
}

/** `ModifyOrderParams`: every field optional, none set means nothing changes. */
export interface ModifyOrderParams {
  readonly direction: number | null;
  readonly baseAssetAmount: bigint | null;
  readonly price: bigint | null;
  readonly reduceOnly: boolean | null;
  readonly postOnly: number | null;
  readonly bitFlags: number | null;
  readonly maxTs: bigint | null;
  readonly triggerPrice: bigint | null;
  readonly triggerCondition: number | null;
  readonly oraclePriceOffset: bigint | null;
  readonly auctionDuration: number | null;
  readonly auctionStartPrice: bigint | null;
  readonly auctionEndPrice: bigint | null;
  readonly policy: number | null;
}

export const NO_CHANGES: ModifyOrderParams = {
  direction: null,
  baseAssetAmount: null,
  price: null,
  reduceOnly: null,
  postOnly: null,
  bitFlags: null,
  maxTs: null,
  triggerPrice: null,
  triggerCondition: null,
  oraclePriceOffset: null,
  auctionDuration: null,
  auctionStartPrice: null,
  auctionEndPrice: null,
  policy: null,
};

function writeModifyParams(w: ByteWriter, p: ModifyOrderParams): void {
  w.option(p.direction, (x) => w.u8(x))
    .option(p.baseAssetAmount, (x) => w.u64(x))
    .option(p.price, (x) => w.u64(x))
    .option(p.reduceOnly, (x) => w.bool(x))
    .option(p.postOnly, (x) => w.u8(x))
    .option(p.bitFlags, (x) => w.u8(x))
    .option(p.maxTs, (x) => w.i64(x))
    .option(p.triggerPrice, (x) => w.u64(x))
    .option(p.triggerCondition, (x) => w.u8(x))
    .option(p.oraclePriceOffset, (x) => w.i64(x))
    .option(p.auctionDuration, (x) => w.u8(x))
    .option(p.auctionStartPrice, (x) => w.i64(x))
    .option(p.auctionEndPrice, (x) => w.i64(x))
    .option(p.policy, (x) => w.u8(x));
}

function readModifyParams(r: ByteReader): ModifyOrderParams {
  return {
    direction: r.option(() => r.tag(2, 'direction')),
    baseAssetAmount: r.option(() => r.u64()),
    price: r.option(() => r.u64()),
    reduceOnly: r.option(() => r.bool()),
    postOnly: r.option(() => r.tag(4, 'post-only')),
    bitFlags: r.option(() => r.u8()),
    maxTs: r.option(() => r.i64()),
    triggerPrice: r.option(() => r.u64()),
    triggerCondition: r.option(() => r.tag(4, 'trigger condition')),
    oraclePriceOffset: r.option(() => r.i64()),
    auctionDuration: r.option(() => r.u8()),
    auctionStartPrice: r.option(() => r.i64()),
    auctionEndPrice: r.option(() => r.i64()),
    policy: r.option(() => r.u8()),
  };
}

const start = (name: OrderInstruction): ByteWriter => new ByteWriter().bytes(anchorDiscriminator(name));

export function encodePlacePerpOrder(params: OrderParams): Uint8Array {
  const w = start('place_perp_order');
  writeOrderParams(w, params);
  return w.done();
}

/** `cancel_order(order_id: Option<u32>)`. The adapter always names the order; None would mean "the latest". */
export function encodeCancelOrder(orderId: number | null): Uint8Array {
  const w = start('cancel_order');
  return w.option(orderId, (x) => w.u32(x)).done();
}

export function encodeModifyOrder(orderId: number | null, params: ModifyOrderParams): Uint8Array {
  const w = start('modify_order');
  w.option(orderId, (x) => w.u32(x));
  writeModifyParams(w, params);
  return w.done();
}

export type DecodedOrderInstruction =
  | { readonly kind: 'place'; readonly params: OrderParams }
  | { readonly kind: 'cancel'; readonly orderId: number | null }
  | { readonly kind: 'modify'; readonly orderId: number | null; readonly params: ModifyOrderParams };

export type OrderInstructionResult =
  | { readonly ok: true; readonly instruction: DecodedOrderInstruction }
  | { readonly ok: false; readonly error: string };

/** Decode the data of one of the three order instructions. `name` is what instructionName returned. */
export function decodeOrderInstruction(name: OrderInstruction, data: Uint8Array): OrderInstructionResult {
  const r = new ByteReader(data.subarray(8));
  let instruction: DecodedOrderInstruction;
  switch (name) {
    case 'place_perp_order':
      instruction = { kind: 'place', params: readOrderParams(r) };
      break;
    case 'cancel_order':
      instruction = { kind: 'cancel', orderId: r.option(() => r.u32()) };
      break;
    case 'modify_order':
      instruction = { kind: 'modify', orderId: r.option(() => r.u32()), params: readModifyParams(r) };
      break;
  }
  return r.done() ? { ok: true, instruction } : { ok: false, error: `${name}: ${r.error}` };
}
