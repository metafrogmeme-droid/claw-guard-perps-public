// Exact unit handling for Velocity perps, next to the app's own units (src/gate/units.ts).
//
// App (the gate, every policy and receipt): price is raw quote units per WHOLE base asset with 18 decimals;
// quantity is raw base units in the market's base decimals; USD amounts have 18 decimals.
// Velocity (SDK numeric constants, checked against devnet accounts on 2 Dec 2026):
//   - base amounts: 1e9 (BASE_PRECISION), for every perp market;
//   - prices: 1e6 (PRICE_PRECISION);
//   - quote amounts: 1e6 (QUOTE_PRECISION);
//   - margin ratios: 1e4 (MARGIN_PRECISION), so a ratio is already in bps.
// Every conversion is exact or refused (undefined). A price finer than 1e-6 or a quantity scaled with other
// decimals is not rounded into an order.

export const VELOCITY_BASE_DECIMALS = 9;
export const VELOCITY_PRICE_DECIMALS = 6;
export const VELOCITY_QUOTE_DECIMALS = 6;
export const VELOCITY_MARGIN_PRECISION = 10_000;

const APP_DECIMALS = 18;
const PRICE_SCALE = 10n ** BigInt(APP_DECIMALS - VELOCITY_PRICE_DECIMALS);
const QUOTE_SCALE = 10n ** BigInt(APP_DECIMALS - VELOCITY_QUOTE_DECIMALS);
const U64_MAX = 2n ** 64n - 1n;

/** App price (18 dp) to a Velocity price (1e6): positive, exact, and within a u64. */
export function toVenuePrice(app: bigint): bigint | undefined {
  if (app <= 0n || app % PRICE_SCALE !== 0n) return undefined;
  const v = app / PRICE_SCALE;
  return v > U64_MAX ? undefined : v;
}

export function fromVenuePrice(venue: bigint): bigint {
  return venue * PRICE_SCALE;
}

/**
 * App base quantity to a Velocity base amount. The market must be pinned at 9 base decimals: a quantity scaled
 * for any other number of decimals is refused, never rescaled.
 */
export function toVenueBase(app: bigint, baseDecimals: number): bigint | undefined {
  if (baseDecimals !== VELOCITY_BASE_DECIMALS) return undefined;
  return app <= 0n || app > U64_MAX ? undefined : app;
}

/** A Velocity base amount (signed for a position) in app base units: the same number at 9 decimals. */
export function fromVenueBase(venue: bigint): bigint {
  return venue;
}

/** A Velocity quote amount (1e6, signed) as raw USD with 18 decimals. */
export function fromVenueQuote(venue: bigint): bigint {
  return venue * QUOTE_SCALE;
}

export function toVenueQuote(app: bigint): bigint | undefined {
  return app % QUOTE_SCALE === 0n ? app / QUOTE_SCALE : undefined;
}

/**
 * An oracle price given as a signed integer and a decimal exponent (the feed account's own form) as an app
 * price. Undefined for a price that is not positive, or an exponent outside -18..12.
 */
export function oraclePriceToApp(price: bigint, exponent: number): bigint | undefined {
  if (price <= 0n || !Number.isInteger(exponent) || exponent < -APP_DECIMALS || exponent > 12)
    return undefined;
  return price * 10n ** BigInt(APP_DECIMALS + exponent);
}
