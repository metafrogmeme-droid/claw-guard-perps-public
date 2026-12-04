import { describe, expect, it } from 'vitest';

import {
  BENIGN_ERRORS,
  ORDER_TYPE_CODE,
  REFUSED_CHAIN_IDS,
  SimVenue,
  TOKYO_TESTNET,
  assertTestnetChainId,
  chainOf,
  displayName,
  errorName,
  errorText,
  farFutureNs,
  resolveNetwork,
  simMarkets,
  toVenueLiquidations,
  toVenueMarket,
  toVenueStops,
  TRIGGER_AT_OR_ABOVE,
  TRIGGER_AT_OR_BELOW,
  txUrl,
  type MarketRow,
  type StopRow,
  type VenueMarket,
} from '../src/venue/index.js';
import { BTC, NOW, intent } from './fixtures.js';

const USD = 10n ** 18n;
const row: MarketRow = {
  poolAddress: '0xABCDEF0000000000000000000000000000000001',
  marginBank: '0xABCDEF0000000000000000000000000000000002',
  baseDecimals: '8',
  tickSize: '100000000000000000',
  lotSize: '1000',
  minQuantity: '13000',
  markPrice: '77000000000000000000000',
  markPriceUpdatedAt: String(NOW - 30),
  initialMarginBps: '500',
};

describe('venue stop rows (read-only listing for the reconcile)', () => {
  const POOL = '0xABCDEF0000000000000000000000000000000001';
  const pools = new Map([[POOL.toLowerCase(), 'BTC-PERP']]);
  /** A pending reduce-only sell that fires at or below its trigger: a stop-loss for a long. */
  const longStop: StopRow = {
    id: '0xregistry_7',
    isBid: false,
    quantity: '260000',
    triggerPrice: (76_000n * USD).toString(),
    triggerOperator: TRIGGER_AT_OR_BELOW,
    status: 'PENDING',
    intent: 'reduceOnly',
    market: { poolAddress: POOL },
  };
  /** A pending reduce-only buy that fires at or above its trigger: a stop-loss for a short. */
  const shortStop: StopRow = {
    ...longStop,
    id: '0xregistry_8',
    isBid: true,
    triggerPrice: (79_000n * USD).toString(),
    triggerOperator: TRIGGER_AT_OR_ABOVE,
  };

  it('keeps a stop-loss for a long and for a short, with id, market, trigger and quantity', () => {
    expect(toVenueStops([longStop, shortStop], pools)).toEqual([
      {
        id: '0xregistry_7',
        market: 'BTC-PERP',
        protects: 'long',
        trigger: 76_000n * USD,
        quantity: 260_000n,
      },
      {
        id: '0xregistry_8',
        market: 'BTC-PERP',
        protects: 'short',
        trigger: 79_000n * USD,
        quantity: 260_000n,
      },
    ]);
    expect(TRIGGER_AT_OR_ABOVE).toBe(0);
    expect(TRIGGER_AT_OR_BELOW).toBe(1);
  });

  it('matches the pool address whatever its case, and takes bigint fields as they are', () => {
    const mixed: StopRow = { ...longStop, quantity: 0n, triggerPrice: 5n, market: { poolAddress: POOL } };
    expect(toVenueStops([mixed], pools)).toEqual([
      // quantity 0 is the venue's "whole position at the trigger"
      { id: '0xregistry_7', market: 'BTC-PERP', protects: 'long', trigger: 5n, quantity: 0n },
    ]);
    expect(toVenueStops([{ ...longStop, market: { poolAddress: POOL.toLowerCase() } }], pools)).toHaveLength(
      1,
    );
  });

  it('leaves out take-profits: the same sides with the other trigger direction', () => {
    const longTakeProfit: StopRow = { ...longStop, triggerOperator: TRIGGER_AT_OR_ABOVE };
    const shortTakeProfit: StopRow = { ...shortStop, triggerOperator: TRIGGER_AT_OR_BELOW };
    expect(toVenueStops([longTakeProfit, shortTakeProfit], pools)).toEqual([]);
  });

  it('leaves out stop-entries, rows whose intent the SDK does not know, and unknown trigger codes', () => {
    expect(toVenueStops([{ ...longStop, intent: 'opening' }], pools)).toEqual([]);
    expect(toVenueStops([{ ...longStop, intent: null }], pools)).toEqual([]);
    expect(toVenueStops([{ ...longStop, triggerOperator: 2 }], pools)).toEqual([]);
    expect(toVenueStops([{ ...shortStop, triggerOperator: 2 }], pools)).toEqual([]);
  });

  it('leaves out rows the venue no longer holds and pools outside the policy markets', () => {
    for (const status of ['TRIGGERED', 'TRIGGER_FAILED', 'CANCELLED', 'pending', '']) {
      expect(toVenueStops([{ ...longStop, status }], pools)).toEqual([]);
    }
    const other: StopRow = {
      ...longStop,
      market: { poolAddress: '0x00000000000000000000000000000000000000ff' },
    };
    expect(toVenueStops([other], pools)).toEqual([]);
    expect(toVenueStops([longStop], new Map())).toEqual([]);
    expect(toVenueStops([], pools)).toEqual([]);
  });
});

describe('liquidation rows', () => {
  // the shape client.listLiquidations serves (SDK LiquidationEvent); extra fields are ignored
  const sdkRow = {
    id: `0x${'12'.repeat(32)}_3`,
    chainId: 50383,
    account: '0x3C9650bb62e913c33F662D6De2F4C0C5C617a898',
    pool: '0x4181DD08E73BBCDD1BA3E615A18F6ABD941B94C0',
    kind: 'PositionLiquidated',
    size: '-14000',
    price: '77000000000000000000000',
    counterparty: null,
    penalty: null,
    badDebt: null,
    stageReached: null,
    timestamp: '1793000000',
    blockNumber: '39006738',
    txHash: `0x${'12'.repeat(32)}`,
  };

  it('lowercases addresses and reads the timestamp as seconds', () => {
    const adl = {
      ...sdkRow,
      kind: 'AutoDeleveraged',
      counterparty: '0x00000000000000000000000000000000005E1A7E',
    };
    expect(toVenueLiquidations([sdkRow, adl, { ...sdkRow, kind: 'AccountLiquidated', pool: null }])).toEqual([
      {
        kind: 'PositionLiquidated',
        account: '0x3c9650bb62e913c33f662d6de2f4c0c5c617a898',
        pool: '0x4181dd08e73bbcdd1ba3e615a18f6abd941b94c0',
        counterparty: null,
        size: '-14000',
        timestamp: NOW,
        txHash: sdkRow.txHash,
      },
      expect.objectContaining({
        kind: 'AutoDeleveraged',
        counterparty: '0x00000000000000000000000000000000005e1a7e',
      }),
      expect.objectContaining({ kind: 'AccountLiquidated', pool: null }),
    ]);
  });

  it('leaves out a row whose timestamp is not whole seconds', () => {
    expect(
      toVenueLiquidations([
        { ...sdkRow, timestamp: '' },
        { ...sdkRow, timestamp: '1.5' },
      ]),
    ).toEqual([]);
  });

  it('the sim venue records the row its liquidate() leaves, newest first', async () => {
    const sim = new SimVenue(simMarkets(NOW), { collateral: 10n ** 21n, now: () => NOW });
    sim.setPosition('BTC-PERP', 13_000n);
    sim.setPosition('ETH-PERP', -(4n * 10n ** 15n));
    const liq = sim.liquidate('BTC-PERP', 'PositionTakenOver', { at: NOW - 5 });
    const adl = sim.liquidate('ETH-PERP', 'AutoDeleveraged');
    const me = sim.account.toLowerCase();
    expect(liq).toMatchObject({ kind: 'PositionTakenOver', account: me, size: '-13000', timestamp: NOW - 5 });
    expect(liq.counterparty).not.toBe(me);
    expect(adl).toMatchObject({
      kind: 'AutoDeleveraged',
      counterparty: me,
      size: (4n * 10n ** 15n).toString(),
    });
    expect(adl.account).not.toBe(me);
    expect(sim.liquidate('SOL-PERP', 'AccountLiquidated')).toMatchObject({ pool: null, size: '0' });
    expect(sim.liquidate('BTC-PERP', 'AutoDeleveraged', { role: 'liquidated' })).toMatchObject({
      account: me,
      counterparty: expect.any(String) as unknown,
    });
    expect(sim.liquidate('BTC-PERP', 'PositionLiquidated').counterparty).toBeNull();
    expect((await sim.snapshot(['BTC-PERP', 'ETH-PERP'])).account.positions).toEqual({});
    const rows = await sim.liquidations();
    expect(rows.map((r) => r.kind)).toEqual([
      'PositionLiquidated',
      'AutoDeleveraged',
      'AccountLiquidated',
      'AutoDeleveraged',
      'PositionTakenOver',
    ]);
    expect(new Set(rows.map((r) => r.txHash)).size).toBe(5);
  });
});

describe('map', () => {
  it('names and order codes', () => {
    expect(displayName('BTC/USDso:USDso')).toBe('BTC-PERP');
    expect(ORDER_TYPE_CODE).toEqual({ limit: 0, ioc: 2, post_only: 3 });
    expect(farFutureNs(0)).toBe(BigInt(50 * 365 * 24 * 3600) * 1_000_000_000n);
  });
  it('uses the live mark stamped now when priceable', () => {
    const m = toVenueMarket('BTC-PERP', row, { priceable: true, markPrice: 77_890n * USD }, NOW);
    expect(m.markPrice).toBe(77_890n * USD);
    expect(m.markUpdatedAt).toBe(NOW);
    expect(m.pool).toBe(row.poolAddress.toLowerCase());
    expect(m.initialMarginBps).toBe(500);
    expect(m.baseDecimals).toBe(8);
  });
  it('falls back to the row mark and its timestamp', () => {
    for (const live of [undefined, { priceable: false }, { priceable: true, markPrice: 0n }]) {
      const m = toVenueMarket('BTC-PERP', row, live, NOW);
      expect(m.markPrice).toBe(77_000n * USD);
      expect(m.markUpdatedAt).toBe(NOW - 30);
    }
  });
  it('treats missing row marks as unknown', () => {
    const m = toVenueMarket(
      'X',
      { ...row, markPrice: null, markPriceUpdatedAt: null, initialMarginBps: null },
      undefined,
      NOW,
    );
    expect(m.markPrice).toBe(0n);
    expect(m.markUpdatedAt).toBe(0);
    expect(m.initialMarginBps).toBe(0);
  });
});

describe('errors', () => {
  it('reads errorName through causes', () => {
    expect(errorName({ cause: { cause: { errorName: 'PostOnlyWouldCross' } } })).toBe('PostOnlyWouldCross');
  });
  it('maps known selectors and keeps unknown ones', () => {
    expect(errorName({ data: '0x3a23d825' })).toBe('InsufficientCollateral');
    expect(errorName({ data: '0x12345678deadbeef' })).toBe('0x12345678');
  });
  it('reads names out of messages', () => {
    expect(errorName(new Error('The contract function reverted with the following reason:\nFooBar'))).toBe(
      'FooBar',
    );
    expect(errorName({ shortMessage: 'error MaxThing(uint256)' })).toBe('MaxThing');
    expect(errorName({ message: 'x ImmediateOrCancelNoFill y' })).toBe('ImmediateOrCancelNoFill');
    expect(errorName({ message: 'nothing' })).toBeUndefined();
    expect(errorName('str')).toBeUndefined();
    const loop: { cause?: unknown } = {};
    loop.cause = loop;
    expect(errorName(loop)).toBeUndefined();
  });
  it('texts', () => {
    expect(errorText(new Error('m'))).toBe('m');
    expect(errorText(Object.assign(new Error('long'), { shortMessage: 'short' }))).toBe('short');
    expect(errorText(42)).toBe('42');
    expect(BENIGN_ERRORS.has('PostOnlyWouldCross')).toBe(true);
  });
});

describe('network', () => {
  it('is Tokyo testnet only', () => {
    expect(resolveNetwork({}).chainId).toBe(50383);
    expect(resolveNetwork({ NETWORK: 'hideki', RPC_URL: 'http://x' }).rpcUrl).toBe('http://x');
    expect(() => resolveNetwork({ NETWORK: 'mainnet' })).toThrow(/Tokyo testnet only/);
    expect(REFUSED_CHAIN_IDS.has(5031)).toBe(true);
    expect(() => {
      assertTestnetChainId(5031, TOKYO_TESTNET);
    }).toThrow(/mainnet/);
    expect(() => {
      assertTestnetChainId(1, TOKYO_TESTNET);
    }).toThrow(/expected Tokyo/);
    expect(() => {
      assertTestnetChainId(50383, TOKYO_TESTNET);
    }).not.toThrow();
    expect(chainOf(TOKYO_TESTNET).id).toBe(50383);
    expect(txUrl(TOKYO_TESTNET, '0xab')).toBe('https://explorer.testnet.somnia.network/tokyo/tx/0xab');
  });

  it('refuses Somnia mainnet ids 5031 and 50321 by name, and still allows Tokyo testnet 50383', () => {
    expect(REFUSED_CHAIN_IDS.has(5031)).toBe(true);
    expect(REFUSED_CHAIN_IDS.has(50321)).toBe(true);
    expect(REFUSED_CHAIN_IDS.has(50383)).toBe(false);
    expect(() => {
      assertTestnetChainId(5031, TOKYO_TESTNET);
    }).toThrow(/chain 5031 \(Somnia mainnet, Global L1\), a refused mainnet chain id/);
    expect(() => {
      assertTestnetChainId(50321, TOKYO_TESTNET);
    }).toThrow(/chain 50321 \(Somnia Tokyo mainnet\), a refused mainnet chain id/);
    expect(() => {
      assertTestnetChainId(50321, TOKYO_TESTNET);
    }).toThrow(/runs on Tokyo testnet 50383 only/);
    expect(() => {
      assertTestnetChainId(50383, TOKYO_TESTNET);
    }).not.toThrow();
  });
});

const SIM_BTC: VenueMarket = {
  ...BTC,
  markUpdatedAt: NOW,
  pool: '0x0000000000000000000000000000000000000b7c',
  marginBank: '0x0000000000000000000000000000000000000ba7',
  initialMarginBps: 500,
};
const mk = (collateral = 100n * USD) => new SimVenue([SIM_BTC], { collateral, now: () => NOW, seed: 7 });
const MARK = BTC.markPrice;
const Q = 13000n; // ~10.1 USD

describe('SimVenue', () => {
  it('rests a passive post-only and fills it when the mark crosses', async () => {
    const v = mk();
    const r = await v.place(SIM_BTC, { ...intent, price: MARK - 100n * USD });
    expect(r.ok).toBe(true);
    expect(r.orderId).toBe(1n);
    expect((await v.snapshot(['BTC-PERP'])).orders).toEqual([{ market: 'BTC-PERP', orderId: 1n }]);
    v.setMark('BTC-PERP', MARK - 200n * USD);
    const s = await v.snapshot(['BTC-PERP', 'NOPE']);
    expect(s.orders).toHaveLength(0);
    expect(s.account.positions['BTC-PERP']).toBe(Q);
    expect(Object.keys(s.markets)).toEqual(['BTC-PERP']);
    expect(v.fills).toHaveLength(1);
  });
  it('rejects a crossing post-only and a non-crossing IOC as benign', async () => {
    const v = mk();
    const a = await v.place(SIM_BTC, { ...intent, price: MARK + 10n * USD });
    expect(a).toMatchObject({ ok: false, errorName: 'PostOnlyWouldCross', benign: true });
    const b = await v.place(SIM_BTC, { ...intent, orderType: 'ioc', price: MARK - 10n * USD });
    expect(b).toMatchObject({ ok: false, errorName: 'ImmediateOrCancelNoFill', benign: true });
  });
  it('fills a crossing IOC at the mark and books PnL on close', async () => {
    const v = mk();
    const r = await v.place(SIM_BTC, { ...intent, orderType: 'ioc', price: MARK + 50n * USD });
    expect(r).toMatchObject({ ok: true, filled: Q });
    expect(r.txHash).toMatch(/^0x[0-9a-f]{64}$/);
    v.setMark('BTC-PERP', MARK + 1000n * USD);
    expect(v.equity()).toBeGreaterThan(100n * USD);
    const c = await v.place(SIM_BTC, {
      ...intent,
      side: 'short',
      orderType: 'ioc',
      price: MARK,
      reduceOnly: true,
    });
    expect(c.ok).toBe(true);
    const s = await v.snapshot(['BTC-PERP']);
    expect(s.account.positions['BTC-PERP']).toBeUndefined();
    expect(s.account.equity).toBe(100n * USD + (Q * 1000n * USD) / 10n ** 8n);
  });
  it('handles flips, adds and partial closes', async () => {
    const v = mk(1000n * USD);
    await v.place(SIM_BTC, { ...intent, orderType: 'limit', price: MARK + USD, quantity: 2n * Q });
    await v.place(SIM_BTC, { ...intent, orderType: 'limit', price: MARK + USD, quantity: Q });
    await v.place(SIM_BTC, { ...intent, side: 'short', orderType: 'limit', price: MARK - USD, quantity: Q });
    expect((await v.snapshot([])).account.positions['BTC-PERP']).toBe(2n * Q);
    await v.place(SIM_BTC, {
      ...intent,
      side: 'short',
      orderType: 'limit',
      price: MARK - USD,
      quantity: 3n * Q,
    });
    expect((await v.snapshot([])).account.positions['BTC-PERP']).toBe(-Q);
    // resting ask fills when the mark rises through it
    const ask = await v.place(SIM_BTC, { ...intent, side: 'short', price: MARK + 5n * USD });
    expect(ask.orderId).toBeDefined();
    v.setMark('BTC-PERP', MARK + 10n * USD);
    expect((await v.snapshot([])).account.positions['BTC-PERP']).toBe(-2n * Q);
  });
  it('checks grid and minimum size', async () => {
    const v = mk();
    expect((await v.place(SIM_BTC, { ...intent, price: MARK - 1n })).errorName).toBe('InvalidPrice');
    expect((await v.place(SIM_BTC, { ...intent, price: 0n })).errorName).toBe('InvalidPrice');
    expect((await v.place(SIM_BTC, { ...intent, quantity: Q + 1n })).errorName).toBe('InvalidQuantity');
    expect((await v.place(SIM_BTC, { ...intent, quantity: 1000n })).errorName).toBe('InvalidQuantity');
  });
  it('enforces initial margin and reports sizing', async () => {
    const v = mk(USD); // 1 USD at 5% imf supports ~20 USD notional
    const s = await v.sizing(SIM_BTC, intent);
    expect(s.priceable).toBe(true);
    expect(s.placeable).toBe(true);
    expect(s.maxQuantity % SIM_BTC.lotSize).toBe(0n);
    const big = await v.place(SIM_BTC, { ...intent, orderType: 'ioc', price: MARK, quantity: 100n * Q });
    expect(big.errorName).toBe('InsufficientCollateral');
    const tiny = mk(USD / 10n);
    const t = await tiny.sizing(SIM_BTC, { ...intent, price: 0n });
    expect(t).toMatchObject({ placeable: false, limitedBy: 'collateral' });
    const broke = mk(0n);
    expect((await broke.sizing(SIM_BTC, intent)).maxQuantity).toBe(0n);
  });
  it('is not priceable with a stale mark', async () => {
    const v = new SimVenue([{ ...SIM_BTC, markUpdatedAt: NOW - 600 }], { collateral: USD, now: () => NOW });
    expect(await v.sizing(SIM_BTC, intent)).toEqual({ priceable: false, placeable: false, maxQuantity: 0n });
    expect(v.mode).toBe('sim');
    expect(v.account).toBe(v.sender);
  });
  it('cancels', async () => {
    const v = mk();
    const r = await v.place(SIM_BTC, { ...intent, price: MARK - 100n * USD });
    const id = r.orderId ?? 0n;
    expect((await v.cancel(SIM_BTC, { market: 'BTC-PERP', orderId: id })).ok).toBe(true);
    expect((await v.cancel(SIM_BTC, { market: 'BTC-PERP', orderId: id })).ok).toBe(false);
    await v.close();
  });
  it('walks marks deterministically on the tick grid', () => {
    const a = mk();
    const b = mk();
    for (let i = 0; i < 20; i++) {
      a.step();
      b.step();
    }
    const ma = a.market('BTC-PERP').markPrice;
    expect(ma).toBe(b.market('BTC-PERP').markPrice);
    expect(ma % SIM_BTC.tickSize).toBe(0n);
    expect(() => a.market('NOPE')).toThrow(/unknown market/);
    const low = new SimVenue([{ ...SIM_BTC, markPrice: SIM_BTC.tickSize }], {
      collateral: 0n,
      now: () => NOW,
    });
    for (let i = 0; i < 30; i++) low.step(5000);
    expect(low.market('BTC-PERP').markPrice).toBeGreaterThan(0n);
  });
});
