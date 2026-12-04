import { mkdtemp, readFile, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { privateKeyToAccount } from 'viem/accounts';
import { describe, expect, it } from 'vitest';

import { Engine } from '../src/engine/engine.js';
import { preflight } from '../src/oneshot/budget.js';
import {
  GuardStateError,
  GuardStore,
  parseGuardFile,
  scanJournalStops,
  stopFromReceipts,
  usedToday,
} from '../src/guard/state.js';
import { utcDay } from '../src/gate/gate.js';
import { SESSION_POLICY, parsePolicy, policyHash } from '../src/gate/policy.js';
import { usd } from '../src/gate/units.js';
import { Journal } from '../src/receipts/journal.js';
import type { Receipt } from '../src/receipts/receipt.js';
import { SimVenue, simMarkets } from '../src/venue/index.js';
import { NOW } from './fixtures.js';

const signer = privateKeyToAccount('0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80');
const policy = parsePolicy(SESSION_POLICY);
const day = utcDay(NOW);

async function dir(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'cgp-guard-'));
}

function blank(over: Record<string, unknown> = {}) {
  return {
    version: 1,
    day,
    used: '0',
    pending: {},
    stop: { on: false },
    ...over,
  };
}

describe('guard state', () => {
  it('treats a kill trip as on until a later rearm, and ignores session_aborted', () => {
    const asReceipt = (kind: Receipt['kind'], action: string): Receipt =>
      ({ kind, data: { action } }) as unknown as Receipt;
    const trip = asReceipt('kill_switch', 'trip');
    const rearm = asReceipt('kill_switch', 'rearm');
    const abort = asReceipt('session_aborted', 'abort');
    expect(stopFromReceipts([trip])).toBe(true);
    expect(stopFromReceipts([trip, rearm])).toBe(false);
    expect(stopFromReceipts([trip, rearm, trip])).toBe(true);
    expect(stopFromReceipts([abort])).toBe(false);
    expect(stopFromReceipts([asReceipt('kill_switch', 'other')])).toBe(true);
  });

  it('rejects a corrupt file and a future day without rewriting it', async () => {
    expect(() => parseGuardFile({ version: 2, day, used: '0', pending: {}, stop: { on: false } })).toThrow(
      /version/,
    );
    expect(() => parseGuardFile(blank({ day: '2026-13-40' }))).toThrow(/real UTC date/);
    expect(() => parseGuardFile(blank({ used: '-1' }))).toThrow(/decimal/);
    const root = await dir();
    const file = join(root, 'guard-state.json');
    await writeFile(file, '{', 'utf8');
    const store = new GuardStore(file, root, 50);
    await expect(store.view(NOW)).rejects.toBeInstanceOf(GuardStateError);
    expect(await readFile(file, 'utf8')).toBe('{');
  });

  it('does not create a zero counter when the file is missing, and init refuses twice and a tripped journal', async () => {
    const root = await dir();
    const file = join(root, 'guard-state.json');
    const store = new GuardStore(file, root, 50);
    await expect(store.reserve('0x' + 'ab'.repeat(16), 1n, NOW, usd('400'))).rejects.toMatchObject({
      code: 'missing',
    });
    await GuardStore.init(file, root, NOW);
    await expect(GuardStore.init(file, root, NOW)).rejects.toThrow(/already exists/);
    const journal = await Journal.open(join(root, 'kill.jsonl'), signer, policyHash(policy));
    await journal.append('kill_switch', { action: 'trip', reason: 'test' }, NOW);
    const other = join(root, 'fresh.json');
    await expect(GuardStore.init(other, root, NOW)).rejects.toMatchObject({ code: 'stop' });
  });

  it('keeps the count across a new store, rolls the UTC day, and does not count one id twice', async () => {
    const root = await dir();
    const file = join(root, 'guard-state.json');
    await GuardStore.init(file, root, NOW);
    const id = '0x' + '11'.repeat(32);
    const first = new GuardStore(file, root);
    const a = await first.reserve(id, usd('100'), NOW, usd('400'));
    expect(a).toEqual({ ok: true, used: usd('100') });
    const again = await first.reserve(id, usd('100'), NOW, usd('400'));
    expect(again).toEqual({ ok: true, used: usd('100') });
    const second = new GuardStore(file, root);
    expect((await second.view(NOW)).used).toBe(usd('100'));
    const tomorrow = NOW + 24 * 60 * 60;
    const rolled = await second.reserve('0x' + '22'.repeat(32), usd('10'), tomorrow, usd('400'));
    expect(rolled).toEqual({ ok: true, used: usd('10') });
    const yesterday = NOW - 24 * 60 * 60;
    await expect(second.reserve('0x' + '33'.repeat(32), 1n, yesterday, usd('400'))).rejects.toMatchObject({
      code: 'future-day',
    });
    const state = parseGuardFile(JSON.parse(await readFile(file, 'utf8')) as unknown);
    expect(usedToday(state, tomorrow)).toBe(usd('10'));
  });

  it('serialises two reserves so the cap is not passed twice, and releases once', async () => {
    const root = await dir();
    const file = join(root, 'guard-state.json');
    await GuardStore.init(file, root, NOW);
    const store = new GuardStore(file, root);
    const cap = usd('400');
    const [left, right] = await Promise.all([
      store.reserve('0x' + 'a1'.repeat(32), usd('300'), NOW, cap),
      store.reserve('0x' + 'b2'.repeat(32), usd('300'), NOW, cap),
    ]);
    const oks = [left, right].filter((r) => r.ok);
    expect(oks).toHaveLength(1);
    expect((await store.view(NOW)).used).toBe(usd('300'));
    const id = left.ok ? '0x' + 'a1'.repeat(32) : '0x' + 'b2'.repeat(32);
    await store.release(id, NOW);
    await store.release(id, NOW);
    expect((await store.view(NOW)).used).toBe(0n);
  });

  it('does not take a lock another process still holds', async () => {
    const root = await dir();
    const file = join(root, 'guard-state.json');
    await GuardStore.init(file, root, NOW);
    await mkdir(`${file}.lock`);
    const store = new GuardStore(file, root, 40);
    await expect(store.reserve('0x' + 'c3'.repeat(32), 1n, NOW, usd('400'))).rejects.toMatchObject({
      code: 'locked',
    });
    const raw = parseGuardFile(JSON.parse(await readFile(file, 'utf8')) as unknown);
    expect(raw.used).toBe(0n);
  });

  it('blocks on an unreadable journal and on a real unrearmed kill journal', async () => {
    const root = await dir();
    const file = join(root, 'guard-state.json');
    await GuardStore.init(file, root, NOW);
    await writeFile(join(root, 'bad.jsonl'), '{', 'utf8');
    const store = new GuardStore(file, root, 50);
    await expect(store.view(NOW)).rejects.toMatchObject({ code: 'unreadable' });
    await writeFile(join(root, 'bad.jsonl'), '', 'utf8');
    const journal = await Journal.open(join(root, 'stop.jsonl'), signer, policyHash(policy));
    await journal.append('kill_switch', { action: 'trip', reason: 'operator' }, NOW);
    const view = await store.view(NOW);
    expect(view.stopped).toBe(true);
    const held = await store.reserve('0x' + 'd4'.repeat(32), usd('10'), NOW, usd('400'));
    expect(held.ok).toBe(false);
  });
});

describe('engine uses the guard file', () => {
  it('counts a rejection with a hash, releases a bare rejection, and blocks the next open after a trip', async () => {
    const root = await dir();
    const file = join(root, 'guard-state.json');
    await GuardStore.init(file, root, NOW);
    const ledger = new GuardStore(file, root);
    const clock = NOW;
    const venue = new SimVenue(simMarkets(NOW), { collateral: usd('2000'), now: () => clock });
    const journalPath = join(root, 'run.jsonl');
    const engine = new Engine({
      venue,
      policy,
      journal: await Journal.open(journalPath, signer, policyHash(policy)),
      now: () => clock,
      ledger,
    });
    const btc = venue.market('BTC-PERP');
    const price = btc.markPrice - btc.tickSize;
    const open = await engine.submit({
      market: 'BTC-PERP',
      side: 'long',
      orderType: 'post_only',
      price,
      quantity: btc.minQuantity,
      reduceOnly: false,
      agent: 'test',
    });
    expect(open.execution?.result.ok).toBe(true);
    expect((await ledger.view(NOW)).used > 0n).toBe(true);
    const used = (await ledger.view(NOW)).used;

    const rejecting = new Engine({
      venue: {
        mode: venue.mode,
        account: venue.account,
        sender: venue.sender,
        snapshot: (n) => venue.snapshot(n),
        sizing: (m, i) => venue.sizing(m, i),
        place: () => Promise.resolve({ ok: false, filled: 0n, error: 'rejected' }),
        cancel: (m, o) => venue.cancel(m, o),
        close: () => venue.close(),
      },
      policy,
      journal: await Journal.open(join(root, 'rej.jsonl'), signer, policyHash(policy)),
      now: () => clock,
      ledger,
    });
    await rejecting.submit({
      market: 'BTC-PERP',
      side: 'short',
      orderType: 'post_only',
      price: btc.markPrice + btc.tickSize,
      quantity: btc.minQuantity,
      reduceOnly: false,
      agent: 'test',
    });
    expect((await ledger.view(NOW)).used).toBe(used);

    const hashed = new Engine({
      venue: {
        mode: venue.mode,
        account: venue.account,
        sender: venue.sender,
        snapshot: (n) => venue.snapshot(n),
        sizing: (m, i) => venue.sizing(m, i),
        place: () =>
          Promise.resolve({
            ok: false,
            filled: 0n,
            txHash: `0x${'ab'.repeat(32)}`,
            error: 'unknown',
          }),
        cancel: (m, o) => venue.cancel(m, o),
        close: () => venue.close(),
      },
      policy,
      journal: await Journal.open(join(root, 'hash.jsonl'), signer, policyHash(policy)),
      now: () => clock,
      ledger,
    });
    await hashed.submit({
      market: 'BTC-PERP',
      side: 'short',
      orderType: 'post_only',
      price: btc.markPrice + btc.tickSize,
      quantity: btc.minQuantity,
      reduceOnly: false,
      agent: 'test',
    });
    expect((await ledger.view(NOW)).used > used).toBe(true);

    await engine.kill('test trip');
    const later = new Engine({
      venue,
      policy,
      journal: await Journal.open(join(root, 'later.jsonl'), signer, policyHash(policy)),
      now: () => clock,
      ledger,
    });
    const blocked = await later.submit({
      market: 'BTC-PERP',
      side: 'long',
      orderType: 'post_only',
      price,
      quantity: btc.minQuantity,
      reduceOnly: false,
      agent: 'test',
    });
    expect(blocked.decision.verdict).toBe('blocked');
    expect(blocked.execution).toBeUndefined();
  });

  it('refuses an opening when the local stop flag was not read', () => {
    const reasons = preflight({
      chainId: 50383,
      now: NOW,
      market: 'ETH-PERP',
      snapshot: {
        account: { equity: usd('2000'), positions: {}, grossNotional: 0n, openOrders: 0 },
        markets: {
          'ETH-PERP': (() => {
            const eth = simMarkets(NOW).find((m) => m.market === 'ETH-PERP');
            if (eth === undefined) throw new Error('ETH missing');
            return eth;
          })(),
        },
        orders: [],
        at: NOW,
      },
      onChainStop: false,
      localStop: undefined,
    });
    expect(reasons.join(' ')).toMatch(/could not be read/);
  });

  it('rolls a previous UTC day to zero, records a file stop, and refuses when reserve cannot be written', async () => {
    const root = await dir();
    const file = join(root, 'guard-state.json');
    await GuardStore.init(file, root, NOW - 24 * 60 * 60);
    const store = new GuardStore(file, root);
    expect((await store.view(NOW)).used).toBe(0n);
    expect(await scanJournalStops(join(root, 'absent'))).toEqual({ tripped: [], unreadable: [] });
    await store.trip('because', NOW);
    await store.trip('because', NOW);
    expect((await store.view(NOW)).stopReason).toMatch(/because/);
    await store.clearFileStop();
    await store.clearFileStop();
    expect((await store.view(NOW)).stopped).toBe(false);
    await store.reserve(`0x${'ee'.repeat(32)}`, usd('400'), NOW, usd('400'));
    expect((await store.reserve(`0x${'ff'.repeat(32)}`, 1n, NOW, usd('400'))).ok).toBe(false);
    await GuardStore.tripIfPresent(join(root, 'missing-state.json'), root, 'x', NOW);
    await GuardStore.tripIfPresent(file, root, 'file stop', NOW);
    expect((await store.view(NOW)).stopReason).toMatch(/file stop/);
    await expect(store.trip('   ', NOW)).rejects.toMatchObject({ code: 'corrupt' });

    const over = join(root, 'over.json');
    await writeFile(
      over,
      `${JSON.stringify({
        version: 1,
        day,
        used: '1',
        pending: { [`0x${'ab'.repeat(32)}`]: '5' },
        stop: { on: false },
      })}\n`,
      'utf8',
    );
    await expect(new GuardStore(over, root).release(`0x${'ab'.repeat(32)}`, NOW)).rejects.toMatchObject({
      code: 'corrupt',
    });

    let clock = NOW;
    const venue = new SimVenue(simMarkets(NOW), { collateral: usd('2000'), now: () => clock });
    const btc = venue.market('BTC-PERP');
    const intent = {
      market: 'BTC-PERP' as const,
      side: 'long' as const,
      orderType: 'post_only' as const,
      price: btc.markPrice - btc.tickSize,
      quantity: btc.minQuantity,
      reduceOnly: false,
      agent: 'test',
    };
    const broken = new Engine({
      venue,
      policy,
      journal: await Journal.open(join(root, 'broken.jsonl'), signer, policyHash(policy)),
      now: () => clock,
      ledger: {
        view: () => Promise.resolve({ day, used: 0n, stopped: false }),
        reserve: () => Promise.reject(new Error('disk')),
        release: () => Promise.resolve(),
        trip: () => Promise.resolve(),
        pause: () => Promise.resolve({ state: 'off' }),
      },
    });
    const disk = await broken.submit(intent);
    expect(disk.execution?.result.error).toMatch(/disk/);
    const capped = new Engine({
      venue,
      policy,
      journal: await Journal.open(join(root, 'capped.jsonl'), signer, policyHash(policy)),
      now: () => clock,
      ledger: {
        view: () => Promise.resolve({ day, used: 0n, stopped: false }),
        reserve: () => Promise.resolve({ ok: false, reason: 'daily notional cap' }),
        release: () => Promise.resolve(),
        trip: () => Promise.resolve(),
        pause: () => Promise.resolve({ state: 'off' }),
      },
    });
    const refused = await capped.submit(intent);
    expect(refused.execution?.result.error).toBe('daily notional cap');
    const throwRoot = await dir();
    const throwFile = join(throwRoot, 'guard-state.json');
    await GuardStore.init(throwFile, throwRoot, NOW);
    const throwStore = new GuardStore(throwFile, throwRoot);
    const throwing = new Engine({
      venue: {
        mode: venue.mode,
        account: venue.account,
        sender: venue.sender,
        snapshot: (n) => venue.snapshot(n),
        sizing: (m, i) => venue.sizing(m, i),
        place: () => Promise.reject(new Error('timeout')),
        cancel: (m, o) => venue.cancel(m, o),
        close: () => venue.close(),
      },
      policy,
      journal: await Journal.open(join(throwRoot, 'throw.jsonl'), signer, policyHash(policy)),
      now: () => clock,
      ledger: throwStore,
    });
    await expect(throwing.submit(intent)).rejects.toThrow(/timeout/);
    expect((await throwStore.view(NOW)).used > 0n).toBe(true);
    clock += 1;
  });

  it('blocks an opening when the guard file cannot be read, and refuses init on a bad journal', async () => {
    const root = await dir();
    await writeFile(join(root, 'bad.jsonl'), '{', 'utf8');
    await expect(GuardStore.init(join(root, 'g.json'), root, NOW)).rejects.toMatchObject({
      code: 'unreadable',
    });
    await mkdir(join(root, 'dir-state'));
    await expect(GuardStore.init(join(root, 'dir-state'), root, NOW)).rejects.toMatchObject({
      code: 'unreadable',
    });
    await mkdir(join(root, 'not-a-file'));
    await expect(GuardStore.tripIfPresent(join(root, 'not-a-file'), root, 'x', NOW)).rejects.toMatchObject({
      code: 'unreadable',
    });
    const clean = await dir();
    const venue = new SimVenue(simMarkets(NOW), { collateral: usd('2000'), now: () => NOW });
    const btc = venue.market('BTC-PERP');
    const engine = new Engine({
      venue,
      policy,
      journal: await Journal.open(join(clean, 'miss.jsonl'), signer, policyHash(policy)),
      now: () => NOW,
      ledger: new GuardStore(join(clean, 'absent.json'), clean),
    });
    const missed = await engine.submit({
      market: 'BTC-PERP',
      side: 'long',
      orderType: 'post_only',
      price: btc.markPrice - btc.tickSize,
      quantity: btc.minQuantity,
      reduceOnly: false,
      agent: 'test',
    });
    expect(missed.execution?.result.ok).toBe(false);
    expect(missed.execution?.result.error).toMatch(/missing/);
    const ready = join(root, 'ready.json');
    await mkdir(join(root, 'empty-journals'));
    await GuardStore.init(ready, join(root, 'empty-journals'), NOW);
    const readyStore = new GuardStore(ready, join(root, 'empty-journals'));
    await expect(readyStore.reserve('nope', 1n, NOW, usd('400'))).rejects.toMatchObject({ code: 'corrupt' });
    await expect(readyStore.reserve(`0x${'ab'.repeat(16)}`, -1n, NOW, usd('400'))).rejects.toMatchObject({
      code: 'corrupt',
    });
    await writeFile(join(root, 'empty-journals', 'bad.jsonl'), '{', 'utf8');
    await expect(readyStore.reserve(`0x${'cd'.repeat(16)}`, 1n, NOW, usd('400'))).rejects.toMatchObject({
      code: 'unreadable',
    });
    expect(() =>
      usedToday({ version: 1, day: '2099-01-01', used: 0n, pending: {}, stop: { on: false } }, NOW),
    ).toThrow(/after/);
  });
});
