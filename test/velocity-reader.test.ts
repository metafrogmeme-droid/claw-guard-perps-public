// The live reader, offline: it decodes the Velocity accounts recorded from devnet on 2 Dec 2026
// (test/fixtures/solana/devnet-accounts.ts) and hand-built user accounts, served by an in-memory RPC.
// Then the whole path end to end: reader, adapter, guard, a throwaway key made in the test, and the bytes
// the fake node receives. Nothing touches a network.
import { generateKeyPairSync, verify } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { decodeMessage } from '../src/chain/solana/message.js';
import { GuardedSender } from '../src/chain/solana/sender.js';
import { signerFromSeed } from '../src/chain/solana/signer.js';
import {
  ACCOUNT,
  accountDiscriminator,
  decodeLiquidationEvent,
  decodeOracle,
  eventDiscriminator,
  RpcVelocityReader,
  VelocityAccountError,
} from '../src/chain/solana/velocity-reader.js';
import { classifyFlat } from '../src/guard/external-close.js';
import { VelocityVenue } from '../src/venue/velocity.js';
import { DEVNET_ACCOUNTS, DEVNET_STATE_ADDRESS, RECORDED_AT } from './fixtures/solana/devnet-accounts.js';
import { ONE_SOL, USD } from './fixtures/solana/market.js';
import {
  ACCOUNT_DISC,
  FakeRpc,
  LIQUIDATION_EVENT_DISC,
  liquidationLog,
  oracleBytes,
  userAccountBytes,
  userStatsBytes,
  VELOCITY,
} from './fixtures/solana/rpc.js';
import { b58, cancelData, hex, key, placeData, PLAIN_ORDER, unb58 } from './fixtures/solana/wire.js';

const SOL_MARKET = 'FDejXbUrSy6zayBCL5xuk2SXLHZgr8ppfFTLcHbyJorY';
const SOL_ORACLE = '2k3UHX6ehRFzx5fTVvbL6FwXhMjkucjJDL9MuVKLo8TV';
const BTC_MARKET = '7s5WRWA3GahueLNfNb8bbVnHnxCssK5YjGCR3wP6Aa1t';
const QUOTE_MARKET = '2QpHj5vzgCdWaGM2KSoGtYJWeSkx24cMyzUDHDrucvRc';
const QUOTE_ORACLE = 'Dai8hT1YRBBm5rBSJUSKcdR11psM55LVAkshbypfC4k4';

const owner = key('owner');
const delegate = key('delegate');
const USER = b58(key('user-account'));
/** 3,398.22 dUSDT as a scaled balance, as seen on a devnet account. */
const SCALED = 3_398_222_118_590n;
/** The quote market's cumulative deposit interest on 2 Dec 2026 (1e10 precision). */
const INTEREST = 10_000_000_234n;

function rig(over?: Parameters<typeof userAccountBytes>[0]) {
  const rpc = FakeRpc.devnet();
  rpc.put(
    USER,
    userAccountBytes(
      over ?? {
        authority: owner,
        delegate,
        spot: [{ marketIndex: 0, scaledBalance: SCALED }],
        perp: [{ marketIndex: 0, baseAssetAmount: -1_000_000_000n, quoteAssetAmount: 93_994_668n }],
        nextOrderId: 272,
        subAccountId: 6,
      },
    ),
  );
  return { rpc, reader: new RpcVelocityReader(rpc) };
}

describe('discriminators', () => {
  it('derives the account and event discriminators the IDL lists', () => {
    for (const [name, want] of Object.entries(ACCOUNT_DISC)) {
      expect(Buffer.from(accountDiscriminator(name)).toString('hex'), name).toBe(want);
    }
    expect(Buffer.from(eventDiscriminator('LiquidationRecord')).toString('hex')).toBe(LIQUIDATION_EVENT_DISC);
  });

  it('knows the account sizes the IDL layout adds up to', () => {
    expect(ACCOUNT).toMatchObject({
      user: { size: 4496 },
      userStats: { size: 240 },
      perpMarket: { size: 1560 },
      spotMarket: { size: 1064 },
      state: { size: 1752 },
      pythLazerOracle: { size: 48 },
    });
    // the recorded accounts have exactly these sizes
    for (const a of DEVNET_ACCOUNTS) {
      const size = { PerpMarket: 1560, SpotMarket: 1064, Oracle: 48 }[a.kind];
      expect(a.data.length / 2, a.address).toBe(size);
    }
  });
});

describe('markets, from the recorded devnet accounts', () => {
  it('decodes the three perp markets with their names, grid and margin ratios', async () => {
    const { reader } = rig();
    const markets = await reader.markets();
    expect(markets.map((m) => [m.index, m.name])).toEqual([
      [0, 'SOL-PERP'],
      [1, 'BTC-PERP'],
      [2, 'ETH-PERP'],
    ]);
    expect(markets[0]).toEqual({
      index: 0,
      name: 'SOL-PERP',
      address: SOL_MARKET,
      oracle: SOL_ORACLE,
      stepSize: 100_000n,
      tickSize: 10n,
      minOrderSize: 100_000n,
      marginRatioInitial: 2000,
      marginRatioMaintenance: 500,
      // the oracle account: 9139407795 x 10^-8, published 1793759647.2 s
      oraclePrice: 91_394_077n,
      oracleUpdatedAt: 1_793_759_647,
      active: true,
    });
    expect(markets[1]).toMatchObject({
      address: BTC_MARKET,
      stepSize: 100_000n,
      tickSize: 100_000n,
      marginRatioInitial: 500,
      marginRatioMaintenance: 200,
      oraclePrice: 76_620_289_780n,
    });
    expect(markets[2]).toMatchObject({
      name: 'ETH-PERP',
      stepSize: 1_000_000n,
      tickSize: 10_000n,
      oraclePrice: 2_253_538_114n,
    });
    // on 2 Dec the devnet feeds were four weeks old: the gate's mark-age rule will see that
    expect(RECORDED_AT - (markets[0]?.oracleUpdatedAt ?? 0)).toBeGreaterThan(27 * 86_400);
  });

  it('finds the market accounts once, then reads them and their oracles by address', async () => {
    const { rpc, reader } = rig();
    await reader.markets();
    await reader.markets();
    expect(rpc.calls.filter((c) => c === 'getProgramAccounts')).toHaveLength(1);
    expect(rpc.calls.filter((c) => c === 'getAccounts')).toHaveLength(4);
  });

  it('falls back to the price the market stored when the oracle account cannot be read as one', async () => {
    const { rpc, reader } = rig();
    rpc.accounts.delete(SOL_ORACLE);
    const [sol] = await reader.markets();
    expect(sol).toMatchObject({ oraclePrice: 91_394_077n, oracleUpdatedAt: 1_796_142_888 });
    // an account at that address that is not an oracle of this program is not believed either
    rpc.put(SOL_ORACLE, oracleBytes(1n, -8, 1n), b58(key('another-program')));
    expect((await reader.markets())[0]?.oraclePrice).toBe(91_394_077n);
  });

  it('reads a fresh oracle account over the stored price', async () => {
    const { rpc, reader } = rig();
    rpc.put(SOL_ORACLE, oracleBytes(10_012_345_678n, -8, 1_796_170_000_500_000n));
    expect((await reader.markets())[0]).toMatchObject({
      oraclePrice: 100_123_456n,
      oracleUpdatedAt: 1_796_170_000,
    });
    rpc.put(SOL_ORACLE, oracleBytes(95n, 0, 1_796_170_000_000_000n));
    expect((await reader.markets())[0]?.oraclePrice).toBe(95_000_000n);
  });

  it('does not take a price from an oracle account with no usable one', () => {
    const info = (data: Uint8Array) => ({ owner: VELOCITY, data, executable: false, lamports: 1n });
    expect(decodeOracle(info(oracleBytes(0n, -8, 1n)))).toBeUndefined();
    expect(decodeOracle(info(oracleBytes(-5n, -8, 1n)))).toBeUndefined();
    expect(decodeOracle(info(oracleBytes(5n, -30, 1n)))).toBeUndefined();
    expect(decodeOracle(info(oracleBytes(5n, -12, 1n)))).toBeUndefined(); // rounds to zero at 1e6
    expect(decodeOracle(info(new Uint8Array(48)))).toBeUndefined();
    expect(decodeOracle(info(new Uint8Array(47)))).toBeUndefined();
    expect(decodeOracle(undefined)).toBeUndefined();
  });

  it('refuses a market account of another size, owner or type', async () => {
    const { rpc, reader } = rig();
    await reader.markets();
    const sol = rpc.accounts.get(SOL_MARKET);
    if (sol === undefined) throw new Error('fixture');
    rpc.put(SOL_MARKET, sol.data.subarray(0, 1559));
    await expect(reader.markets()).rejects.toThrow(VelocityAccountError);
    rpc.put(SOL_MARKET, sol.data, b58(key('another-program')));
    await expect(reader.markets()).rejects.toThrow(/not owned by the Velocity program/);
    const wrongType = Uint8Array.from(sol.data);
    wrongType.set(hex(ACCOUNT_DISC.SpotMarket));
    rpc.put(SOL_MARKET, wrongType);
    await expect(reader.markets()).rejects.toThrow(/not a PerpMarket account/);
    rpc.accounts.delete(SOL_MARKET);
    await expect(reader.markets()).rejects.toThrow(/does not exist/);
  });
});

describe('state and quote market', () => {
  it('finds the one state account and the quote spot market with its oracle', async () => {
    const { reader } = rig();
    expect(await reader.genesisHash()).toBe('EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG');
    expect(await reader.stateAddress()).toBe(DEVNET_STATE_ADDRESS);
    expect(await reader.stateAddress()).toBe(DEVNET_STATE_ADDRESS);
    expect(await reader.quoteMarket()).toEqual({ address: QUOTE_MARKET, oracle: QUOTE_ORACLE });
  });

  it('refuses to pick between two state accounts, or none', async () => {
    const two = rig();
    const state = two.rpc.accounts.get(DEVNET_STATE_ADDRESS);
    if (state === undefined) throw new Error('fixture');
    two.rpc.put(b58(key('second-state')), state.data);
    await expect(two.reader.stateAddress()).rejects.toThrow(/2 state accounts/);
    const none = rig();
    none.rpc.accounts.delete(DEVNET_STATE_ADDRESS);
    await expect(none.reader.stateAddress()).rejects.toThrow(/0 state accounts/);
  });

  it('leaves the oracle out for a quote market that names none, and needs a quote market', async () => {
    const { rpc, reader } = rig();
    const quote = rpc.accounts.get(QUOTE_MARKET);
    if (quote === undefined) throw new Error('fixture');
    const noOracle = Uint8Array.from(quote.data);
    noOracle.fill(0, 40, 72);
    rpc.put(QUOTE_MARKET, noOracle);
    expect(await reader.quoteMarket()).toEqual({ address: QUOTE_MARKET });
    const missing = rig();
    missing.rpc.accounts.delete(QUOTE_MARKET);
    await expect(missing.reader.quoteMarket()).rejects.toThrow(/no quote spot market/);
  });
});

describe('user account', () => {
  it('decodes owner, delegate, deposit, position and order id', async () => {
    const { reader } = rig();
    expect(await reader.user(USER)).toEqual({
      address: USER,
      authority: b58(owner),
      delegate: b58(delegate),
      subAccountId: 6,
      status: 0,
      nextOrderId: 272,
      // scaled balance x cumulative interest / 1e13: 3,398.222198 dUSDT
      quoteBalance: (SCALED * INTEREST) / 10n ** 13n,
      perpPositions: [{ marketIndex: 0, baseAssetAmount: -1_000_000_000n, quoteAssetAmount: 93_994_668n }],
      openOrders: [],
      unmodelled: [],
    });
    expect((SCALED * INTEREST) / 10n ** 13n).toBe(3_398_222_198n);
  });

  it('lists open perp orders and skips filled, cancelled and empty slots', async () => {
    const { reader } = rig({
      authority: owner,
      delegate,
      orders: [
        {
          orderId: 5,
          marketIndex: 0,
          price: 90_000_000n,
          baseAssetAmount: 200_000_000n,
          filled: 50_000_000n,
        },
        {
          orderId: 6,
          marketIndex: 1,
          price: 77_000_000_000n,
          baseAssetAmount: 100_000n,
          short: true,
          reduceOnly: true,
        },
        { orderId: 3, marketIndex: 0, price: 1n, baseAssetAmount: 1n, status: 2 },
        { orderId: 4, marketIndex: 0, price: 1n, baseAssetAmount: 1n, status: 3 },
      ],
      status: 5,
    });
    const u = await reader.user(USER);
    expect(u.openOrders).toEqual([
      {
        orderId: 5,
        marketIndex: 0,
        direction: 'long',
        price: 90_000_000n,
        baseAssetAmount: 200_000_000n,
        baseAssetAmountFilled: 50_000_000n,
        reduceOnly: false,
      },
      {
        orderId: 6,
        marketIndex: 1,
        direction: 'short',
        price: 77_000_000_000n,
        baseAssetAmount: 100_000n,
        baseAssetAmountFilled: 0n,
        reduceOnly: true,
      },
    ]);
    expect(u.status).toBe(5);
    expect(u.quoteBalance).toBe(0n);
  });

  it.each([
    [
      'a spot balance in another market',
      { spot: [{ marketIndex: 1, scaledBalance: 5n }] },
      'a spot balance in market 1',
    ],
    [
      'a borrow of the quote asset',
      { spot: [{ marketIndex: 0, scaledBalance: 5n, borrow: true }] },
      'a borrow of the quote asset',
    ],
    [
      'open spot orders on a balance',
      { spot: [{ marketIndex: 0, scaledBalance: 5n, openOrders: 1 }] },
      'open spot orders in market 0',
    ],
    [
      'an isolated position',
      { perp: [{ marketIndex: 2, baseAssetAmount: 1n, quoteAssetAmount: 0n, isolatedScaledBalance: 9n }] },
      'an isolated or flagged position in market 2',
    ],
    [
      'a position flag',
      { perp: [{ marketIndex: 1, baseAssetAmount: 1n, quoteAssetAmount: 0n, positionFlag: 1 }] },
      'an isolated or flagged position in market 1',
    ],
    [
      'unsettled PnL with no position',
      { perp: [{ marketIndex: 1, baseAssetAmount: 0n, quoteAssetAmount: 7n }] },
      'unsettled PnL in market 1',
    ],
    [
      'an open spot order',
      { orders: [{ orderId: 1, marketIndex: 1, price: 1n, baseAssetAmount: 1n, marketType: 0 }] },
      'an open spot order in market 1',
    ],
    ['another pool', { poolId: 1 }, 'pool id 1'],
  ])('reports %s as unmodelled', async (_name, over, want) => {
    const { reader } = rig({ authority: owner, delegate, ...over });
    expect((await reader.user(USER)).unmodelled).toEqual([want]);
  });

  it('refuses an address that is not a key, an account that does not exist, and one that is not a user account', async () => {
    const { rpc, reader } = rig();
    await expect(reader.user('not-base58-0OIl')).rejects.toThrow(/base58/);
    await expect(reader.user(b58(key('nobody')))).rejects.toThrow(/does not exist/);
    await expect(reader.user(SOL_MARKET)).rejects.toThrow(/1560 bytes, expected 4496/);
    rpc.put(USER, userAccountBytes({ authority: owner, delegate }), b58(key('another-program')));
    await expect(reader.user(USER)).rejects.toThrow(/not owned/);
  });
});

describe('delegate transfer opt-in', () => {
  it('reads the owner flag from UserStats', async () => {
    const { rpc, reader } = rig();
    expect(await reader.delegateTransferOptIn(b58(owner))).toBeUndefined();
    rpc.put(b58(key('stats')), userStatsBytes(owner, 0));
    expect(await reader.delegateTransferOptIn(b58(owner))).toBe(false);
    rpc.put(b58(key('stats')), userStatsBytes(owner, 1));
    expect(await reader.delegateTransferOptIn(b58(owner))).toBe(true);
    expect(await reader.delegateTransferOptIn(b58(key('someone-else')))).toBeUndefined();
    expect(await reader.delegateTransferOptIn('not a key')).toBeUndefined();
  });
});

describe('liquidation records', () => {
  const liquidator = key('liquidator');

  it('decodes a perp liquidation, a bankruptcy and another kind of record', () => {
    const user = key('user-account');
    const bytes = (l: Parameters<typeof liquidationLog>[0]): Uint8Array =>
      Uint8Array.from(Buffer.from(liquidationLog(l).slice('Program data: '.length), 'base64'));
    expect(
      decodeLiquidationEvent(
        bytes({
          ts: 1_796_170_000,
          type: 0,
          user,
          liquidator,
          cancelledOrderIds: [7, 8],
          perpMarketIndex: 0,
          perpBaseAssetAmount: -1_000_000_000n,
        }),
        'sig',
      ),
    ).toEqual({
      ts: 1_796_170_000,
      kind: 'perp',
      user: USER,
      liquidator: b58(liquidator),
      marketIndex: 0,
      baseAssetAmount: -1_000_000_000n,
      signature: 'sig',
    });
    expect(
      decodeLiquidationEvent(bytes({ ts: 5, type: 4, user, liquidator, bankruptcyMarketIndex: 2 }), 'sig'),
    ).toEqual({
      ts: 5,
      kind: 'perp_bankruptcy',
      user: USER,
      liquidator: b58(liquidator),
      marketIndex: 2,
      signature: 'sig',
    });
    expect(decodeLiquidationEvent(bytes({ ts: 5, type: 1, user, liquidator }), 'sig')).toMatchObject({
      kind: 'other',
    });
    // another event, a short one, and one cut off in the middle
    expect(decodeLiquidationEvent(hex('0102030405060708aabb'), 'sig')).toBeUndefined();
    expect(decodeLiquidationEvent(hex('7f11'), 'sig')).toBeUndefined();
    expect(
      decodeLiquidationEvent(bytes({ ts: 5, type: 0, user, liquidator }).subarray(0, 150), 'sig'),
    ).toBeUndefined();
  });

  it('scans the latest transactions of the account and feeds the close classifier through the adapter', async () => {
    const { rpc, reader } = rig({
      authority: owner,
      delegate,
      spot: [{ marketIndex: 0, scaledBalance: SCALED }],
    });
    const now = 1_796_170_000;
    rpc.signatures = [
      { signature: 'liq', blockTime: now - 10, failed: false },
      { signature: 'failed', blockTime: now - 11, failed: true },
      { signature: 'plain', blockTime: now - 12, failed: false },
      { signature: 'gone', blockTime: undefined, failed: false },
    ];
    rpc.logs.set('liq', [
      'Program vELoC1audYbSYVRXn1vPaV8Axoa9oU6BYmNGZZBDZ1P invoke [1]',
      'Program data: AQIDBAUGBwg=',
      liquidationLog({
        ts: now - 10,
        type: 0,
        user: key('user-account'),
        liquidator,
        perpMarketIndex: 0,
        perpBaseAssetAmount: -1_000_000_000n,
      }),
    ]);
    rpc.logs.set('failed', [
      liquidationLog({ ts: now - 11, type: 0, user: key('user-account'), liquidator }),
    ]);
    rpc.logs.set('plain', ['Program log: Instruction: PlacePerpOrder']);
    const records = await reader.liquidations(USER);
    expect(records).toEqual([
      {
        ts: now - 10,
        kind: 'perp',
        user: USER,
        liquidator: b58(liquidator),
        marketIndex: 0,
        baseAssetAmount: -1_000_000_000n,
        signature: 'liq',
      },
    ]);

    const signer = signerFromSeed(delegate);
    const env = { CGP_SOLANA: '1' };
    rpc.put(
      USER,
      userAccountBytes({
        authority: owner,
        delegate: unb58(signer.address),
        spot: [{ marketIndex: 0, scaledBalance: SCALED }],
      }),
    );
    const sender = new GuardedSender({ env, rpc, signer, confirm: () => Promise.resolve(true) });
    const venue = await VelocityVenue.create({ env, reader, sender, userAccount: USER, now: () => now });
    const c = await classifyFlat(
      {
        account: venue.account,
        market: 'SOL-PERP',
        pool: SOL_MARKET,
        from: now - 60,
        to: now,
        closingSide: 'long',
      },
      { own: () => [], liquidations: () => venue.liquidations() },
    );
    expect(c).toMatchObject({ external: true, reason: 'liquidation' });
    expect(c.evidence).toMatchObject({ venueTxHash: 'liq', counterparty: b58(liquidator) });
  });
});

describe('end to end, offline: reader, adapter, guard, signature, send', () => {
  async function live(confirm: () => Promise<boolean> = () => Promise.resolve(true)) {
    // a throwaway key made here: never written anywhere, and the node it signs for is an object in this file
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const seed = new Uint8Array(privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(-32));
    const signer = signerFromSeed(seed);
    const pub = new Uint8Array(publicKey.export({ format: 'der', type: 'spki' }).subarray(-32));
    expect(signer.address).toBe(b58(pub));
    const rpc = FakeRpc.devnet();
    // fresh prices, so the numbers below are round: SOL 100
    rpc.put(SOL_ORACLE, oracleBytes(10_000_000_000n, -8, 1_796_170_000_000_000n));
    const account = {
      authority: owner,
      delegate: pub,
      spot: [{ marketIndex: 0, scaledBalance: 10n ** 12n }],
      nextOrderId: 41,
    };
    rpc.put(USER, userAccountBytes(account));
    const env = { CGP_SOLANA: '1' };
    const reader = new RpcVelocityReader(rpc);
    const sender = new GuardedSender({
      env,
      rpc,
      signer,
      confirm,
      attempts: 2,
      sleep: () => Promise.resolve(),
    });
    const venue = await VelocityVenue.create({
      env,
      reader,
      sender,
      userAccount: USER,
      now: () => 1_796_170_010,
    });
    return { rpc, venue, publicKey, pub, account };
  }

  it('places a post-only bid: the node receives one signature by the delegate over the guarded message', async () => {
    const { rpc, venue, publicKey, pub, account } = await live();
    const s = await venue.snapshot(['SOL-PERP']);
    const market = s.markets['SOL-PERP'];
    if (market === undefined) throw new Error('no market');
    expect(market.markPrice).toBe(100n * USD);
    // 1,000.000023 dUSDT (the quote amount is rounded down to 1e-6), as raw USD with 18 decimals
    expect(s.account.equity).toBe(((10n ** 12n * INTEREST) / 10n ** 13n) * 10n ** 12n);
    rpc.onSend = () => {
      rpc.put(
        USER,
        userAccountBytes({
          ...account,
          nextOrderId: 42,
          orders: [{ orderId: 41, marketIndex: 0, price: 99_000_000n, baseAssetAmount: 100_000_000n }],
        }),
      );
    };
    const r = await venue.place(market, {
      market: 'SOL-PERP',
      side: 'long',
      orderType: 'post_only',
      price: 99n * USD,
      quantity: ONE_SOL / 10n,
      reduceOnly: false,
      agent: 'test',
    });
    expect(r.ok).toBe(true);
    expect(r.orderId).toBe(41n);
    expect(rpc.sent).toHaveLength(1);
    const wire = rpc.sent[0] ?? new Uint8Array();
    expect(wire[0]).toBe(1); // one signature
    const signature = wire.subarray(1, 65);
    const message = wire.subarray(65);
    expect(r.txHash).toBe(b58(signature));
    expect(verify(null, message, publicKey, signature)).toBe(true);
    const d = decodeMessage(message);
    if (!d.ok) throw new Error(d.error);
    expect(d.message.accountKeys[0]).toBe(b58(pub));
    expect(d.message.instructions).toHaveLength(1);
    const ix = d.message.instructions[0];
    expect(Buffer.from(ix?.data ?? []).toString('hex')).toBe(
      Buffer.from(placeData({ ...PLAIN_ORDER, price: 99_000_000n })).toString('hex'),
    );
    // state, user, delegate, then oracles (SOL, quote), the quote spot market and the SOL perp market
    expect(ix?.accounts.map((i) => d.message.accountKeys[i])).toEqual([
      DEVNET_STATE_ADDRESS,
      USER,
      b58(pub),
      SOL_ORACLE,
      QUOTE_ORACLE,
      QUOTE_MARKET,
      SOL_MARKET,
    ]);
    // then a cancel of that order
    const c = await venue.cancel(market, { market: 'SOL-PERP', orderId: 41n });
    expect(c.ok).toBe(true);
    const second = decodeMessage((rpc.sent[1] ?? new Uint8Array()).subarray(65));
    if (!second.ok) throw new Error(second.error);
    expect(Buffer.from(second.message.instructions[0]?.data ?? []).toString('hex')).toBe(
      Buffer.from(cancelData(41)).toString('hex'),
    );
  });

  it('signs nothing without a yes', async () => {
    const { rpc, venue } = await live(() => Promise.resolve(false));
    const market = (await venue.snapshot(['SOL-PERP'])).markets['SOL-PERP'];
    if (market === undefined) throw new Error('no market');
    const r = await venue.place(market, {
      market: 'SOL-PERP',
      side: 'long',
      orderType: 'post_only',
      price: 99n * USD,
      quantity: ONE_SOL / 10n,
      reduceOnly: false,
      agent: 'test',
    });
    expect(r).toMatchObject({ ok: false, errorName: 'NotConfirmed' });
    expect(r.error).toContain('nothing was signed');
    expect(rpc.sent).toEqual([]);
  });
});
