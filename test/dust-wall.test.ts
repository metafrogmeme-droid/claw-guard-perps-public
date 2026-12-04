// Dust-wall case (referred to as Aetherion C-001: "dust orders filling the book can delete stop-losses").
//
// Claw Guard does not place a stop order on the venue: place and cancel are the only writes the Venue
// interface has. Its stops are on the host:
//   - the drawdown kill switch, tripped from the account read and written to the kill journal and the guard file
//   - the session loss stop, read from the same account equity
//   - the skew maker's per-trade stop, which is state in the bot; only its exit order rests on the venue
// So a venue that deletes its own stop-losses has nothing of ours to delete. These tests show that against a
// synthetic venue (test/fixtures/dust-wall.ts), and they show what the exits do while the wall is in the way.
// The out-of-gas case and the reconcile of venue stops are in test/venue-stop-reconcile.test.ts.
// Everything is in-process: a temp directory for runs/, no network, no key, no real order.
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { privateKeyToAccount } from 'viem/accounts';
import { describe, expect, it } from 'vitest';

import { runSession } from '../src/cli/session.js';
import { Engine } from '../src/engine/engine.js';
import { DEFAULT_SKEW, SkewState, skewMaker, type SkewMakerConfig } from '../src/engine/skew-maker.js';
import { SESSION_POLICY, parsePolicy, policyHash } from '../src/gate/policy.js';
import type { OrderIntent } from '../src/gate/types.js';
import { floorToGrid, usd } from '../src/gate/units.js';
import { GuardStore } from '../src/guard/state.js';
import { Journal, readJournal } from '../src/receipts/journal.js';
import { closeOut, parseFlattenRetry } from '../src/runtime/closeout.js';
import { dustWall, WALL_REJECT, type DustWall } from './fixtures/dust-wall.js';
import { NOW } from './fixtures.js';

// anvil test key 0 (public, allowlisted in .gitleaks.toml)
const signer = privateKeyToAccount('0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80');
const policy = parsePolicy(SESSION_POLICY);
const BTC = 'BTC-PERP';

/** A fresh runs/ directory after `guard-state init`. */
async function host(): Promise<{ root: string; store: GuardStore }> {
  const root = await mkdtemp(join(tmpdir(), 'cgp-wall-'));
  const file = join(root, 'guard-state.json');
  await GuardStore.init(file, root, NOW);
  return { root, store: new GuardStore(file, root) };
}

/** `bps` below `price`, on the tick grid. */
const below = (price: bigint, bps: bigint, tick: bigint): bigint =>
  floorToGrid((price * (10_000n - bps)) / 10_000n, tick);

interface Scene {
  readonly root: string;
  readonly store: GuardStore;
  readonly v: DustWall;
  readonly engine: Engine;
  readonly journal: Journal;
  /** The long position the account starts with. */
  readonly held: bigint;
  readonly mark: bigint;
  readonly tick: bigint;
  readonly open: OrderIntent;
}

/** A long BTC position, a venue stop-loss 1% under the mark, and the bot's engine on the host ledger. */
async function scene(collateral: string, name = 'run'): Promise<Scene> {
  const h = await host();
  const v = dustWall({ collateral: usd(collateral), now: () => NOW, dust: 1000n });
  const btc = v.sim.market(BTC);
  const held = btc.minQuantity * 3n;
  v.sim.setPosition(BTC, held);
  v.addStop(BTC, below(btc.markPrice, 100n, btc.tickSize), held);
  const journal = await Journal.open(join(h.root, `${name}.jsonl`), signer, policyHash(policy));
  const engine = new Engine({ venue: v.venue, policy, journal, now: () => NOW, ledger: h.store });
  const open: OrderIntent = {
    market: BTC,
    side: 'long',
    orderType: 'post_only',
    price: below(btc.markPrice, 600n, btc.tickSize),
    quantity: btc.minQuantity,
    reduceOnly: false,
    agent: 'test',
  };
  return { ...h, v, engine, journal, held, mark: btc.markPrice, tick: btc.tickSize, open };
}

const position = async (v: DustWall): Promise<bigint> =>
  (await v.sim.snapshot([BTC])).account.positions[BTC] ?? 0n;

/** Every fill on the account only sold, and the long never went through zero. */
function neverFlipped(v: DustWall, start: bigint): bigint {
  let pos = start;
  for (const f of v.sim.fills) {
    expect(f.isBid).toBe(false);
    pos -= f.quantity;
    expect(pos >= 0n).toBe(true);
  }
  return pos;
}

const closeOpts = { reason: 'test', budgetMs: 5_000, stepMs: 1_000, pauseMs: 0, backoffMs: 0, stop: true };

describe('the hazard, in the synthetic venue: the venue deletes its own stop-loss', () => {
  it('without a wall the venue stop fires and closes the position (control)', async () => {
    const s = await scene('40');
    await s.v.setMark(BTC, below(s.mark, 500n, s.tick));
    expect(s.v.stops).toHaveLength(0);
    expect(s.v.fired).toMatchObject([{ filled: s.held }]);
    expect(await position(s.v)).toBe(0n);
  });

  it('with a dust wall the stop fires, closes one dust lot, and is gone: the position is open with no stop', async () => {
    const s = await scene('40');
    s.v.wall = true;
    await s.v.setMark(BTC, below(s.mark, 500n, s.tick));
    expect(s.v.stops).toHaveLength(0);
    expect(s.v.fired).toMatchObject([{ filled: 1000n }]);
    expect(await position(s.v)).toBe(s.held - 1000n);
  });

  it('with a wall that rejects, the stop is gone and closed nothing', async () => {
    const s = await scene('40');
    s.v.wall = true;
    s.v.effect = 'rejects';
    await s.v.setMark(BTC, below(s.mark, 500n, s.tick));
    expect(s.v.stops).toHaveLength(0);
    expect(s.v.fired).toMatchObject([{ filled: 0n, error: WALL_REJECT }]);
    expect(await position(s.v)).toBe(s.held);
  });
});

describe('drawdown kill switch against the dust wall', () => {
  it('trips from the account read after the venue stop is gone, and the trip is on the host', async () => {
    const s = await scene('40');
    expect(await s.engine.watch()).toBe(false);
    s.v.wall = true;
    await s.v.setMark(BTC, below(s.mark, 500n, s.tick));
    expect(s.v.stops).toHaveLength(0);

    expect(await s.engine.watch()).toBe(true);
    expect(s.engine.killSwitch.tripped).toBe(true);
    expect(s.engine.killSwitch.reason).toMatch(/drawdown/);

    // the stop is written where the venue cannot reach it: the kill journal and the guard file
    const trips = s.journal.receipts.filter((r) => r.kind === 'kill_switch' && r.data['action'] === 'trip');
    expect(trips).toHaveLength(1);
    const view = await s.store.view(NOW);
    expect(view.stopped).toBe(true);
    expect(view.stopReason).toMatch(/drawdown/);
    expect((await s.store.journals()).tripped).toEqual([join(s.root, 'run.jsonl')]);

    // the flatten went through the wall: it sold a dust lot, it did not close the position
    expect(await position(s.v)).toBe(s.held - 2000n);
    neverFlipped(s.v, s.held);
  });

  it('keeps openings blocked while tripped, in this process and after a restart', async () => {
    const s = await scene('40');
    await s.engine.watch();
    s.v.wall = true;
    await s.v.setMark(BTC, below(s.mark, 500n, s.tick));
    await s.engine.watch();

    const here = await s.engine.submit(s.open);
    expect(here.decision.verdict).toBe('blocked');
    expect(here.decision.codes).toContain('KILL_SWITCH_ACTIVE');

    // a new process: nothing in memory, only the files under runs/
    const again = new GuardStore(s.store.file, s.root);
    expect((await again.view(NOW)).stopped).toBe(true);
    const restarted = new Engine({
      venue: s.v.venue,
      policy,
      journal: await Journal.open(join(s.root, 'restart.jsonl'), signer, policyHash(policy)),
      now: () => NOW,
      ledger: again,
    });
    expect(restarted.killSwitch.tripped).toBe(false);
    const after = await restarted.submit(s.open);
    expect(after.decision.verdict).toBe('blocked');
    expect(after.decision.codes).toContain('KILL_SWITCH_ACTIVE');

    // nothing that opens ever reached the venue
    expect(s.v.asked.length).toBeGreaterThan(0);
    expect(s.v.asked.every((i) => i.reduceOnly)).toBe(true);
  });

  it('close-out through the wall says NOT flat, never flips, keeps the stop on, and flattens once the wall is gone', async () => {
    const s = await scene('40');
    await s.engine.watch();
    s.v.wall = true;
    await s.v.setMark(BTC, below(s.mark, 500n, s.tick));
    await s.engine.watch();
    const before = await position(s.v);

    const walled = await closeOut(s.engine, { ...closeOpts, attempts: 3 });
    expect(walled.flat).toBe(false);
    expect(walled.passes).toBe(3);
    expect(walled.errors.join(' ')).toMatch(/partial fill 1000 of/);
    expect(walled.positions[BTC]).toBe(before - 3000n);
    expect(s.engine.killSwitch.tripped).toBe(true);
    expect((await s.store.view(NOW)).stopped).toBe(true);
    neverFlipped(s.v, s.held);

    s.v.wall = false;
    const clear = await closeOut(s.engine, { ...closeOpts, attempts: 3 });
    expect(clear.flat).toBe(true);
    expect(await position(s.v)).toBe(0n);
    expect(neverFlipped(s.v, s.held)).toBe(0n);
    expect(s.v.asked.every((i) => i.reduceOnly)).toBe(true);
    // flat does not clear the stop by itself: that is the operator's rearm
    expect((await s.store.view(NOW)).stopped).toBe(true);
  });

  it('after three venue rejections in a row the same process still sends its reduce-only close, and flattens once the wall is gone', async () => {
    const s = await scene('40');
    await s.engine.watch();
    s.v.wall = true;
    s.v.effect = 'rejects';
    await s.v.setMark(BTC, below(s.mark, 500n, s.tick));
    expect(await s.engine.watch()).toBe(true);

    // rejection 1 was the flatten of the trip; the three passes are rejections 2, 3 and 4. None is held back by
    // the gate: a verified reduce-only close passes FAILURE_LOOP.
    const before = s.v.asked.length;
    const walled = await closeOut(s.engine, { ...closeOpts, attempts: 3 });
    expect(walled.flat).toBe(false);
    expect(walled.errors.join(' ')).toMatch(new RegExp(`venue rejected the reduce \\(${WALL_REJECT}\\)`));
    expect(walled.errors.join(' ')).not.toMatch(/FAILURE_LOOP/);
    expect(s.v.asked).toHaveLength(before + 3);
    expect(s.engine.memory.consecutiveFailures).toBe(4);
    expect(await position(s.v)).toBe(s.held);
    expect((await s.store.view(NOW)).stopped).toBe(true);

    // an opening is still blocked, by the stop and by the failure loop
    const opening = await s.engine.submit(s.open);
    expect(opening.decision.verdict).toBe('blocked');
    expect(opening.decision.codes).toEqual(expect.arrayContaining(['KILL_SWITCH_ACTIVE', 'FAILURE_LOOP']));

    // the wall is gone: the same engine closes out, with no restart and no fresh kill
    s.v.wall = false;
    const clear = await closeOut(s.engine, { ...closeOpts, attempts: 1 });
    expect(clear.flat).toBe(true);
    expect(await position(s.v)).toBe(0n);
    expect(neverFlipped(s.v, s.held)).toBe(0n);
    expect(s.v.asked.every((i) => i.reduceOnly)).toBe(true);
  });
});

describe('session loss stop against the dust wall', () => {
  it('ends the session on the 1 USDso loss with the venue stop gone, reports NOT flat, and opens nothing after', async () => {
    const h = await host();
    let clock = NOW;
    let waits = 0;
    const v = dustWall({ collateral: usd('2000'), now: () => clock, dust: 1000n, seed: 7 });
    const held = v.sim.market(BTC).minQuantity * 3n;
    const lines: string[] = [];
    const path = join(h.root, 'session.jsonl');
    const r = await runSession({
      venue: v.venue,
      policy,
      ledger: h.store,
      journalPath: path,
      statusPath: join(h.root, 'status.json'),
      signer,
      now: () => clock,
      wait: async (sec) => {
        waits += 1;
        if (waits === 1) {
          // after cycle 1: a long position with a venue stop, then the wall goes up and the mark falls 5%
          const btc = v.sim.market(BTC);
          v.sim.setPosition(BTC, held);
          v.addStop(BTC, below(btc.markPrice, 100n, btc.tickSize), held);
          v.wall = true;
          await v.setMark(BTC, below(btc.markPrice, 500n, btc.tickSize));
        }
        clock += sec;
      },
      log: (l) => lines.push(l),
      approve: () => Promise.resolve(false),
      seconds: 600,
      cycleSec: 60,
      probeEvery: 0,
      quoteNotional: usd('10.5'),
      bandBps: 40,
      minGas: 0n,
      closeoutSec: 5,
      closeoutAttempts: 2,
      closeoutPauseSec: 0,
      flatten: parseFlattenRetry({ enabled: false }),
    });

    // the venue's stop fired into the wall and is gone
    expect(v.stops).toHaveLength(0);
    expect(v.fired).toMatchObject([{ filled: 1000n }]);

    // ours ended the session one cycle later, from the account equity
    expect(r.cycles).toBe(2);
    expect(r.stopReason).toMatch(/^session loss limit/);
    expect(r.profit.lossStop).toBe(true);

    // the close-out went through the wall and says so
    expect(r.flat).toBe(false);
    expect(r.closeOut.errors.join(' ')).toMatch(/partial fill 1000 of/);
    expect(lines.some((l) => l.includes('close-out did not confirm flat'))).toBe(true);
    const left = await position(v);
    expect(left > 0n).toBe(true);

    // from the stop on, every order the bot asked for was a reduce
    const receipts = await readJournal(path);
    const late = receipts.filter((x) => x.kind === 'decision' && x.ts > NOW);
    expect(late.length).toBeGreaterThan(0);
    for (const d of late) expect((d.data['intent'] as { reduceOnly?: boolean }).reduceOnly).toBe(true);
    expect(r.check.ok).toBe(true);

    // the wall goes away; the operator's kill (a new engine) flattens what is left
    v.wall = false;
    const kill = new Engine({
      venue: v.venue,
      policy,
      journal: await Journal.open(join(h.root, 'kill.jsonl'), signer, policyHash(policy)),
      now: () => clock,
      ledger: h.store,
    });
    await kill.kill('operator');
    expect(await position(v)).toBe(0n);
  });
});

describe('per-trade stop of the skew maker against the dust wall', () => {
  it('asks for the exit again after the venue deletes the resting exit order', async () => {
    const h = await host();
    let clock = NOW;
    const v = dustWall({ collateral: usd('2000'), now: () => clock, dust: 1000n });
    const btc = v.sim.market(BTC);
    const held = btc.minQuantity * 3n;
    v.sim.setPosition(BTC, held);
    v.addStop(BTC, below(btc.markPrice, 50n, btc.tickSize), held);
    const engine = new Engine({
      venue: v.venue,
      policy,
      journal: await Journal.open(join(h.root, 'skew.jsonl'), signer, policyHash(policy)),
      now: () => clock,
      ledger: h.store,
    });
    const cfg: SkewMakerConfig = {
      ...DEFAULT_SKEW,
      markets: [BTC],
      quoteNotional: usd('10.5'),
      maxInventoryNotional: usd('29.5'),
      agent: 'skew-maker',
    };
    const st = new SkewState();
    const cycle = async () => {
      const snap = await engine.snapshot();
      return skewMaker(cfg, st, snap.markets, snap.account.positions, [...engine.tracked.values()], clock);
    };

    // cycle 1: the maker sees the position; no stop yet
    await cycle();
    expect(st.exiting.has(BTC)).toBe(false);

    // the wall goes up and the mark falls 1%: the venue stop is consumed, ours switches to exit mode
    clock += 60;
    v.wall = true;
    await v.setMark(BTC, below(btc.markPrice, 100n, btc.tickSize));
    expect(v.stops).toHaveLength(0);
    const second = await cycle();
    expect(st.exiting.get(BTC)).toMatch(/^stop/);
    expect(second.intents).toHaveLength(1);
    const exit = second.intents[0];
    if (exit === undefined) throw new Error('no exit intent');
    expect(exit).toMatchObject({ side: 'short', orderType: 'post_only', reduceOnly: true });
    expect((await engine.submit(exit)).execution?.result.ok).toBe(true);
    expect(engine.tracked.size).toBe(1);

    // the venue deletes the resting exit order; the bot did not cancel it
    await v.evictResting();
    expect(v.evicted).toHaveLength(1);
    expect((await v.sim.snapshot([BTC])).orders).toHaveLength(0);

    // cycle 3: the stop is still the bot's state, so the exit is asked for again and rests again
    clock += 60;
    const third = await cycle();
    expect(engine.tracked.size).toBe(0);
    expect(st.exiting.get(BTC)).toMatch(/^stop/);
    expect(third.intents).toHaveLength(1);
    const again = third.intents[0];
    if (again === undefined) throw new Error('no second exit intent');
    expect(again).toMatchObject({ side: 'short', orderType: 'post_only', reduceOnly: true });
    expect((await engine.submit(again)).execution?.result.ok).toBe(true);
    expect((await v.sim.snapshot([BTC])).orders).toHaveLength(1);
    expect(v.asked.every((i) => i.reduceOnly)).toBe(true);
  });
});
