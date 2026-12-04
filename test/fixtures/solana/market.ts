// A Velocity-shaped market and a policy with health limits, shared by the liquidation and keeper tests.
import { DEMO_POLICY, parsePolicy, type PolicyInput } from '../../../src/gate/policy.js';
import type { AccountState, HealthFacts, MarketSpec } from '../../../src/gate/types.js';
import type { VenueMarket } from '../../../src/venue/types.js';
import { NOW } from '../../fixtures.js';

export const USD = 10n ** 18n;

/** SOL-PERP with the grid read from Velocity devnet on 2 Dec 2026 (step 0.0001, tick 0.00001 USD), mark 100 USD. */
export const SOL: MarketSpec = {
  market: 'SOL-PERP',
  baseDecimals: 9,
  tickSize: 10n ** 13n,
  lotSize: 100_000n,
  minQuantity: 100_000n,
  markPrice: 100n * USD,
  markUpdatedAt: NOW - 5,
};

/** One whole SOL in raw base units. */
export const ONE_SOL = 10n ** 9n;

export const HEALTH_POLICY_INPUT: PolicyInput = {
  ...DEMO_POLICY,
  markets: ['SOL-PERP'],
  pinnedBaseDecimals: { 'SOL-PERP': 9 },
  maxOrderNotionalUsd: '100000',
  maxDailyNotionalUsd: '1000000',
  maxPositionNotionalUsd: '100000',
  maxLeverage: 50,
  needsOkAboveNotionalUsd: '100000',
  needsOkForTaker: false,
  maxOrdersPerMinute: 12,
  killSwitch: { maxDrawdownBps: 9_000, flattenPositions: true },
  minHealth: 40,
  okHealth: 60,
  reduceAtHealth: 25,
};

export const healthPolicy = parsePolicy(HEALTH_POLICY_INPUT);

/** Maintenance margin 5% on SOL-PERP. */
export const MAINT_BPS = 500;

export function facts(
  collateralUsd: bigint,
  maintenanceUsd: bigint,
  over: Partial<HealthFacts> = {},
): HealthFacts {
  return {
    collateral: collateralUsd * USD,
    maintenance: maintenanceUsd * USD,
    maintenanceBps: { 'SOL-PERP': MAINT_BPS },
    flagged: false,
    ...over,
  };
}

/** An account holding `sol` whole SOL (signed) at the 100 USD mark, with the matching 5% maintenance. */
export function accountWith(
  sol: bigint,
  collateralUsd: bigint,
  over: Partial<HealthFacts> = {},
): AccountState {
  const abs = sol < 0n ? -sol : sol;
  const gross = abs * 100n * USD;
  return {
    equity: collateralUsd * USD,
    positions: sol === 0n ? {} : { 'SOL-PERP': sol * ONE_SOL },
    grossNotional: gross,
    openOrders: 0,
    health: { ...facts(collateralUsd, 0n), maintenance: (gross * BigInt(MAINT_BPS)) / 10_000n, ...over },
  };
}

/** The same market as a venue row for the simulated venue (10% initial margin). */
export const SOL_VENUE: VenueMarket = {
  ...SOL,
  pool: 'sim-sol-perp-market',
  marginBank: 'sim-velocity-state',
  initialMarginBps: 1000,
};
