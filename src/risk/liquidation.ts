// Account health and distance to liquidation. Pure and chain-agnostic: it works on the margin facts a venue
// reports (HealthFacts), in raw USD with 18 decimals, and on the gate's own position and market types.
//
// Health is the share of collateral that the maintenance margin requirement leaves free, as a whole number
// 0-100: 100 means no requirement, 0 means at or past the line where the venue liquidates. It is rounded down
// (a venue that rounds to nearest can show one more).
//
// Projection after an intent, and its limits. The order is assumed to fill in full at the mark, with no fee and
// no change in collateral; only the maintenance requirement of this one market moves, by the change in
// position size times the mark times that market's maintenance ratio. Everything else the venue counted (other
// markets, resting orders) stays in the number it reported. The added requirement is rounded up. Two
// properties follow and are tested: a bigger opening never projects higher health, and an order that shrinks
// the position never projects lower health. A real fill away from the mark, a fee, or a size-dependent margin
// ratio can move health further than this estimate.
import { signedQty } from '../gate/gate.js';
import type { AccountState, HealthFacts, MarketSpec, OrderIntent } from '../gate/types.js';

const BPS = 10_000n;
const abs = (v: bigint): bigint => (v < 0n ? -v : v);

/** Health 0-100 from total collateral and the maintenance margin requirement. */
export function healthOf(collateral: bigint, maintenance: bigint): number {
  if (maintenance <= 0n && collateral >= 0n) return 100;
  if (collateral <= 0n || maintenance >= collateral) return 0;
  return Number(((collateral - maintenance) * 100n) / collateral);
}

/**
 * Whether the venue says the account is being liquidated or is bankrupt. The flag can come with the health
 * facts or on the account itself, so it is still seen when the venue reports no health.
 */
export function isFlagged(account: Pick<AccountState, 'flagged' | 'health'>): boolean {
  return account.flagged === true || account.health?.flagged === true;
}

/**
 * The uniform adverse move, in bps of gross exposure, that uses up the buffer between collateral and the
 * maintenance requirement. Rounded down, 0 at or past the line. Undefined with no exposure: nothing can move.
 * It ignores that the requirement itself shrinks as prices fall, so it reads slightly short.
 */
export function distanceToLiqBps(collateral: bigint, maintenance: bigint, gross: bigint): bigint | undefined {
  if (gross <= 0n) return undefined;
  const buffer = collateral - maintenance;
  if (buffer <= 0n) return 0n;
  return (buffer * BPS) / gross;
}

export interface ProjectionInput {
  readonly facts: HealthFacts | undefined;
  /** Signed position in this market before the order, raw base units. */
  readonly position: bigint;
  /** Gross notional of every open position before the order, raw USD. */
  readonly grossNotional: bigint;
  readonly market: Pick<MarketSpec, 'market' | 'baseDecimals' | 'markPrice'> | undefined;
  readonly intent: Pick<OrderIntent, 'side' | 'quantity'>;
}

export type Projection =
  | {
      readonly known: true;
      /** Health now. */
      readonly before: number;
      /** Health if the order fills in full at the mark. */
      readonly after: number;
      readonly maintenanceAfter: bigint;
      readonly distanceBeforeBps: bigint | undefined;
      readonly distanceAfterBps: bigint | undefined;
    }
  | { readonly known: false; readonly why: string };

const unknown = (why: string): Projection => ({ known: false, why });

/** a / b rounded toward positive infinity, for b > 0. */
function divUp(a: bigint, b: bigint): bigint {
  return a >= 0n ? (a + b - 1n) / b : a / b;
}

export function projectHealth(input: ProjectionInput): Projection {
  const { facts, position, market, intent } = input;
  if (facts === undefined) return unknown('the venue reports no account health');
  if (market === undefined) return unknown('the market is not listed');
  if (market.markPrice <= 0n) return unknown('no mark price');
  const ratio = facts.maintenanceBps[market.market];
  if (ratio === undefined) return unknown(`no maintenance margin ratio for ${market.market}`);
  if (!Number.isInteger(ratio) || ratio <= 0)
    return unknown(`maintenance margin ratio for ${market.market} is not a positive whole number of bps`);
  const scale = 10n ** BigInt(market.baseDecimals);
  const sizeChange = abs(position + signedQty(intent)) - abs(position);
  // one division, rounded up: the requirement is never understated, and a larger size never gives a smaller one
  const added = divUp(sizeChange * market.markPrice * BigInt(ratio), scale * BPS);
  const next = facts.maintenance + added;
  const maintenanceAfter = next > 0n ? next : 0n;
  const grossChange = (sizeChange * market.markPrice) / scale;
  const grossAfter = input.grossNotional + grossChange;
  return {
    known: true,
    before: healthOf(facts.collateral, facts.maintenance),
    after: healthOf(facts.collateral, maintenanceAfter),
    maintenanceAfter,
    distanceBeforeBps: distanceToLiqBps(facts.collateral, facts.maintenance, input.grossNotional),
    distanceAfterBps: distanceToLiqBps(facts.collateral, maintenanceAfter, grossAfter),
  };
}
