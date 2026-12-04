// ETH-only one-shot preparation. Opt-in. SESSION_POLICY is not edited here.
//
// The order budget is 100 USDso of notional at the limit and at the mark. The size is the largest lot that
// stays inside both, and is skipped when that lot is below the venue minimum. Nothing here rounds up.
import { DEFAULT_COOLDOWN } from '../engine/cooldown.js';
import { DEFAULT_PROFIT_RULES } from '../engine/profit-rules.js';
import { evaluate, EMPTY_MEMORY } from '../gate/gate.js';
import { SESSION_POLICY, parsePolicy, type Policy } from '../gate/policy.js';
import type { AccountState, Decision, OrderIntent, VenueSizing } from '../gate/types.js';
import { floorToGrid, formatDecimal, notional, usd } from '../gate/units.js';
import { REFUSED_CHAIN_IDS, TOKYO_TESTNET } from '../venue/network.js';
import type { VenueMarket, VenueSnapshot } from '../venue/types.js';

export const ONESHOT_MARKET = 'ETH-PERP' as const;
/** Notional budget. Both the limit and the mark must come out at or under this. */
export const ONESHOT_BUDGET = usd('100');
export const ONESHOT_REST_SEC = 15 * 60;
export const ONESHOT_POLL_SEC = 5;
/** Same figure as the session profit rule. This path does not raise it. */
export const ONESHOT_SESSION_LOSS = DEFAULT_PROFIT_RULES.maxSessionLossUsd;

/**
 * The daily counter is on disk: an append-only file per UTC day, with the guard state file as a second copy.
 * Every process on this host counts into it. It is not loaded from the chain, and this path has no step that
 * writes it back to zero in order to free room.
 */
export const DAILY_COUNTER_NOTE =
  'The daily 400 USDso counter is an append-only file for this UTC day under runs/guard-state.days, with the guard state file as a second copy. It is not read from the chain. A restart does not return it to zero. A cancel does not give notional back. An uncertain send stays counted. A missing or unreadable day file or guard state file blocks a new opening order.';

/**
 * Pool expiry is a matcher skip (the SDK documents that an expired maker is walked past and not evicted).
 * Margin stays locked until a cancel. A paused host does not run the 1 USDso check or the cancel.
 */
export const EXPIRY_NOTE =
  'The order expiry is 15 minutes. After that the matcher can skip the order. The order and its locked margin stay until a cancel. If this host pauses, the 1 USDso stop and the cancel do not run until the process resumes, and a fill that already happened is still there. Expiry is not a flatten and it is not a loss limit.';

export const ONESHOT_POLICY: Policy = parsePolicy({
  ...SESSION_POLICY,
  markets: [ONESHOT_MARKET],
  pinnedBaseDecimals: { [ONESHOT_MARKET]: 18 },
  maxOrderNotionalUsd: '100',
  maxPositionNotionalUsd: '100',
  maxOpenOrders: 1,
});

/** Refusal when a caller hands the one-shot runner the session policy or any other cap set. */
export function policyMismatch(policy: Policy): string | undefined {
  if (policy.markets.length !== 1 || policy.markets[0] !== ONESHOT_MARKET)
    return 'one-shot policy must list ETH-PERP and no other market';
  if (policy.maxOrderNotionalUsd !== ONESHOT_BUDGET) return 'one-shot order cap must be 100 USDso';
  if (policy.maxPositionNotionalUsd !== ONESHOT_BUDGET) return 'one-shot position cap must be 100 USDso';
  if (policy.maxOpenOrders !== 1) return 'one-shot open-order cap must be 1';
  if (policy.needsOkAboveNotionalUsd !== usd('12')) return 'one-shot OK line must stay 12 USDso';
  if (policy.maxDailyNotionalUsd !== usd('400')) return 'one-shot daily cap must stay 400 USDso';
  if (policy.maxLeverage !== 2) return 'one-shot leverage must stay 2';
  if (policy.killSwitch.maxDrawdownBps !== 200 || !policy.killSwitch.flattenPositions)
    return 'one-shot drawdown must stay 200 bps and flatten';
  if (ONESHOT_SESSION_LOSS !== usd('1')) return 'session loss must stay 1 USDso';
  if (DEFAULT_COOLDOWN.lossStreak !== 2 || DEFAULT_COOLDOWN.cooldownSec !== 600)
    return 'cooldown must stay 2 losses and 600 seconds';
  return undefined;
}

export interface PreflightFacts {
  readonly chainId: number;
  readonly now: number;
  readonly market: string;
  readonly snapshot: VenueSnapshot | undefined;
  /** Undefined when the anchored stop could not be read. */
  readonly onChainStop: boolean | undefined;
  /** True when a kill journal or the guard file says stop. Undefined when that could not be read. */
  readonly localStop: boolean | undefined;
}

/** Reasons to refuse before any order is built. Empty means the read is acceptable. */
export function preflight(f: PreflightFacts): string[] {
  const reasons: string[] = [];
  if (REFUSED_CHAIN_IDS.has(f.chainId)) reasons.push(`chain ${String(f.chainId)} is refused`);
  if (f.chainId !== TOKYO_TESTNET.chainId)
    reasons.push(`chain ${String(f.chainId)} is not Tokyo ${String(TOKYO_TESTNET.chainId)}`);
  if (f.market !== ONESHOT_MARKET) reasons.push(`market ${f.market} is not ${ONESHOT_MARKET}`);
  if (f.onChainStop === undefined) reasons.push('anchored stop could not be read');
  else if (f.onChainStop) reasons.push('anchored stop is on');
  if (f.localStop === undefined) reasons.push('local stop could not be read');
  else if (f.localStop) reasons.push('local kill switch is on');
  if (f.snapshot === undefined) {
    reasons.push('account snapshot is missing');
    return reasons;
  }
  const age = f.now - f.snapshot.at;
  if (age < 0 || age > ONESHOT_POLICY.maxMarkAgeSec)
    reasons.push(`snapshot is ${String(age)}s from now (limit ${String(ONESHOT_POLICY.maxMarkAgeSec)}s)`);
  for (const [name, qty] of Object.entries(f.snapshot.account.positions)) {
    if (qty !== 0n) reasons.push(`${name} position is open`);
  }
  if (f.snapshot.orders.length > 0) reasons.push(`${String(f.snapshot.orders.length)} open orders`);
  const eth = f.snapshot.markets[ONESHOT_MARKET];
  if (eth === undefined || eth.markPrice <= 0n) reasons.push('ETH-PERP mark is missing');
  else if (f.now - eth.markUpdatedAt > ONESHOT_POLICY.maxMarkAgeSec) reasons.push('ETH-PERP mark is stale');
  return reasons;
}

/** Post-only limit `offsetBps` away from the mark, on the tick grid. Bid rounds down, ask rounds up. */
export function limitFromMark(
  m: Pick<VenueMarket, 'tickSize'>,
  mark: bigint,
  offsetBps: number,
  bid: boolean,
): bigint {
  const raw = (mark * BigInt(10_000 + (bid ? -offsetBps : offsetBps))) / 10_000n;
  return bid ? floorToGrid(raw, m.tickSize) : floorToGrid(raw + m.tickSize - 1n, m.tickSize);
}

/**
 * Largest on-lot quantity whose notional at every `prices` entry is <= `cap` and whose size is at least the
 * venue minimum. Undefined when no such lot exists (the caller skips; it does not raise the cap).
 */
export function floorToBudget(
  m: Pick<VenueMarket, 'baseDecimals' | 'lotSize' | 'minQuantity'>,
  prices: readonly bigint[],
  cap: bigint,
): bigint | undefined {
  if (
    prices.length === 0 ||
    prices.some((p) => p <= 0n) ||
    m.lotSize <= 0n ||
    m.minQuantity <= 0n ||
    cap <= 0n
  )
    return undefined;
  const scale = 10n ** BigInt(m.baseDecimals);
  const strict = prices.reduce((a, b) => (a > b ? a : b));
  let qty = floorToGrid((cap * scale) / strict, m.lotSize);
  const over = (q: bigint): boolean => prices.some((p) => notional(p, q, m.baseDecimals) > cap);
  while (qty > 0n && over(qty)) qty -= m.lotSize;
  if (qty < m.minQuantity) return undefined;
  return qty;
}

export interface OrderCard {
  readonly market: typeof ONESHOT_MARKET;
  readonly side: 'long' | 'short';
  readonly limit: bigint;
  readonly quantity: bigint;
  readonly limitNotional: bigint;
  readonly markNotional: bigint;
  readonly mark: bigint;
  readonly offsetBps: number;
  readonly expireTimestampNs: bigint;
  readonly expiresAtSec: number;
}

export function orderCard(
  m: VenueMarket,
  side: 'long' | 'short',
  offsetBps: number,
  now: number,
): OrderCard | undefined {
  const bid = side === 'long';
  const limit = limitFromMark(m, m.markPrice, offsetBps, bid);
  if (bid ? limit >= m.markPrice : limit <= m.markPrice) return undefined;
  const quantity = floorToBudget(m, [limit, m.markPrice], ONESHOT_BUDGET);
  if (quantity === undefined) return undefined;
  const expiresAtSec = now + ONESHOT_REST_SEC;
  return {
    market: ONESHOT_MARKET,
    side,
    limit,
    quantity,
    limitNotional: notional(limit, quantity, m.baseDecimals),
    markNotional: notional(m.markPrice, quantity, m.baseDecimals),
    mark: m.markPrice,
    offsetBps,
    expireTimestampNs: BigInt(expiresAtSec) * 1_000_000_000n,
    expiresAtSec,
  };
}

export function cardIntent(card: OrderCard): OrderIntent {
  return {
    market: card.market,
    side: card.side,
    orderType: 'post_only',
    price: card.limit,
    quantity: card.quantity,
    reduceOnly: false,
    agent: 'oneshot',
    reason: `ETH one-shot ${card.side} ${String(card.offsetBps)} bps, budget 100`,
    expireTimestampNs: card.expireTimestampNs,
  };
}

export function formatOrderCard(card: OrderCard, decision: Decision): string {
  const px = (x: bigint): string => formatDecimal(x, 18);
  return [
    'ETH one-shot order, not yet sent.',
    `side ${card.side}`,
    `limit ${px(card.limit)}`,
    `quantity ${card.quantity.toString()} raw`,
    `limit notional ${px(card.limitNotional)} USDso`,
    `mark ${px(card.mark)}`,
    `mark notional ${px(card.markNotional)} USDso`,
    `offset ${String(card.offsetBps)} bps`,
    `expiry unix ${String(card.expiresAtSec)}`,
    `gate ${decision.verdict} ${decision.codes.join(',')}`,
    EXPIRY_NOTE,
    DAILY_COUNTER_NOTE,
  ].join('\n');
}

/** Preview against the account just read. The runner asks the owner even when this returns Allowed. */
export function previewCard(
  card: OrderCard,
  market: VenueMarket,
  account: AccountState,
  sizing: VenueSizing | undefined,
  now: number,
): Decision {
  return evaluate({
    intent: cardIntent(card),
    policy: ONESHOT_POLICY,
    market,
    account,
    memory: { ...EMPTY_MEMORY, day: new Date(now * 1000).toISOString().slice(0, 10) },
    sizing,
    now,
  });
}
