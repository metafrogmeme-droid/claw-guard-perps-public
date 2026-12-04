// Velocity units against app units. App: price 18 dp per whole base asset, quantity in the market's base
// decimals. Velocity: price 1e6, base 1e9, quote 1e6, margin ratios 1e4. Conversions are exact or refused.
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { notional, parseDecimal } from '../src/gate/units.js';
import {
  fromVenueBase,
  fromVenuePrice,
  fromVenueQuote,
  oraclePriceToApp,
  toVenueBase,
  toVenuePrice,
  toVenueQuote,
  VELOCITY_BASE_DECIMALS,
  VELOCITY_MARGIN_PRECISION,
  VELOCITY_PRICE_DECIMALS,
  VELOCITY_QUOTE_DECIMALS,
} from '../src/venue/velocity-units.js';

const U64_MAX = 2n ** 64n - 1n;

describe('pinned decimals', () => {
  it('pins what the Velocity SDK constants say (BASE 1e9, PRICE 1e6, QUOTE 1e6, MARGIN 1e4)', () => {
    expect(VELOCITY_BASE_DECIMALS).toBe(9);
    expect(VELOCITY_PRICE_DECIMALS).toBe(6);
    expect(VELOCITY_QUOTE_DECIMALS).toBe(6);
    expect(VELOCITY_MARGIN_PRECISION).toBe(10_000);
  });
});

describe('price', () => {
  it('converts whole and fractional prices exactly', () => {
    expect(toVenuePrice(parseDecimal('91.394077', 18) ?? 0n)).toBe(91_394_077n);
    expect(toVenuePrice(10n ** 18n)).toBe(1_000_000n);
    expect(fromVenuePrice(91_394_077n)).toBe(parseDecimal('91.394077', 18));
    expect(fromVenuePrice(1n)).toBe(10n ** 12n);
  });

  it('refuses a price finer than 1e-6, zero, negative, or too large for a u64', () => {
    expect(toVenuePrice(10n ** 18n + 1n)).toBeUndefined();
    expect(toVenuePrice(10n ** 12n - 1n)).toBeUndefined();
    expect(toVenuePrice(0n)).toBeUndefined();
    expect(toVenuePrice(-(10n ** 18n))).toBeUndefined();
    expect(toVenuePrice((U64_MAX + 1n) * 10n ** 12n)).toBeUndefined();
    expect(toVenuePrice(U64_MAX * 10n ** 12n)).toBe(U64_MAX);
  });

  it('round-trips every venue price (property)', () => {
    fc.assert(
      fc.property(fc.bigInt({ min: 1n, max: U64_MAX }), (v) => {
        expect(toVenuePrice(fromVenuePrice(v))).toBe(v);
      }),
    );
  });

  it('round-trips an app price exactly when it converts at all (property)', () => {
    fc.assert(
      fc.property(fc.bigInt({ min: 1n, max: 10n ** 30n }), (app) => {
        const v = toVenuePrice(app);
        if (v === undefined) {
          expect(app % 10n ** 12n !== 0n || app / 10n ** 12n > U64_MAX).toBe(true);
        } else {
          expect(fromVenuePrice(v)).toBe(app);
        }
      }),
    );
  });
});

describe('base quantity', () => {
  it('is the same number when the market is pinned at 9 decimals', () => {
    expect(toVenueBase(100_000_000n, 9)).toBe(100_000_000n);
    expect(fromVenueBase(-1_000_000_000n)).toBe(-1_000_000_000n);
  });

  it('refuses any other base decimals: a quantity scaled for another market is not converted', () => {
    for (const d of [0, 6, 8, 10, 18]) expect(toVenueBase(100_000_000n, d)).toBeUndefined();
  });

  it('refuses zero, negative and more than a u64', () => {
    expect(toVenueBase(0n, 9)).toBeUndefined();
    expect(toVenueBase(-1n, 9)).toBeUndefined();
    expect(toVenueBase(U64_MAX + 1n, 9)).toBeUndefined();
    expect(toVenueBase(U64_MAX, 9)).toBe(U64_MAX);
  });

  it('round-trips (property)', () => {
    fc.assert(
      fc.property(fc.bigInt({ min: 1n, max: U64_MAX }), (q) => {
        const v = toVenueBase(q, VELOCITY_BASE_DECIMALS);
        expect(v).toBe(q);
        expect(fromVenueBase(v ?? 0n)).toBe(q);
      }),
    );
  });
});

describe('quote amounts', () => {
  it('scales 1e6 to 18 dp, keeping the sign', () => {
    expect(fromVenueQuote(1_000_000n)).toBe(10n ** 18n);
    expect(fromVenueQuote(-190_000_000n)).toBe(-190n * 10n ** 18n);
    expect(fromVenueQuote(0n)).toBe(0n);
  });

  it('converts back only when exact', () => {
    expect(toVenueQuote(10n ** 18n)).toBe(1_000_000n);
    expect(toVenueQuote(-(10n ** 12n))).toBe(-1n);
    expect(toVenueQuote(10n ** 12n + 1n)).toBeUndefined();
  });

  it('round-trips (property)', () => {
    fc.assert(
      fc.property(fc.bigInt({ min: -(10n ** 30n), max: 10n ** 30n }), (q) => {
        expect(toVenueQuote(fromVenueQuote(q))).toBe(q);
      }),
    );
  });
});

describe('oracle price (signed integer with an exponent)', () => {
  it('reads the devnet SOL feed value', () => {
    // PythLazer account read from devnet on 2 Dec 2026: price 9139407795, exponent -8 = 91.39407795 USD
    expect(oraclePriceToApp(9_139_407_795n, -8)).toBe(parseDecimal('91.39407795', 18));
    expect(oraclePriceToApp(7_662_028_978_031n, -8)).toBe(parseDecimal('76620.28978031', 18));
    expect(oraclePriceToApp(5n, 0)).toBe(5n * 10n ** 18n);
  });

  it('is undefined for a zero or negative price and for an exponent it cannot represent exactly', () => {
    expect(oraclePriceToApp(0n, -8)).toBeUndefined();
    expect(oraclePriceToApp(-1n, -8)).toBeUndefined();
    expect(oraclePriceToApp(1n, -19)).toBeUndefined();
    expect(oraclePriceToApp(1n, 13)).toBeUndefined();
    expect(oraclePriceToApp(1n, 1.5)).toBeUndefined();
  });
});

describe('the gate sees the same notional the venue does', () => {
  it('0.1 SOL at 91 USD is 9.1 USD on both sides', () => {
    const appPrice = fromVenuePrice(91_000_000n);
    const appQty = fromVenueBase(100_000_000n);
    expect(notional(appPrice, appQty, VELOCITY_BASE_DECIMALS)).toBe(parseDecimal('9.1', 18));
    // venue side: base (1e9) * price (1e6) / 1e9 = quote (1e6)
    expect(fromVenueQuote((100_000_000n * 91_000_000n) / 10n ** 9n)).toBe(parseDecimal('9.1', 18));
  });

  it('holds for any size and price on the venue grid (property)', () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: 1n, max: 10n ** 15n }),
        fc.bigInt({ min: 1n, max: 10n ** 12n }),
        (base, price) => {
          const venueQuote = (base * price) / 10n ** 9n;
          const app = notional(fromVenuePrice(price), fromVenueBase(base), VELOCITY_BASE_DECIMALS);
          // the app keeps 12 more decimals, so it is never below the venue's rounded-down quote
          expect(app >= fromVenueQuote(venueQuote)).toBe(true);
          expect(app - fromVenueQuote(venueQuote) < 10n ** 12n).toBe(true);
        },
      ),
    );
  });
});
