// The transaction guard. Pure, no SDK: (message bytes, what the gate let through) -> allowed or blocked.
//
// A Solana transaction is a list of instructions, and whoever builds it can add one. The gate decides about an
// intent; this guard decides about the exact bytes that would be signed, and passes them only when they are
// that one intent and nothing else. It runs on the message (what the signature covers), and the signing
// function signs the same buffer.
//
// What passes: a legacy or v0 message with no address lookup table, one signer (the delegate, who also pays
// the fee), and exactly one Velocity order instruction (place_perp_order, modify_order or cancel_order) whose
// accounts and every decoded field equal the expectation, with the expected recent blockhash. One compute unit
// limit and one compute unit price may ride along, under a fee cap. Every account key must be used, and only the
// delegate and the user account may be writable.
//
// Codes (all block; the message is one of the three verdict wordings):
//   TX_UNDECODABLE          not a message this decoder accounts for byte by byte; an off-chain signed message
//   TX_LOOKUP_TABLE         an address lookup table: accounts the guard cannot see
//   TX_PROGRAM_NOT_ALLOWED  an instruction for a program other than Velocity or ComputeBudget (SPL Token
//                           Transfer, Approve, SetAuthority; a durable nonce; a look-alike program)
//   TX_IX_NOT_ALLOWED       a Velocity instruction off the allowlist (withdraw, a delegate transfer, a delegate
//                           change, a signed-message order, bulk orders or cancels), or a ComputeBudget
//                           instruction other than one unit limit and one unit price under the cap
//   TX_SIGNER_MISMATCH      the fee payer or the instruction's authority is not the delegate; a second signer
//   TX_INTENT_MISMATCH      not exactly one order instruction, another kind of instruction than expected, or
//                           any account, field or the blockhash differs from the gated intent
// Signed-message (off-chain) orders are refused in v1: there is no path that signs anything but a guarded
// transaction message.
import { ALLOWED_MESSAGE, verdictMessage } from '../../gate/codes.js';
import { ByteReader } from './bytes.js';
import {
  decodeMessage,
  isSigner,
  isWritable,
  type CompiledInstruction,
  type DecodedMessage,
} from './message.js';
import {
  COMPUTE_BUDGET_PROGRAM_ID,
  decodeOrderInstruction,
  DIRECTION,
  instructionName,
  MARKET_TYPE,
  NO_CHANGES,
  ORDER_INSTRUCTIONS,
  ORDER_TYPE,
  POST_ONLY,
  TRIGGER_CONDITION,
  type DecodedOrderInstruction,
  type ModifyOrderParams,
  type OrderInstruction,
  type OrderParams,
} from './velocity-ix.js';

/** Codes the guard can fire. All of them block. Order here is the order they are reported in. */
export const TX_CODES = [
  'TX_UNDECODABLE',
  'TX_LOOKUP_TABLE',
  'TX_PROGRAM_NOT_ALLOWED',
  'TX_IX_NOT_ALLOWED',
  'TX_SIGNER_MISMATCH',
  'TX_INTENT_MISMATCH',
] as const;

export type TxCode = (typeof TX_CODES)[number];

/** The order the gate let through, in venue units. Every other field of the instruction must be empty. */
export interface ExpectedOrder {
  readonly marketIndex: number;
  readonly direction: 'long' | 'short';
  readonly baseAssetAmount: bigint;
  readonly price: bigint;
  readonly reduceOnly: boolean;
  /** True for a post-only order (MustPostOnly). False: a plain limit order. */
  readonly postOnly: boolean;
  /** Expiry in unix seconds, or null for none. */
  readonly maxTs: bigint | null;
}

export type ExpectedAction =
  | { readonly kind: 'place'; readonly order: ExpectedOrder }
  | { readonly kind: 'cancel'; readonly orderId: number }
  | { readonly kind: 'modify'; readonly orderId: number; readonly changes: Partial<ModifyOrderParams> };

export interface GuardAccounts {
  readonly programId: string;
  /** The program's state account: account 0 of an order instruction. */
  readonly state: string;
  /** The user account the delegate trades for: account 1, writable. */
  readonly user: string;
  /** The delegate: account 2, the only signer and the fee payer. */
  readonly delegate: string;
  /** The read-only accounts that follow (oracles, markets), in order. */
  readonly remaining: readonly string[];
}

export interface GuardExpectation {
  readonly accounts: GuardAccounts;
  readonly action: ExpectedAction;
  /** The blockhash the adapter fetched from the RPC whose genesis hash it checked. */
  readonly recentBlockhash: string;
  /** Cap on the priority fee in lamports (unit price x unit limit). Default 100,000. */
  readonly maxPriorityFeeLamports?: bigint;
}

export interface GuardResult {
  readonly ok: boolean;
  /** Every rule that fired, in TX_CODES order. Empty when the transaction passes. */
  readonly codes: readonly TxCode[];
  /** One of the three verdict wordings. */
  readonly message: string;
  readonly details: Readonly<Record<string, string>>;
}

export const DEFAULT_MAX_PRIORITY_FEE_LAMPORTS = 100_000n;
/** The compute unit limit a transaction gets when it sets none (the per-transaction maximum, to be on the high side). */
const DEFAULT_UNIT_LIMIT = 1_400_000n;
const MICRO_LAMPORTS = 1_000_000n;
const COMPUTE_UNIT_LIMIT = 2;
const COMPUTE_UNIT_PRICE = 3;

type Fire = (code: TxCode, detail: string) => void;

function result(fired: ReadonlyMap<TxCode, string>): GuardResult {
  const codes = TX_CODES.filter((c) => fired.has(c));
  const details: Record<string, string> = {};
  for (const [k, v] of fired) details[k] = v;
  return {
    ok: codes.length === 0,
    codes,
    message: codes.length === 0 ? ALLOWED_MESSAGE : verdictMessage('blocked', codes),
    details,
  };
}

/** ComputeBudget: at most one unit limit and one unit price, no accounts, exact lengths, fee under the cap. */
function checkComputeBudget(ixs: readonly CompiledInstruction[], cap: bigint, fire: Fire): void {
  let limit: bigint | undefined;
  let price: bigint | undefined;
  for (const ix of ixs) {
    const r = new ByteReader(ix.data);
    const tag = r.u8();
    if (ix.accounts.length > 0) {
      fire('TX_IX_NOT_ALLOWED', 'a compute budget instruction names accounts');
    } else if (tag === COMPUTE_UNIT_LIMIT && limit === undefined) {
      limit = BigInt(r.u32());
      if (!r.done()) fire('TX_IX_NOT_ALLOWED', 'a compute unit limit of the wrong length');
    } else if (tag === COMPUTE_UNIT_PRICE && price === undefined) {
      price = r.u64();
      if (!r.done()) fire('TX_IX_NOT_ALLOWED', 'a compute unit price of the wrong length');
    } else {
      fire(
        'TX_IX_NOT_ALLOWED',
        tag === COMPUTE_UNIT_LIMIT || tag === COMPUTE_UNIT_PRICE
          ? 'a compute budget instruction appears twice'
          : `compute budget instruction ${String(tag)} is not on the allowlist (unit limit and unit price only)`,
      );
    }
  }
  if (price !== undefined) {
    const fee = (price * (limit ?? DEFAULT_UNIT_LIMIT) + MICRO_LAMPORTS - 1n) / MICRO_LAMPORTS;
    if (fee > cap) {
      fire('TX_IX_NOT_ALLOWED', `priority fee ${fee.toString()} lamports is above the cap ${cap.toString()}`);
    }
  }
}

/** Field-by-field differences between a decoded place and the expected order. Empty when they are the same. */
function placeDifferences(p: OrderParams, want: ExpectedOrder): string[] {
  const exact: readonly (readonly [string, unknown, unknown])[] = [
    ['order type', p.orderType, ORDER_TYPE.limit],
    ['market type', p.marketType, MARKET_TYPE.perp],
    ['side', p.direction, DIRECTION[want.direction]],
    ['user order id', p.userOrderId, 0],
    ['size', p.baseAssetAmount, want.baseAssetAmount],
    ['price', p.price, want.price],
    ['market index', p.marketIndex, want.marketIndex],
    ['reduce-only', p.reduceOnly, want.reduceOnly],
    ['post-only', p.postOnly, want.postOnly ? POST_ONLY.mustPostOnly : POST_ONLY.none],
    ['flag bits', p.bitFlags, 0],
    ['expiry', p.maxTs, want.maxTs],
    ['trigger price', p.triggerPrice, null],
    ['trigger condition', p.triggerCondition, TRIGGER_CONDITION.above],
    ['oracle price offset', p.oraclePriceOffset, null],
    ['auction duration', p.auctionDuration, null],
    ['auction start price', p.auctionStartPrice, null],
    ['auction end price', p.auctionEndPrice, null],
    ['builder index', p.builderIdx, null],
    ['builder fee', p.builderFeeTenthBps, null],
  ];
  return exact.filter(([, got, expected]) => got !== expected).map(([name]) => name);
}

function modifyDifferences(p: ModifyOrderParams, changes: Partial<ModifyOrderParams>): string[] {
  const want: ModifyOrderParams = { ...NO_CHANGES, ...changes };
  return (Object.keys(NO_CHANGES) as (keyof ModifyOrderParams)[]).filter((k) => p[k] !== want[k]);
}

function actionDifferences(got: DecodedOrderInstruction, want: ExpectedAction): string[] {
  const otherKind = [`a ${got.kind} where a ${want.kind} was let through`];
  if (got.kind === 'place' || want.kind === 'place') {
    return got.kind === 'place' && want.kind === 'place'
      ? placeDifferences(got.params, want.order)
      : otherKind;
  }
  if (got.kind !== want.kind) return otherKind;
  // a cancel or a modify must name the exact order; no id means "the latest order" to the program
  const id =
    got.orderId === want.orderId
      ? []
      : [got.orderId === null ? 'no order id (the latest order)' : 'order id'];
  return got.kind === 'modify' && want.kind === 'modify'
    ? [...id, ...modifyDifferences(got.params, want.changes)]
    : id;
}

function checkOrder(
  m: DecodedMessage,
  ix: CompiledInstruction,
  name: OrderInstruction,
  expected: GuardExpectation,
  fire: Fire,
): void {
  const decoded = decodeOrderInstruction(name, ix.data);
  if (!decoded.ok) {
    fire('TX_UNDECODABLE', decoded.error);
    return;
  }
  const diffs = actionDifferences(decoded.instruction, expected.action);
  if (diffs.length > 0)
    fire('TX_INTENT_MISMATCH', `the order differs from what was let through: ${diffs.join(', ')}`);
  const { state, user, delegate, remaining } = expected.accounts;
  const keys = ix.accounts.map((i) => m.accountKeys[i]);
  if (ix.accounts[2] !== 0 || keys[2] !== delegate) {
    fire('TX_SIGNER_MISMATCH', 'the instruction authority is not the delegate that pays the fee');
  }
  const want = [state, user, delegate, ...remaining];
  if (keys.length !== want.length || keys.some((k, i) => k !== want[i])) {
    fire(
      'TX_INTENT_MISMATCH',
      'the instruction accounts are not the state, user and read-only accounts expected',
    );
  }
}

/** Decide about the message bytes of one transaction. Never throws. */
export function guardTransaction(message: Uint8Array, expected: GuardExpectation): GuardResult {
  const fired = new Map<TxCode, string>();
  const fire: Fire = (code, detail) => {
    if (!fired.has(code)) fired.set(code, detail);
  };
  const d = decodeMessage(message);
  if (!d.ok) {
    fire('TX_UNDECODABLE', d.error);
    return result(fired);
  }
  const m = d.message;
  const { programId, user, delegate } = expected.accounts;

  // Signers: exactly one, the delegate, and it pays the fee.
  if (m.header.numRequiredSignatures !== 1) {
    fire(
      'TX_SIGNER_MISMATCH',
      `${String(m.header.numRequiredSignatures)} signers, expected the delegate alone`,
    );
  }
  if (m.accountKeys[0] !== delegate) fire('TX_SIGNER_MISMATCH', 'the fee payer is not the delegate');

  if (m.addressTableLookups.length > 0) {
    fire('TX_LOOKUP_TABLE', 'the transaction loads accounts from an address lookup table');
    // looked-up accounts cannot be checked: nothing below is meaningful
    return result(fired);
  }

  const orders: { ix: CompiledInstruction; name: OrderInstruction }[] = [];
  const budget: CompiledInstruction[] = [];
  const used = new Set<number>([0]);
  for (const ix of m.instructions) {
    used.add(ix.programIdIndex);
    for (const a of ix.accounts) used.add(a);
    const program = m.accountKeys[ix.programIdIndex];
    if (isSigner(m, ix.programIdIndex) || isWritable(m, ix.programIdIndex)) {
      fire('TX_PROGRAM_NOT_ALLOWED', 'a program key is marked as signer or writable');
    } else if (program === COMPUTE_BUDGET_PROGRAM_ID) {
      budget.push(ix);
    } else if (program !== programId) {
      fire(
        'TX_PROGRAM_NOT_ALLOWED',
        `an instruction for program ${String(program)}, which is not on the allowlist`,
      );
    } else {
      const name = instructionName(ix.data);
      const order = ORDER_INSTRUCTIONS.find((n) => n === name);
      if (order === undefined) {
        fire('TX_IX_NOT_ALLOWED', `Velocity instruction ${name ?? 'unknown'} is not on the allowlist`);
      } else orders.push({ ix, name: order });
    }
  }
  checkComputeBudget(budget, expected.maxPriorityFeeLamports ?? DEFAULT_MAX_PRIORITY_FEE_LAMPORTS, fire);

  const [only] = orders;
  if (orders.length !== 1 || only === undefined) {
    fire('TX_INTENT_MISMATCH', `${String(orders.length)} order instructions, expected exactly one`);
  } else {
    checkOrder(m, only.ix, only.name, expected, fire);
  }

  // Nothing unused, and nothing writable but the fee payer and the user account.
  if (m.accountKeys.some((_, i) => !used.has(i))) {
    fire('TX_INTENT_MISMATCH', 'an account key that no instruction uses');
  }
  const writable = m.accountKeys.filter((_, i) => isWritable(m, i));
  if (writable.length !== 2 || !writable.includes(delegate) || !writable.includes(user)) {
    fire(
      'TX_INTENT_MISMATCH',
      'writable accounts other than the delegate and the user account, or the user account read-only',
    );
  }
  if (m.recentBlockhash !== expected.recentBlockhash) {
    fire('TX_INTENT_MISMATCH', 'the recent blockhash is not the one fetched for this order');
  }
  return result(fired);
}
