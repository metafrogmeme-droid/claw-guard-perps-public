// The venue seam. The gate never talks to a chain; the runner reads a snapshot from a Venue, asks the gate,
// and only then calls place/cancel. Implementations: the simulated venue (tests, demo --sim), dreamDEX, and,
// behind CGP_SOLANA, Velocity on Solana devnet (src/venue/velocity.ts) with its own sim.
//
// Addresses and transaction ids are plain strings with a chain tag on the venue: 0x-hex on an EVM chain,
// base58 on Solana. Code that needs an EVM address (the vault guard, the reactivity watcher, the dreamDEX
// adapter) checks or narrows it where it uses it.
import type { AccountState, MarketSpec, OrderIntent, VenueSizing } from '../gate/types.js';
import type { RestingOrder } from '../killswitch/killswitch.js';

export type VenueMode = 'sim' | 'own-account' | 'linked-bot-key';

/** Which kind of chain a venue's addresses belong to. Absent on a venue means evm. */
export type VenueChain = 'evm' | 'solana';

export interface VenueMarket extends MarketSpec {
  /** Pool contract (dreamDEX), perp market account (Velocity) or a synthetic id (sim). */
  readonly pool: string;
  /** MarginBank contract (dreamDEX) or the program's state account (Velocity). */
  readonly marginBank: string;
  /** Initial margin in bps, from the market row. */
  readonly initialMarginBps: number;
}

export interface VenueSnapshot {
  readonly account: AccountState;
  readonly markets: Readonly<Record<string, VenueMarket>>;
  readonly orders: readonly RestingOrder[];
  /** Unix seconds the snapshot describes. */
  readonly at: number;
}

export interface PlaceResult {
  readonly ok: boolean;
  /** Transaction hash (EVM) or signature (Solana). */
  readonly txHash?: string;
  readonly orderId?: bigint;
  /** Base quantity filled in this transaction. */
  readonly filled: bigint;
  /** Named pool error, when the venue rejected the order. */
  readonly errorName?: string;
  readonly error?: string;
  /** True when the outcome is an ordinary market event (IOC found nothing, post-only would cross). */
  readonly benign?: boolean;
  /**
   * True when a failed result does not show that nothing was sent: a timeout, or a failure with no named pool
   * error. The order may still land, so its daily notional stays counted.
   */
  readonly uncertain?: boolean;
  /**
   * Set when the order went to the owner for signature without a clean pre-send simulation, whatever came of
   * it after. Velocity does that for a reduce-only order only, which the simulation does not hold back
   * (docs/SOLANA.md). One of the three verdict wordings: "Needs your OK: TX_NOT_SIMULATED" or
   * "Needs your OK: TX_SIMULATION_FAILED".
   */
  readonly simulation?: string;
}

export interface CancelResult {
  readonly ok: boolean;
  readonly txHash?: string;
  readonly error?: string;
  /** As on PlaceResult: the cancel went to the owner without a clean pre-send simulation. */
  readonly simulation?: string;
}

/**
 * A stop order the venue itself holds for the account. Claw Guard does not place these; an owner can have
 * them from the venue's own app. Listed so the guard can notice when the venue drops one.
 */
export interface VenueStopOrder {
  readonly id: string;
  readonly market: string;
  /** The position side it protects: a stop for a long sells when it fires. */
  readonly protects: 'long' | 'short';
  readonly trigger: bigint;
  readonly quantity: bigint;
}

/**
 * One row of the venue's liquidation waterfall that involves the account: the indexer's `LiquidationEvent`
 * (SDK `listLiquidations`), trimmed to what the close classifier reads. Addresses are lowercased.
 */
export interface VenueLiquidation {
  /** Waterfall stage as the indexer wrote it: PositionLiquidated, PositionTakenOver, AutoDeleveraged, ... */
  readonly kind: string;
  /** The liquidated account. */
  readonly account: string;
  /** Perp pool; null on account-scoped rows (AccountLiquidated). */
  readonly pool: string | null;
  /** The other side of the leg: the ADL counterparty, the takeover bidder, the transfer peer. Null when none. */
  readonly counterparty: string | null;
  /** Signed size of the leg, raw base units, when the row carries one. */
  readonly size: string | null;
  /** Unix seconds (block time). */
  readonly timestamp: number;
  /** Stages of one liquidation share it. */
  readonly txHash: string;
}

/** Best resting prices, raw (18 dp). Either side may be missing on an empty book. */
export interface BookTop {
  readonly bestBid?: bigint;
  readonly bestAsk?: bigint;
}

export interface Venue {
  readonly mode: VenueMode;
  /** The chain the addresses below belong to. Absent means evm. */
  readonly chain?: VenueChain | undefined;
  /** The account whose margin backs the orders (owner in linked mode; the user account on Velocity). */
  readonly account: string;
  /** The key that sends transactions (the bot key in linked mode; the delegate on Velocity). */
  readonly sender: string;
  snapshot(markets: readonly string[]): Promise<VenueSnapshot>;
  sizing(market: VenueMarket, intent: OrderIntent): Promise<VenueSizing>;
  place(market: VenueMarket, intent: OrderIntent): Promise<PlaceResult>;
  cancel(market: VenueMarket, order: RestingOrder): Promise<CancelResult>;
  /** Top of book, when the venue can read it. Used to price taker orders tightly. */
  bookTop?(market: VenueMarket): Promise<BookTop | undefined>;
  /** Stop orders the venue holds for the account, when the venue can list them. A read; it places nothing. */
  stops?(markets: readonly string[]): Promise<readonly VenueStopOrder[]>;
  /**
   * Liquidation, backstop and ADL rows that involve the account, newest first, when the venue can list them.
   * A read; it sends nothing. Used only to name who closed a position that went flat.
   */
  liquidations?(): Promise<readonly VenueLiquidation[]>;
  close(): Promise<void>;
}
