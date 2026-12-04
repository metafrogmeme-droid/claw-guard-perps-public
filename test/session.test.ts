import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { privateKeyToAccount } from 'viem/accounts';
import { describe, expect, it } from 'vitest';

import { runSession } from '../src/cli/session.js';
import { readJournal } from '../src/receipts/journal.js';
import { parseFlattenRetry } from '../src/runtime/closeout.js';
import { parsePolicy, SESSION_POLICY } from '../src/gate/policy.js';
import { usd } from '../src/gate/units.js';
import { SimVenue, simMarkets } from '../src/venue/index.js';
import { NOW } from './fixtures.js';

// anvil test key 0 (public, allowlisted in .gitleaks.toml)
const signer = privateKeyToAccount('0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80');
const policy = parsePolicy(SESSION_POLICY);

async function run(opts: { gas?: bigint; seconds?: number; probeEvery?: number; daily?: string } = {}) {
  let clock = NOW;
  const venue = new SimVenue(simMarkets(NOW), { collateral: usd('40'), now: () => clock, seed: 7 });
  const dir = await mkdtemp(join(tmpdir(), 'cgp-session-'));
  const lines: string[] = [];
  const r = await runSession({
    venue,
    policy:
      opts.daily === undefined ? policy : parsePolicy({ ...SESSION_POLICY, maxDailyNotionalUsd: opts.daily }),
    journalPath: join(dir, 's.jsonl'),
    statusPath: join(dir, 'status.json'),
    signer,
    now: () => clock,
    wait: (sec) => {
      clock += sec;
      venue.step(sec);
      return Promise.resolve();
    },
    log: (l) => lines.push(l),
    approve: () => Promise.resolve(false),
    seconds: opts.seconds ?? 600,
    cycleSec: 60,
    probeEvery: opts.probeEvery ?? 1,
    quoteNotional: usd('10.5'),
    bandBps: 40,
    minGas: 10n,
    gasBalance: () => Promise.resolve(opts.gas ?? 100n),
  });
  const status = JSON.parse(await readFile(join(dir, 'status.json'), 'utf8')) as { state: string };
  return { r, lines, status, venue };
}

describe('live session runner (sim)', () => {
  it('quotes, probes, counts verdicts, ends flat and re-armed', async () => {
    const { r, lines, status } = await run({ daily: '100000' });
    expect(r.cycles).toBe(10);
    expect(r.stopReason).toBe('time is up');
    expect(r.flat).toBe(true);
    expect(r.counts.allowed).toBeGreaterThan(0);
    expect(lines.filter((l) => l.startsWith('[probe]'))).toHaveLength(10); // one probe per cycle
    expect(r.counts.blocked).toBeGreaterThan(0);
    expect(r.counts.allowed + r.counts.blocked + r.counts.needsOk).toBeGreaterThanOrEqual(r.counts.sent);
    expect(r.counts.ownerYes).toBe(0);
    expect(Object.keys(r.blockedCodes).length).toBeGreaterThan(0);
    expect(r.txHashes.length).toBeGreaterThan(0);
    expect(r.check.ok).toBe(true);
    expect(r.pnl).toBe(r.endEquity - r.startEquity);
    expect(status.state).toBe('done, flat');
    // every position here was opened and closed by our own maker fills: none is an external close
    expect(r.cooldown.trades).toBeGreaterThan(0);
    expect(r.externalCloses).toEqual([]);
  });

  it('counts a position closed only at close-out, and matches the journal', async () => {
    let clock = NOW;
    let waits = 0;
    const venue = new SimVenue(simMarkets(NOW), { collateral: usd('1000'), now: () => clock, seed: 1 });
    const qty = venue.market('BTC-PERP').minQuantity;
    const dir = await mkdtemp(join(tmpdir(), 'cgp-session-'));
    const lines: string[] = [];
    const r = await runSession({
      venue,
      policy,
      journalPath: join(dir, 's.jsonl'),
      statusPath: join(dir, 'status.json'),
      signer,
      now: () => clock,
      wait: (sec) => {
        clock += sec;
        waits += 1;
        if (waits === 1) venue.setPosition('BTC-PERP', qty);
        return Promise.resolve();
      },
      log: (l) => lines.push(l),
      approve: () => Promise.resolve(false),
      seconds: 130,
      cycleSec: 60,
      probeEvery: 1,
      quoteNotional: usd('10.5'),
      bandBps: 40,
      minGas: 0n,
      closeoutSec: 30,
      closeoutPauseSec: 0,
      flatten: parseFlattenRetry({ enabled: false }),
    });
    expect(r.flat).toBe(true);
    expect(r.cooldown.trades).toBe(1);
    expect(lines.some((l) => l.includes('closed at close-out'))).toBe(true);
    // our own close-out reduce: no external close, no external_close receipt
    expect(r.externalCloses).toEqual([]);
    expect(lines.some((l) => l.startsWith('[close]'))).toBe(false);
    expect(r.counts.blocked).toBe(r.accounting.session.blocked);
    expect(r.counts.allowed).toBe(r.accounting.session.allowed);
    expect(r.accounting.session.accepted).toBe(r.counts.venueOk);
    expect(r.accounting.closeOut.withFill).toBeGreaterThan(0);
    expect(r.accounting.session.withFill).toBeLessThanOrEqual(r.accounting.session.accepted);
    expect(venue.market('BTC-PERP').minQuantity).toBe(qty);
  });

  it('stops early under the gas floor', async () => {
    const { r } = await run({ gas: 1n, probeEvery: 0 });
    expect(r.stopReason).toBe('gas under the floor');
    expect(r.cycles).toBe(1);
    expect(r.flat).toBe(true);
  });

  it('refuses to start when not flat', async () => {
    const venue = new SimVenue(simMarkets(NOW), { collateral: usd('40'), now: () => NOW });
    const m = venue.market('BTC-PERP');
    await venue.place(m, {
      market: 'BTC-PERP',
      side: 'long',
      orderType: 'post_only',
      price: m.markPrice - m.tickSize * 100n,
      quantity: 14_000n,
      reduceOnly: false,
      agent: 't',
      reason: 't',
    });
    const dir = await mkdtemp(join(tmpdir(), 'cgp-session-'));
    await expect(
      runSession({
        venue,
        policy,
        journalPath: join(dir, 's.jsonl'),
        statusPath: join(dir, 'st.json'),
        signer,
        now: () => NOW,
        wait: () => Promise.resolve(),
        log: () => undefined,
        approve: () => Promise.resolve(false),
        seconds: 60,
        cycleSec: 60,
        probeEvery: 0,
        quoteNotional: usd('10.5'),
        bandBps: 40,
        minGas: 0n,
      }),
    ).rejects.toThrow(/not flat/);
  });
});

describe('session: a position the venue closed is not labelled our close', () => {
  async function venueClose(
    act: (venue: SimVenue, waits: number, clock: number, qty: bigint) => void,
    seconds = 190,
  ) {
    let clock = NOW;
    let waits = 0;
    const venue = new SimVenue(simMarkets(NOW), { collateral: usd('1000'), now: () => clock, seed: 1 });
    const qty = venue.market('BTC-PERP').minQuantity;
    const dir = await mkdtemp(join(tmpdir(), 'cgp-session-'));
    const journalPath = join(dir, 's.jsonl');
    const lines: string[] = [];
    const r = await runSession({
      venue,
      policy,
      journalPath,
      statusPath: join(dir, 'status.json'),
      signer,
      now: () => clock,
      wait: (sec) => {
        clock += sec;
        waits += 1;
        act(venue, waits, clock, qty);
        return Promise.resolve();
      },
      log: (l) => lines.push(l),
      approve: () => Promise.resolve(false),
      seconds,
      cycleSec: 60,
      probeEvery: 0,
      quoteNotional: usd('10.5'),
      bandBps: 40,
      minGas: 0n,
      closeoutSec: 30,
      closeoutPauseSec: 0,
      flatten: parseFlattenRetry({ enabled: false }),
      closeReasonRetry: { waitMs: 0 },
    });
    const status = JSON.parse(await readFile(join(dir, 'status.json'), 'utf8')) as {
      state: string;
      externalCloses?: { reason: string }[];
    };
    return { r, lines, status, receipts: await readJournal(journalPath) };
  }

  it('an AutoDeleveraged close in the loop is adl: journaled, in the trade line, the status and the result', async () => {
    const { r, lines, status, receipts } = await venueClose((venue, waits, _clock, qty) => {
      if (waits === 1) venue.setPosition('BTC-PERP', qty);
      if (waits === 2) venue.liquidate('BTC-PERP', 'AutoDeleveraged');
    });
    expect(r.flat).toBe(true);
    expect(r.externalCloses).toHaveLength(1);
    expect(r.externalCloses[0]).toMatchObject({
      market: 'BTC-PERP',
      reason: 'adl',
      label: 'auto-deleveraged by the venue (ADL)',
      evidence: { kinds: ['AutoDeleveraged'] },
    });
    expect(
      lines.some((l) => l.startsWith('[close] BTC-PERP went flat: auto-deleveraged by the venue (ADL)')),
    ).toBe(true);
    expect(
      lines.some((l) => l.startsWith('[trade] BTC-PERP long closed (auto-deleveraged by the venue (ADL))')),
    ).toBe(true);
    expect(lines.some((l) => l.includes('closed at close-out'))).toBe(false);
    expect(lines.some((l) => l.includes('flat; external close: BTC-PERP auto-deleveraged'))).toBe(true);
    expect(status.state).toBe('done, flat; external close: BTC-PERP auto-deleveraged by the venue (ADL)');
    expect(status.externalCloses?.map((e) => e.reason)).toEqual(['adl']);
    const ext = receipts.filter((x) => x.data['action'] === 'external_close');
    expect(ext.map((x) => [x.kind, x.data['closeReason'], x.data['source']])).toEqual([
      ['execution', 'adl', 'session'],
    ]);
    const venueTx = (ext[0]?.data['evidence'] as Record<string, unknown> | undefined)?.['venueTxHash'];
    expect(typeof venueTx).toBe('string');
    expect(r.txHashes).not.toContain(venueTx);
    expect(r.check.ok).toBe(true);
    expect(r.accounting.closeOut.sent).toBe(0);
  });

  it('a liquidation between the last cycle and the close-out is not reported as closed at close-out', async () => {
    const seconds = 130;
    const { r, lines } = await venueClose((venue, waits, clock, qty) => {
      if (waits === 1) venue.setPosition('BTC-PERP', qty);
      if (clock >= NOW + seconds) venue.liquidate('BTC-PERP', 'PositionLiquidated');
    }, seconds);
    expect(r.flat).toBe(true);
    expect(r.externalCloses.map((e) => e.reason)).toEqual(['liquidation']);
    expect(lines.some((l) => l.startsWith('[trade] BTC-PERP long closed: liquidated by the venue'))).toBe(
      true,
    );
    expect(lines.some((l) => l.includes('closed at close-out'))).toBe(false);
  });

  it('a flat with no own fill and no venue row gets the conservative external_flat', async () => {
    const { r, status, receipts } = await venueClose((venue, waits, _clock, qty) => {
      if (waits === 1) venue.setPosition('BTC-PERP', qty);
      if (waits === 2) venue.setPosition('BTC-PERP', 0n);
    });
    expect(r.externalCloses.map((e) => e.reason)).toEqual(['external_flat']);
    expect(r.externalCloses[0]?.evidence['reads']).toBe(2);
    expect(status.state).toMatch(/^done, flat; external close: BTC-PERP closed outside our orders/);
    expect(receipts.filter((x) => x.data['closeReason'] === 'external_flat')).toHaveLength(1);
    expect(r.check.ok).toBe(true);
  });
});
