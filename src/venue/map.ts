// Pure conversions between dreamDEX rows (markets, stop orders, liquidations) and the types the guard works with.
import type { OrderType } from '../gate/types.js';
import type { VenueLiquidation, VenueMarket, VenueStopOrder } from './types.js';

/** dreamDEX ORDER_TYPE codes: 0 limit, 2 IOC ("market"), 3 post-only. */
export const ORDER_TYPE_CODE: Readonly<Record<OrderType, number>> = { limit: 0, ioc: 2, post_only: 3 };

/** Fail closed: only exactly "long" is a bid and only exactly "short" is an ask. Anything else throws. */
export function isBidSide(side: unknown): boolean {
  if (side === 'long') return true;
  if (side === 'short') return false;
  throw new Error(
    `refusing order: side must be "long" or "short", got ${typeof side === 'string' ? `"${side.slice(0, 40)}"` : typeof side}`,
  );
}

/** Fail closed: an order type without a venue code throws instead of sending a default. */
export function orderTypeCode(t: unknown): number {
  if (t === 'limit' || t === 'ioc' || t === 'post_only') return ORDER_TYPE_CODE[t];
  throw new Error(
    `refusing order: unknown order type ${typeof t === 'string' ? `"${t.slice(0, 40)}"` : typeof t}`,
  );
}

/** "BTC/USDso:USDso" -> "BTC-PERP". */
export function displayName(symbol: string): string {
  return `${symbol.split('/')[0] ?? symbol}-PERP`;
}

export interface MarketRow {
  readonly poolAddress: string;
  readonly marginBank: string;
  readonly baseDecimals: number | string;
  readonly tickSize: string | bigint;
  readonly lotSize: string | bigint;
  readonly minQuantity: string | bigint;
  readonly markPrice?: string | bigint | null;
  readonly markPriceUpdatedAt?: string | number | null;
  readonly initialMarginBps?: string | number | null;
}

export interface LiveMark {
  readonly priceable: boolean;
  readonly markPrice?: bigint;
}

/**
 * Build the gate's view of a market. The indexer row's mark lags the chain, so when the pool's own health
 * snapshot is priceable its mark is used and stamped `now` (the pool will act on that number). Otherwise the
 * row's mark and its own timestamp are kept, and the gate's staleness rule decides.
 */
export function toVenueMarket(
  name: string,
  row: MarketRow,
  live: LiveMark | undefined,
  now: number,
): VenueMarket {
  const useLive = live?.priceable === true && live.markPrice !== undefined && live.markPrice > 0n;
  const rowMark = row.markPrice === null || row.markPrice === undefined ? 0n : BigInt(row.markPrice);
  const rowAt =
    row.markPriceUpdatedAt === null || row.markPriceUpdatedAt === undefined
      ? 0
      : Number(row.markPriceUpdatedAt);
  return {
    market: name,
    pool: row.poolAddress.toLowerCase(),
    marginBank: row.marginBank.toLowerCase(),
    baseDecimals: Number(row.baseDecimals),
    tickSize: BigInt(row.tickSize),
    lotSize: BigInt(row.lotSize),
    minQuantity: BigInt(row.minQuantity),
    markPrice: useLive ? (live.markPrice ?? 0n) : rowMark,
    markUpdatedAt: useLive ? now : rowAt,
    initialMarginBps: Number(row.initialMarginBps ?? 0),
  };
}

/** The SDK's resting-order expiry: fifty years out, in nanoseconds. */
export function farFutureNs(nowSec: number): bigint {
  return BigInt(nowSec + 50 * 365 * 24 * 3600) * 1_000_000_000n;
}

/** The fields of a dreamDEX perp stop-order row (SDK `PerpStopOrder`) that the guard reads. */
export interface StopRow {
  /** Row id, `${registry}_${orderId}`. */
  readonly id: string;
  /** True = the order placed when it fires buys. */
  readonly isBid: boolean;
  /** Raw base units. 0 means the whole position at the trigger. */
  readonly quantity: string | bigint;
  /** Mark price at which it fires, raw. */
  readonly triggerPrice: string | bigint;
  /** 0 = fires at or above the trigger, 1 = at or below. */
  readonly triggerOperator: number;
  /** PENDING while the venue holds it. */
  readonly status: string;
  /** "reduceOnly", "opening", or null when the SDK does not know the registry's value. */
  readonly intent: string | null;
  readonly market: { readonly poolAddress: string };
}

/** dreamDEX stop trigger operators. */
export const TRIGGER_AT_OR_ABOVE = 0;
export const TRIGGER_AT_OR_BELOW = 1;

/**
 * The stop-losses among an account's stop-order rows, for the host-side reconcile.
 *
 * Kept: a row the venue still holds (PENDING) that can only reduce (intent "reduceOnly") and fires against
 * the position: a sell at or below its trigger protects a long, a buy at or above its trigger protects a
 * short. Left out: take-profits (the same sides with the other operator), stop-entries (intent "opening"),
 * rows whose intent the SDK does not know, rows in any other state, and pools that are not in
 * `marketByPool`. A row that is left out is not watched, so it can never turn the local stop on.
 *
 * `marketByPool` maps a lowercased pool address to the market name the policy uses.
 */
export function toVenueStops(
  rows: readonly StopRow[],
  marketByPool: ReadonlyMap<string, string>,
): VenueStopOrder[] {
  const out: VenueStopOrder[] = [];
  for (const r of rows) {
    if (r.status !== 'PENDING' || r.intent !== 'reduceOnly') continue;
    const market = marketByPool.get(r.market.poolAddress.toLowerCase());
    if (market === undefined) continue;
    let protects: VenueStopOrder['protects'];
    if (!r.isBid && r.triggerOperator === TRIGGER_AT_OR_BELOW) protects = 'long';
    else if (r.isBid && r.triggerOperator === TRIGGER_AT_OR_ABOVE) protects = 'short';
    else continue;
    out.push({
      id: r.id,
      market,
      protects,
      trigger: BigInt(r.triggerPrice),
      quantity: BigInt(r.quantity),
    });
  }
  return out;
}

/** The fields of an SDK `LiquidationEvent` row that the close classifier reads. */
export interface LiquidationRow {
  readonly kind: string;
  readonly account: string;
  readonly pool: string | null;
  readonly counterparty: string | null;
  readonly size: string | null;
  /** Unix seconds, as the indexer serves it (a decimal string). */
  readonly timestamp: string;
  readonly txHash: string;
}

/**
 * Indexer liquidation rows as the guard reads them: addresses lowercased, the timestamp a number. A row whose
 * timestamp is not a whole number of seconds is left out, so it can never be matched to a close by accident.
 */
export function toVenueLiquidations(rows: readonly LiquidationRow[]): VenueLiquidation[] {
  const out: VenueLiquidation[] = [];
  for (const r of rows) {
    if (!/^\d+$/.test(r.timestamp)) continue;
    out.push({
      kind: r.kind,
      account: r.account.toLowerCase(),
      pool: r.pool === null ? null : r.pool.toLowerCase(),
      counterparty: r.counterparty === null ? null : r.counterparty.toLowerCase(),
      size: r.size,
      timestamp: Number(r.timestamp),
      txHash: r.txHash,
    });
  }
  return out;
}
