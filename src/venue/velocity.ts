// Velocity on Solana devnet, as a Venue in linked-bot-key mode: the bot key is a delegate of the owner's
// user account. A delegate can place and cancel orders for that account. It cannot withdraw.
//
// The adapter is thin and written against two ports (src/chain/solana/velocity-ports.ts), so tests run it on
// fixtures. It never signs. For every order it:
//   1. asks the reader for the genesis hash again and refuses anything but devnet,
//   2. converts the gated intent to venue units exactly, or refuses,
//   3. builds the message and runs the transaction guard on those exact bytes against the intent,
//   4. only then hands the bytes to the sender, which guards again, has the node simulate those bytes, asks
//      the owner, signs and sends.
// A guard block comes back as a failed venue result with the code as its name and one of the three verdict
// wordings as its text, so the engine journals it like any other venue answer. So does a simulation the
// sender blocks (TX_SIMULATION_FAILED, TX_NOT_SIMULATED): nothing was signed, and the result says which.
// The sender blocks on the simulation only what can open or add. A cancel or a reduce-only order goes to the
// owner without a clean run, and its result then carries `simulation`, the wording with the code, next to
// whatever came of the send.
//
// Failures. place and cancel answer with a result and do not throw (the one exception is an intent with an
// unknown side or order type, which the gate blocks first). The engine's kill switch sends its cancels and
// reduces one after the other and stops at the first throw, so a throw here would leave the rest unsent.
//   before anything is signed (an account read, the blockhash, the message)  -> failed, "nothing was signed"
//   the node would not run the bytes, or could not be asked                  -> failed with the rule code;
//                                                                               an exit goes on, with a note
//   signed, and then the send or the status is not confirmed                 -> failed with the signature;
//                                                                               a placed order is uncertain
// An uncertain order may still land, so the engine keeps it counted against the daily limit.
//
// Health. The account's health is this repo's own estimate from what the reader decoded: collateral is the
// quote deposit plus unrealized PnL at the oracle price, the maintenance requirement is each position's
// notional times its market's maintenance ratio. It is not the venue's own figure (no size premium, no resting
// orders, no unsettled funding). An account that holds anything the estimate does not model has no health,
// and a policy with health limits then blocks its openings. The venue's liquidation flag is read from the
// account's status bits and is reported either way, so the keeper still trips the kill switch on it.
//
// IOC. The program is expected to refuse the immediate-or-cancel flag on a plain place (as Drift v2 does), so
// an `ioc` intent goes out as a limit order with a short expiry. It reports no fill at send; the fill is read
// back from the account.
import type { Env } from '../chain/solana/flag.js';
import { requireSolana } from '../chain/solana/flag.js';
import { assertDevnetGenesis } from '../chain/solana/network.js';
import { guardTransaction, type ExpectedAction, type GuardExpectation } from '../chain/solana/txguard.js';
import {
  DIRECTION,
  encodeCancelOrder,
  encodePlacePerpOrder,
  MARKET_TYPE,
  ORDER_TYPE,
  POST_ONLY,
  TRIGGER_CONDITION,
  VELOCITY_PROGRAM_ID,
} from '../chain/solana/velocity-ix.js';
import type {
  SendResult,
  VelocityMarketView,
  VelocityQuoteMarket,
  VelocityReader,
  VelocitySender,
  VelocityUserView,
} from '../chain/solana/velocity-ports.js';
import { buildOrderMessage, type MessageBuilder } from '../chain/solana/velocity-tx.js';
import { isReducing } from '../gate/gate.js';
import type { AccountState, HealthFacts, OrderIntent, VenueSizing } from '../gate/types.js';
import type { LIQUIDATION_KINDS } from '../guard/external-close.js';
import type { RestingOrder } from '../killswitch/killswitch.js';
import type {
  CancelResult,
  PlaceResult,
  Venue,
  VenueLiquidation,
  VenueMarket,
  VenueSnapshot,
} from './types.js';
import {
  fromVenueBase,
  fromVenuePrice,
  fromVenueQuote,
  toVenueBase,
  toVenuePrice,
  VELOCITY_BASE_DECIMALS,
} from './velocity-units.js';

export type * from '../chain/solana/velocity-ports.js';
export type { BuildInput, MessageBuilder } from '../chain/solana/velocity-tx.js';

/** Seconds an `ioc` intent may rest before the venue expires it. */
export const IOC_TTL_SEC = 30;

const BASE = 10n ** BigInt(VELOCITY_BASE_DECIMALS);
const BPS = 10_000n;
const NS_PER_SEC = 1_000_000_000n;
const U32_MAX = 2n ** 32n - 1n;
/** Status bits that mean the venue has taken the account over: being liquidated, bankrupt. */
const LIQUIDATION_STATUS = 0b11;

/** The two classifier kinds a Velocity record maps to. */
const POSITION_LIQUIDATED: (typeof LIQUIDATION_KINDS)[number] = 'PositionLiquidated';
const ACCOUNT_LIQUIDATED: (typeof LIQUIDATION_KINDS)[number] = 'AccountLiquidated';

const abs = (v: bigint): bigint => (v < 0n ? -v : v);
const floorDiv = (a: bigint, b: bigint): bigint => (a >= 0n ? a / b : -((-a + b - 1n) / b));
const ceilDiv = (a: bigint, b: bigint): bigint => (a + b - 1n) / b;
const msg = (e: unknown): string => (e instanceof Error ? e.message : String(e));
/** The text of a failure that happened before the sender was asked for a signature. */
const notSigned = (cause: string): string => `not sent: ${cause}; nothing was signed`;

/** What became of one order message handed to send(). */
type SendOutcome = (
  | { readonly step: 'sent'; readonly signature: string }
  | { readonly step: 'blocked'; readonly code: string; readonly message: string }
  | { readonly step: 'refused'; readonly reason: string }
  /** Failed before the sender was asked: nothing was signed. */
  | { readonly step: 'unsent'; readonly reason: string }
  /** Signed (or, without a signature here, possibly signed) and not seen confirmed: it may still land. */
  | { readonly step: 'unconfirmed'; readonly signature?: string; readonly error: string }
) & {
  /**
   * Set when the sender took the message to the owner without a clean simulation (an exit): the verdict
   * wording with the code. It goes into the venue result, whatever the step.
   */
  readonly simulation?: string;
};

/** A venue result with the simulation note of its send, when that send had one. */
const withNote = <R extends object>(result: R, sent: SendOutcome): R =>
  sent.simulation === undefined ? result : { ...result, simulation: sent.simulation };

export interface VelocityOptions {
  /** Where CGP_SOLANA is read from. */
  readonly env: Env;
  readonly reader: VelocityReader;
  readonly sender: VelocitySender;
  /** The user account the delegate trades for (base58). */
  readonly userAccount: string;
  /** Unix seconds. */
  readonly now: () => number;
  /** Builds the message for one order instruction. Whatever builds it, the guard checks the bytes. */
  readonly build?: MessageBuilder;
}

/** One read of the account and the markets, with everything derived from it. */
interface View {
  readonly user: VelocityUserView;
  readonly markets: readonly VelocityMarketView[];
  readonly byName: ReadonlyMap<string, VelocityMarketView>;
  readonly byIndex: ReadonlyMap<number, VelocityMarketView>;
  readonly account: AccountState;
  /** Total collateral and initial margin in use, venue quote units. Undefined when health is unknown. */
  readonly margin: { readonly collateral: bigint; readonly initialUsed: bigint } | undefined;
  /** Why health is unknown, or undefined when it is known. */
  readonly healthUnknown: string | undefined;
}

function deriveView(user: VelocityUserView, markets: readonly VelocityMarketView[]): View {
  const byName = new Map(markets.map((m) => [m.name, m]));
  const byIndex = new Map(markets.map((m) => [m.index, m]));
  const gaps = [...user.unmodelled];
  const positions: Record<string, bigint> = {};
  let pnl = 0n;
  let gross = 0n;
  let maintenance = 0n;
  let initialUsed = 0n;
  for (const p of user.perpPositions) {
    if (p.baseAssetAmount === 0n) continue;
    const m = byIndex.get(p.marketIndex);
    if (m === undefined) {
      gaps.push(`a position in market index ${String(p.marketIndex)}, which the venue does not list`);
      continue;
    }
    positions[m.name] = fromVenueBase(p.baseAssetAmount);
    if (m.oraclePrice <= 0n) {
      gaps.push(`no oracle price for ${m.name}`);
      continue;
    }
    const size = abs(p.baseAssetAmount);
    // value at the oracle price, rounded down; requirements rounded up
    pnl += floorDiv(p.baseAssetAmount * m.oraclePrice, BASE) + p.quoteAssetAmount;
    gross += (size * m.oraclePrice) / BASE;
    maintenance += ceilDiv(size * m.oraclePrice * BigInt(m.marginRatioMaintenance), BASE * BPS);
    initialUsed += ceilDiv(size * m.oraclePrice * BigInt(m.marginRatioInitial), BASE * BPS);
  }
  const collateral = user.quoteBalance + pnl;
  const healthUnknown = gaps.length === 0 ? undefined : gaps.join('; ');
  // The venue's own word, read from the account. It does not depend on the health estimate.
  const flagged = (user.status & LIQUIDATION_STATUS) !== 0;
  const health: HealthFacts | undefined =
    healthUnknown !== undefined
      ? undefined
      : {
          collateral: fromVenueQuote(collateral),
          maintenance: fromVenueQuote(maintenance),
          maintenanceBps: Object.fromEntries(markets.map((m) => [m.name, m.marginRatioMaintenance])),
          flagged,
        };
  const account: AccountState = {
    equity: fromVenueQuote(collateral),
    positions,
    grossNotional: fromVenueQuote(gross),
    openOrders: user.openOrders.length,
    ...(health === undefined ? {} : { health }),
    // on the account too, so the flag is still there when health is unknown
    ...(flagged ? { flagged } : {}),
  };
  return {
    user,
    markets,
    byName,
    byIndex,
    account,
    margin: healthUnknown === undefined ? { collateral, initialUsed } : undefined,
    healthUnknown,
  };
}

function toVenueMarket(m: VelocityMarketView, state: string): VenueMarket {
  return {
    market: m.name,
    pool: m.address,
    marginBank: state,
    baseDecimals: VELOCITY_BASE_DECIMALS,
    tickSize: fromVenuePrice(m.tickSize),
    lotSize: fromVenueBase(m.stepSize),
    minQuantity: fromVenueBase(m.minOrderSize),
    markPrice: m.oraclePrice > 0n ? fromVenuePrice(m.oraclePrice) : 0n,
    markUpdatedAt: m.oracleUpdatedAt,
    initialMarginBps: m.marginRatioInitial,
  };
}

/**
 * The read-only accounts an order instruction carries after state, user and authority, in the order the
 * program loads them: oracles, then spot markets, then perp markets. The markets are the ones the account
 * holds or has orders in, plus the order's own.
 */
function orderAccounts(view: View, quote: VelocityQuoteMarket, marketIndex: number): string[] {
  const indexes = new Set<number>([marketIndex]);
  for (const p of view.user.perpPositions) if (p.baseAssetAmount !== 0n) indexes.add(p.marketIndex);
  for (const o of view.user.openOrders) indexes.add(o.marketIndex);
  const involved = [...indexes]
    .sort((a, b) => a - b)
    .flatMap((i) => {
      const m = view.byIndex.get(i);
      return m === undefined ? [] : [m];
    });
  const oracles = [
    ...new Set([...involved.map((m) => m.oracle), ...(quote.oracle === undefined ? [] : [quote.oracle])]),
  ];
  return [...oracles, quote.address, ...involved.map((m) => m.address)];
}

/** The side and order type of an intent, or an error: untyped agent output is never mapped by guesswork. */
export function knownSideAndType(intent: OrderIntent): {
  readonly side: 'long' | 'short';
  readonly type: 'limit' | 'post_only' | 'ioc';
} {
  const side: unknown = intent.side;
  if (side !== 'long' && side !== 'short') throw new Error(`unknown side ${String(side)}`);
  const type: unknown = intent.orderType;
  if (type !== 'limit' && type !== 'post_only' && type !== 'ioc') {
    throw new Error(`unknown order type ${String(type)}`);
  }
  return { side, type };
}

export interface EncodedOrder {
  /** Instruction data for place_perp_order. */
  readonly data: Uint8Array;
  /** What the transaction guard must find in the bytes. */
  readonly action: ExpectedAction;
}

/**
 * The gated intent as one place_perp_order: a limit order, post-only when the intent says so, with an expiry
 * for an `ioc` intent (now + IOC_TTL_SEC) or when the intent sets one. Undefined when the price, the size or
 * the expiry does not convert exactly. `now` is unix seconds.
 */
export function encodeIntent(
  intent: OrderIntent,
  marketIndex: number,
  baseDecimals: number,
  now: number,
): EncodedOrder | undefined {
  const { side, type } = knownSideAndType(intent);
  const price = toVenuePrice(intent.price);
  const baseAssetAmount = toVenueBase(intent.quantity, baseDecimals);
  const expiryNs = intent.expireTimestampNs;
  const maxTs =
    type === 'ioc'
      ? BigInt(now + IOC_TTL_SEC)
      : expiryNs === undefined
        ? null
        : expiryNs % NS_PER_SEC === 0n
          ? expiryNs / NS_PER_SEC
          : undefined;
  if (price === undefined || baseAssetAmount === undefined || maxTs === undefined) return undefined;
  const postOnly = type === 'post_only';
  return {
    data: encodePlacePerpOrder({
      orderType: ORDER_TYPE.limit,
      marketType: MARKET_TYPE.perp,
      direction: DIRECTION[side],
      userOrderId: 0,
      baseAssetAmount,
      price,
      marketIndex,
      reduceOnly: intent.reduceOnly,
      postOnly: postOnly ? POST_ONLY.mustPostOnly : POST_ONLY.none,
      bitFlags: 0,
      maxTs,
      triggerPrice: null,
      triggerCondition: TRIGGER_CONDITION.above,
      oraclePriceOffset: null,
      auctionDuration: null,
      auctionStartPrice: null,
      auctionEndPrice: null,
      builderIdx: null,
      builderFeeTenthBps: null,
    }),
    action: {
      kind: 'place',
      order: {
        marketIndex,
        direction: side,
        baseAssetAmount,
        price,
        reduceOnly: intent.reduceOnly,
        postOnly,
        maxTs,
      },
    },
  };
}

export class VelocityVenue implements Venue {
  readonly mode = 'linked-bot-key' as const;
  readonly chain = 'solana' as const;
  /** The user account whose margin backs the orders. */
  readonly account: string;
  /** The delegate key that signs. */
  readonly sender: string;
  /** The owner of the user account. Only the owner can withdraw. */
  readonly owner: string;
  private last: View | undefined;

  private constructor(
    private readonly o: VelocityOptions,
    user: VelocityUserView,
    private readonly state: string,
    private readonly quote: VelocityQuoteMarket,
  ) {
    this.account = user.address;
    this.sender = o.sender.address;
    this.owner = user.authority;
  }

  /**
   * Flag, cluster, then the account: refuses unless CGP_SOLANA is on, the node is on devnet, our key is the
   * account's delegate, and our key is not the account's owner (that would be a key that can withdraw).
   */
  static async create(o: VelocityOptions): Promise<VelocityVenue> {
    requireSolana(o.env);
    assertDevnetGenesis(await o.reader.genesisHash());
    const user = await o.reader.user(o.userAccount);
    if (user.delegate !== o.sender.address) {
      throw new Error(
        `key ${o.sender.address} is not the delegate of user account ${user.address}; the owner sets it with updateUserDelegate`,
      );
    }
    if (user.authority === o.sender.address) {
      throw new Error(
        `key ${o.sender.address} is the owner of user account ${user.address}; this adapter only runs as a delegate, a key that cannot withdraw`,
      );
    }
    const names = new Set<string>();
    for (const m of await o.reader.markets()) {
      if (names.has(m.name)) throw new Error(`the venue lists two markets named ${m.name}`);
      names.add(m.name);
    }
    return new VelocityVenue(o, user, await o.reader.stateAddress(), await o.reader.quoteMarket());
  }

  private async read(): Promise<View> {
    const [user, markets] = await Promise.all([this.o.reader.user(this.account), this.o.reader.markets()]);
    this.last = deriveView(user, markets);
    return this.last;
  }

  /** Why the last snapshot carried no health, or undefined when it did (or nothing was read yet). */
  healthNote(): string | undefined {
    return this.last?.healthUnknown;
  }

  async snapshot(names: readonly string[]): Promise<VenueSnapshot> {
    const view = await this.read();
    const markets: Record<string, VenueMarket> = {};
    for (const n of names) {
      const m = view.byName.get(n);
      if (m !== undefined) markets[n] = toVenueMarket(m, this.state);
    }
    const orders: RestingOrder[] = view.user.openOrders.map((o) => ({
      market: view.byIndex.get(o.marketIndex)?.name ?? `market-${String(o.marketIndex)}`,
      orderId: BigInt(o.orderId),
    }));
    return { account: view.account, markets, orders, at: this.o.now() };
  }

  async sizing(market: VenueMarket, intent: OrderIntent): Promise<VenueSizing> {
    const view = this.last ?? (await this.read());
    const none: VenueSizing = { priceable: false, placeable: false, maxQuantity: 0n };
    const m = view.byName.get(market.market);
    if (m === undefined || m.oraclePrice <= 0n) return none;
    const position = view.account.positions[m.name] ?? 0n;
    // the exit stays open: a reduce is sized from the position, not from free collateral
    if (isReducing(position, intent)) return { priceable: true, placeable: true, maxQuantity: abs(position) };
    if (view.margin === undefined || m.marginRatioInitial <= 0) return none;
    const free = view.margin.collateral - view.margin.initialUsed;
    const price = toVenuePrice(intent.price) ?? m.oraclePrice;
    const raw = free <= 0n ? 0n : (((free * BPS) / BigInt(m.marginRatioInitial)) * BASE) / price;
    const maxQuantity = raw - (raw % m.stepSize);
    const placeable = maxQuantity >= m.minOrderSize;
    return { priceable: true, placeable, maxQuantity, ...(placeable ? {} : { limitedBy: 'collateral' }) };
  }

  /**
   * Blockhash, build, guard, then the sender, then the status. Returns the signature, or what stopped the order.
   * It does not throw: a failure before the sender is asked is `unsent`, and one after is `unconfirmed`.
   */
  private async send(
    view: View,
    marketIndex: number,
    data: Uint8Array,
    action: ExpectedAction,
    what: string,
  ): Promise<SendOutcome> {
    let message: Uint8Array;
    let expectation: GuardExpectation;
    try {
      const recentBlockhash = await this.o.sender.latestBlockhash();
      const remaining = orderAccounts(view, this.quote, marketIndex);
      message = (this.o.build ?? buildOrderMessage)({
        payer: this.sender,
        programId: VELOCITY_PROGRAM_ID,
        state: this.state,
        user: this.account,
        remaining,
        recentBlockhash,
        data,
      });
      expectation = {
        accounts: {
          programId: VELOCITY_PROGRAM_ID,
          state: this.state,
          user: this.account,
          delegate: this.sender,
          remaining,
        },
        action,
        recentBlockhash,
      };
      const guard = guardTransaction(message, expectation);
      if (!guard.ok)
        return { step: 'blocked', code: guard.codes[0] ?? 'TX_UNDECODABLE', message: guard.message };
    } catch (e) {
      return { step: 'unsent', reason: msg(e) };
    }
    let sent: SendResult;
    try {
      sent = await this.o.sender.signAndSend(message, expectation, what);
    } catch (e) {
      // Only the sender signs, and it did not answer: whether a signature exists is not known here.
      return {
        step: 'unconfirmed',
        error: `the sender failed, and it is not known whether anything was signed: ${msg(e)}`,
      };
    }
    // An exit the node did not run cleanly went to the owner all the same: the result says so from here on.
    const noted = sent.simulation === undefined ? {} : { simulation: sent.simulation.message };
    if (!sent.sent) {
      // A refusal with a rule code (the pre-send simulation) is recorded like a guard block; any other is a no.
      return sent.code === undefined
        ? { step: 'refused', reason: sent.reason, ...noted }
        : { step: 'blocked', code: sent.code, message: sent.reason };
    }
    let confirmed: { readonly ok: boolean; readonly error?: string };
    try {
      confirmed = await this.o.sender.confirm(sent.signature);
    } catch (e) {
      confirmed = { ok: false, error: `the status could not be read (${msg(e)}); it may still land` };
    }
    if (confirmed.ok) return { step: 'sent', signature: sent.signature, ...noted };
    const error = confirmed.error ?? 'not confirmed';
    return {
      step: 'unconfirmed',
      signature: sent.signature,
      error: sent.sendError === undefined ? error : `the send failed (${sent.sendError}); ${error}`,
      ...noted,
    };
  }

  /** The cluster check before each order. Returns the refusal text, or undefined on devnet. */
  private async wrongCluster(): Promise<string | undefined> {
    try {
      assertDevnetGenesis(await this.o.reader.genesisHash());
      return undefined;
    } catch (e) {
      return msg(e);
    }
  }

  async place(market: VenueMarket, intent: OrderIntent): Promise<PlaceResult> {
    // The gate refuses these first (INTENT_MALFORMED); the adapter still never guesses a side or a type.
    const { side, type } = knownSideAndType(intent);
    const fail = (errorName: string, error: string): PlaceResult => ({
      ok: false,
      filled: 0n,
      errorName,
      error,
    });
    const offDevnet = await this.wrongCluster();
    if (offDevnet !== undefined) return { ok: false, filled: 0n, error: offDevnet };
    let view: View;
    let m: VelocityMarketView | undefined;
    let encoded: EncodedOrder | undefined;
    try {
      view = await this.read();
      m = view.byName.get(market.market);
      encoded =
        m === undefined ? undefined : encodeIntent(intent, m.index, market.baseDecimals, this.o.now());
    } catch (e) {
      return fail('NotSent', notSigned(msg(e)));
    }
    if (m === undefined) return fail('MarketNotListed', `${market.market} is not listed on Velocity`);
    if (encoded === undefined) {
      return fail(
        'UnitsNotExact',
        'price, size or expiry does not convert exactly to Velocity units (price 1e6, base 1e9, expiry in seconds)',
      );
    }
    const { data, action } = encoded;
    const what = `${type} ${side} ${intent.quantity.toString()} ${m.name} at ${intent.price.toString()}${intent.reduceOnly ? ' (reduce-only)' : ''}`;
    const r = await this.send(view, m.index, data, action, what);
    // Every result from here on carries the note of a send that went to the owner without a clean simulation.
    const done = (result: PlaceResult): PlaceResult => withNote(result, r);
    if (r.step === 'blocked') return fail(r.code, r.message);
    if (r.step === 'refused') return done(fail('NotConfirmed', r.reason));
    if (r.step === 'unsent') return fail('NotSent', notSigned(r.reason));
    if (r.step === 'unconfirmed') {
      return done({
        ok: false,
        ...(r.signature === undefined ? {} : { txHash: r.signature }),
        filled: 0n,
        error: r.error,
        uncertain: true,
      });
    }

    // Read the outcome back. The order got the id the account had next; if it is not resting any more, the
    // fill is how far the position moved in the order's direction.
    let after: View;
    try {
      after = await this.read();
    } catch (e) {
      return done({
        ok: false,
        txHash: r.signature,
        filled: 0n,
        error: `sent, but the account could not be read back: ${msg(e)}`,
        uncertain: true,
      });
    }
    const resting = after.user.openOrders.find((o) => o.orderId === view.user.nextOrderId);
    if (resting !== undefined) {
      return done({
        ok: true,
        txHash: r.signature,
        orderId: BigInt(resting.orderId),
        filled: fromVenueBase(resting.baseAssetAmountFilled),
      });
    }
    const moved = (after.account.positions[m.name] ?? 0n) - (view.account.positions[m.name] ?? 0n);
    const toward = side === 'long' ? moved : -moved;
    const filled = toward <= 0n ? 0n : toward > intent.quantity ? intent.quantity : toward;
    return done({ ok: true, txHash: r.signature, filled });
  }

  async cancel(market: VenueMarket, order: RestingOrder): Promise<CancelResult> {
    if (order.orderId < 0n || order.orderId > U32_MAX) {
      return { ok: false, error: `order id ${order.orderId.toString()} is not a Velocity order id` };
    }
    const offDevnet = await this.wrongCluster();
    if (offDevnet !== undefined) return { ok: false, error: offDevnet };
    let view: View;
    try {
      view = await this.read();
    } catch (e) {
      return { ok: false, error: notSigned(msg(e)) };
    }
    const m = view.byName.get(market.market);
    if (m === undefined) return { ok: false, error: `${market.market} is not listed on Velocity` };
    const orderId = Number(order.orderId);
    const r = await this.send(
      view,
      m.index,
      encodeCancelOrder(orderId),
      { kind: 'cancel', orderId },
      `cancel order ${String(orderId)} on ${m.name}`,
    );
    const done = (result: CancelResult): CancelResult => withNote(result, r);
    if (r.step === 'blocked') return { ok: false, error: r.message };
    if (r.step === 'refused') return done({ ok: false, error: r.reason });
    if (r.step === 'unsent') return { ok: false, error: notSigned(r.reason) };
    if (r.step === 'unconfirmed') {
      return done({
        ok: false,
        ...(r.signature === undefined ? {} : { txHash: r.signature }),
        error: r.error,
      });
    }
    return done({ ok: true, txHash: r.signature });
  }

  /**
   * Liquidation records for the account, newest first, in the shape the close classifier reads
   * (src/guard/external-close.ts): a perp liquidation is a PositionLiquidated row for that market, a bankruptcy
   * an AccountLiquidated row. Spot and PnL legs close no perp position and are left out. A read; it sends nothing.
   */
  async liquidations(): Promise<VenueLiquidation[]> {
    const markets = this.last?.byIndex ?? (await this.read()).byIndex;
    const rows: VenueLiquidation[] = [];
    for (const r of await this.o.reader.liquidations(this.account)) {
      const base = { account: r.user, counterparty: r.liquidator, timestamp: r.ts, txHash: r.signature };
      if (r.kind === 'perp_bankruptcy') {
        rows.push({ ...base, kind: ACCOUNT_LIQUIDATED, pool: null, size: null });
      } else if (r.kind === 'perp' && r.marketIndex !== undefined) {
        const m = markets.get(r.marketIndex);
        if (m === undefined) continue;
        rows.push({
          ...base,
          kind: POSITION_LIQUIDATED,
          pool: m.address,
          size: r.baseAssetAmount === undefined ? null : r.baseAssetAmount.toString(),
        });
      }
    }
    return rows;
  }

  close(): Promise<void> {
    return Promise.resolve();
  }
}
