import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { encodeAbiParameters, encodeEventTopics, getAddress, pad, parseAbi, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { describe, expect, it, vi } from 'vitest';

import { Engine } from '../src/engine/engine.js';
import { DEMO_POLICY, parsePolicy, policyHash } from '../src/gate/policy.js';
import { usd } from '../src/gate/units.js';
import {
  decodePosition,
  flatReasonHandler,
  judgePosition,
  POSITION_UPDATED,
  PositionGuard,
  positionWatchParams,
  type PositionVerdict,
} from '../src/reactivity/positions.js';
import type { RawNotification, ReactivityTransport, WatchHandlers } from '../src/reactivity/watch.js';
import { Journal } from '../src/receipts/journal.js';
import { verifyChain } from '../src/receipts/receipt.js';
import { SimVenue, simMarkets, toVenueLiquidations } from '../src/venue/index.js';
import { NOW, openLedger } from './fixtures.js';

const BANK: Hex = '0x478769E1177C0773c43A593DCCc4Ad15F15F1394';
const ACCOUNT: Hex = '0x3C9650bb62e913c33F662D6De2F4C0C5C617a898';
const BTC_POOL: Hex = '0x4181dd08e73bbcdd1ba3e615a18f6abd941b94c0';
const ODD_POOL: Hex = '0x00000000000000000000000000000000000000aa';
const policy = parsePolicy(DEMO_POLICY);
const ABI = parseAbi([
  'event PositionUpdated(address indexed account, address indexed perpPool, int128 newSize, uint128 avgEntryPrice, int256 realizedPnl, int256 entryFundingIndex)',
]);
const BTC = { market: 'BTC-PERP', baseDecimals: 8, markPrice: usd('78000') };

function upd(size: bigint, opts: { account?: Hex; pool?: Hex; pnl?: bigint } = {}): RawNotification {
  return {
    address: BANK,
    topics: encodeEventTopics({
      abi: ABI,
      eventName: 'PositionUpdated',
      args: { account: opts.account ?? ACCOUNT, perpPool: opts.pool ?? BTC_POOL },
    }) as Hex[],
    data: encodeAbiParameters(
      [{ type: 'int128' }, { type: 'uint128' }, { type: 'int256' }, { type: 'int256' }],
      [size, usd('78197.2'), opts.pnl ?? 0n, 0n],
    ),
  };
}

describe('PositionUpdated watch', () => {
  it('filters MarginBank PositionUpdated on topic1 = account', () => {
    const p = positionWatchParams(BANK, ACCOUNT);
    expect(p.address).toBe(BANK);
    expect(p.topics).toEqual([[POSITION_UPDATED], pad(ACCOUNT.toLowerCase() as Hex)]);
  });

  it('decodes the event (and ignores anything else)', () => {
    const d = decodePosition(upd(14_000n, { pnl: 896n }));
    expect(d?.pool.toLowerCase()).toBe(BTC_POOL);
    expect(d).toMatchObject({
      newSize: 14_000n,
      realizedPnl: 896n,
    });
    expect(decodePosition({ address: BANK, topics: [`0x${'00'.repeat(32)}`], data: '0x' })).toBeUndefined();
  });

  it('judges each case with the gate wording', () => {
    const j = (size: bigint, m: typeof BTC | undefined = BTC, stopped = false) =>
      judgePosition(decodePosition(upd(size)) ?? (undefined as never), m, policy, stopped);
    expect(j(0n).code).toBe('OK');
    expect(j(14_000n)).toMatchObject({
      code: 'OK',
      message: 'Allowed: within your limits (BTC-PERP 10.92 USD)',
    });
    expect(j(-100_000n).code).toBe('POSITION_CAP'); // 0.001 BTC = 78 USD > 60
    expect(j(-100_000n).message).toBe(
      'Blocked by your rule: POSITION_CAP (BTC-PERP position 78.00 USD, limit 60.00 USD)',
    );
    expect(
      judgePosition(decodePosition(upd(14_000n)) ?? (undefined as never), undefined, policy, false).code,
    ).toBe('UNKNOWN_MARKET');
    expect(j(14_000n, { ...BTC, market: 'DOGE-PERP' }).code).toBe('UNKNOWN_MARKET');
    expect(j(14_000n, BTC, true).code).toBe('WHILE_STOPPED');
    expect(j(14_000n, { ...BTC, markPrice: 0n }).code).toBe('OK');
  });
});

describe('PositionGuard', () => {
  function setup(stopped = false, onFlat?: ConstructorParameters<typeof PositionGuard>[0]['onFlat']) {
    let h: WatchHandlers | undefined;
    let unsub = false;
    const transport: ReactivityTransport = {
      subscribe: (_p, handlers) => {
        h = handlers;
        handlers.onConnect();
        return Promise.resolve({
          unsubscribe: () => {
            unsub = true;
            return Promise.resolve();
          },
        });
      },
    };
    const breaches: PositionVerdict[] = [];
    const lines: string[] = [];
    const g = new PositionGuard({
      transport,
      marginBank: BANK,
      account: ACCOUNT,
      policy,
      market: (pool) => (pool.toLowerCase() === BTC_POOL ? BTC : undefined),
      stopped: () => stopped,
      onBreach: (v) => {
        breaches.push(v);
        return v.code === 'UNKNOWN_MARKET' ? Promise.reject(new Error('venue down')) : Promise.resolve();
      },
      ...(onFlat === undefined ? {} : { onFlat }),
      log: (l) => lines.push(l),
    });
    return { g, breaches, lines, h: () => h, unsub: () => unsub };
  }

  it('reacts to a breach pushed on-chain and ignores in-limit updates and other accounts', async () => {
    const s = setup();
    await s.g.start();
    s.g.push(upd(14_000n));
    s.g.push(upd(500_000n, { account: '0x000000000000000000000000000000000000dEaD' }));
    s.g.push(upd(0n));
    await s.g.idle();
    expect(s.breaches).toHaveLength(0);
    s.g.push(upd(100_000n));
    await s.g.idle();
    expect(s.breaches.map((b) => b.code)).toEqual(['POSITION_CAP']);
    expect(s.g.events).toHaveLength(3);
    s.h()?.onError(new Error('websocket closed'));
    expect(s.lines.some((l) => l.includes('subscribed'))).toBe(true);
    expect(s.lines.some((l) => l.includes('websocket closed'))).toBe(true);
    await s.g.stop();
    expect(s.unsub()).toBe(true);
  });

  it('logs a failed reaction and keeps guarding; a position while stopped is a breach', async () => {
    const s = setup(true);
    await s.g.start();
    s.g.push(upd(14_000n, { pool: ODD_POOL }));
    s.g.push(upd(14_000n));
    await s.g.idle();
    expect(s.breaches.map((b) => b.code)).toEqual(['UNKNOWN_MARKET', 'WHILE_STOPPED']);
    expect(s.lines.some((l) => l.includes('reaction failed: venue down'))).toBe(true);
    expect(s.g.breaches).toBe(2);
  });

  it('asks who closed each flat on its own queue: a slow answer does not hold up a breach', async () => {
    let release: () => void = () => undefined;
    const held = new Promise<void>((r) => {
      release = r;
    });
    const flats: { size: bigint; market: string | undefined; previous: bigint | undefined }[] = [];
    const s = setup(false, (ev, m, previous) => {
      flats.push({ size: ev.newSize, market: m?.market, previous });
      return flats.length === 1 ? held : Promise.reject(new Error('indexer down'));
    });
    s.g.push(upd(14_000n));
    s.g.push(upd(0n));
    s.g.push(upd(100_000n));
    await vi.waitFor(() => {
      expect(s.breaches.map((b) => b.code)).toEqual(['POSITION_CAP']);
    });
    expect(flats).toEqual([{ size: 0n, market: 'BTC-PERP', previous: 14_000n }]);
    s.g.push(upd(0n, { pool: ODD_POOL }));
    release();
    await s.g.idle();
    expect(flats).toHaveLength(2);
    expect(flats[1]).toEqual({ size: 0n, market: undefined, previous: undefined });
    expect(s.lines.some((l) => l.includes('close reason failed: indexer down'))).toBe(true);
  });
});

describe('who closed a flat (watch)', () => {
  // anvil test key 0 (public, allowlisted in .gitleaks.toml)
  const signer = privateKeyToAccount('0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80');
  const transport: ReactivityTransport = {
    subscribe: () => Promise.resolve({ unsubscribe: () => Promise.resolve() }),
  };

  async function rig() {
    const sim = new SimVenue(simMarkets(NOW), { collateral: usd('1000'), now: () => NOW, account: ACCOUNT });
    const dir = await mkdtemp(join(tmpdir(), 'cgp-flat-'));
    const journal = await Journal.open(join(dir, 'w.jsonl'), signer, policyHash(policy));
    const engine = new Engine({ venue: sim, policy, journal, now: () => NOW, ledger: openLedger() });
    return { sim, journal, engine };
  }

  function guard(onFlat: ConstructorParameters<typeof PositionGuard>[0]['onFlat']) {
    return new PositionGuard({
      transport,
      marginBank: BANK,
      account: ACCOUNT,
      policy,
      market: (pool) => (pool.toLowerCase() === BTC_POOL ? BTC : undefined),
      stopped: () => false,
      onBreach: () => Promise.resolve(),
      ...(onFlat === undefined ? {} : { onFlat }),
    });
  }

  it('labels a flat with an AutoDeleveraged indexer row adl and journals it', async () => {
    const { journal, engine } = await rig();
    // the shape client.listLiquidations({ party, kinds }) serves (SDK LiquidationEvent), mocked
    const listLiquidations = vi.fn(() =>
      Promise.resolve([
        {
          id: `${'0x' + 'cd'.repeat(32)}_7`,
          chainId: 50383,
          account: '0x000000000000000000000000000000000000BEEF',
          pool: BTC_POOL.toUpperCase().replace('0X', '0x'),
          kind: 'AutoDeleveraged',
          size: '14000',
          price: '77000000000000000000000',
          counterparty: ACCOUNT,
          timestamp: String(NOW - 2),
          blockNumber: '39006738',
          txHash: `0x${'cd'.repeat(32)}`,
        },
      ]),
    );
    const lines: string[] = [];
    const g = guard(
      flatReasonHandler({
        account: ACCOUNT,
        journals: () => Promise.resolve([journal.receipts]),
        liquidations: async () => toVenueLiquidations(await listLiquidations()),
        record: (c) => engine.recordExternalClose(c, 'position-watch'),
        now: () => NOW,
        log: (l) => lines.push(l),
        classify: { attempts: 3, sleep: () => Promise.resolve() },
      }),
    );
    g.push(upd(14_000n));
    g.push(upd(0n));
    await g.idle();
    expect(lines).toEqual([
      `[close] BTC-PERP went flat: auto-deleveraged by the venue (ADL) (AutoDeleveraged, venueTxHash 0x${'cd'.repeat(32)}, counterparty 0x000000000000000000000000000000000000beef)`,
    ]);
    const r = journal.receipts.at(-1);
    expect(r?.kind).toBe('execution');
    expect(r?.data).toMatchObject({
      action: 'external_close',
      closeReason: 'adl',
      market: 'BTC-PERP',
      source: 'position-watch',
    });
    expect((await verifyChain(journal.receipts, signer.address)).ok).toBe(true);
  });

  it('our own kill-switch reduce to flat is not labelled liquidation and journals nothing new', async () => {
    const { sim, journal, engine } = await rig();
    sim.setPosition('BTC-PERP', 14_000n);
    await engine.kill('operator kill');
    const before = journal.receipts.length;
    const lines: string[] = [];
    const record = vi.fn(() => Promise.resolve());
    const g = guard(
      flatReasonHandler({
        account: ACCOUNT,
        journals: () => Promise.resolve([journal.receipts]),
        liquidations: () =>
          Promise.resolve([
            {
              kind: 'PositionLiquidated',
              account: ACCOUNT.toLowerCase(),
              pool: BTC_POOL,
              counterparty: null,
              size: '-14000',
              timestamp: NOW,
              txHash: `0x${'ef'.repeat(32)}`,
            },
          ]),
        record,
        now: () => NOW + 5,
        log: (l) => lines.push(l),
      }),
    );
    g.push(upd(14_000n));
    g.push(upd(0n));
    await g.idle();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('[close] BTC-PERP went flat: closed by the kill switch');
    expect(record).not.toHaveBeenCalled();
    expect(journal.receipts).toHaveLength(before);
  });

  it('a flat with no own receipt and no liquidation row is external_flat, logged even without --react', async () => {
    const lines: string[] = [];
    const g = guard(
      flatReasonHandler({
        account: ACCOUNT,
        journals: () => Promise.resolve([]),
        now: () => NOW,
        log: (l) => lines.push(l),
      }),
    );
    g.push(upd(0n, { pool: ODD_POOL }));
    await g.idle();
    expect(lines).toEqual([
      `[close] ${getAddress(ODD_POOL)} went flat: closed outside our orders (no own fill and no venue liquidation row found) (no own fill in the window; the venue cannot list liquidations)`,
    ]);
  });
});
