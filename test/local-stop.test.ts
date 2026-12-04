// Local stop: the host kill journals are read when an order is about to go out, not once at CLI start.
// Everything here is in-process: a temp directory for runs/, the simulated venue, no network.
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { privateKeyToAccount } from 'viem/accounts';
import { describe, expect, it } from 'vitest';

import { Engine } from '../src/engine/engine.js';
import { initHostPause } from '../src/guard/pause.js';
import { GuardStore, type OpeningLedger } from '../src/guard/state.js';
import { SESSION_POLICY, parsePolicy, policyHash } from '../src/gate/policy.js';
import type { OrderIntent } from '../src/gate/types.js';
import { usd } from '../src/gate/units.js';
import { ONESHOT_POLICY } from '../src/oneshot/budget.js';
import { runOneshot } from '../src/oneshot/run.js';
import { Journal } from '../src/receipts/journal.js';
import { SimVenue, simMarkets } from '../src/venue/index.js';
import type { Venue, VenueMarket } from '../src/venue/types.js';
import { NOW } from './fixtures.js';

// anvil test key 0 (public, allowlisted in .gitleaks.toml)
const signer = privateKeyToAccount('0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80');
const policy = parsePolicy(SESSION_POLICY);

/** A fresh runs/ directory with an initialised guard file and no journal. */
async function host(): Promise<{ root: string; ledger: GuardStore }> {
  const root = await mkdtemp(join(tmpdir(), 'cgp-stop-'));
  const file = join(root, 'guard-state.json');
  await GuardStore.init(file, root, NOW);
  return { root, ledger: new GuardStore(file, root) };
}

/** A kill journal in runs/ that ends in a trip. */
async function trip(root: string, name = 'stop.jsonl'): Promise<Journal> {
  const journal = await Journal.open(join(root, name), signer, policyHash(policy));
  await journal.append('kill_switch', { action: 'trip', reason: 'test trip', source: 'remote' }, NOW);
  return journal;
}

/** A journal whose lines parse but whose hash chain no longer verifies. */
async function brokenChain(root: string): Promise<void> {
  const path = join(root, 'edited.jsonl');
  const journal = await Journal.open(path, signer, policyHash(policy));
  await journal.append('session_aborted', { action: 'abort', reason: 'first' }, NOW);
  await journal.append('session_aborted', { action: 'abort', reason: 'second' }, NOW);
  const lines = (await readFile(path, 'utf8')).split('\n').filter((l) => l !== '');
  const first = JSON.parse(lines[0] ?? '{}') as Record<string, unknown>;
  first['ts'] = NOW - 1;
  await writeFile(path, `${[JSON.stringify(first), ...lines.slice(1)].join('\n')}\n`, 'utf8');
}

interface Counted {
  readonly venue: Venue;
  readonly places: () => number;
}

function counting(inner: Venue): Counted {
  let places = 0;
  return {
    venue: {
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
    },
    places: () => places,
  };
}

async function oneshot(
  root: string,
  ledger: OpeningLedger,
  approve: () => Promise<boolean>,
): Promise<{ r: Awaited<ReturnType<typeof runOneshot>>; places: number; lines: string[] }> {
  let clock = NOW;
  const sim = new SimVenue(simMarkets(NOW), { collateral: usd('2000'), now: () => clock });
  const c = counting(sim);
  const lines: string[] = [];
  const r = await runOneshot({
    venue: c.venue,
    policy: ONESHOT_POLICY,
    journalPath: join(root, 'oneshot.jsonl'),
    signer,
    now: () => clock,
    wait: (sec) => {
      clock += sec > 100 ? sec : 1_000;
      return Promise.resolve();
    },
    log: (l) => lines.push(l),
    approve,
    chainId: 50383,
    onChainStop: false,
    ledger,
    side: 'long',
    offsetBps: 25,
  });
  return { r, places: c.places(), lines };
}

const yes = (): Promise<boolean> => Promise.resolve(true);

describe('one-shot reads the local stop when the order is due', () => {
  it('sends when no journal stops it (control for the cases below)', async () => {
    const { root, ledger } = await host();
    const { r, places } = await oneshot(root, ledger, yes);
    expect(r.phase).toBe('sent');
    expect(r.orderSent).toBe(true);
    expect(places).toBe(1);
  });

  it('does not build or send an order while a kill journal ends in a trip', async () => {
    const { root, ledger } = await host();
    await trip(root);
    let asked = 0;
    const { r, places, lines } = await oneshot(root, ledger, () => {
      asked += 1;
      return Promise.resolve(true);
    });
    expect(r.phase).toBe('preflight');
    expect(r.reasons.join(' ')).toMatch(/local kill switch is on/);
    expect(r.reasons.join(' ')).toMatch(/stop\.jsonl/);
    expect(r.orderSent).toBe(false);
    expect(r.flatConfirmed).toBe(false);
    expect(places).toBe(0);
    expect(asked).toBe(0);
    expect(lines.join('\n')).toMatch(/no order built: local stop is on/);
  });

  it('does not send when a journal is not valid JSON or its hash chain is broken', async () => {
    const bad = await host();
    await writeFile(join(bad.root, 'bad.jsonl'), '{', 'utf8');
    const a = await oneshot(bad.root, bad.ledger, yes);
    expect(a.r.phase).toBe('preflight');
    expect(a.r.reasons.join(' ')).toMatch(/local stop could not be read/);
    expect(a.r.reasons.join(' ')).toMatch(/bad\.jsonl/);
    expect(a.places).toBe(0);
    expect(a.lines.join('\n')).toMatch(/no order built: local stop could not be read/);

    const edited = await host();
    await brokenChain(edited.root);
    const b = await oneshot(edited.root, edited.ledger, yes);
    expect(b.r.phase).toBe('preflight');
    expect(b.r.reasons.join(' ')).toMatch(/local stop could not be read/);
    expect(b.r.reasons.join(' ')).toMatch(/edited\.jsonl/);
    expect(b.places).toBe(0);
  });

  it('does not send when the guard file itself is missing: the stop cannot be shown to be off', async () => {
    const root = await mkdtemp(join(tmpdir(), 'cgp-stop-'));
    const ledger = new GuardStore(join(root, 'guard-state.json'), root);
    await initHostPause(ledger.pauseFile);
    const { r, places } = await oneshot(root, ledger, yes);
    expect(r.phase).toBe('preflight');
    expect(r.reasons.join(' ')).toMatch(/local stop could not be read/);
    expect(r.reasons.join(' ')).toMatch(/missing/);
    expect(places).toBe(0);
  });

  it('refuses on a ledger that reports a stop without a reason', async () => {
    const root = await mkdtemp(join(tmpdir(), 'cgp-stop-'));
    const stopped: OpeningLedger = {
      view: () => Promise.resolve({ day: '2026-10-26', used: 0n, stopped: true }),
      reserve: () => Promise.resolve({ ok: true, used: 0n }),
      release: () => Promise.resolve(),
      trip: () => Promise.resolve(),
      pause: () => Promise.resolve({ state: 'off' }),
    };
    const { r, places, lines } = await oneshot(root, stopped, yes);
    expect(r.phase).toBe('preflight');
    expect(r.reasons).toContain('local kill switch is on');
    expect(places).toBe(0);
    expect(lines).toContain('no order built: local stop is on');
  });

  it('allows the order after a rearm, and the daily cap still applies', async () => {
    const { root, ledger } = await host();
    const journal = await trip(root);
    await journal.append('kill_switch', { action: 'rearm', source: 'remote' }, NOW);
    const ok = await oneshot(root, ledger, yes);
    expect(ok.r.phase).toBe('sent');
    expect(ok.places).toBe(1);

    const full = await host();
    const again = await trip(full.root);
    await again.append('kill_switch', { action: 'rearm', source: 'remote' }, NOW);
    await full.ledger.reserve(`0x${'11'.repeat(32)}`, usd('350'), NOW, usd('400'));
    const capped = await oneshot(full.root, full.ledger, yes);
    expect(capped.r.phase).toBe('blocked');
    expect(capped.r.reasons.join(' ')).toMatch(/DAILY_NOTIONAL_CAP/);
    expect(capped.r.orderSent).toBe(false);
    expect(capped.places).toBe(0);
  });

  it('does not send when a journal trips after the start and before place()', async () => {
    const { root, ledger } = await host();
    // The stop was off at preflight. It trips while the owner is being asked.
    const { r, places, lines } = await oneshot(root, ledger, async () => {
      await trip(root);
      return true;
    });
    expect(r.phase).toBe('blocked');
    expect(r.reasons.join(' ')).toMatch(/KILL_SWITCH_ACTIVE/);
    expect(r.orderSent).toBe(false);
    expect(r.submitUnknown).toBe(false);
    expect(places).toBe(0);
    expect(lines.join('\n')).toMatch(/not sent: fresh check blocked/);
  });

  it('does not send when a journal becomes unreadable after the start and before place()', async () => {
    const { root, ledger } = await host();
    const { r, places, lines } = await oneshot(root, ledger, async () => {
      await writeFile(join(root, 'bad.jsonl'), '{', 'utf8');
      return true;
    });
    expect(r.phase).toBe('blocked');
    expect(r.reasons.join(' ')).toMatch(/not sent: unreadable kill journal/);
    expect(r.orderSent).toBe(false);
    expect(places).toBe(0);
    expect(lines.join('\n')).toMatch(/not sent: unreadable kill journal/);
  });
});

describe('engine reads the kill journals under the lock, directly before the venue call', () => {
  async function setup(over: { confirmAllowed?: () => Promise<boolean> } = {}) {
    const { root, ledger } = await host();
    const sim = new SimVenue(simMarkets(NOW), { collateral: usd('2000'), now: () => NOW });
    const c = counting(sim);
    const engine = new Engine({
      venue: c.venue,
      policy,
      journal: await Journal.open(join(root, 'run.jsonl'), signer, policyHash(policy)),
      now: () => NOW,
      ledger,
      ...(over.confirmAllowed === undefined ? {} : { confirmAllowed: over.confirmAllowed }),
    });
    const btc = sim.market('BTC-PERP');
    const open: OrderIntent = {
      market: 'BTC-PERP',
      side: 'long',
      orderType: 'post_only',
      price: btc.markPrice - btc.tickSize,
      quantity: btc.minQuantity,
      reduceOnly: false,
      agent: 'test',
    };
    return { root, ledger, sim, c, engine, btc, open };
  }

  it('sends an allowed opening when nothing stops it (control)', async () => {
    const s = await setup();
    const r = await s.engine.submit(s.open);
    expect(r.decision.verdict).toBe('allowed');
    expect(r.refused).toBeUndefined();
    expect(r.execution?.result.ok).toBe(true);
    expect(s.c.places()).toBe(1);
  });

  it('does not send when the trip lands after the gate read and before the reserve', async () => {
    // confirmAllowed runs after ledger.view() and before ledger.reserve(): only the locked read can see this.
    let root = '';
    const s = await setup({
      confirmAllowed: async () => {
        await trip(root);
        return true;
      },
    });
    root = s.root;
    const r = await s.engine.submit(s.open);
    expect(r.decision.verdict).toBe('allowed');
    expect(r.refused).toBe('local stop is on');
    expect(r.execution?.result.ok).toBe(false);
    expect(s.c.places()).toBe(0);
    expect((await s.ledger.journals()).tripped).toHaveLength(1);
  });

  it('does not send when a journal becomes unreadable between the gate read and the reserve', async () => {
    let root = '';
    const s = await setup({
      confirmAllowed: async () => {
        await writeFile(join(root, 'bad.jsonl'), '{', 'utf8');
        return true;
      },
    });
    root = s.root;
    const r = await s.engine.submit(s.open);
    expect(r.refused).toMatch(/unreadable kill journal/);
    expect(r.execution?.result.ok).toBe(false);
    expect(s.c.places()).toBe(0);
  });

  it('marks an order refused when the guard state could not be read before the gate', async () => {
    const s = await setup();
    await writeFile(join(s.root, 'bad.jsonl'), '{', 'utf8');
    const r = await s.engine.submit(s.open);
    expect(r.refused).toMatch(/unreadable kill journal/);
    expect(s.c.places()).toBe(0);
  });

  it('still sends a verified reduce while a journal is tripped', async () => {
    const s = await setup();
    s.sim.setPosition('BTC-PERP', s.btc.minQuantity);
    await trip(s.root);
    const opening = await s.engine.submit(s.open);
    expect(opening.decision.codes).toContain('KILL_SWITCH_ACTIVE');
    expect(s.c.places()).toBe(0);
    const reduce = await s.engine.submit({
      market: 'BTC-PERP',
      side: 'short',
      orderType: 'post_only',
      price: s.btc.markPrice + s.btc.tickSize,
      quantity: s.btc.minQuantity,
      reduceOnly: true,
      agent: 'test',
    });
    expect(reduce.decision.notional).toBe(0n);
    expect(reduce.refused).toBeUndefined();
    expect(s.c.places()).toBe(1);
  });

  it('refuses an opening whose notional rounds to zero when the guard state is unreadable', async () => {
    // price * quantity is below one raw unit of notional, so the gate reports 0. It is still an opening.
    const dust: VenueMarket = {
      market: 'ETH-PERP',
      baseDecimals: 18,
      tickSize: 1n,
      lotSize: 1n,
      minQuantity: 1n,
      markPrice: 1000n,
      markUpdatedAt: NOW,
      pool: `0x${'01'.repeat(20)}`,
      marginBank: `0x${'02'.repeat(20)}`,
      initialMarginBps: 500,
    };
    let places = 0;
    const venue: Venue = {
      mode: 'sim',
      account: `0x${'aa'.repeat(20)}`,
      sender: `0x${'aa'.repeat(20)}`,
      snapshot: () =>
        Promise.resolve({
          account: { equity: usd('1000'), positions: {}, grossNotional: 0n, openOrders: 0 },
          markets: { 'ETH-PERP': dust },
          orders: [],
          at: NOW,
        }),
      sizing: () =>
        Promise.resolve({
          priceable: true,
          placeable: true,
          maxQuantity: 10n ** 30n,
          limitedBy: 'collateral',
        }),
      place: () => {
        places += 1;
        return Promise.resolve({ ok: true, filled: 0n });
      },
      cancel: () => Promise.resolve({ ok: true }),
      close: () => Promise.resolve(),
    };
    const root = await mkdtemp(join(tmpdir(), 'cgp-stop-'));
    const unreadable: OpeningLedger = {
      view: () => Promise.reject(new Error('unreadable kill journal: test')),
      reserve: () => Promise.resolve({ ok: true, used: 0n }),
      release: () => Promise.resolve(),
      trip: () => Promise.resolve(),
      pause: () => Promise.resolve({ state: 'off' }),
    };
    const engine = new Engine({
      venue,
      policy: ONESHOT_POLICY,
      journal: await Journal.open(join(root, 'dust.jsonl'), signer, policyHash(ONESHOT_POLICY)),
      now: () => NOW,
      ledger: unreadable,
    });
    const r = await engine.submit({
      market: 'ETH-PERP',
      side: 'long',
      orderType: 'post_only',
      price: 1000n,
      quantity: 1n,
      reduceOnly: false,
      agent: 'test',
    });
    expect(r.decision.verdict).toBe('allowed');
    expect(r.decision.notional).toBe(0n);
    expect(r.refused).toMatch(/unreadable kill journal/);
    expect(places).toBe(0);
  });
});
