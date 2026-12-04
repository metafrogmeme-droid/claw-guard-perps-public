// C-001, the out-of-gas case: a venue stop has prepaid gas, a wall of minimum-size bids uses it up during a
// tick, and the venue deletes the stop while the position stays open. The guard notices the missing venue stop
// on its next reconcile and turns its own local stop on. It sends nothing and places no replacement stop.
//
// The venue is the synthetic fixture (test/fixtures/dust-wall.ts). Everything is in-process: a temp directory
// for runs/, no network, no key, no real order.
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { privateKeyToAccount } from 'viem/accounts';
import { describe, expect, it } from 'vitest';

import { DEFAULT_RUNTIME_RULES, parseRuntimeRules, RULE_SECTIONS } from '../src/cli/rules.js';
import { Engine } from '../src/engine/engine.js';
import {
  DEFAULT_STRATEGY_RULES,
  parseStrategyRules,
  RULE_FILE_SECTIONS,
} from '../src/engine/strategy-rules.js';
import { SESSION_POLICY, parsePolicy, policyHash } from '../src/gate/policy.js';
import type { OrderIntent } from '../src/gate/types.js';
import { floorToGrid, usd } from '../src/gate/units.js';
import { GuardStore } from '../src/guard/state.js';
import { DEFAULT_VENUE_STOPS, VenueStopsSchema, VenueStopWatch } from '../src/guard/venue-stops.js';
import { Journal } from '../src/receipts/journal.js';
import type { Receipt } from '../src/receipts/receipt.js';
import { timedVenue } from '../src/runtime/timeout.js';
import { SimVenue, simMarkets } from '../src/venue/index.js';
import type { Venue, VenueStopOrder } from '../src/venue/types.js';
import { dustWall, GAS_PER_FILL, STOP_OUT_OF_GAS, type DustWall } from './fixtures/dust-wall.js';
import { NOW } from './fixtures.js';

// anvil test key 0 (public, allowlisted in .gitleaks.toml)
const signer = privateKeyToAccount('0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80');
const policy = parsePolicy(SESSION_POLICY);
const BTC = 'BTC-PERP';

interface Scene {
  readonly root: string;
  readonly store: GuardStore;
  readonly v: DustWall;
  readonly engine: Engine;
  readonly journal: Journal;
  readonly journalPath: string;
  /** The long position, twenty times the pool minimum. */
  readonly held: bigint;
  readonly minQuantity: bigint;
  readonly trigger: bigint;
  /** A price 5% under the starting mark, through the stop's trigger. */
  readonly through: bigint;
  readonly open: OrderIntent;
}

/**
 * A long BTC position with one venue stop-loss 1% under the mark. The stop has prepaid gas for five fills.
 * The bot's engine runs on the host ledger in a fresh runs/ directory.
 */
async function scene(): Promise<Scene> {
  const root = await mkdtemp(join(tmpdir(), 'cgp-c001-'));
  const file = join(root, 'guard-state.json');
  await GuardStore.init(file, root, NOW);
  const store = new GuardStore(file, root);
  const v = dustWall({ collateral: usd('2000'), now: () => NOW, dust: 1000n });
  const btc = v.sim.market(BTC);
  const held = btc.minQuantity * 20n;
  v.sim.setPosition(BTC, held);
  const down = (bps: bigint): bigint =>
    floorToGrid((btc.markPrice * (10_000n - bps)) / 10_000n, btc.tickSize);
  const trigger = down(100n);
  v.addStop(BTC, trigger, held, GAS_PER_FILL * 5n);
  const journalPath = join(root, 'run.jsonl');
  const journal = await Journal.open(journalPath, signer, policyHash(policy));
  const engine = new Engine({ venue: v.venue, policy, journal, now: () => NOW, ledger: store });
  const open: OrderIntent = {
    market: BTC,
    side: 'long',
    orderType: 'post_only',
    price: down(600n),
    quantity: btc.minQuantity,
    reduceOnly: false,
    agent: 'test',
  };
  return {
    root,
    store,
    v,
    engine,
    journal,
    journalPath,
    held,
    minQuantity: btc.minQuantity,
    trigger,
    through: down(500n),
    open,
  };
}

const position = async (v: DustWall): Promise<bigint> =>
  (await v.sim.snapshot([BTC])).account.positions[BTC] ?? 0n;

const listed = async (v: DustWall): Promise<readonly VenueStopOrder[]> =>
  (await v.venue.stops?.([BTC])) ?? [];

const trips = (receipts: readonly Receipt[]): Receipt[] =>
  receipts.filter((r) => r.kind === 'kill_switch' && r.data['action'] === 'trip');

/** The wall of minimum-size bids goes up and the mark ticks through the trigger. */
async function tickIntoWall(s: Scene): Promise<void> {
  s.v.bidWall(BTC, 100, s.minQuantity);
  await s.v.setMark(BTC, s.through);
}

describe('the venue stop and its prepaid gas, in the synthetic venue', () => {
  it('on a normal book the stop fires inside its gas and closes the position (control)', async () => {
    const s = await scene();
    expect(await listed(s.v)).toMatchObject([{ id: '1', market: BTC, protects: 'long', quantity: s.held }]);
    await s.v.setMark(BTC, s.through);
    expect(s.v.fired).toMatchObject([{ filled: s.held, gasUsed: GAS_PER_FILL }]);
    expect(s.v.fired[0]?.error).toBeUndefined();
    expect(await position(s.v)).toBe(0n);
    expect(await listed(s.v)).toEqual([]);
  });

  it('a wall of minimum-size bids uses up the prepaid gas during the tick and the venue deletes the stop', async () => {
    const s = await scene();
    await tickIntoWall(s);
    // twenty fills were needed, the stop had gas for five
    expect(s.v.fired).toMatchObject([{ filled: 0n, error: STOP_OUT_OF_GAS, gasUsed: GAS_PER_FILL * 5n }]);
    expect(await listed(s.v)).toEqual([]);
    expect(s.v.stops).toHaveLength(0);
    // nothing was closed: the position is open and the venue holds no stop for it
    expect(await position(s.v)).toBe(s.held);
    expect(s.v.sim.fills).toHaveLength(0);
  });

  it('a wall shallower than the stop is walked and then the rest fills behind it', async () => {
    const s = await scene();
    // four minimum-size bids, then normal depth: five fills, exactly the prepaid gas
    s.v.bidWall(BTC, 4, s.minQuantity);
    await s.v.setMark(BTC, s.through);
    expect(s.v.fired).toMatchObject([{ filled: s.held, gasUsed: GAS_PER_FILL * 5n }]);
    expect(await position(s.v)).toBe(0n);
    // and the wall can be taken away again
    s.v.bidWall(BTC, 0, s.minQuantity);
  });
});

describe('guard reconcile of venue stops', () => {
  it('does nothing while the venue still lists the stop', async () => {
    const s = await scene();
    expect(await s.engine.reconcileVenueStops()).toEqual([]);
    expect(await s.engine.reconcileVenueStops()).toEqual([]);
    expect(s.journal.receipts).toHaveLength(0);
    expect(s.engine.killSwitch.tripped).toBe(false);
    expect((await s.store.view(NOW)).stopped).toBe(false);
    expect(s.v.asked).toHaveLength(0);
  });

  it('detects the deleted stop on the next reconcile and turns the local stop on, sending nothing', async () => {
    const s = await scene();
    expect(await s.engine.reconcileVenueStops()).toEqual([]);
    await tickIntoWall(s);

    const missing = await s.engine.reconcileVenueStops();
    expect(missing).toHaveLength(1);
    expect(missing?.[0]).toMatchObject({
      stop: { id: '1', market: BTC, trigger: s.trigger },
      position: s.held,
    });

    // local stop active: in this process, in the guard file, and in the kill journal
    expect(s.engine.killSwitch.tripped).toBe(true);
    expect(s.engine.killSwitch.reason).toBe('venue stop missing: BTC-PERP stop 1; position still open');
    const view = await s.store.view(NOW);
    expect(view.stopped).toBe(true);
    expect(view.stopReason).toBe('venue stop missing: BTC-PERP stop 1; position still open');
    const guardFile = JSON.parse(await readFile(s.store.file, 'utf8')) as { stop: { on: boolean } };
    expect(guardFile.stop.on).toBe(true);
    expect((await s.store.journals()).tripped).toEqual([s.journalPath]);

    // the journal event: one kill-switch trip that names the stop
    expect(s.journal.receipts).toHaveLength(1);
    const [trip] = trips(s.journal.receipts);
    expect(trip?.ts).toBe(NOW);
    expect(trip?.data).toMatchObject({
      action: 'trip',
      source: 'venue-stop-reconcile',
      reason: 'venue stop missing: BTC-PERP stop 1; position still open',
      cancels: 0,
      reduces: [],
      stops: [
        {
          id: '1',
          market: BTC,
          protects: 'long',
          trigger: s.trigger.toString(),
          quantity: s.held.toString(),
          position: s.held.toString(),
        },
      ],
    });

    // an opening is refused from here on
    const blocked = await s.engine.submit(s.open);
    expect(blocked.decision.verdict).toBe('blocked');
    expect(blocked.decision.codes).toContain('KILL_SWITCH_ACTIVE');

    // no order was sent: the venue was asked to place nothing, nothing filled, the position is as it was
    expect(s.v.asked).toHaveLength(0);
    expect(s.v.sim.fills).toHaveLength(0);
    expect(await position(s.v)).toBe(s.held);
    // and no stop was put back on the venue
    expect(await listed(s.v)).toEqual([]);
    expect(s.v.stops).toHaveLength(0);
  });

  it('does not stop twice: a second and third reconcile write nothing', async () => {
    const s = await scene();
    await s.engine.reconcileVenueStops();
    await tickIntoWall(s);
    await s.engine.reconcileVenueStops();
    const receipts = s.journal.receipts.length;
    const fileBefore = await readFile(s.store.file, 'utf8');

    expect(await s.engine.reconcileVenueStops()).toEqual([]);
    expect(await s.engine.reconcileVenueStops()).toEqual([]);
    expect(s.journal.receipts).toHaveLength(receipts);
    expect(trips(s.journal.receipts)).toHaveLength(1);
    expect(await readFile(s.store.file, 'utf8')).toBe(fileBefore);
    expect(await listed(s.v)).toEqual([]);
    expect(s.v.asked).toHaveLength(0);
  });

  it('keeps the local stop after a restart', async () => {
    const s = await scene();
    await s.engine.reconcileVenueStops();
    await tickIntoWall(s);
    await s.engine.reconcileVenueStops();

    // a new process: nothing in memory, only the files under runs/
    const again = new GuardStore(s.store.file, s.root);
    expect((await again.view(NOW)).stopped).toBe(true);
    const journal = await Journal.open(join(s.root, 'restart.jsonl'), signer, policyHash(policy));
    const restarted = new Engine({ venue: s.v.venue, policy, journal, now: () => NOW, ledger: again });
    expect(restarted.killSwitch.tripped).toBe(false);
    // its own reconcile has nothing to compare with, so it adds nothing
    expect(await restarted.reconcileVenueStops()).toEqual([]);
    expect(journal.receipts).toHaveLength(0);
    const blocked = await restarted.submit(s.open);
    expect(blocked.decision.codes).toContain('KILL_SWITCH_ACTIVE');
    expect(s.v.asked).toHaveLength(0);
  });

  it('is quiet when the stop fired and closed its position', async () => {
    const s = await scene();
    await s.engine.reconcileVenueStops();
    await s.v.setMark(BTC, s.through);
    expect(await position(s.v)).toBe(0n);
    expect(await s.engine.reconcileVenueStops()).toEqual([]);
    expect(s.journal.receipts).toHaveLength(0);
    expect(s.engine.killSwitch.tripped).toBe(false);
    expect((await s.store.view(NOW)).stopped).toBe(false);
  });

  it('writes an alert and does not trip again when the kill switch is already on', async () => {
    const s = await scene();
    await s.engine.reconcileVenueStops();
    s.engine.killSwitch = { peakEquity: 0n, tripped: true, trippedAt: NOW, reason: 'manual: earlier' };
    await tickIntoWall(s);

    expect(await s.engine.reconcileVenueStops()).toHaveLength(1);
    expect(trips(s.journal.receipts)).toHaveLength(0);
    expect(s.journal.receipts).toHaveLength(1);
    expect(s.journal.receipts[0]).toMatchObject({
      kind: 'execution',
      data: {
        action: 'venue_stop_missing',
        ok: false,
        error: 'venue stop missing: BTC-PERP stop 1; position still open',
      },
    });
    expect(s.engine.killSwitch.reason).toBe('manual: earlier');
    expect(s.v.asked).toHaveLength(0);
  });

  it('trips in the journal alone when no host ledger is attached', async () => {
    const s = await scene();
    const journal = await Journal.open(join(s.root, 'bare.jsonl'), signer, policyHash(policy));
    const bare = new Engine({ venue: s.v.venue, policy, journal, now: () => NOW });
    await bare.reconcileVenueStops();
    await tickIntoWall(s);
    expect(await bare.reconcileVenueStops()).toHaveLength(1);
    expect(trips(journal.receipts)).toHaveLength(1);
    // the journal is under runs/, so the host sees the stop through it
    expect((await s.store.view(NOW)).stopped).toBe(true);
  });

  it('lists the stops before it reads the account: a stop that fires in between is not reported', async () => {
    const s = await scene();
    // the venue fires the stop (normal book, it closes the position) just before it answers the listing
    let fireOnList = false;
    const venue: Venue = {
      ...s.v.venue,
      stops: async (markets) => {
        if (fireOnList) await s.v.setMark(BTC, s.through);
        return (await s.v.venue.stops?.(markets)) ?? [];
      },
    };
    const engine = new Engine({ venue, policy, journal: s.journal, now: () => NOW, ledger: s.store });
    expect(await engine.reconcileVenueStops()).toEqual([]);
    fireOnList = true;
    // listing: stop gone. Account, read after it: flat. Gone together with its position, so nothing to report.
    expect(await engine.reconcileVenueStops()).toEqual([]);
    expect(s.v.fired).toMatchObject([{ filled: s.held }]);
    expect(await position(s.v)).toBe(0n);
    expect(engine.killSwitch.tripped).toBe(false);
    expect(s.journal.receipts).toHaveLength(0);
    expect((await s.store.view(NOW)).stopped).toBe(false);
  });

  it('with stopConfirmations 2 the stop must be missing on two reconciles in a row', async () => {
    const s = await scene();
    const engine = new Engine({
      venue: s.v.venue,
      policy,
      journal: s.journal,
      now: () => NOW,
      ledger: s.store,
      stopConfirmations: 2,
    });
    expect(await engine.reconcileVenueStops()).toEqual([]);
    await tickIntoWall(s);
    // first reconcile without the stop: counted, nothing happens yet
    expect(await engine.reconcileVenueStops()).toEqual([]);
    expect(engine.killSwitch.tripped).toBe(false);
    expect(s.journal.receipts).toHaveLength(0);
    expect((await s.store.view(NOW)).stopped).toBe(false);
    // second one in a row: the local stop is on, one trip receipt
    expect(await engine.reconcileVenueStops()).toMatchObject([{ stop: { id: '1' }, position: s.held }]);
    expect(engine.killSwitch.tripped).toBe(true);
    expect(trips(s.journal.receipts)).toHaveLength(1);
    expect((await s.store.view(NOW)).stopped).toBe(true);
    // and it is reported once
    expect(await engine.reconcileVenueStops()).toEqual([]);
    expect(s.journal.receipts).toHaveLength(1);
  });

  it('returns undefined and stops nothing when the venue cannot list its stops', async () => {
    const root = await mkdtemp(join(tmpdir(), 'cgp-c001-'));
    const sim = new SimVenue(simMarkets(NOW), { collateral: usd('2000'), now: () => NOW });
    const journal = await Journal.open(join(root, 'plain.jsonl'), signer, policyHash(policy));
    const engine = new Engine({ venue: sim, policy, journal, now: () => NOW });
    expect(await engine.reconcileVenueStops()).toBeUndefined();
    expect(journal.receipts).toHaveLength(0);
    expect(engine.killSwitch.tripped).toBe(false);
  });

  it('is forwarded by the time-bounded venue when the venue has it, and absent when it has not', async () => {
    const s = await scene();
    const timed = timedVenue(s.v.venue);
    expect(await timed.stops?.([BTC])).toHaveLength(1);
    expect(await timed.stops?.(['ETH-PERP'])).toEqual([]);
    const sim = new SimVenue(simMarkets(NOW), { collateral: usd('2000'), now: () => NOW });
    expect('stops' in timedVenue(sim)).toBe(false);
  });
});

describe('venue stop watch', () => {
  const stop = (id: string, protects: 'long' | 'short', market = BTC): VenueStopOrder => ({
    id,
    market,
    protects,
    trigger: 1n,
    quantity: 1n,
  });

  it('reports a stop once: gone from the listing while its side of the position is still open', () => {
    const w = new VenueStopWatch();
    expect(w.reconcile([stop('a', 'long'), stop('b', 'short', 'ETH-PERP')], {})).toEqual([]);
    const gone = w.reconcile([], { [BTC]: 5n, 'ETH-PERP': -7n });
    expect(gone).toEqual([
      { stop: stop('a', 'long'), position: 5n },
      { stop: stop('b', 'short', 'ETH-PERP'), position: -7n },
    ]);
    expect(w.reconcile([], { [BTC]: 5n, 'ETH-PERP': -7n })).toEqual([]);
  });

  it('does not report a stop whose position is flat or on the other side, or one that is still listed', () => {
    const w = new VenueStopWatch();
    w.reconcile([stop('a', 'long'), stop('b', 'short', 'ETH-PERP'), stop('c', 'long', 'SOL-PERP')], {});
    expect(w.reconcile([stop('c', 'long', 'SOL-PERP')], { [BTC]: -5n, 'SOL-PERP': 9n })).toEqual([]);
    // a stop first seen now is only remembered
    expect(w.reconcile([stop('c', 'long', 'SOL-PERP'), stop('d', 'long')], { [BTC]: 5n })).toEqual([]);
    expect(w.reconcile([stop('c', 'long', 'SOL-PERP')], { [BTC]: 5n })).toEqual([
      { stop: stop('d', 'long'), position: 5n },
    ]);
  });

  it('with 2 confirmations: missing once is not reported, missing twice in a row is, and only once', () => {
    const w = new VenueStopWatch(2);
    const open = { [BTC]: 5n };
    expect(w.reconcile([stop('a', 'long')], open)).toEqual([]);
    expect(w.reconcile([], open)).toEqual([]);
    expect(w.reconcile([], open)).toEqual([{ stop: stop('a', 'long'), position: 5n }]);
    expect(w.reconcile([], open)).toEqual([]);
  });

  it('with 2 confirmations: a stop that is listed again starts the count over', () => {
    const w = new VenueStopWatch(2);
    const open = { [BTC]: 5n };
    w.reconcile([stop('a', 'long')], open);
    // left out of one listing, then back: nothing
    expect(w.reconcile([], open)).toEqual([]);
    expect(w.reconcile([stop('a', 'long')], open)).toEqual([]);
    // gone again: the count starts at one
    expect(w.reconcile([], open)).toEqual([]);
    expect(w.reconcile([], open)).toEqual([{ stop: stop('a', 'long'), position: 5n }]);
  });

  it('with 2 confirmations: a position that closed in between ends the count', () => {
    const w = new VenueStopWatch(2);
    w.reconcile([stop('a', 'long')], { [BTC]: 5n });
    expect(w.reconcile([], { [BTC]: 5n })).toEqual([]);
    // flat on the second look: the stop went with its position
    expect(w.reconcile([], {})).toEqual([]);
    // a new position later is not tied to the old stop
    expect(w.reconcile([], { [BTC]: 5n })).toEqual([]);
    expect(w.reconcile([], { [BTC]: 5n })).toEqual([]);
  });

  it('with 3 confirmations it waits for the third', () => {
    const w = new VenueStopWatch(3);
    const open = { 'ETH-PERP': -7n };
    w.reconcile([stop('b', 'short', 'ETH-PERP')], open);
    expect(w.reconcile([], open)).toEqual([]);
    expect(w.reconcile([], open)).toEqual([]);
    expect(w.reconcile([], open)).toEqual([{ stop: stop('b', 'short', 'ETH-PERP'), position: -7n }]);
  });
});

describe('venueStops section of the session rules file', () => {
  it('is off by default, with two confirmations', () => {
    expect(DEFAULT_VENUE_STOPS).toEqual({ enabled: false, confirmations: 2 });
    expect(VenueStopsSchema.parse({})).toEqual(DEFAULT_VENUE_STOPS);
    expect(DEFAULT_RUNTIME_RULES.venueStops).toEqual(DEFAULT_VENUE_STOPS);
    expect(parseRuntimeRules(undefined).venueStops.enabled).toBe(false);
    expect(parseRuntimeRules({}).venueStops.enabled).toBe(false);
    expect(parseRuntimeRules({ rpcGate: {}, flatten: {} }).venueStops).toEqual(DEFAULT_VENUE_STOPS);
  });

  it('turns on only when the file says so', () => {
    expect(parseRuntimeRules({ venueStops: { enabled: true } }).venueStops).toEqual({
      enabled: true,
      confirmations: 2,
    });
    expect(parseRuntimeRules({ venueStops: { enabled: true, confirmations: 1 } }).venueStops).toEqual({
      enabled: true,
      confirmations: 1,
    });
    // a count alone does not turn it on
    expect(parseRuntimeRules({ venueStops: { confirmations: 3 } }).venueStops.enabled).toBe(false);
  });

  it('refuses unknown keys, wrong types and counts out of range', () => {
    expect(() => parseRuntimeRules({ venueStops: { enable: true } })).toThrow();
    expect(() => parseRuntimeRules({ venueStops: { enabled: 'yes' } })).toThrow();
    expect(() => parseRuntimeRules({ venueStops: { enabled: true, confirmations: 0 } })).toThrow();
    expect(() => parseRuntimeRules({ venueStops: { enabled: true, confirmations: 11 } })).toThrow();
    expect(() => parseRuntimeRules({ venueStops: { enabled: true, confirmations: 1.5 } })).toThrow();
    expect(() => parseRuntimeRules({ venuestops: { enabled: true } })).toThrow();
  });

  it('is accepted by the strategy rules loader, which reads its own sections only', () => {
    expect(RULE_SECTIONS).toContain('venueStops');
    expect(RULE_FILE_SECTIONS).toEqual(RULE_SECTIONS);
    expect(parseStrategyRules({ venueStops: { enabled: true } })).toEqual(DEFAULT_STRATEGY_RULES);
  });

  it('is off in the example rules file', async () => {
    const raw: unknown = JSON.parse(
      await readFile(new URL('../docs/session-rules.example.json', import.meta.url), 'utf8'),
    );
    expect((raw as { venueStops?: unknown }).venueStops).toEqual({ enabled: false, confirmations: 2 });
    expect(parseRuntimeRules(raw).venueStops).toEqual(DEFAULT_VENUE_STOPS);
  });
});
