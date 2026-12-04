// The keeper: what to do about account health right now. Pure: (policy, account, markets) -> step. The engine
// runs the step (Engine.keep): reduces go through the gate like any other order, a kill trips the kill switch.
//
//   the venue flags the account, or health is 0        -> kill switch (cancel, reduce to flat, block openings)
//   health unknown, or at or above reduceAtHealth      -> nothing
//   health below reduceAtHealth                        -> one reduce-only order
// The flag comes first: it trips the kill switch also when the venue reports no health.
//
// The reduce is on the position with the largest maintenance share and is sized to the smallest on-lot
// quantity that brings projected health back up to minHealth, so the next tick does not fire again. It is never
// below the market's minimum size, and it takes the whole position when the remainder would be too small to
// close later. There is no code path here that builds an order that is not a reduce.
import { isReducing } from '../gate/gate.js';
import type { Policy } from '../gate/policy.js';
import type { AccountState, HealthFacts, MarketSpec, OrderIntent } from '../gate/types.js';
import { deviationBps, notional } from '../gate/units.js';
import { exitBandBps, exitPrice, reducibleQuantity } from '../killswitch/killswitch.js';
import { healthOf, isFlagged, projectHealth } from './liquidation.js';

export type KeeperStep =
  | { readonly action: 'none'; readonly why: string; readonly health?: number }
  | {
      readonly action: 'reduce';
      readonly health: number;
      /** The health the reduce is sized to restore (the policy's minHealth). */
      readonly target: number;
      readonly intents: readonly OrderIntent[];
      readonly why: string;
    }
  | { readonly action: 'kill'; readonly reason: string; readonly health?: number };

const abs = (v: bigint): bigint => (v < 0n ? -v : v);

interface Candidate {
  readonly name: string;
  readonly position: bigint;
  readonly market: MarketSpec;
  readonly share: bigint;
}

/** Positions that can be priced and sized, largest maintenance share first. */
function candidates(
  account: AccountState,
  facts: HealthFacts,
  markets: Readonly<Record<string, MarketSpec>>,
): Candidate[] {
  const out: Candidate[] = [];
  for (const [name, position] of Object.entries(account.positions)) {
    const market = markets[name];
    const ratio = facts.maintenanceBps[name];
    if (position === 0n || market === undefined || ratio === undefined || ratio <= 0) continue;
    if (market.markPrice <= 0n || market.tickSize <= 0n) continue;
    const share = notional(market.markPrice, abs(position), market.baseDecimals) * BigInt(Math.trunc(ratio));
    out.push({ name, position, market, share });
  }
  return out.sort((a, b) =>
    a.share === b.share ? a.name.localeCompare(b.name) : a.share > b.share ? -1 : 1,
  );
}

/** The smallest on-lot quantity, between the minimum size and `full`, whose projected health reaches `target`. */
function sizeFor(c: Candidate, account: AccountState, target: number, full: bigint): bigint {
  const { market, position } = c;
  const side = position > 0n ? 'short' : 'long';
  const reaches = (quantity: bigint): boolean => {
    const p = projectHealth({
      facts: account.health,
      position,
      grossNotional: account.grossNotional,
      market,
      intent: { side, quantity },
    });
    return p.known && p.after >= target;
  };
  if (!reaches(full)) return full;
  // lots: projected health never falls as the reduce grows, so a bisection finds the first size that reaches it
  const lot = market.lotSize;
  let lo = (market.minQuantity + lot - 1n) / lot;
  let hi = full / lot;
  while (lo < hi) {
    const mid = (lo + hi) / 2n;
    if (reaches(mid * lot)) hi = mid;
    else lo = mid + 1n;
  }
  const quantity = lo * lot;
  // a remainder that is neither zero, nor under one lot, nor a placeable size could never be closed: take it all
  const rest = abs(position) - quantity;
  return rest >= lot && rest < market.minQuantity ? full : quantity;
}

function reduceFor(
  c: Candidate,
  account: AccountState,
  policy: Policy,
  target: number,
  health: number,
  agent: string,
): OrderIntent | undefined {
  const { market, position } = c;
  const full = reducibleQuantity(position, market);
  if (full === undefined) return undefined;
  const quantity = sizeFor(c, account, target, full);
  const sell = position > 0n;
  const price = exitPrice(market.markPrice, market.tickSize, sell, exitBandBps(policy));
  if (price <= 0n || deviationBps(price, market.markPrice) > BigInt(policy.maxPriceDeviationBps))
    return undefined;
  const intent: OrderIntent = {
    market: c.name,
    side: sell ? 'short' : 'long',
    orderType: 'ioc',
    price,
    quantity,
    reduceOnly: true,
    agent,
    reason: `keeper: health ${String(health)} is below ${String(policy.reduceAtHealth)}`,
  };
  // the same check the gate makes: an order that would not shrink the position is never returned
  return isReducing(position, intent) ? intent : undefined;
}

export function keeperStep(
  policy: Policy,
  account: AccountState,
  markets: Readonly<Record<string, MarketSpec>>,
  agent = 'keeper',
): KeeperStep {
  const line = policy.reduceAtHealth;
  if (line === undefined) return { action: 'none', why: 'the policy sets no reduceAtHealth' };
  const facts = account.health;
  if (isFlagged(account)) {
    const reason = 'keeper: the venue says the account is being liquidated';
    return facts === undefined
      ? { action: 'kill', reason }
      : { action: 'kill', health: healthOf(facts.collateral, facts.maintenance), reason };
  }
  if (facts === undefined) return { action: 'none', why: 'account health is unknown' };
  const health = healthOf(facts.collateral, facts.maintenance);
  if (health === 0) return { action: 'kill', health, reason: 'keeper: account health 0' };
  if (health >= line)
    return { action: 'none', health, why: `health ${String(health)} is at or above ${String(line)}` };
  const target = policy.minHealth ?? line;
  for (const c of candidates(account, facts, markets)) {
    const intent = reduceFor(c, account, policy, target, health, agent);
    if (intent !== undefined) {
      return {
        action: 'reduce',
        health,
        target,
        intents: [intent],
        why: `health ${String(health)} is below ${String(line)}; reducing ${c.name} toward health ${String(target)}`,
      };
    }
  }
  return {
    action: 'none',
    health,
    why: `health ${String(health)} is below ${String(line)}, but no position can be given a reducing order`,
  };
}
