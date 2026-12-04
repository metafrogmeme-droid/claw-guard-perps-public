import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { privateKeyToAccount } from 'viem/accounts';
import { describe, expect, it } from 'vitest';

import { parseOneshotArgs } from '../src/oneshot/args.js';
import {
  ONESHOT_BUDGET,
  ONESHOT_POLICY,
  floorToBudget,
  limitFromMark,
  orderCard,
  policyMismatch,
  preflight,
  previewCard,
} from '../src/oneshot/budget.js';
import { runOneshot } from '../src/oneshot/run.js';
import { evaluate, EMPTY_MEMORY } from '../src/gate/gate.js';
import { SESSION_POLICY, parsePolicy } from '../src/gate/policy.js';
import { checkShape } from '../src/gate/shape.js';
import type { OrderIntent } from '../src/gate/types.js';
import { notional, usd } from '../src/gate/units.js';
import { SimVenue, simMarkets } from '../src/venue/index.js';
import type { PlaceResult, Venue, VenueMarket } from '../src/venue/types.js';
import { NOW, intent, openLedger } from './fixtures.js';

const signer = privateKeyToAccount('0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80');
const silent = (): void => undefined;
const session = parsePolicy(SESSION_POLICY);

function eth(): VenueMarket {
  const m = simMarkets(NOW).find((x) => x.market === 'ETH-PERP');
  if (m === undefined) throw new Error('ETH missing');
  return m;
}

async function journalPath(): Promise<string> {
  return join(await mkdtemp(join(tmpdir(), 'cgp-oneshot-')), 'o.jsonl');
}

describe('one-shot budget', () => {
  it('leaves the session policy on 15 / 40 / both markets', () => {
    expect(session.maxOrderNotionalUsd).toBe(usd('15'));
    expect(session.maxPositionNotionalUsd).toBe(usd('40'));
    expect(session.markets).toEqual(['BTC-PERP', 'ETH-PERP']);
    expect(session.needsOkAboveNotionalUsd).toBe(usd('12'));
    expect(policyMismatch(session)).toMatch(/ETH-PERP/);
    expect(policyMismatch(ONESHOT_POLICY)).toBeUndefined();
  });

  it('floors to a lot that fits both the limit and the mark, and skips below the minimum', () => {
    const m = eth();
    const limit = limitFromMark(m, m.markPrice, 25, true);
    const qty = floorToBudget(m, [limit, m.markPrice], ONESHOT_BUDGET);
    expect(qty).toBeDefined();
    if (qty === undefined) return;
    expect(notional(limit, qty, m.baseDecimals) <= ONESHOT_BUDGET).toBe(true);
    expect(notional(m.markPrice, qty, m.baseDecimals) <= ONESHOT_BUDGET).toBe(true);
    expect(qty >= m.minQuantity).toBe(true);
    expect(qty % m.lotSize).toBe(0n);
    const tooBig = qty + m.lotSize;
    const overLimit = notional(limit, tooBig, m.baseDecimals) > ONESHOT_BUDGET;
    const overMark = notional(m.markPrice, tooBig, m.baseDecimals) > ONESHOT_BUDGET;
    expect(overLimit || overMark).toBe(true);
  });

  it('drops a lot that fits the lower price and not the higher one', () => {
    const m = {
      baseDecimals: 18,
      lotSize: 1n,
      minQuantity: 1n,
    };
    const low = usd('1');
    const high = usd('2');
    const qty = 50n * 10n ** 18n;
    expect(floorToBudget(m, [low, high], usd('100'))).toBe(qty);
    expect(notional(high, qty, 18)).toBe(usd('100'));
    expect(notional(low, qty, 18)).toBe(usd('50'));
    expect(
      floorToBudget({ baseDecimals: 18, lotSize: usd('1'), minQuantity: usd('1') }, [usd('101')], usd('100')),
    ).toBeUndefined();
    expect(floorToBudget({ ...m, minQuantity: qty + 1n }, [high], usd('100'))).toBeUndefined();
  });

  it('allows a notional of exactly 100 and blocks one wei above, with the OK line still at 12', () => {
    const price = 10n ** 18n;
    const m = {
      market: 'ETH-PERP' as const,
      baseDecimals: 18,
      tickSize: 1n,
      lotSize: 1n,
      minQuantity: 1n,
      markPrice: price,
      markUpdatedAt: NOW,
    };
    const exact = floorToBudget(m, [price], ONESHOT_BUDGET);
    expect(exact).toBeDefined();
    if (exact === undefined) return;
    const at = notional(price, exact, m.baseDecimals);
    expect(at).toBe(ONESHOT_BUDGET);
    const base = {
      market: m,
      account: { equity: usd('2000'), positions: {}, grossNotional: 0n, openOrders: 0 },
      memory: { ...EMPTY_MEMORY, day: new Date(NOW * 1000).toISOString().slice(0, 10) },
      sizing: { priceable: true, placeable: true, maxQuantity: exact * 2n },
      now: NOW,
      policy: ONESHOT_POLICY,
    };
    const intentOf = (quantity: bigint): OrderIntent => ({
      market: 'ETH-PERP',
      side: 'long',
      orderType: 'post_only',
      price,
      quantity,
      reduceOnly: false,
      agent: 'oneshot',
    });
    const exactDecision = evaluate({ ...base, intent: intentOf(exact) });
    expect(exactDecision.verdict).toBe('needs_ok');
    expect(exactDecision.codes).toEqual(['ABOVE_OK_THRESHOLD']);
    expect(exactDecision.notional).toBe(ONESHOT_BUDGET);
    const daily = evaluate({
      ...base,
      intent: intentOf(exact),
      memory: {
        ...EMPTY_MEMORY,
        day: new Date(NOW * 1000).toISOString().slice(0, 10),
        dailyNotional: usd('301'),
      },
    });
    expect(daily.verdict).toBe('blocked');
    expect(daily.codes).toContain('DAILY_NOTIONAL_CAP');
    const above = evaluate({ ...base, intent: intentOf(exact + 1n) });
    expect(above.verdict).toBe('blocked');
    expect(above.codes).toContain('ORDER_NOTIONAL_CAP');
    expect(above.codes).toContain('POSITION_CAP');
  });

  it('blocks a second resting order and a mark-valued position above 100', () => {
    const m = eth();
    const card = orderCard(m, 'long', 25, NOW);
    expect(card).toBeDefined();
    if (card === undefined) return;
    const held: OrderIntent = {
      market: 'ETH-PERP',
      side: 'long',
      orderType: 'post_only',
      price: card.limit,
      quantity: card.quantity,
      reduceOnly: false,
      agent: 'oneshot',
    };
    const second = evaluate({
      intent: held,
      policy: ONESHOT_POLICY,
      market: m,
      account: { equity: usd('2000'), positions: {}, grossNotional: 0n, openOrders: 1 },
      memory: { ...EMPTY_MEMORY, day: new Date(NOW * 1000).toISOString().slice(0, 10) },
      sizing: { priceable: true, placeable: true, maxQuantity: card.quantity },
      now: NOW,
    });
    expect(second.verdict).toBe('blocked');
    expect(second.codes).toContain('OPEN_ORDERS_CAP');
    const marked = evaluate({
      intent: held,
      policy: ONESHOT_POLICY,
      market: { ...m, markPrice: m.markPrice * 2n },
      account: {
        equity: usd('2000'),
        positions: { 'ETH-PERP': card.quantity },
        grossNotional: card.markNotional,
        openOrders: 0,
      },
      memory: { ...EMPTY_MEMORY, day: new Date(NOW * 1000).toISOString().slice(0, 10) },
      sizing: { priceable: true, placeable: true, maxQuantity: card.quantity },
      now: NOW,
    });
    expect(marked.codes).toContain('POSITION_CAP');
  });

  it('keeps Needs your OK on the preview and accepts an expiry on the intent', () => {
    const m = eth();
    const card = orderCard(m, 'short', 25, NOW);
    expect(card).toBeDefined();
    if (card === undefined) return;
    const d = previewCard(
      card,
      m,
      { equity: usd('2000'), positions: {}, grossNotional: 0n, openOrders: 0 },
      { priceable: true, placeable: true, maxQuantity: card.quantity },
      NOW,
    );
    expect(d.verdict).toBe('needs_ok');
    expect(d.codes).toContain('ABOVE_OK_THRESHOLD');
    expect(checkShape({ ...intent, expireTimestampNs: card.expireTimestampNs }).fatal).toEqual([]);
    expect(checkShape({ ...intent, expireTimestampNs: '1' }).fatal.join(' ')).toMatch(/expireTimestampNs/);
  });
});

describe('one-shot preflight and flags', () => {
  const m = eth();
  const snap = {
    account: { equity: usd('2000'), positions: {}, grossNotional: 0n, openOrders: 0 },
    markets: { 'ETH-PERP': m },
    orders: [],
    at: NOW,
  };

  it('refuses the wrong chain, a stop, a position, an order, and a stale read', () => {
    expect(
      preflight({
        chainId: 5031,
        now: NOW,
        market: 'ETH-PERP',
        snapshot: snap,
        onChainStop: false,
        localStop: false,
      }).join(' '),
    ).toMatch(/refused/);
    expect(
      preflight({
        chainId: 50321,
        now: NOW,
        market: 'ETH-PERP',
        snapshot: snap,
        onChainStop: false,
        localStop: false,
      }).join(' '),
    ).toMatch(/chain 50321 is refused/);
    expect(
      preflight({
        chainId: 1,
        now: NOW,
        market: 'ETH-PERP',
        snapshot: snap,
        onChainStop: false,
        localStop: false,
      }).join(' '),
    ).toMatch(/not Tokyo/);
    expect(
      preflight({
        chainId: 50383,
        now: NOW,
        market: 'BTC-PERP',
        snapshot: snap,
        onChainStop: false,
        localStop: false,
      }).join(' '),
    ).toMatch(/not ETH-PERP/);
    expect(
      preflight({
        chainId: 50383,
        now: NOW,
        market: 'ETH-PERP',
        snapshot: snap,
        onChainStop: true,
        localStop: false,
      }).join(' '),
    ).toMatch(/anchored stop is on/);
    expect(
      preflight({
        chainId: 50383,
        now: NOW,
        market: 'ETH-PERP',
        snapshot: snap,
        onChainStop: undefined,
        localStop: false,
      }).join(' '),
    ).toMatch(/could not be read/);
    expect(
      preflight({
        chainId: 50383,
        now: NOW,
        market: 'ETH-PERP',
        snapshot: snap,
        onChainStop: false,
        localStop: true,
      }).join(' '),
    ).toMatch(/local kill switch/);
    expect(
      preflight({
        chainId: 50383,
        now: NOW,
        market: 'ETH-PERP',
        snapshot: { ...snap, account: { ...snap.account, positions: { 'ETH-PERP': 1n } } },
        onChainStop: false,
        localStop: false,
      }).join(' '),
    ).toMatch(/position is open/);
    expect(
      preflight({
        chainId: 50383,
        now: NOW,
        market: 'ETH-PERP',
        snapshot: { ...snap, orders: [{ market: 'ETH-PERP', orderId: 1n }] },
        onChainStop: false,
        localStop: false,
      }).join(' '),
    ).toMatch(/open orders/);
    expect(
      preflight({
        chainId: 50383,
        now: NOW,
        market: 'ETH-PERP',
        snapshot: undefined,
        onChainStop: false,
        localStop: false,
      }).join(' '),
    ).toMatch(/missing/);
    expect(
      preflight({
        chainId: 50383,
        now: NOW,
        market: 'ETH-PERP',
        snapshot: { ...snap, markets: { 'ETH-PERP': { ...m, markUpdatedAt: NOW - 10_000 } } },
        onChainStop: false,
        localStop: false,
      }).join(' '),
    ).toMatch(/stale/);
    expect(
      preflight({
        chainId: 50383,
        now: NOW,
        market: 'ETH-PERP',
        snapshot: snap,
        onChainStop: false,
        localStop: false,
      }),
    ).toEqual([]);
  });

  it('rejects --yes, a missing side, and a missing offset', () => {
    expect(parseOneshotArgs({ yes: true, sim: true, side: 'long', offsetBps: '25' }).ok).toBe(false);
    expect(parseOneshotArgs({ sim: true, offsetBps: '25' }).ok).toBe(false);
    expect(parseOneshotArgs({ sim: true, side: 'long' }).ok).toBe(false);
    expect(parseOneshotArgs({ sim: true, live: true, side: 'long', offsetBps: '25' }).ok).toBe(false);
    const ok = parseOneshotArgs({ sim: true, side: 'short', offsetBps: '25' });
    expect(ok).toEqual({ ok: true, sim: true, side: 'short', offsetBps: 25 });
    expect(parseOneshotArgs({ live: true, side: 'long', offsetBps: '301' }).ok).toBe(false);
    expect(parseOneshotArgs({ live: true, side: 'long', offsetBps: '0' }).ok).toBe(false);
  });

  it('names each cap that is not the one-shot set', () => {
    expect(policyMismatch({ ...ONESHOT_POLICY, maxOrderNotionalUsd: usd('15') })).toMatch(/order cap/);
    expect(policyMismatch({ ...ONESHOT_POLICY, maxPositionNotionalUsd: usd('40') })).toMatch(/position cap/);
    expect(policyMismatch({ ...ONESHOT_POLICY, maxOpenOrders: 2 })).toMatch(/open-order/);
    expect(policyMismatch({ ...ONESHOT_POLICY, needsOkAboveNotionalUsd: usd('13') })).toMatch(/OK line/);
    expect(policyMismatch({ ...ONESHOT_POLICY, maxDailyNotionalUsd: usd('401') })).toMatch(/daily/);
    expect(policyMismatch({ ...ONESHOT_POLICY, maxLeverage: 3 })).toMatch(/leverage/);
    expect(
      policyMismatch({ ...ONESHOT_POLICY, killSwitch: { maxDrawdownBps: 500, flattenPositions: false } }),
    ).toMatch(/drawdown/);
    expect(floorToBudget({ baseDecimals: 18, lotSize: 1n, minQuantity: 1n }, [], usd('100'))).toBeUndefined();
    expect(
      floorToBudget({ baseDecimals: 18, lotSize: 1n, minQuantity: 1n }, [0n], usd('100')),
    ).toBeUndefined();
    expect(
      preflight({
        chainId: 50383,
        now: NOW - 10,
        market: 'ETH-PERP',
        snapshot: snap,
        onChainStop: false,
        localStop: false,
      }).join(' '),
    ).toMatch(/snapshot is/);
    expect(
      preflight({
        chainId: 50383,
        now: NOW,
        market: 'ETH-PERP',
        snapshot: { ...snap, markets: { 'ETH-PERP': { ...m, markPrice: 0n } } },
        onChainStop: false,
        localStop: false,
      }).join(' '),
    ).toMatch(/mark is missing/);
    expect(orderCard(m, 'long', 0, NOW)).toBeUndefined();
  });
});

describe('one-shot run', () => {
  async function start(over: Partial<Parameters<typeof runOneshot>[0]> = {}) {
    let clock = NOW;
    const venue = new SimVenue(simMarkets(NOW), { collateral: usd('2000'), now: () => clock });
    const lines: string[] = [];
    const r = await runOneshot({
      venue,
      policy: ONESHOT_POLICY,
      journalPath: await journalPath(),
      signer,
      now: () => clock,
      wait: (sec) => {
        clock += sec;
        return Promise.resolve();
      },
      log: (l) => lines.push(l),
      approve: () => Promise.resolve(false),
      chainId: 50383,
      onChainStop: false,
      ledger: openLedger(),
      side: 'long',
      offsetBps: 25,
      ...over,
    });
    return { r, venue, lines, clock: () => clock };
  }

  it('sends nothing when the owner does not approve, and the log shows the exact order', async () => {
    const { r, venue, lines } = await start();
    expect(r.phase).toBe('declined');
    expect(r.orderSent).toBe(false);
    expect(r.flatConfirmed).toBe(true);
    expect(venue.fills).toHaveLength(0);
    expect(lines.join('\n')).toMatch(/side long/);
    expect(lines.join('\n')).toMatch(/limit notional/);
    expect(lines.join('\n')).toMatch(/mark notional/);
    expect(r.card?.limitNotional !== undefined && r.card.limitNotional <= ONESHOT_BUDGET).toBe(true);
    expect(r.card?.markNotional !== undefined && r.card.markNotional <= ONESHOT_BUDGET).toBe(true);
    expect(r.dailyNote).toMatch(/not read from the chain/);
    expect(r.expiryNote).toMatch(/not a flatten/);
  });

  it('does not place on the wrong chain or while a stop is on', async () => {
    const chain = await start({ chainId: 5031 });
    expect(chain.r.phase).toBe('preflight');
    expect(chain.r.orderSent).toBe(false);
    expect(chain.venue.fills).toHaveLength(0);
    const stop = await start({ onChainStop: true });
    expect(stop.r.reasons.join(' ')).toMatch(/anchored stop/);
    expect(stop.venue.fills).toHaveLength(0);
  });

  it('rests one order, does not requote, and cancels it at the end of the window', async () => {
    let places = 0;
    const { r, venue } = await (async () => {
      let clock = NOW;
      const inner = new SimVenue(simMarkets(NOW), { collateral: usd('2000'), now: () => clock });
      const wrapped: Venue = {
        mode: inner.mode,
        account: inner.account,
        sender: inner.sender,
        snapshot: (n) => inner.snapshot(n),
        sizing: (m, i) => inner.sizing(m, i),
        place: (m, i) => {
          places += 1;
          return inner.place(m, i);
        },
        cancel: (m, o) => inner.cancel(m, o),
        close: () => inner.close(),
      };
      const result = await runOneshot({
        venue: wrapped,
        policy: ONESHOT_POLICY,
        journalPath: await journalPath(),
        signer,
        now: () => clock,
        wait: (sec) => {
          clock += sec > 100 ? sec : 1_000;
          return Promise.resolve();
        },
        log: silent,
        approve: () => Promise.resolve(true),
        chainId: 50383,
        onChainStop: false,
        ledger: openLedger(),
        side: 'long',
        offsetBps: 25,
      });
      return { r: result, venue: inner };
    })();
    expect(r.phase).toBe('sent');
    expect(r.flatConfirmed).toBe(true);
    expect(r.orderSent).toBe(true);
    expect(places).toBe(1);
    expect(venue.fills).toHaveLength(0);
    const end = await venue.snapshot(['ETH-PERP']);
    expect(end.orders).toHaveLength(0);
    expect(end.account.positions['ETH-PERP'] ?? 0n).toBe(0n);
  });

  it('does not fill an expired order when the mark trades through it', async () => {
    let clock = NOW;
    const venue = new SimVenue(simMarkets(NOW), { collateral: usd('2000'), now: () => clock });
    let limit = 0n;
    const r = await runOneshot({
      venue,
      policy: ONESHOT_POLICY,
      journalPath: await journalPath(),
      signer,
      now: () => clock,
      wait: () => {
        clock += 1_000;
        if (limit > 0n) venue.setMark('ETH-PERP', limit - 1n, clock);
        return Promise.resolve();
      },
      log: silent,
      approve: (i) => {
        limit = i.price;
        return Promise.resolve(true);
      },
      chainId: 50383,
      onChainStop: false,
      ledger: openLedger(),
      side: 'long',
      offsetBps: 25,
    });
    expect(limit > 0n).toBe(true);
    expect(venue.fills).toHaveLength(0);
    expect(r.flatConfirmed).toBe(true);
  });

  it('closes a partial fill without placing a second opening', async () => {
    let clock = NOW;
    const venue = new SimVenue(simMarkets(NOW), {
      collateral: usd('2000'),
      now: () => clock,
      restFill: 4n * 10n ** 15n,
    });
    let places = 0;
    const wrapped: Venue = {
      mode: venue.mode,
      account: venue.account,
      sender: venue.sender,
      snapshot: (n) => venue.snapshot(n),
      sizing: (m, i) => venue.sizing(m, i),
      place: (m, i) => {
        places += 1;
        return venue.place(m, i);
      },
      cancel: (m, o) => venue.cancel(m, o),
      close: () => venue.close(),
    };
    const r = await runOneshot({
      venue: wrapped,
      policy: ONESHOT_POLICY,
      journalPath: await journalPath(),
      signer,
      now: () => clock,
      wait: (sec) => {
        clock += sec;
        return Promise.resolve();
      },
      log: silent,
      approve: () => Promise.resolve(true),
      chainId: 50383,
      onChainStop: false,
      ledger: openLedger(),
      side: 'long',
      offsetBps: 25,
    });
    expect(r.flatConfirmed).toBe(true);
    expect(places).toBe(2);
    expect(venue.fills.length).toBeGreaterThanOrEqual(2);
    const end = await venue.snapshot(['ETH-PERP']);
    expect(end.account.positions['ETH-PERP'] ?? 0n).toBe(0n);
  });

  it('stops after a 1 USDso loss and does not report flat when place does not return', async () => {
    let clock = NOW;
    const venue = new SimVenue(simMarkets(NOW), { collateral: usd('2000'), now: () => clock });
    let limit = 0n;
    const loss = await runOneshot({
      venue,
      policy: ONESHOT_POLICY,
      journalPath: await journalPath(),
      signer,
      now: () => clock,
      wait: () => {
        clock += 5;
        if (limit > 0n) {
          venue.setMark('ETH-PERP', limit, clock);
          const mark = venue.market('ETH-PERP').markPrice;
          venue.setMark('ETH-PERP', (mark * 97n) / 100n, clock);
          limit = 0n;
        }
        return Promise.resolve();
      },
      log: silent,
      approve: (i) => {
        limit = i.price;
        return Promise.resolve(true);
      },
      chainId: 50383,
      onChainStop: false,
      ledger: openLedger(),
      side: 'long',
      offsetBps: 25,
    });
    expect(loss.flatConfirmed).toBe(true);
    expect(venue.fills.length).toBeGreaterThanOrEqual(2);
    const end = await venue.snapshot(['ETH-PERP']);
    expect(end.account.positions['ETH-PERP'] ?? 0n).toBe(0n);

    let calls = 0;
    const quiet = new SimVenue(simMarkets(NOW), { collateral: usd('2000'), now: () => NOW });
    const hung: Venue = {
      mode: quiet.mode,
      account: quiet.account,
      sender: quiet.sender,
      snapshot: (n) => quiet.snapshot(n),
      sizing: (m, i) => quiet.sizing(m, i),
      place: () => {
        calls += 1;
        return new Promise<PlaceResult>(() => undefined);
      },
      cancel: (m, o) => quiet.cancel(m, o),
      close: () => quiet.close(),
    };
    const unknown = await runOneshot({
      venue: hung,
      policy: ONESHOT_POLICY,
      journalPath: await journalPath(),
      signer,
      now: () => NOW,
      wait: () => Promise.resolve(),
      log: silent,
      approve: () => Promise.resolve(true),
      chainId: 50383,
      onChainStop: false,
      ledger: openLedger(),
      side: 'short',
      offsetBps: 25,
      submitTimeoutMs: 20,
    });
    expect(unknown.submitUnknown).toBe(true);
    expect(unknown.flatConfirmed).toBe(false);
    expect(unknown.orderSent).toBe(true);
    expect(calls).toBe(1);
  });

  it('refuses a bad offset, a failed read, a venue rejection, and a stuck clock', async () => {
    const bad = await start({ offsetBps: 0 });
    expect(bad.r.phase).toBe('preflight');
    expect(bad.r.orderSent).toBe(false);
    const mismatch = await start({ policy: session });
    expect(mismatch.r.reasons.join(' ')).toMatch(/ETH-PERP/);

    const down = new SimVenue(simMarkets(NOW), { collateral: usd('2000'), now: () => NOW });
    const broken: Venue = {
      mode: down.mode,
      account: down.account,
      sender: down.sender,
      snapshot: () => Promise.reject(new Error('down')),
      sizing: (m, i) => down.sizing(m, i),
      place: (m, i) => down.place(m, i),
      cancel: (m, o) => down.cancel(m, o),
      close: () => down.close(),
    };
    const missed = await runOneshot({
      venue: broken,
      policy: ONESHOT_POLICY,
      journalPath: await journalPath(),
      signer,
      now: () => NOW,
      wait: () => Promise.resolve(),
      log: silent,
      approve: () => Promise.resolve(true),
      chainId: 50383,
      onChainStop: false,
      ledger: openLedger(),
      side: 'long',
      offsetBps: 25,
    });
    expect(missed.reasons.join(' ')).toMatch(/snapshot failed/);
    expect(missed.orderSent).toBe(false);

    let clock = NOW;
    const inner = new SimVenue(simMarkets(NOW), { collateral: usd('2000'), now: () => clock });
    const rejector: Venue = {
      mode: inner.mode,
      account: inner.account,
      sender: inner.sender,
      snapshot: (n) => inner.snapshot(n),
      sizing: () => Promise.reject(new Error('size')),
      place: () => Promise.resolve({ ok: false, filled: 0n, errorName: 'no', error: 'rejected' }),
      cancel: (m, o) => inner.cancel(m, o),
      close: () => inner.close(),
    };
    const sized = await runOneshot({
      venue: rejector,
      policy: ONESHOT_POLICY,
      journalPath: await journalPath(),
      signer,
      now: () => clock,
      wait: () => Promise.resolve(),
      log: silent,
      approve: () => Promise.resolve(true),
      chainId: 50383,
      onChainStop: false,
      ledger: openLedger(),
      side: 'short',
      offsetBps: 25,
    });
    expect(sized.phase).toBe('blocked');
    expect(sized.orderSent).toBe(false);

    const rejected = await runOneshot({
      venue: {
        ...rejector,
        sizing: (m, i) => inner.sizing(m, i),
      },
      policy: ONESHOT_POLICY,
      journalPath: await journalPath(),
      signer,
      now: () => clock,
      wait: (sec) => {
        clock += sec;
        return Promise.resolve();
      },
      log: silent,
      approve: () => Promise.resolve(true),
      chainId: 50383,
      onChainStop: false,
      ledger: openLedger(),
      side: 'short',
      offsetBps: 25,
    });
    expect(rejected.orderSent).toBe(true);
    expect(rejected.flatConfirmed).toBe(true);
    expect(rejected.reasons.join(' ')).toMatch(/rejected|no/);

    const stuck = await start({
      approve: () => Promise.resolve(true),
      wait: () => Promise.resolve(),
    });
    expect(stuck.r.flatConfirmed).toBe(true);
    expect(stuck.r.orderSent).toBe(true);
    expect(stuck.venue.fills).toHaveLength(0);
  });
});
