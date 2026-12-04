// Host pause flag: an operator switch read before each session cycle and before each opening order.
// Everything here is in-process: a temp directory for runs/, the simulated venue, no network.
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { privateKeyToAccount } from 'viem/accounts';
import { describe, expect, it } from 'vitest';

import { runFill } from '../src/cli/fill.js';
import { runRest } from '../src/cli/rest.js';
import { runSession } from '../src/cli/session.js';
import { Engine } from '../src/engine/engine.js';
import { runProbes } from '../src/engine/probes.js';
import { DEMO_POLICY, SESSION_POLICY, parsePolicy, policyHash } from '../src/gate/policy.js';
import type { OrderIntent } from '../src/gate/types.js';
import { usd } from '../src/gate/units.js';
import {
  clearHostPause,
  initHostPause,
  notePauseBlock,
  parseHostPause,
  pauseFileOf,
  pauseLogOf,
  pauseText,
  readHostPause,
  setHostPause,
} from '../src/guard/pause.js';
import { GuardStore, type OpeningLedger } from '../src/guard/state.js';
import { ONESHOT_POLICY } from '../src/oneshot/budget.js';
import { runOneshot } from '../src/oneshot/run.js';
import { Journal, readJournal } from '../src/receipts/journal.js';
import type { Receipt } from '../src/receipts/receipt.js';
import { SimVenue, simMarkets } from '../src/venue/index.js';
import type { Venue } from '../src/venue/types.js';
import { NOW } from './fixtures.js';

// anvil test key 0 (public, allowlisted in .gitleaks.toml)
const signer = privateKeyToAccount('0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80');
const policy = parsePolicy(SESSION_POLICY);

interface Host {
  readonly root: string;
  readonly store: GuardStore;
  readonly flag: string;
  readonly log: string;
}

/** A fresh runs/ directory after `guard-state init`: guard file, day file, pause flag not paused. */
async function host(): Promise<Host> {
  const root = await mkdtemp(join(tmpdir(), 'cgp-pause-'));
  const file = join(root, 'guard-state.json');
  await GuardStore.init(file, root, NOW);
  return { root, store: new GuardStore(file, root), flag: pauseFileOf(file), log: pauseLogOf(file) };
}

async function audit(h: Host): Promise<Record<string, unknown>[]> {
  let text: string;
  try {
    text = await readFile(h.log, 'utf8');
  } catch {
    return [];
  }
  return text
    .split('\n')
    .filter((l) => l !== '')
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

const pauseReceipts = (receipts: readonly Receipt[]): Receipt[] =>
  receipts.filter((r) => r.kind === 'execution' && r.data['action'] === 'host_pause');

function counting(inner: Venue): { venue: Venue; places: () => number; snapshots: () => number } {
  let places = 0;
  let snapshots = 0;
  return {
    venue: {
      mode: inner.mode,
      account: inner.account,
      sender: inner.sender,
      snapshot: (n) => {
        snapshots += 1;
        return inner.snapshot(n);
      },
      sizing: (m, i) => inner.sizing(m, i),
      place: (m, i) => {
        places += 1;
        return inner.place(m, i);
      },
      cancel: (m, o) => inner.cancel(m, o),
      close: () => inner.close(),
    },
    places: () => places,
    snapshots: () => snapshots,
  };
}

describe('host pause flag file', () => {
  it('reads off, on, and everything else as unreadable', () => {
    expect(parseHostPause({ version: 1, paused: false })).toEqual({ state: 'off' });
    expect(parseHostPause({ version: 1, paused: true, at: NOW, reason: 'maintenance' })).toEqual({
      state: 'on',
      at: NOW,
      reason: 'maintenance',
    });
    const unreadable: unknown[] = [
      null,
      'paused',
      [],
      { version: 2, paused: false },
      { version: 1 },
      { version: 1, paused: 'no' },
      { version: 1, paused: true, reason: 'x' },
      { version: 1, paused: true, at: -1, reason: 'x' },
      { version: 1, paused: true, at: 1.5, reason: 'x' },
      { version: 1, paused: true, at: NOW },
      { version: 1, paused: true, at: NOW, reason: '   ' },
      { version: 1, paused: true, at: NOW, reason: 'x'.repeat(201) },
    ];
    for (const raw of unreadable) expect(parseHostPause(raw).state, JSON.stringify(raw)).toBe('unreadable');
    expect(pauseText({ state: 'on', at: NOW, reason: 'maintenance' })).toBe(
      'host pause flag is on: maintenance',
    );
    expect(pauseText({ state: 'unreadable', why: 'x is missing' })).toBe(
      'host pause flag could not be read: x is missing',
    );
  });

  it('treats a missing, unparsable, or unreadable file as blocked, and init does not replace a file', async () => {
    const root = await mkdtemp(join(tmpdir(), 'cgp-pause-'));
    const file = join(root, 'nested', 'host-pause.json');
    expect(await readHostPause(file)).toMatchObject({
      state: 'unreadable',
      why: expect.stringMatching(/missing/) as unknown,
    });
    expect(await initHostPause(file)).toBe(true);
    expect(await readHostPause(file)).toEqual({ state: 'off' });
    expect(await initHostPause(file)).toBe(false);

    await writeFile(file, '{', 'utf8');
    expect(await readHostPause(file)).toMatchObject({
      state: 'unreadable',
      why: expect.stringMatching(/not JSON/) as unknown,
    });
    expect(await initHostPause(file)).toBe(false);
    expect(await readFile(file, 'utf8')).toBe('{');

    const dir = join(root, 'as-directory.json');
    await mkdir(dir);
    expect(await readHostPause(dir)).toMatchObject({
      state: 'unreadable',
      why: expect.stringMatching(/cannot read/) as unknown,
    });
    expect(await initHostPause(dir)).toBe(false);
  });

  it('pauses with a time and a reason, resumes, and refuses an empty reason', async () => {
    const root = await mkdtemp(join(tmpdir(), 'cgp-pause-'));
    const file = join(root, 'host-pause.json');
    await setHostPause(file, `  ${'r'.repeat(300)}  `, NOW);
    const on = await readHostPause(file);
    expect(on).toMatchObject({ state: 'on', at: NOW });
    expect(on.state === 'on' ? on.reason.length : 0).toBe(200);
    await clearHostPause(file);
    expect(await readHostPause(file)).toEqual({ state: 'off' });
    await expect(setHostPause(file, '   ', NOW)).rejects.toThrow(/empty/);
    // an operator can pause over a file that does not parse
    await writeFile(file, 'garbage', 'utf8');
    await setHostPause(file, 'stop', NOW);
    expect(await readHostPause(file)).toEqual({ state: 'on', at: NOW, reason: 'stop' });
  });

  it('appends audit lines and does not throw when the audit file cannot be written', async () => {
    const root = await mkdtemp(join(tmpdir(), 'cgp-pause-'));
    const log = join(root, 'deep', 'host-pause.log');
    await notePauseBlock(
      log,
      { command: 'session', scope: 'cycle', now: NOW },
      { state: 'on', at: NOW - 5, reason: 'r' },
    );
    await notePauseBlock(
      log,
      { command: 'fill', scope: 'order', now: NOW + 1 },
      { state: 'unreadable', why: 'gone' },
    );
    const rows = (await readFile(log, 'utf8'))
      .split('\n')
      .filter((l) => l !== '')
      .map((l) => JSON.parse(l) as unknown);
    expect(rows).toEqual([
      { v: 1, at: NOW, command: 'session', scope: 'cycle', state: 'on', reason: 'r', pausedAt: NOW - 5 },
      { v: 1, at: NOW + 1, command: 'fill', scope: 'order', state: 'unreadable', reason: 'gone' },
    ]);
    const blocked = join(root, 'is-a-directory');
    await mkdir(blocked);
    await expect(
      notePauseBlock(blocked, { command: 'x', scope: 'start', now: NOW }, { state: 'unreadable', why: 'y' }),
    ).resolves.toBeUndefined();
  });
});

describe('guard store and the host pause flag', () => {
  it('is not paused after init, and init creates only the flag when the other pieces exist', async () => {
    const h = await host();
    expect(await readHostPause(h.flag)).toEqual({ state: 'off' });
    expect(await h.store.pause({ command: 'session', scope: 'start', now: NOW })).toEqual({ state: 'off' });
    expect(await audit(h)).toEqual([]);
    await expect(GuardStore.init(h.store.file, h.root, NOW)).rejects.toThrow(/already exists/);

    // upgrade from the version without the flag: guard file and day file are there, the flag is not
    await rm(h.flag);
    expect(await GuardStore.init(h.store.file, h.root, NOW)).toEqual({
      createdFile: false,
      createdDay: false,
      createdPause: true,
      counted: 0n,
    });
    expect(await readHostPause(h.flag)).toEqual({ state: 'off' });
  });

  it('writes one audit line per block with the command, the scope, the time and the reason', async () => {
    const h = await host();
    await setHostPause(h.flag, 'maintenance window', NOW - 30);
    const p = await h.store.pause({ command: 'session', scope: 'start', now: NOW });
    expect(p).toEqual({ state: 'on', at: NOW - 30, reason: 'maintenance window' });
    await rm(h.flag);
    const gone = await h.store.pause({ command: 'oneshot', scope: 'order', now: NOW + 1 });
    expect(gone.state).toBe('unreadable');
    expect(await audit(h)).toEqual([
      {
        v: 1,
        at: NOW,
        command: 'session',
        scope: 'start',
        state: 'on',
        reason: 'maintenance window',
        pausedAt: NOW - 30,
      },
      {
        v: 1,
        at: NOW + 1,
        command: 'oneshot',
        scope: 'order',
        state: 'unreadable',
        reason: expect.stringMatching(/missing/) as unknown,
      },
    ]);
  });

  it('refuses a reserve under the lock while the flag is on or missing, and counts nothing', async () => {
    const h = await host();
    await setHostPause(h.flag, 'hold', NOW);
    expect(await h.store.reserve(`0x${'11'.repeat(32)}`, usd('10'), NOW, usd('400'))).toEqual({
      ok: false,
      reason: 'host pause flag is on: hold',
    });
    await rm(h.flag);
    const missing = await h.store.reserve(`0x${'11'.repeat(32)}`, usd('10'), NOW, usd('400'));
    expect(missing).toMatchObject({
      ok: false,
      reason: expect.stringMatching(/could not be read/) as unknown,
    });
    expect((await h.store.view(NOW)).used).toBe(0n);
    await clearHostPause(h.flag);
    expect((await h.store.reserve(`0x${'11'.repeat(32)}`, usd('10'), NOW, usd('400'))).ok).toBe(true);
  });
});

describe('engine and the host pause flag', () => {
  async function setup(h: Host, ledger: OpeningLedger = h.store, command?: string) {
    const sim = new SimVenue(simMarkets(NOW), { collateral: usd('2000'), now: () => NOW });
    const c = counting(sim);
    const journal = await Journal.open(join(h.root, 'run.jsonl'), signer, policyHash(policy));
    const engine = new Engine({
      venue: c.venue,
      policy,
      journal,
      now: () => NOW,
      ledger,
      ...(command === undefined ? {} : { command }),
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
    return { sim, c, engine, journal, btc, open };
  }

  it('sends an opening after init: this guard does not block it', async () => {
    const h = await host();
    const s = await setup(h);
    const r = await s.engine.submit(s.open);
    expect(r.refused).toBeUndefined();
    expect(r.execution?.result.ok).toBe(true);
    expect(s.c.places()).toBe(1);
    expect(pauseReceipts(s.journal.receipts)).toHaveLength(0);
    expect(await audit(h)).toEqual([]);
  });

  it('does not send an opening while the flag is on, and records it in the journal and the audit file', async () => {
    const h = await host();
    await setHostPause(h.flag, 'maintenance window', NOW - 10);
    const s = await setup(h, h.store, 'fill');
    const r = await s.engine.submit(s.open);
    expect(r.decision.verdict).toBe('allowed');
    expect(r.refused).toBe('host pause flag is on: maintenance window');
    expect(r.execution).toBeUndefined();
    expect(s.c.places()).toBe(0);

    const recs = pauseReceipts(s.journal.receipts);
    expect(recs).toHaveLength(1);
    expect(recs[0]?.ts).toBe(NOW);
    expect(recs[0]?.data).toMatchObject({
      action: 'host_pause',
      scope: 'order',
      command: 'fill',
      decision: r.receipt.hash,
      ok: false,
      error: 'host pause flag is on: maintenance window',
    });
    expect(await audit(h)).toEqual([
      {
        v: 1,
        at: NOW,
        command: 'fill',
        scope: 'order',
        state: 'on',
        reason: 'maintenance window',
        pausedAt: NOW - 10,
      },
    ]);
    // nothing was counted against the day
    expect((await h.store.view(NOW)).used).toBe(0n);
    expect(s.engine.memory.dailyNotional).toBe(0n);
  });

  it('does not send an opening when the flag is missing or does not parse', async () => {
    for (const damage of [(h: Host) => rm(h.flag), (h: Host) => writeFile(h.flag, '{', 'utf8')]) {
      const h = await host();
      await damage(h);
      const s = await setup(h);
      const r = await s.engine.submit(s.open);
      expect(r.refused).toMatch(/host pause flag could not be read/);
      expect(s.c.places()).toBe(0);
      expect(pauseReceipts(s.journal.receipts)[0]?.data['command']).toBe('engine');
      expect((await audit(h))[0]).toMatchObject({ scope: 'order', state: 'unreadable', command: 'engine' });
    }
  });

  it('is refused by the locked read when the flag turns on after the engine read it', async () => {
    const h = await host();
    await setHostPause(h.flag, 'late', NOW);
    // a ledger whose first read still says off: only reserve, under the lock, sees the flag
    const stale: OpeningLedger = {
      view: (now) => h.store.view(now),
      reserve: (i, n, now, cap) => h.store.reserve(i, n, now, cap),
      release: (i, now) => h.store.release(i, now),
      trip: (reason, now) => h.store.trip(reason, now),
      pause: () => Promise.resolve({ state: 'off' }),
    };
    const s = await setup(h, stale);
    const r = await s.engine.submit(s.open);
    expect(r.refused).toBe('host pause flag is on: late');
    expect(r.execution?.result.ok).toBe(false);
    expect(s.c.places()).toBe(0);
  });

  it('still sends a verified reduce and a cancel while the flag is on', async () => {
    const h = await host();
    const s = await setup(h);
    const resting = await s.engine.submit(s.open);
    expect(resting.execution?.result.ok).toBe(true);
    s.sim.setPosition('BTC-PERP', s.btc.minQuantity);
    await setHostPause(h.flag, 'hold', NOW);

    const reduce = await s.engine.submit({
      market: 'BTC-PERP',
      side: 'short',
      orderType: 'post_only',
      price: s.btc.markPrice + s.btc.tickSize,
      quantity: s.btc.minQuantity,
      reduceOnly: true,
      agent: 'test',
    });
    expect(reduce.refused).toBeUndefined();
    expect(reduce.execution?.result.ok).toBe(true);
    expect(s.c.places()).toBe(2);

    for (const t of [...s.engine.tracked.values()]) await s.engine.cancel(t, 'test');
    expect((await s.sim.snapshot(['BTC-PERP'])).orders).toHaveLength(0);
    expect(pauseReceipts(s.journal.receipts)).toHaveLength(0);
  });
});

describe('runners and the host pause flag', () => {
  it('rest: the bid is not sent and the journal names the command', async () => {
    const h = await host();
    await setHostPause(h.flag, 'hold', NOW);
    const venue = new SimVenue(simMarkets(NOW), { collateral: usd('40'), now: () => NOW });
    const path = join(h.root, 'rest.jsonl');
    const lines: string[] = [];
    const r = await runRest({
      venue,
      policy: parsePolicy(DEMO_POLICY),
      ledger: h.store,
      journalPath: path,
      signer,
      now: () => NOW,
      log: (l) => lines.push(l),
      market: 'BTC-PERP',
      notional: usd('10.5'),
      offsetBps: 150,
    });
    expect(r).toMatchObject({ verdict: 'allowed', resting: 0 });
    expect(lines.join('\n')).toMatch(/not sent/);
    expect(pauseReceipts(await readJournal(path))[0]?.data['command']).toBe('rest');
  });

  it('fill: the taker order is not sent even with the owner yes', async () => {
    const h = await host();
    await setHostPause(h.flag, 'hold', NOW);
    const venue = new SimVenue(simMarkets(NOW), { collateral: usd('40'), now: () => NOW, seed: 7 });
    const path = join(h.root, 'fill.jsonl');
    const r = await runFill({
      venue,
      policy: parsePolicy(DEMO_POLICY),
      ledger: h.store,
      journalPath: path,
      signer,
      now: () => NOW,
      log: () => undefined,
      approve: () => Promise.resolve(true),
      market: 'BTC-PERP',
      notional: usd('10.5'),
    });
    expect(r.open.sent).toBe(false);
    expect(r.open.ownerOk).toBe(true);
    expect(r.flat).toBe(true);
    expect(venue.fills).toHaveLength(0);
    expect(pauseReceipts(await readJournal(path))[0]?.data['command']).toBe('fill');
  });

  it('probes: the control quote is not sent, so the run does not pass', async () => {
    const h = await host();
    await setHostPause(h.flag, 'hold', NOW);
    const venue = new SimVenue(simMarkets(NOW), { collateral: usd('2000'), now: () => NOW, seed: 7 });
    // the journal is kept outside the scanned runs/ directory: every probe would otherwise re-verify it
    const out = await mkdtemp(join(tmpdir(), 'cgp-pause-probes-'));
    const journal = await Journal.open(join(out, 'probes.jsonl'), signer, policyHash(policy));
    const r = await runProbes({
      venue,
      policy,
      ledger: h.store,
      journal,
      policyHash: policyHash(policy),
      now: () => NOW,
      log: () => undefined,
      quoteNotional: usd('10.5'),
    });
    expect(r.venueSubmits).toBe(0);
    expect(r.fenceOk).toBe(false);
    expect(pauseReceipts(journal.receipts).every((x) => x.data['command'] === 'probes')).toBe(true);
    expect(pauseReceipts(journal.receipts).length).toBeGreaterThan(0);
  });
});

describe('one-shot and the host pause flag', () => {
  async function oneshot(
    h: Host,
    over: { approve?: () => Promise<boolean>; onWait?: (n: number) => Promise<void> } = {},
  ) {
    let clock = NOW;
    let waits = 0;
    const sim = new SimVenue(simMarkets(NOW), { collateral: usd('2000'), now: () => clock });
    const c = counting(sim);
    const lines: string[] = [];
    const path = join(h.root, 'oneshot.jsonl');
    const r = await runOneshot({
      venue: c.venue,
      policy: ONESHOT_POLICY,
      journalPath: path,
      signer,
      now: () => clock,
      wait: async (sec) => {
        waits += 1;
        await over.onWait?.(waits);
        clock += sec;
      },
      log: (l) => lines.push(l),
      approve: over.approve ?? (() => Promise.resolve(true)),
      chainId: 50383,
      onChainStop: false,
      ledger: h.store,
      side: 'long',
      offsetBps: 25,
    });
    return { r, c, sim, lines, path, waits: () => waits };
  }

  it('builds no order while the flag is on or missing, and does not read the account', async () => {
    const on = await host();
    await setHostPause(on.flag, 'maintenance window', NOW);
    let asked = 0;
    const a = await oneshot(on, {
      approve: () => {
        asked += 1;
        return Promise.resolve(true);
      },
    });
    expect(a.r.phase).toBe('preflight');
    expect(a.r.reasons).toEqual(['host pause flag is on: maintenance window']);
    expect(a.r.orderSent).toBe(false);
    expect(a.c.places()).toBe(0);
    expect(a.c.snapshots()).toBe(0);
    expect(asked).toBe(0);
    expect(a.lines).toContain('no order built: host pause flag is on: maintenance window');
    expect(await audit(on)).toMatchObject([{ command: 'oneshot', scope: 'order', state: 'on', at: NOW }]);

    const gone = await host();
    await rm(gone.flag);
    const b = await oneshot(gone);
    expect(b.r.phase).toBe('preflight');
    expect(b.r.reasons.join(' ')).toMatch(/host pause flag could not be read/);
    expect(b.c.places()).toBe(0);
  });

  it('does not send when the flag turns on while the owner is being asked', async () => {
    const h = await host();
    const a = await oneshot(h, {
      approve: async () => {
        await setHostPause(h.flag, 'changed my mind', NOW);
        return true;
      },
    });
    expect(a.r.phase).toBe('blocked');
    expect(a.r.reasons).toEqual(['not sent: host pause flag is on: changed my mind']);
    expect(a.r.orderSent).toBe(false);
    expect(a.c.places()).toBe(0);
    expect(a.lines).toContain('not sent: host pause flag is on: changed my mind');
    const recs = pauseReceipts(await readJournal(a.path));
    expect(recs).toHaveLength(1);
    expect(recs[0]?.data).toMatchObject({ command: 'oneshot', scope: 'order' });
  });

  it('ends the rest and closes out when the flag turns on while the order is resting', async () => {
    const h = await host();
    const a = await oneshot(h, {
      onWait: async (n) => {
        if (n === 2) await setHostPause(h.flag, 'pull it', NOW);
      },
    });
    expect(a.c.places()).toBe(1);
    expect(a.waits()).toBe(2);
    expect(a.lines).toContain('host pause flag is on: pull it');
    expect(a.r.phase).toBe('sent');
    expect(a.r.flatConfirmed).toBe(true);
    const end = await a.sim.snapshot(['ETH-PERP']);
    expect(end.orders).toHaveLength(0);
    expect(end.account.positions['ETH-PERP'] ?? 0n).toBe(0n);
    expect((await audit(h)).at(-1)).toMatchObject({ command: 'oneshot', scope: 'rest', state: 'on' });
  });
});

describe('session and the host pause flag', () => {
  interface Cycle {
    readonly places: number;
    readonly resting: number;
    readonly state: string;
  }

  async function session(h: Host, onWait: (n: number, sim: SimVenue) => Promise<void>, seconds = 360) {
    let clock = NOW;
    let waits = 0;
    const sim = new SimVenue(simMarkets(NOW), { collateral: usd('40'), now: () => clock, seed: 7 });
    const c = counting(sim);
    const lines: string[] = [];
    const cycles: Cycle[] = [];
    const statusPath = join(h.root, 'status.json');
    const r = await runSession({
      venue: c.venue,
      policy,
      ledger: h.store,
      journalPath: join(h.root, 'session.jsonl'),
      statusPath,
      signer,
      now: () => clock,
      wait: async (sec) => {
        waits += 1;
        // the state at the end of cycle `waits`, before the clock moves
        const status = JSON.parse(await readFile(statusPath, 'utf8')) as { state: string };
        cycles.push({
          places: c.places(),
          resting: (await sim.snapshot(policy.markets)).orders.length,
          state: status.state,
        });
        await onWait(waits, sim);
        clock += sec;
        // keep the marks fresh without moving them, so nothing fills and no quote is blocked as stale
        for (const m of policy.markets) sim.setMark(m, sim.market(m).markPrice);
      },
      log: (l) => lines.push(l),
      approve: () => Promise.resolve(false),
      seconds,
      cycleSec: 60,
      probeEvery: 1,
      quoteNotional: usd('10.5'),
      bandBps: 40,
      minGas: 0n,
    });
    return { r, lines, cycles, sim, places: c.places };
  }

  it('holds quoting from the cycle after the flag turns on, pulls resting quotes, and resumes when it is off', async () => {
    const h = await host();
    const s = await session(h, async (n) => {
      if (n === 2) await setHostPause(h.flag, 'maintenance window', NOW);
      if (n === 4) await clearHostPause(h.flag);
    });
    const [c1, c2, c3, c4, c5] = s.cycles;
    if (c1 === undefined || c2 === undefined || c3 === undefined || c4 === undefined || c5 === undefined)
      throw new Error('expected at least five cycles');

    // cycles 1 and 2 quote
    expect(c1.places).toBeGreaterThan(0);
    expect(c2.state).toBe('running');
    expect(c2.resting).toBeGreaterThan(0);
    // cycles 3 and 4 are held: no place call, resting quotes pulled, status says so
    expect(c3.places).toBe(c2.places);
    expect(c4.places).toBe(c2.places);
    expect(c3.resting).toBe(0);
    expect(c3.state).toBe('paused: host');
    expect(c4.state).toBe('paused: host');
    // cycle 5 quotes again
    expect(c5.places).toBeGreaterThan(c4.places);
    expect(c5.state).toBe('running');

    const held = s.lines.filter((l) =>
      l.startsWith('[host pause] host pause flag is on: maintenance window'),
    );
    expect(held).toHaveLength(2);
    expect(held[0]).toMatch(/cycle 3 sends no opening order/);
    expect(s.lines).toContain('[host pause] flag is off; quoting resumes');
    // no probe while held: one probe per cycle otherwise
    expect(s.lines.filter((l) => l.startsWith('[probe]'))).toHaveLength(s.r.cycles - 2);

    const rows = await audit(h);
    expect(rows).toHaveLength(2);
    expect(
      rows.every((x) => x['command'] === 'session' && x['scope'] === 'cycle' && x['state'] === 'on'),
    ).toBe(true);
    expect(s.r.flat).toBe(true);
    expect(s.r.check.ok).toBe(true);
  });

  it('holds quoting when the flag file disappears mid-run', async () => {
    const h = await host();
    const s = await session(
      h,
      async (n) => {
        if (n === 1) await rm(h.flag);
      },
      180,
    );
    const [c1, c2, c3] = s.cycles;
    expect(c2?.places).toBe(c1?.places);
    expect(c3?.places).toBe(c1?.places);
    expect(c2?.state).toBe('paused: host');
    expect(s.lines.some((l) => l.startsWith('[host pause] host pause flag could not be read'))).toBe(true);
    expect((await audit(h)).every((x) => x['state'] === 'unreadable')).toBe(true);
  });

  it('still runs the drawdown stop and its reduce-only close while the flag is on', async () => {
    const h = await host();
    const s = await session(h, async (n, sim) => {
      if (n !== 1) return;
      await setHostPause(h.flag, 'hold', NOW);
      // a position, then the mark falls 30% against it: the kill switch must trip in the held cycle
      const btc = sim.market('BTC-PERP');
      sim.setPosition('BTC-PERP', btc.minQuantity * 3n);
      const next = (btc.markPrice * 70n) / 100n;
      sim.setMark('BTC-PERP', next - (next % btc.tickSize));
    });
    expect(s.r.stopReason).toMatch(/^kill switch/);
    expect(s.r.cycles).toBe(2);
    const [c1] = s.cycles;
    // the only place calls after cycle 1 are the reduce-only close of the kill switch
    expect(s.places()).toBeGreaterThan(c1?.places ?? 0);
    const receipts = await readJournal(join(h.root, 'session.jsonl'));
    const afterHold = receipts.filter((x) => x.kind === 'decision' && x.ts > NOW);
    expect(afterHold.length).toBeGreaterThan(0);
    for (const d of afterHold) expect((d.data['intent'] as { reduceOnly?: boolean }).reduceOnly).toBe(true);
    expect((await sim(s).snapshot(policy.markets)).account.positions['BTC-PERP'] ?? 0n).toBe(0n);
  });

  function sim(s: { sim: SimVenue }): SimVenue {
    return s.sim;
  }
});
