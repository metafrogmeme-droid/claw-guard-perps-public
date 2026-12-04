// The Velocity devnet adapter on fixtures: a delegate (linked bot key) that can trade but not withdraw.
// No network, no key: the reader and the sender are in-memory, and what the adapter asks the sender to sign
// is compared byte for byte with the independent encoder in test/fixtures/solana/wire.ts.
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { privateKeyToAccount } from 'viem/accounts';
import { describe, expect, it } from 'vitest';

import { decodeMessage } from '../src/chain/solana/message.js';
import { guardTransaction } from '../src/chain/solana/txguard.js';
import { VELOCITY_PROGRAM_ID } from '../src/chain/solana/velocity-ix.js';
import { Engine } from '../src/engine/engine.js';
import { policyHash } from '../src/gate/policy.js';
import type { OrderIntent } from '../src/gate/types.js';
import { classifyFlat } from '../src/guard/external-close.js';
import { Journal } from '../src/receipts/journal.js';
import { healthOf } from '../src/risk/liquidation.js';
import { timedVenue } from '../src/runtime/timeout.js';
import { VelocityVenue, type BuildInput } from '../src/venue/velocity.js';
import { NOW, openLedger } from './fixtures.js';
import { healthPolicy, ONE_SOL, USD } from './fixtures/solana/market.js';
import {
  ADDR,
  FixtureReader,
  FixtureSender,
  MAINNET_GENESIS,
  marketViews,
  SOLANA_ON,
  userView,
} from './fixtures/solana/velocity.js';
import {
  b58,
  buildMessage,
  cancelData,
  key,
  placeData,
  PLAIN_ORDER,
  PROGRAMS,
  tokenTransfer,
  unb58,
} from './fixtures/solana/wire.js';

// anvil test key 0 (public, allowlisted in .gitleaks.toml): signs receipts only
const signer = privateKeyToAccount('0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80');

async function rig(
  over: { reader?: FixtureReader; sender?: FixtureSender; build?: (i: BuildInput) => Uint8Array } = {},
) {
  const reader = over.reader ?? new FixtureReader();
  const sender = over.sender ?? new FixtureSender();
  const venue = await VelocityVenue.create({
    env: SOLANA_ON,
    reader,
    sender,
    userAccount: ADDR.user,
    now: () => NOW,
    ...(over.build === undefined ? {} : { build: over.build }),
  });
  return { reader, sender, venue };
}

const bid = (over: Partial<OrderIntent> = {}): OrderIntent => ({
  market: 'SOL-PERP',
  side: 'long',
  orderType: 'post_only',
  price: 99n * USD,
  quantity: ONE_SOL / 10n,
  reduceOnly: false,
  agent: 'test',
  ...over,
});

function onlyInstruction(message: Uint8Array) {
  const d = decodeMessage(message);
  if (!d.ok) throw new Error(d.error);
  expect(d.message.instructions).toHaveLength(1);
  const ix = d.message.instructions[0];
  if (ix === undefined) throw new Error('no instruction');
  return {
    program: d.message.accountKeys[ix.programIdIndex],
    accounts: ix.accounts.map((i) => d.message.accountKeys[i]),
    data: ix.data,
    payer: d.message.accountKeys[0],
    blockhash: d.message.recentBlockhash,
  };
}

describe('create', () => {
  it('is a linked bot key on Solana: account is the user account, sender is the delegate', async () => {
    const { venue } = await rig();
    expect(venue.mode).toBe('linked-bot-key');
    expect(venue.chain).toBe('solana');
    expect(venue.account).toBe(ADDR.user);
    expect(venue.sender).toBe(ADDR.delegate);
    expect(venue.owner).toBe(ADDR.owner);
  });

  it('refuses while CGP_SOLANA is off, before reading anything', async () => {
    const reader = new FixtureReader();
    for (const env of [{}, { CGP_SOLANA: 'yes' }, { CGP_SOLANA: '0' }]) {
      await expect(
        VelocityVenue.create({
          env,
          reader,
          sender: new FixtureSender(),
          userAccount: ADDR.user,
          now: () => NOW,
        }),
      ).rejects.toThrow(/Solana support is off/);
    }
    expect(reader.calls).toEqual([]);
  });

  it('refuses mainnet and unknown clusters before reading the account', async () => {
    for (const genesis of [MAINNET_GENESIS, b58(key('some-other-cluster'))]) {
      const reader = new FixtureReader();
      reader.genesis = genesis;
      await expect(rig({ reader })).rejects.toThrow(/devnet/);
      expect(reader.calls).toEqual(['genesisHash']);
    }
  });

  it('refuses unless our key is the delegate of that account, and not its owner', async () => {
    await expect(
      rig({ reader: new FixtureReader(userView({ delegate: b58(key('someone-else')) })) }),
    ).rejects.toThrow(/delegate/);
    await expect(rig({ sender: new FixtureSender(ADDR.owner) })).rejects.toThrow(/delegate/);
    await expect(rig({ reader: new FixtureReader(userView({ authority: ADDR.delegate })) })).rejects.toThrow(
      /owner/,
    );
  });

  it('refuses two markets with the same name', async () => {
    const [sol, btc] = marketViews();
    if (sol === undefined || btc === undefined) throw new Error('fixture');
    await expect(
      rig({ reader: new FixtureReader(userView(), [sol, { ...btc, name: 'SOL-PERP' }]) }),
    ).rejects.toThrow(/SOL-PERP/);
  });
});

describe('snapshot', () => {
  it('maps markets to app units (price 18 dp, base 9 dp) with the on-chain name as the key', async () => {
    const { venue } = await rig();
    const s = await venue.snapshot(['SOL-PERP', 'BTC-PERP', 'DOGE-PERP']);
    expect(Object.keys(s.markets)).toEqual(['SOL-PERP', 'BTC-PERP']);
    expect(s.markets['SOL-PERP']).toEqual({
      market: 'SOL-PERP',
      pool: ADDR.solMarket,
      marginBank: ADDR.state,
      baseDecimals: 9,
      tickSize: 10n ** 13n,
      lotSize: 100_000n,
      minQuantity: 100_000n,
      markPrice: 100n * USD,
      markUpdatedAt: NOW - 5,
      initialMarginBps: 2000,
    });
    expect(s.markets['BTC-PERP']?.markPrice).toBe(76_000n * USD);
    expect(s.at).toBe(NOW);
  });

  it('reads collateral, positions and health facts', async () => {
    const { venue } = await rig();
    const { account, orders } = await venue.snapshot(['SOL-PERP']);
    // 1,000 deposited; long 2 SOL bought at 95, now 100: +10
    expect(account.equity).toBe(1010n * USD);
    expect(account.positions).toEqual({ 'SOL-PERP': 2n * ONE_SOL });
    expect(account.grossNotional).toBe(200n * USD);
    expect(account.openOrders).toBe(0);
    expect(orders).toEqual([]);
    expect(account.health).toEqual({
      collateral: 1010n * USD,
      maintenance: 10n * USD,
      maintenanceBps: { 'SOL-PERP': 500, 'BTC-PERP': 200 },
      flagged: false,
    });
    expect(healthOf(1010n * USD, 10n * USD)).toBe(99);
  });

  it('lists resting perp orders', async () => {
    const reader = new FixtureReader(
      userView({
        openOrders: [
          {
            orderId: 5,
            marketIndex: 0,
            direction: 'long',
            price: 99_000_000n,
            baseAssetAmount: 100_000_000n,
            baseAssetAmountFilled: 0n,
            reduceOnly: false,
          },
          {
            orderId: 6,
            marketIndex: 1,
            direction: 'short',
            price: 77_000_000_000n,
            baseAssetAmount: 100_000n,
            baseAssetAmountFilled: 0n,
            reduceOnly: false,
          },
        ],
      }),
    );
    const { venue } = await rig({ reader });
    const s = await venue.snapshot(['SOL-PERP']);
    expect(s.orders).toEqual([
      { market: 'SOL-PERP', orderId: 5n },
      { market: 'BTC-PERP', orderId: 6n },
    ]);
    expect(s.account.openOrders).toBe(2);
  });

  it('flags an account that is being liquidated or bankrupt, not one in reduce-only', async () => {
    for (const [status, flagged] of [
      [1, true],
      [2, true],
      [3, true],
      [4, false],
      [0, false],
    ] as const) {
      const { venue } = await rig({ reader: new FixtureReader(userView({ status })) });
      expect((await venue.snapshot(['SOL-PERP'])).account.health?.flagged).toBe(flagged);
    }
  });

  it('gives no health when the account holds something the estimate does not model', async () => {
    const { venue } = await rig({
      reader: new FixtureReader(userView({ unmodelled: ['spot balance in market 1'] })),
    });
    const s = await venue.snapshot(['SOL-PERP']);
    expect(s.account.health).toBeUndefined();
    expect('health' in s.account).toBe(false);
    expect(venue.healthNote()).toContain('spot balance in market 1');
  });

  it('gives no health when a held position has no price or sits in an unknown market', async () => {
    const [sol, btc] = marketViews();
    if (sol === undefined || btc === undefined) throw new Error('fixture');
    const noPrice = await rig({ reader: new FixtureReader(userView(), [{ ...sol, oraclePrice: 0n }, btc]) });
    expect((await noPrice.venue.snapshot(['SOL-PERP'])).account.health).toBeUndefined();
    const stray = await rig({
      reader: new FixtureReader(
        userView({ perpPositions: [{ marketIndex: 9, baseAssetAmount: 1n, quoteAssetAmount: 0n }] }),
      ),
    });
    expect((await stray.venue.snapshot(['SOL-PERP'])).account.health).toBeUndefined();
  });
});

describe('sizing', () => {
  it('sizes an opening from free collateral at the initial margin ratio', async () => {
    const { venue } = await rig();
    const s = await venue.snapshot(['SOL-PERP']);
    const m = s.markets['SOL-PERP'];
    if (m === undefined) throw new Error('no market');
    // collateral 1010, initial margin in use 200 * 20% = 40: 970 free -> 4,850 USD -> 48.5 SOL at 100
    expect(await venue.sizing(m, bid({ price: 100n * USD }))).toEqual({
      priceable: true,
      placeable: true,
      maxQuantity: (97n * ONE_SOL) / 2n,
    });
  });

  it('sizes a reduce from the position', async () => {
    const { venue } = await rig();
    const m = (await venue.snapshot(['SOL-PERP'])).markets['SOL-PERP'];
    if (m === undefined) throw new Error('no market');
    const reduce = bid({ side: 'short', reduceOnly: true, orderType: 'ioc', quantity: ONE_SOL });
    expect(await venue.sizing(m, reduce)).toEqual({
      priceable: true,
      placeable: true,
      maxQuantity: 2n * ONE_SOL,
    });
  });

  it('cannot size an opening without a price or without health', async () => {
    const [sol, btc] = marketViews();
    if (sol === undefined || btc === undefined) throw new Error('fixture');
    const { venue } = await rig({ reader: new FixtureReader(userView({ unmodelled: ['a borrow'] })) });
    const m = (await venue.snapshot(['SOL-PERP'])).markets['SOL-PERP'];
    if (m === undefined) throw new Error('no market');
    expect(await venue.sizing(m, bid())).toEqual({ priceable: false, placeable: false, maxQuantity: 0n });
    const noCollateral = await rig({ reader: new FixtureReader(userView({ quoteBalance: 0n })) });
    const sized = await noCollateral.venue.sizing(m, bid());
    expect(sized).toMatchObject({
      priceable: true,
      placeable: false,
      maxQuantity: 0n,
      limitedBy: 'collateral',
    });
  });
});

describe('place', () => {
  it('builds the order, passes the guard, and hands the sender exactly the gated order', async () => {
    const { venue, reader, sender } = await rig();
    sender.onSend = () => {
      reader.userNow = userView({
        nextOrderId: 8,
        openOrders: [
          {
            orderId: 7,
            marketIndex: 0,
            direction: 'long',
            price: 99_000_000n,
            baseAssetAmount: 100_000_000n,
            baseAssetAmountFilled: 0n,
            reduceOnly: false,
          },
        ],
      });
    };
    const m = (await venue.snapshot(['SOL-PERP'])).markets['SOL-PERP'];
    if (m === undefined) throw new Error('no market');
    const r = await venue.place(m, bid());
    expect(r).toEqual({ ok: true, txHash: b58(key('signature-1')), orderId: 7n, filled: 0n });
    expect(sender.sent).toHaveLength(1);
    const sent = sender.sent[0];
    if (sent === undefined) throw new Error('nothing sent');
    const ix = onlyInstruction(sent.message);
    expect(ix.program).toBe(VELOCITY_PROGRAM_ID);
    expect(ix.payer).toBe(ADDR.delegate);
    expect(ix.blockhash).toBe(ADDR.blockhash);
    // state, user, authority, then read-only: oracle, quote spot market, perp market
    expect(ix.accounts).toEqual([
      ADDR.state,
      ADDR.user,
      ADDR.delegate,
      ADDR.solOracle,
      ADDR.quoteMarket,
      ADDR.solMarket,
    ]);
    expect(Buffer.from(ix.data).toString('hex')).toBe(
      Buffer.from(placeData({ ...PLAIN_ORDER, price: 99_000_000n })).toString('hex'),
    );
    // what the sender got passes the guard with the expectation it was given
    expect(guardTransaction(sent.message, sent.expectation).ok).toBe(true);
    expect(sent.expectation.action).toEqual({
      kind: 'place',
      order: {
        marketIndex: 0,
        direction: 'long',
        baseAssetAmount: 100_000_000n,
        price: 99_000_000n,
        reduceOnly: false,
        postOnly: true,
        maxTs: null,
      },
    });
    expect(sent.what).toContain('SOL-PERP');
  });

  it('sends an IOC reduce as a reduce-only limit order with a short expiry and reads the fill back', async () => {
    const { venue, reader, sender } = await rig();
    sender.onSend = () => {
      reader.userNow = userView({
        nextOrderId: 8,
        perpPositions: [{ marketIndex: 0, baseAssetAmount: 1_000_000_000n, quoteAssetAmount: -90_500_000n }],
      });
    };
    const m = (await venue.snapshot(['SOL-PERP'])).markets['SOL-PERP'];
    if (m === undefined) throw new Error('no market');
    const r = await venue.place(
      m,
      bid({ side: 'short', orderType: 'ioc', reduceOnly: true, quantity: ONE_SOL, price: (199n * USD) / 2n }),
    );
    expect(r).toEqual({ ok: true, txHash: b58(key('signature-1')), filled: ONE_SOL });
    const ix = onlyInstruction(sender.sent[0]?.message ?? new Uint8Array());
    expect(Buffer.from(ix.data).toString('hex')).toBe(
      Buffer.from(
        placeData({
          ...PLAIN_ORDER,
          direction: 1,
          reduceOnly: true,
          postOnly: 0,
          baseAssetAmount: 1_000_000_000n,
          price: 99_500_000n,
          maxTs: BigInt(NOW + 30),
        }),
      ).toString('hex'),
    );
  });

  it('reports no fill when the order is gone and the position did not move', async () => {
    const { venue, reader, sender } = await rig();
    sender.onSend = () => {
      reader.userNow = userView({ nextOrderId: 8 });
    };
    const m = (await venue.snapshot(['SOL-PERP'])).markets['SOL-PERP'];
    if (m === undefined) throw new Error('no market');
    const r = await venue.place(
      m,
      bid({ side: 'short', orderType: 'ioc', reduceOnly: true, quantity: ONE_SOL }),
    );
    expect(r).toMatchObject({ ok: true, filled: 0n });
    expect(r.orderId).toBeUndefined();
  });

  it('keeps a plain limit order resting, with an expiry when the intent sets one', async () => {
    const { venue, sender } = await rig();
    const m = (await venue.snapshot(['SOL-PERP'])).markets['SOL-PERP'];
    if (m === undefined) throw new Error('no market');
    await venue.place(m, bid({ orderType: 'limit', expireTimestampNs: BigInt(NOW + 600) * 1_000_000_000n }));
    const ix = onlyInstruction(sender.sent[0]?.message ?? new Uint8Array());
    expect(Buffer.from(ix.data).toString('hex')).toBe(
      Buffer.from(
        placeData({ ...PLAIN_ORDER, price: 99_000_000n, postOnly: 0, maxTs: BigInt(NOW + 600) }),
      ).toString('hex'),
    );
  });

  it('refuses a price or size that does not convert exactly, and signs nothing', async () => {
    const { venue, sender } = await rig();
    const m = (await venue.snapshot(['SOL-PERP'])).markets['SOL-PERP'];
    if (m === undefined) throw new Error('no market');
    for (const intent of [
      bid({ price: 99n * USD + 1n }),
      bid({ expireTimestampNs: BigInt(NOW) * 1_000_000_000n + 1n, orderType: 'limit' }),
      bid({ quantity: 2n ** 64n }),
    ]) {
      const r = await venue.place(m, intent);
      expect(r).toMatchObject({ ok: false, filled: 0n, errorName: 'UnitsNotExact' });
    }
    await expect(venue.place({ ...m, baseDecimals: 18 }, bid())).resolves.toMatchObject({
      ok: false,
      errorName: 'UnitsNotExact',
    });
    await expect(
      venue.place({ ...m, market: 'DOGE-PERP' }, bid({ market: 'DOGE-PERP' })),
    ).resolves.toMatchObject({
      ok: false,
      errorName: 'MarketNotListed',
    });
    expect(sender.sent).toEqual([]);
  });

  it('refuses a side or order type it does not know', async () => {
    const { venue, sender } = await rig();
    const m = (await venue.snapshot(['SOL-PERP'])).markets['SOL-PERP'];
    if (m === undefined) throw new Error('no market');
    await expect(venue.place(m, { ...bid(), side: 'buy' } as unknown as OrderIntent)).rejects.toThrow(/side/);
    await expect(venue.place(m, { ...bid(), orderType: 'market' } as unknown as OrderIntent)).rejects.toThrow(
      /order type/,
    );
    expect(sender.sent).toEqual([]);
  });

  it('blocks a transaction that carries anything else, whoever built it, before the sender sees it', async () => {
    // a builder that slips an SPL transfer of the delegate's tokens in next to the right order
    const build = (i: BuildInput): Uint8Array => {
      const keys = [i.state, i.user, i.payer, ...i.remaining].map(unb58);
      const [state, user, payer, ...remaining] = keys;
      if (state === undefined || user === undefined || payer === undefined) throw new Error('fixture');
      return buildMessage({
        signers: [payer],
        writable: [user, key('token-account')],
        readonly: [state, ...remaining, key('thief'), PROGRAMS.velocity, PROGRAMS.token],
        blockhash: unb58(i.recentBlockhash),
        instructions: [
          { program: PROGRAMS.velocity, accounts: [state, user, payer, ...remaining], data: i.data },
          {
            program: PROGRAMS.token,
            accounts: [key('token-account'), key('thief'), payer],
            data: tokenTransfer(5n),
          },
        ],
      });
    };
    const { venue, sender } = await rig({ build });
    const m = (await venue.snapshot(['SOL-PERP'])).markets['SOL-PERP'];
    if (m === undefined) throw new Error('no market');
    const r = await venue.place(m, bid());
    expect(r).toEqual({
      ok: false,
      filled: 0n,
      errorName: 'TX_PROGRAM_NOT_ALLOWED',
      error: 'Blocked by your rule: TX_PROGRAM_NOT_ALLOWED, TX_INTENT_MISMATCH',
    });
    expect(sender.sent).toEqual([]);
    const c = await venue.cancel(m, { market: 'SOL-PERP', orderId: 7n });
    expect(c).toEqual({
      ok: false,
      error: 'Blocked by your rule: TX_PROGRAM_NOT_ALLOWED, TX_INTENT_MISMATCH',
    });
    expect(sender.sent).toEqual([]);
  });

  it('checks the cluster again before every send and builds nothing on mainnet', async () => {
    const { venue, reader, sender } = await rig();
    const m = (await venue.snapshot(['SOL-PERP'])).markets['SOL-PERP'];
    if (m === undefined) throw new Error('no market');
    reader.genesis = MAINNET_GENESIS;
    const r = await venue.place(m, bid());
    expect(r.ok).toBe(false);
    expect(r.error).toContain('mainnet');
    expect(r.uncertain).toBeUndefined();
    const c = await venue.cancel(m, { market: 'SOL-PERP', orderId: 7n });
    expect(c.ok).toBe(false);
    expect(c.error).toContain('mainnet');
    expect(sender.sent).toEqual([]);
    expect(sender.blockhashCalls).toBe(0);
  });

  it('sends nothing when the owner says no at the signature', async () => {
    const { venue, sender } = await rig();
    sender.refuse = 'not confirmed at the terminal';
    const m = (await venue.snapshot(['SOL-PERP'])).markets['SOL-PERP'];
    if (m === undefined) throw new Error('no market');
    expect(await venue.place(m, bid())).toEqual({
      ok: false,
      filled: 0n,
      errorName: 'NotConfirmed',
      error: 'not confirmed at the terminal',
    });
  });

  it('marks a send that was not confirmed as uncertain, with its signature', async () => {
    const { venue, sender } = await rig();
    sender.confirmResult = { ok: false, error: 'not confirmed in time' };
    const m = (await venue.snapshot(['SOL-PERP'])).markets['SOL-PERP'];
    if (m === undefined) throw new Error('no market');
    expect(await venue.place(m, bid())).toEqual({
      ok: false,
      txHash: b58(key('signature-1')),
      filled: 0n,
      error: 'not confirmed in time',
      uncertain: true,
    });
  });

  it('marks a failed read-back as uncertain: the order may rest', async () => {
    const { venue, reader, sender } = await rig();
    const m = (await venue.snapshot(['SOL-PERP'])).markets['SOL-PERP'];
    if (m === undefined) throw new Error('no market');
    sender.onSend = () => {
      reader.failNext = 'user';
    };
    const r = await venue.place(m, bid());
    expect(r).toMatchObject({ ok: false, txHash: b58(key('signature-1')), filled: 0n, uncertain: true });
  });
});

describe('cancel', () => {
  it('cancels exactly that order id', async () => {
    const { venue, sender } = await rig();
    const m = (await venue.snapshot(['SOL-PERP'])).markets['SOL-PERP'];
    if (m === undefined) throw new Error('no market');
    const r = await venue.cancel(m, { market: 'SOL-PERP', orderId: 7n });
    expect(r).toEqual({ ok: true, txHash: b58(key('signature-1')) });
    const ix = onlyInstruction(sender.sent[0]?.message ?? new Uint8Array());
    expect(Buffer.from(ix.data).toString('hex')).toBe(Buffer.from(cancelData(7)).toString('hex'));
    expect(ix.accounts.slice(0, 3)).toEqual([ADDR.state, ADDR.user, ADDR.delegate]);
    expect(sender.sent[0]?.expectation.action).toEqual({ kind: 'cancel', orderId: 7 });
  });

  it('refuses an order id that is not a u32, a refused signature and an unconfirmed send', async () => {
    const { venue, sender } = await rig();
    const m = (await venue.snapshot(['SOL-PERP'])).markets['SOL-PERP'];
    if (m === undefined) throw new Error('no market');
    expect(await venue.cancel(m, { market: 'SOL-PERP', orderId: 2n ** 32n })).toMatchObject({ ok: false });
    expect(sender.sent).toEqual([]);
    sender.refuse = 'no';
    expect(await venue.cancel(m, { market: 'SOL-PERP', orderId: 7n })).toEqual({ ok: false, error: 'no' });
    sender.refuse = undefined;
    sender.confirmResult = { ok: false };
    expect(await venue.cancel(m, { market: 'SOL-PERP', orderId: 7n })).toMatchObject({
      ok: false,
      txHash: b58(key('signature-1')),
    });
  });
});

describe('liquidations feed the external-close classifier (#63)', () => {
  const query = (venue: VelocityVenue, pool: string) => ({
    account: venue.account,
    market: 'SOL-PERP',
    pool,
    from: NOW - 60,
    to: NOW,
    closingSide: 'short' as const,
  });

  it('names a perp liquidation of our account', async () => {
    const { venue, reader } = await rig();
    reader.records = [
      {
        ts: NOW - 10,
        kind: 'perp',
        user: ADDR.user,
        liquidator: ADDR.liquidator,
        marketIndex: 0,
        baseAssetAmount: -2_000_000_000n,
        signature: b58(key('liq-signature')),
      },
      {
        ts: NOW - 10,
        kind: 'other',
        user: ADDR.user,
        liquidator: ADDR.liquidator,
        signature: b58(key('spot-signature')),
      },
    ];
    const rows = await venue.liquidations();
    expect(rows).toEqual([
      {
        kind: 'PositionLiquidated',
        account: ADDR.user,
        pool: ADDR.solMarket,
        counterparty: ADDR.liquidator,
        size: '-2000000000',
        timestamp: NOW - 10,
        txHash: b58(key('liq-signature')),
      },
    ]);
    const c = await classifyFlat(query(venue, ADDR.solMarket), {
      own: () => [],
      liquidations: () => venue.liquidations(),
    });
    expect(c).toMatchObject({ external: true, reason: 'liquidation', label: 'liquidated by the venue' });
    // base58 is case-sensitive: the evidence keeps the venue's own spelling
    expect(c.evidence).toMatchObject({
      kinds: ['PositionLiquidated'],
      venueTxHash: b58(key('liq-signature')),
      counterparty: ADDR.liquidator,
    });
  });

  it('names a bankruptcy as a liquidation of the whole account', async () => {
    const { venue, reader } = await rig();
    reader.records = [
      {
        ts: NOW - 5,
        kind: 'perp_bankruptcy',
        user: ADDR.user,
        liquidator: ADDR.liquidator,
        marketIndex: 0,
        signature: b58(key('bankrupt')),
      },
    ];
    expect(await venue.liquidations()).toEqual([
      {
        kind: 'AccountLiquidated',
        account: ADDR.user,
        pool: null,
        counterparty: ADDR.liquidator,
        size: null,
        timestamp: NOW - 5,
        txHash: b58(key('bankrupt')),
      },
    ]);
    const c = await classifyFlat(query(venue, ADDR.solMarket), {
      own: () => [],
      liquidations: () => venue.liquidations(),
    });
    expect(c.reason).toBe('liquidation');
  });

  it('does not blame the venue for a record about another market, another account or another time', async () => {
    const { venue, reader } = await rig();
    reader.records = [
      {
        ts: NOW - 10,
        kind: 'perp',
        user: ADDR.user,
        liquidator: ADDR.liquidator,
        marketIndex: 1,
        baseAssetAmount: 1n,
        signature: b58(key('a')),
      },
      {
        ts: NOW - 10,
        kind: 'perp',
        user: b58(key('other-user')),
        liquidator: ADDR.user,
        marketIndex: 0,
        baseAssetAmount: 1n,
        signature: b58(key('b')),
      },
      {
        ts: NOW - 4000,
        kind: 'perp',
        user: ADDR.user,
        liquidator: ADDR.liquidator,
        marketIndex: 0,
        baseAssetAmount: 1n,
        signature: b58(key('c')),
      },
      {
        ts: NOW - 10,
        kind: 'perp',
        user: ADDR.user,
        liquidator: ADDR.liquidator,
        marketIndex: 9,
        baseAssetAmount: 1n,
        signature: b58(key('d')),
      },
    ];
    const c = await classifyFlat(query(venue, ADDR.solMarket), {
      own: () => [],
      liquidations: () => venue.liquidations(),
    });
    expect(c).toMatchObject({ external: true, reason: 'external_flat' });
  });

  it('survives the time-bounded wrapper with its chain tag', async () => {
    const { venue } = await rig();
    const timed = timedVenue(venue);
    expect(timed.chain).toBe('solana');
    expect(await timed.liquidations?.()).toEqual([]);
    await venue.close();
  });
});

describe('through the engine', () => {
  async function engineRig() {
    const r = await rig();
    const dir = await mkdtemp(join(tmpdir(), 'cgp-velocity-'));
    const journal = await Journal.open(join(dir, 'j.jsonl'), signer, policyHash(healthPolicy));
    const engine = new Engine({
      venue: r.venue,
      policy: healthPolicy,
      journal,
      now: () => NOW,
      ledger: openLedger(),
    });
    return { ...r, engine, journal };
  }

  it('an allowed order is signed once, and the receipt names the Solana account and delegate', async () => {
    const { engine, sender, journal } = await engineRig();
    const r = await engine.submit(bid());
    expect(r.decision.message).toBe('Allowed: within your limits');
    expect(sender.sent).toHaveLength(1);
    expect(journal.receipts[0]?.data['venue']).toEqual({
      mode: 'linked-bot-key',
      account: ADDR.user,
      sender: ADDR.delegate,
    });
    expect(journal.receipts[0]?.data['health']).toMatchObject({ before: 99, after: 98 });
  });

  it('an opening that would leave health under minHealth is blocked and nothing is signed', async () => {
    // 10 dUSDT of collateral and the 2 SOL long: maintenance 10 of 20 -> health 50; another 1 SOL -> 25
    const reader = new FixtureReader(userView({ quoteBalance: 10_000_000n }));
    const r0 = await rig({ reader });
    const dir = await mkdtemp(join(tmpdir(), 'cgp-velocity-'));
    const journal = await Journal.open(join(dir, 'j.jsonl'), signer, policyHash(healthPolicy));
    const engine = new Engine({
      venue: r0.venue,
      policy: healthPolicy,
      journal,
      now: () => NOW,
      ledger: openLedger(),
    });
    const r = await engine.submit(bid({ quantity: ONE_SOL, price: 100n * USD }));
    expect(r.decision.verdict).toBe('blocked');
    expect(r.decision.codes).toContain('LIQ_BUFFER_LOW');
    expect(r.decision.message).toBe(`Blocked by your rule: ${r.decision.codes.join(', ')}`);
    expect(r0.sender.sent).toEqual([]);
  });

  it('unknown health blocks the opening and still lets the reduce out', async () => {
    const reader = new FixtureReader(userView({ unmodelled: ['spot balance in market 1'] }));
    const r0 = await rig({ reader });
    const dir = await mkdtemp(join(tmpdir(), 'cgp-velocity-'));
    const journal = await Journal.open(join(dir, 'j.jsonl'), signer, policyHash(healthPolicy));
    const engine = new Engine({
      venue: r0.venue,
      policy: healthPolicy,
      journal,
      now: () => NOW,
      ledger: openLedger(),
    });
    const open = await engine.submit(bid());
    expect(open.decision.codes).toContain('HEALTH_UNKNOWN');
    expect(r0.sender.sent).toEqual([]);
    const reduce = await engine.submit(
      bid({ side: 'short', orderType: 'ioc', reduceOnly: true, quantity: ONE_SOL, price: 99n * USD }),
    );
    expect(reduce.decision.message).toBe('Allowed: within your limits');
    expect(r0.sender.sent).toHaveLength(1);
  });
});
