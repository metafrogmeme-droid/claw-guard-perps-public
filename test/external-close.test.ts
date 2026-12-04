// Who closed a position that went flat: our own reduce / close-out / kill switch, or the venue (liquidation,
// backstop takeover, ADL), or nobody we can name (external_flat). Mocked liquidation rows only; no network.
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { privateKeyToAccount } from 'viem/accounts';
import { describe, expect, it, vi } from 'vitest';

import { tallyJournal } from '../src/cli/accounting.js';
import { Engine } from '../src/engine/engine.js';
import { DEMO_POLICY, parsePolicy, policyHash } from '../src/gate/policy.js';
import { usd } from '../src/gate/units.js';
import {
  classifyFlat,
  closeLabel,
  closingSide,
  evidenceText,
  externalRecord,
  FlatWatch,
  ownClosesFromReceipts,
  venueReason,
  type ExternalFlat,
  type FlatQuery,
  type OwnClose,
} from '../src/guard/external-close.js';
import { stopFromReceipts } from '../src/guard/state.js';
import { planFlatten } from '../src/killswitch/index.js';
import { anchorCode } from '../src/receipts/anchor.js';
import { Journal, readJournal, readJournalDir } from '../src/receipts/journal.js';
import { verifyChain } from '../src/receipts/receipt.js';
import { SimVenue, simMarkets, type VenueLiquidation } from '../src/venue/index.js';
import { NOW, openLedger } from './fixtures.js';

// anvil test key 0 (public, allowlisted in .gitleaks.toml)
const signer = privateKeyToAccount('0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80');
const policy = parsePolicy(DEMO_POLICY);
const ME = '0x00000000000000000000000000000000005e1a7e'; // the sim account
const PEER = '0x000000000000000000000000000000000000beef';
const BTC_POOL = '0x4181dd08e73bbcdd1ba3e615a18f6abd941b94c0';
const ETH_POOL = '0xd6cb1dd58580b84d76068ac21594219ce03aeddf';
const VENUE_TX = `0x${'ab'.repeat(32)}`;

const query = (over: Partial<FlatQuery> = {}): FlatQuery => ({
  account: ME,
  market: 'BTC-PERP',
  pool: BTC_POOL,
  from: NOW - 60,
  to: NOW,
  closingSide: 'short',
  ...over,
});

const row = (over: Partial<VenueLiquidation> = {}): VenueLiquidation => ({
  kind: 'AutoDeleveraged',
  account: PEER,
  pool: BTC_POOL,
  counterparty: ME,
  size: '-13000',
  timestamp: NOW - 10,
  txHash: VENUE_TX,
  ...over,
});

const rows =
  (...r: VenueLiquidation[]) =>
  (): Promise<readonly VenueLiquidation[]> =>
    Promise.resolve(r);
const noOwn = (): readonly OwnClose[] => [];

async function rig() {
  let clock = NOW;
  const sim = new SimVenue(simMarkets(NOW), { collateral: usd('1000'), now: () => clock, seed: 1 });
  const dir = await mkdtemp(join(tmpdir(), 'cgp-close-'));
  const path = join(dir, 'j.jsonl');
  const journal = await Journal.open(path, signer, policyHash(policy));
  const engine = new Engine({ venue: sim, policy, journal, now: () => clock, ledger: openLedger() });
  const qty = sim.market('BTC-PERP').minQuantity;
  return {
    sim,
    journal,
    engine,
    dir,
    path,
    qty,
    tick: (sec: number) => {
      clock += sec;
    },
  };
}

describe('own closes from receipts', () => {
  it('labels a close-out reduce close_out, with closeReason on the flatten header', async () => {
    const { sim, journal, engine, qty } = await rig();
    sim.setPosition('BTC-PERP', qty);
    await engine.abort('end of session: time is up');
    expect((await sim.snapshot(['BTC-PERP'])).account.positions).toEqual({});
    const header = journal.receipts.find((r) => r.kind === 'session_aborted');
    expect(header?.data['closeReason']).toBe('close_out');
    const own = ownClosesFromReceipts(journal.receipts, NOW - 60, NOW + 60);
    expect(own).toHaveLength(1);
    expect(own[0]).toMatchObject({ market: 'BTC-PERP', side: 'short', reason: 'close_out', filled: qty });
    expect(own[0]?.txHash).toMatch(/^0x/);
  });

  it('labels a kill-switch reduce kill_switch, and a later reduce-only order after the rearm own_reduce', async () => {
    const { sim, journal, engine, qty, tick } = await rig();
    sim.setPosition('BTC-PERP', -qty);
    await engine.kill('operator kill');
    expect(journal.receipts.find((r) => r.kind === 'kill_switch')?.data['closeReason']).toBe('kill_switch');
    await engine.rearm();
    tick(30);
    sim.setPosition('ETH-PERP', sim.market('ETH-PERP').minQuantity);
    const snap = await engine.snapshot();
    const reduce = planFlatten(policy, snap.account.positions, [], snap.markets).reduces[0];
    if (reduce === undefined) throw new Error('no reduce planned');
    const sent = await engine.submit({ ...reduce, agent: 'operator', reason: 'manual close' });
    expect(sent.execution?.result.ok).toBe(true);
    const own = ownClosesFromReceipts(journal.receipts, NOW - 60, NOW + 60);
    expect(own.map((x) => [x.market, x.side, x.reason])).toEqual([
      ['BTC-PERP', 'long', 'kill_switch'],
      ['ETH-PERP', 'short', 'own_reduce'],
    ]);
  });

  it('counts only accepted places with a fill, inside the window, linked to a well-formed decision', async () => {
    const { journal } = await rig();
    const decide = (intent: Record<string, unknown>) =>
      journal.append('decision', { intent, verdict: 'allowed' }, NOW - 5);
    const maker = await decide({ market: 'BTC-PERP', side: 'short', reduceOnly: false });
    const odd = await decide({ market: 'BTC-PERP', side: 'sideways', reduceOnly: true });
    const noMarket = await decide({ side: 'short', reduceOnly: true });
    const place = (decision: unknown, extra: Record<string, unknown>, ts = NOW - 5) =>
      journal.append('execution', { action: 'place', decision, ...extra }, ts);
    await place(maker.hash, { ok: true, filled: 13000n }); // counted, no tx hash
    await place(maker.hash, { ok: true, filled: 0n }); // resting, nothing filled yet
    await place(maker.hash, { ok: false, filled: 0n, error: 'reverted' });
    await place(maker.hash, { ok: true, filled: 13000n }, NOW - 600); // outside the window
    await place(odd.hash, { ok: true, filled: 13000n });
    await place(noMarket.hash, { ok: true, filled: 13000n });
    await place('0xnot-a-decision', { ok: true, filled: 13000n });
    await place(42, { ok: true, filled: 'lots' });
    await journal.append('kill_switch', { action: 'trip', reason: 'x', reduces: 'not a list' }, NOW - 4);
    await journal.append('execution', { action: 'cancel', ok: true, orderId: 1n }, NOW - 4);
    const own = ownClosesFromReceipts(journal.receipts, NOW - 60, NOW);
    expect(own).toEqual([
      { market: 'BTC-PERP', side: 'short', at: NOW - 5, reason: 'own_fill', filled: 13000n },
    ]);
  });
});

describe('own closes after a flatten', () => {
  it('credits the flatten only with the reduce it planned, not a later order in the same market', async () => {
    const { journal } = await rig();
    await journal.append(
      'session_aborted',
      { action: 'abort', reduces: [{ market: 'BTC-PERP', agent: 'kill-switch', reduceOnly: true }] },
      NOW - 20,
    );
    const planned = await journal.append(
      'decision',
      {
        intent: { market: 'BTC-PERP', side: 'short', reduceOnly: true, agent: 'kill-switch' },
        verdict: 'allowed',
      },
      NOW - 20,
    );
    const later = await journal.append(
      'decision',
      {
        intent: { market: 'BTC-PERP', side: 'short', reduceOnly: true, agent: 'operator' },
        verdict: 'allowed',
      },
      NOW - 10,
    );
    for (const d of [planned, later])
      await journal.append('execution', { action: 'place', decision: d.hash, ok: true, filled: 1n }, d.ts);
    expect(ownClosesFromReceipts(journal.receipts, NOW - 60, NOW).map((x) => x.reason)).toEqual([
      'close_out',
      'own_reduce',
    ]);
  });
});

describe('venue rows', () => {
  it('reads the account side of each stage', () => {
    const at = (r: VenueLiquidation[]) => venueReason(r, ME, BTC_POOL, NOW - 60, NOW)?.reason;
    expect(at([row()])).toBe('adl');
    expect(at([row({ kind: 'PositionLiquidated', account: ME, counterparty: null })])).toBe('liquidation');
    expect(at([row({ kind: 'AccountLiquidated', account: ME, pool: null, counterparty: null })])).toBe(
      'liquidation',
    );
    // our bankrupt leg closed through ADL is still our liquidation
    expect(at([row({ account: ME, counterparty: PEER })])).toBe('liquidation');
    expect(
      at([
        row({ kind: 'PositionLiquidated', account: ME, counterparty: null }),
        row({ kind: 'PositionTakenOver', account: ME, counterparty: PEER }),
      ]),
    ).toBe('backstop_takeover');
    expect(at([row({ kind: 'PositionTransferred', account: ME.toUpperCase().replace('0X', '0x') })])).toBe(
      'backstop_takeover',
    );
  });

  it('ignores rows for another pool, another account, outside the window, or a stage that closes nothing', () => {
    const at = (r: VenueLiquidation[]) => venueReason(r, ME, BTC_POOL, NOW - 60, NOW);
    expect(at([row({ pool: ETH_POOL })])).toBeUndefined();
    expect(at([row({ counterparty: PEER })])).toBeUndefined();
    expect(at([row({ timestamp: NOW - 3600 })])).toBeUndefined();
    expect(at([row({ timestamp: NOW + 61 })])).toBeUndefined();
    expect(at([row({ kind: 'Throttled', account: ME })])).toBeUndefined();
    expect(at([row({ kind: 'PositionLiquidated', account: ME, pool: null })])).toBeUndefined();
    // we took over someone else's position as the bidder: that opens, it does not close ours
    expect(at([row({ kind: 'PositionTakenOver', account: PEER, counterparty: ME })])).toBeUndefined();
  });
});

describe('classifyFlat', () => {
  it('our own reduce-to-flat is never labelled ADL or liquidation, even with a venue row in the window', async () => {
    const { sim, journal, engine, qty } = await rig();
    sim.setPosition('BTC-PERP', qty);
    await engine.abort('end of session');
    const liquidations = vi.fn(rows(row(), row({ kind: 'PositionLiquidated', account: ME })));
    const c = await classifyFlat(
      query(),
      { own: (a, b) => ownClosesFromReceipts(journal.receipts, a, b), liquidations },
      { attempts: 3 },
    );
    expect(c).toMatchObject({ external: false, reason: 'close_out', label: 'closed at close-out' });
    expect(c.evidence['filled']).toBe(qty.toString());
    expect(liquidations).not.toHaveBeenCalled();
  });

  it('prefers the flatten that sent the fill, then the latest fill', async () => {
    const own: OwnClose[] = [
      { market: 'BTC-PERP', side: 'short', at: NOW - 30, reason: 'own_fill', filled: 1n },
      { market: 'BTC-PERP', side: 'short', at: NOW - 20, reason: 'own_reduce', filled: 1n },
      { market: 'BTC-PERP', side: 'short', at: NOW - 10, reason: 'own_reduce', filled: 2n, txHash: '0x01' },
      { market: 'BTC-PERP', side: 'long', at: NOW - 5, reason: 'kill_switch', filled: 1n },
      { market: 'ETH-PERP', side: 'short', at: NOW - 5, reason: 'close_out', filled: 1n },
    ];
    const c = await classifyFlat(query(), { own: () => own });
    expect(c).toMatchObject({ reason: 'own_reduce', evidence: { ownTxHash: '0x01', filled: '2' } });
    // side unknown: the kill-switch fill on the other side counts too
    const sideUnknown: FlatQuery = {
      account: ME,
      market: 'BTC-PERP',
      pool: BTC_POOL,
      from: NOW - 60,
      to: NOW,
    };
    const any = await classifyFlat(sideUnknown, { own: () => own });
    expect(any.reason).toBe('kill_switch');
  });

  it('labels a flat with an AutoDeleveraged row for the account adl', async () => {
    const c = await classifyFlat(query(), { own: noOwn, liquidations: rows(row()) });
    expect(c).toMatchObject({
      external: true,
      reason: 'adl',
      label: 'auto-deleveraged by the venue (ADL)',
      evidence: { kinds: ['AutoDeleveraged'], rows: 1, venueTxHash: VENUE_TX, counterparty: PEER },
    });
    expect(evidenceText(c)).toBe(` (AutoDeleveraged, venueTxHash ${VENUE_TX}, counterparty ${PEER})`);
  });

  it('labels a flat with a PositionLiquidated row liquidation, and a takeover backstop_takeover', async () => {
    const liq = await classifyFlat(query(), {
      own: noOwn,
      liquidations: rows(row({ kind: 'PositionLiquidated', account: ME, counterparty: null })),
    });
    expect(liq).toMatchObject({ external: true, reason: 'liquidation', label: 'liquidated by the venue' });
    expect(liq.evidence['counterparty']).toBeUndefined();
    const take = await classifyFlat(query(), {
      own: noOwn,
      liquidations: rows(row({ kind: 'PositionTakenOver', account: ME, counterparty: PEER })),
    });
    expect(take).toMatchObject({ reason: 'backstop_takeover', evidence: { counterparty: PEER } });
  });

  it('gives the conservative external_flat with no own receipt and no matching row', async () => {
    const sleep = vi.fn(() => Promise.resolve());
    const c = await classifyFlat(
      query(),
      { own: noOwn, liquidations: rows(row({ pool: ETH_POOL })) },
      { attempts: 3, waitMs: 5, sleep },
    );
    expect(c).toMatchObject({
      external: true,
      reason: 'external_flat',
      evidence: { reads: 3, note: 'no own fill and no venue liquidation row in the window' },
    });
    expect(c.label).toBe(closeLabel('external_flat'));
    expect(sleep).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledWith(5);
  });

  it('waits for a lagging indexer before it gives up', async () => {
    const reads = [[], [row()]];
    const liquidations = vi.fn(() => Promise.resolve(reads.shift() ?? []));
    const c = await classifyFlat(
      query(),
      { own: noOwn, liquidations },
      { attempts: 3, sleep: () => Promise.resolve() },
    );
    expect(c.reason).toBe('adl');
    expect(liquidations).toHaveBeenCalledTimes(2);
  });

  it('finds an own fill written while it waited (another process is slower than the push)', async () => {
    let calls = 0;
    const own = (): readonly OwnClose[] =>
      ++calls < 2 ? [] : [{ market: 'BTC-PERP', side: 'short', at: NOW, reason: 'own_reduce', filled: 1n }];
    const c = await classifyFlat(
      query(),
      { own, liquidations: rows() },
      { attempts: 3, sleep: () => Promise.resolve() },
    );
    expect(c).toMatchObject({ external: false, reason: 'own_reduce' });
  });

  it('a failed or missing read is evidence of nothing: external_flat, with the error noted', async () => {
    const failed = await classifyFlat(
      query(),
      { own: noOwn, liquidations: () => Promise.reject(new Error('indexer said no')) },
      { attempts: 2, sleep: () => Promise.resolve() },
    );
    expect(failed).toMatchObject({
      reason: 'external_flat',
      evidence: { readError: 'indexer said no', reads: 0 },
    });
    const none = await classifyFlat(query(), { own: noOwn });
    expect(none.evidence['note']).toBe('no own fill in the window; the venue cannot list liquidations');
    const ownFailed = await classifyFlat(query(), {
      own: () => Promise.reject(new Error('journal unreadable')),
      liquidations: rows(),
    });
    expect(ownFailed).toMatchObject({
      reason: 'external_flat',
      evidence: { ownReadError: 'journal unreadable' },
    });
    // a later good read clears an earlier read error
    let n = 0;
    const flaky = () => (++n === 1 ? Promise.reject(new Error('blip')) : Promise.resolve([]));
    const cleared = await classifyFlat(
      query(),
      { own: noOwn, liquidations: flaky },
      { attempts: 2, sleep: () => Promise.resolve() },
    );
    expect(cleared.evidence['readError']).toBeUndefined();
    expect(cleared.evidence['reads']).toBe(1);
  });

  it('one of our orders gone from the closing side is own_fill, but a venue row still wins', async () => {
    const liquidations = vi.fn(rows());
    const weak = await classifyFlat(query(), { own: noOwn, weakOwn: true, liquidations }, { attempts: 3 });
    expect(weak).toMatchObject({ external: false, reason: 'own_fill' });
    expect(liquidations).toHaveBeenCalledTimes(1); // no indexer wait when our own order explains it
    const venue = await classifyFlat(query(), { own: noOwn, weakOwn: true, liquidations: rows(row()) });
    expect(venue.reason).toBe('adl');
  });

  it('uses the slack on both sides of the window', async () => {
    const late = await classifyFlat(query(), {
      own: noOwn,
      liquidations: rows(row({ timestamp: NOW + 20 })),
    });
    expect(late.reason).toBe('adl');
    const tight = await classifyFlat(
      query(),
      { own: noOwn, liquidations: rows(row({ timestamp: NOW + 20 })) },
      { slackSec: 0 },
    );
    expect(tight.reason).toBe('external_flat');
  });
});

describe('helpers', () => {
  it('closingSide, labels and the external record', async () => {
    expect(closingSide(5n)).toBe('short');
    expect(closingSide(-5n)).toBe('long');
    expect(closeLabel('kill_switch')).toBe('closed by the kill switch');
    expect(closeLabel('own_fill')).toBe('closed by a fill of our own order');
    const c = (await classifyFlat(query(), { own: noOwn, liquidations: rows(row()) })) as ExternalFlat;
    expect(externalRecord(c)).toEqual({
      market: 'BTC-PERP',
      reason: 'adl',
      label: 'auto-deleveraged by the venue (ADL)',
      at: NOW,
      evidence: c.evidence,
    });
    expect(evidenceText({ ...c, evidence: {} })).toBe('');
  });

  it('FlatWatch reports markets that went from non-zero to zero, with the window', () => {
    const w = new FlatWatch({ 'BTC-PERP': 0n }, NOW);
    expect(w.observe({ 'BTC-PERP': 13000n, 'ETH-PERP': -4n }, NOW + 60)).toEqual([]);
    expect(w.observe({ 'BTC-PERP': 26000n }, NOW + 120)).toEqual([
      { market: 'ETH-PERP', previous: -4n, from: NOW + 60, to: NOW + 120 },
    ]);
    expect(w.observe({ 'BTC-PERP': 0n }, NOW + 180)).toEqual([
      { market: 'BTC-PERP', previous: 26000n, from: NOW + 120, to: NOW + 180 },
    ]);
    expect(w.observe({}, NOW + 240)).toEqual([]);
  });
});

describe('external_close receipt', () => {
  it('appends, verifies, anchors as an execution and changes no verdict count or stop', async () => {
    const { journal, engine, path } = await rig();
    const c = await classifyFlat(query(), { own: noOwn, liquidations: rows(row()) });
    if (!c.external) throw new Error('expected an external close');
    const r = await engine.recordExternalClose(c, 'session');
    expect(r.kind).toBe('execution');
    expect(r.data).toMatchObject({
      action: 'external_close',
      closeReason: 'adl',
      market: 'BTC-PERP',
      pool: BTC_POOL,
      source: 'session',
      evidence: { venueTxHash: VENUE_TX, kinds: ['AutoDeleveraged'] },
    });
    expect(r.data['txHash']).toBeUndefined();
    expect(anchorCode(r)).toBe(4);
    const back = await readJournal(path);
    expect((await verifyChain(back, signer.address)).ok).toBe(true);
    expect(back.at(-1)?.hash).toBe(r.hash);
    expect(stopFromReceipts(back)).toBe(false);
    const books = tallyJournal(journal.receipts);
    expect(books.session.sent).toBe(0);
    expect(books.closeOut.sent).toBe(0);
  });

  it('readJournalDir returns only journals whose chain verifies', async () => {
    const { journal, dir } = await rig();
    await journal.append('execution', { action: 'cancel', ok: true }, NOW);
    const good = (await readJournal(join(dir, 'j.jsonl'))).map((r) => JSON.stringify(r)).join('\n');
    await writeFile(join(dir, 'tampered.jsonl'), good.replace('"cancel"', '"place"'));
    await writeFile(join(dir, 'broken.jsonl'), 'not json\n');
    await writeFile(join(dir, 'notes.txt'), 'ignored');
    const all = await readJournalDir(dir);
    expect(all).toHaveLength(1);
    expect(all[0]?.[0]?.data['action']).toBe('cancel');
    expect(await readJournalDir(join(dir, 'missing'))).toEqual([]);
    await expect(readJournalDir(join(dir, 'notes.txt'))).rejects.toThrow();
  });
});
