// Session rule 5 (`venueStops`): the venue-stop reconcile from #59 called by the live session loop, behind a
// flag that is off by default. Also the FAILURE_LOOP pass-through for a verified close, at session level.
//
// The venue is the synthetic fixture (test/fixtures/dust-wall.ts) or the simulated venue. Everything is
// in-process: a temp directory for runs/, no network, no key, no real order.
import { existsSync } from 'node:fs';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { privateKeyToAccount } from 'viem/accounts';
import { describe, expect, it } from 'vitest';

import { runSession, type SessionResult } from '../src/cli/session.js';
import { SESSION_POLICY, parsePolicy } from '../src/gate/policy.js';
import type { OrderIntent } from '../src/gate/types.js';
import { floorToGrid, usd } from '../src/gate/units.js';
import { GuardStore } from '../src/guard/state.js';
import type { VenueStopsConfig } from '../src/guard/venue-stops.js';
import { readJournal } from '../src/receipts/journal.js';
import type { Receipt } from '../src/receipts/receipt.js';
import { SimVenue, simMarkets } from '../src/venue/index.js';
import type { Venue, VenueStopOrder } from '../src/venue/types.js';
import { dustWall, GAS_PER_FILL, STOP_OUT_OF_GAS, type DustWall } from './fixtures/dust-wall.js';
import { NOW } from './fixtures.js';

// anvil test key 0 (public, allowlisted in .gitleaks.toml)
const signer = privateKeyToAccount('0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80');
const policy = parsePolicy(SESSION_POLICY);
const BTC = 'BTC-PERP';
const MISSING = 'venue stop missing: BTC-PERP stop 1; position still open';
const ON: VenueStopsConfig = { enabled: true, confirmations: 2 };
const ON_FIRST_MISS: VenueStopsConfig = { enabled: true, confirmations: 1 };

type Listing = readonly VenueStopOrder[];

interface Story {
  /** The long the owner holds: twice the pool minimum, about 20 USD. */
  readonly held: bigint;
  /** The owner now has a long and a venue stop-loss 0.1% under the mark, with prepaid gas for one fill. */
  openWithStop(): void;
  /** A wall of minimum-size bids, then the mark ticks through the trigger: out of gas, the venue deletes the stop. */
  deleteStop(): Promise<void>;
  /** The mark ticks through the trigger on a normal book: the stop fires inside its gas and closes the long. */
  fireStop(): Promise<void>;
}

function story(v: DustWall): Story {
  const btc = v.sim.market(BTC);
  const held = btc.minQuantity * 2n;
  const down = (bps: bigint): bigint =>
    floorToGrid((btc.markPrice * (10_000n - bps)) / 10_000n, btc.tickSize);
  // The trigger and the tick stay inside the bot's own quote band (40 bps), so none of its quotes fills and
  // the position is exactly the owner's long.
  return {
    held,
    openWithStop: () => {
      v.sim.setPosition(BTC, held);
      v.addStop(BTC, down(10n), held, GAS_PER_FILL);
    },
    deleteStop: async () => {
      v.bidWall(BTC, 100, btc.minQuantity);
      await v.setMark(BTC, down(20n));
    },
    fireStop: () => v.setMark(BTC, down(20n)),
  };
}

interface Run {
  readonly r: SessionResult;
  readonly lines: string[];
  readonly v: DustWall;
  readonly store: GuardStore;
  readonly receipts: Receipt[];
  /** How often the session asked the venue for its stop orders. */
  readonly listings: number;
  /** Orders the bot asked the venue to place after the venue deleted the stop. */
  readonly askedAfterDelete: OrderIntent[];
  readonly state: string;
  readonly now: number;
}

interface RunOptions {
  /** Omitted: the session gets no `venueStops` at all, as when no rules file is given. */
  readonly venueStops?: VenueStopsConfig;
  /** What happens at the end of wait n, before the clock moves. Default: the C-001 story below. */
  readonly onWait?: (n: number, s: Story) => Promise<void> | void;
  /** Stands in for the venue's stop listing. `call` counts from 1; `real` is the true listing. */
  readonly stops?: (call: number, real: () => Promise<Listing>) => Promise<Listing>;
}

/**
 * A five-cycle session on the synthetic venue with a host guard directory. The default story: after cycle 1
 * the owner has a long with a venue stop-loss, after cycle 2 the venue deletes that stop (out of gas) and the
 * long stays open.
 */
async function run(o: RunOptions = {}): Promise<Run> {
  const root = await mkdtemp(join(tmpdir(), 'cgp-stops-session-'));
  const file = join(root, 'guard-state.json');
  await GuardStore.init(file, root, NOW);
  const store = new GuardStore(file, root);
  let clock = NOW;
  const v = dustWall({ collateral: usd('2000'), now: () => clock, dust: 1000n });
  const st = story(v);
  let listings = 0;
  let deletedAt: number | undefined;
  const real = async (markets: readonly string[]): Promise<Listing> => (await v.venue.stops?.(markets)) ?? [];
  const venue: Venue = {
    ...v.venue,
    stops: (markets) => {
      listings += 1;
      return o.stops === undefined ? real(markets) : o.stops(listings, () => real(markets));
    },
  };
  const onWait =
    o.onWait ??
    (async (n: number): Promise<void> => {
      if (n === 1) st.openWithStop();
      if (n === 2) await st.deleteStop();
    });
  const lines: string[] = [];
  const journalPath = join(root, 'session.jsonl');
  const statusPath = join(root, 'status.json');
  let waits = 0;
  const r = await runSession({
    venue,
    policy,
    ledger: store,
    journalPath,
    statusPath,
    signer,
    now: () => clock,
    wait: async (sec) => {
      waits += 1;
      await onWait(waits, st);
      if (deletedAt === undefined && v.fired.length > 0) deletedAt = v.asked.length;
      clock += sec;
      // keep the marks fresh without moving them, so no quote is blocked as stale
      for (const m of policy.markets) v.sim.setMark(m, v.sim.market(m).markPrice);
    },
    log: (l) => lines.push(l),
    approve: () => Promise.resolve(false),
    seconds: 300,
    cycleSec: 60,
    probeEvery: 0,
    quoteNotional: usd('10.5'),
    bandBps: 40,
    minGas: 0n,
    closeoutPauseSec: 0,
    ...(o.venueStops === undefined ? {} : { venueStops: o.venueStops }),
  });
  const status = JSON.parse(await readFile(statusPath, 'utf8')) as { state: string };
  return {
    r,
    lines,
    v,
    store,
    receipts: await readJournal(journalPath),
    listings,
    askedAfterDelete: deletedAt === undefined ? [] : v.asked.slice(deletedAt),
    state: status.state,
    now: clock,
  };
}

const position = async (v: DustWall): Promise<bigint> =>
  (await v.sim.snapshot([BTC])).account.positions[BTC] ?? 0n;

const trips = (receipts: readonly Receipt[]): Receipt[] =>
  receipts.filter((x) => x.kind === 'kill_switch' && x.data['action'] === 'trip');

const reconcileTrips = (receipts: readonly Receipt[]): Receipt[] =>
  trips(receipts).filter((x) => x.data['source'] === 'venue-stop-reconcile');

/** A short session on the plain simulated venue, which has no stop listing. */
async function plainSession(
  venueStops: VenueStopsConfig | undefined,
  dir?: string,
): Promise<{ r: SessionResult }> {
  const root = dir ?? (await mkdtemp(join(tmpdir(), 'cgp-stops-session-')));
  let clock = NOW;
  const sim = new SimVenue(simMarkets(NOW), { collateral: usd('2000'), now: () => clock });
  const r = await runSession({
    venue: sim,
    policy,
    journalPath: join(root, 'session.jsonl'),
    statusPath: join(root, 'status.json'),
    signer,
    now: () => clock,
    wait: (sec) => {
      clock += sec;
      for (const m of policy.markets) sim.setMark(m, sim.market(m).markPrice);
      return Promise.resolve();
    },
    log: () => undefined,
    approve: () => Promise.resolve(false),
    seconds: 120,
    cycleSec: 60,
    probeEvery: 0,
    quoteNotional: usd('10.5'),
    bandBps: 40,
    minGas: 0n,
    closeoutPauseSec: 0,
    ...(venueStops === undefined ? {} : { venueStops }),
  });
  return { r };
}

describe('session with venueStops off (the default)', () => {
  it('never lists the venue stops, and a deleted stop changes nothing', async () => {
    const s = await run();
    // the story happened: the venue deleted the stop out of gas and the long stayed open
    expect(s.v.fired).toMatchObject([{ id: 1, filled: 0n, error: STOP_OUT_OF_GAS }]);
    expect(s.listings).toBe(0);
    expect(s.r.stopReason).toBe('time is up');
    // the session ran all its cycles; only the close-out at the end closed the long
    expect(s.r.cycles).toBe(5);
    expect(s.askedAfterDelete).toMatchObject([{ market: BTC, side: 'short', reduceOnly: true }]);
    expect(s.receipts.some((x) => x.kind === 'session_aborted')).toBe(true);
    expect(trips(s.receipts)).toEqual([]);
    expect((await s.store.view(s.now)).stopped).toBe(false);
    expect(s.r.flat).toBe(true);
    expect(s.r.check.ok).toBe(true);
    expect(s.lines.some((l) => l.includes('[venue stops]'))).toBe(false);
  });

  it('is the same with an explicit enabled: false', async () => {
    const s = await run({ venueStops: { enabled: false, confirmations: 1 } });
    expect(s.listings).toBe(0);
    expect(s.r.stopReason).toBe('time is up');
    expect(trips(s.receipts)).toEqual([]);
    expect((await s.store.view(s.now)).stopped).toBe(false);
  });

  it('starts on a venue that cannot list stop orders', async () => {
    const s = await plainSession(undefined);
    expect(s.r.stopReason).toBe('time is up');
    expect(s.r.flat).toBe(true);
  });
});

describe('session with venueStops on', () => {
  it('ends with the local stop on the cycle after the venue deleted the stop, and only closes', async () => {
    const s = await run({ venueStops: ON_FIRST_MISS });
    expect(s.v.fired).toMatchObject([{ id: 1, filled: 0n, error: STOP_OUT_OF_GAS }]);
    // cycle 2 saw the stop, the venue deleted it after cycle 2, cycle 3 found it missing
    expect(s.r.cycles).toBe(3);
    expect(s.r.stopReason).toBe(`kill switch: ${MISSING}`);
    // baseline at the start, then once per cycle
    expect(s.listings).toBe(4);
    expect(s.lines).toContain(`[venue stops] ${MISSING}; local stop is on`);

    // one journal record for the re-arm, naming the stop and the open position
    const armed = reconcileTrips(s.receipts);
    expect(armed).toHaveLength(1);
    expect(armed[0]?.data).toMatchObject({
      action: 'trip',
      source: 'venue-stop-reconcile',
      reason: MISSING,
      cancels: 0,
      reduces: [],
      stops: [{ id: '1', market: BTC, protects: 'long' }],
    });

    // the guard file keeps the stop for the next start, until `rearm`
    const view = await s.store.view(s.now);
    expect(view.stopped).toBe(true);
    expect(view.stopReason).toBe(MISSING);

    // after the deletion the bot asked the venue for nothing that opens: the close-out's reduce-only close
    expect(s.askedAfterDelete.length).toBeGreaterThan(0);
    expect(s.askedAfterDelete.every((i) => i.reduceOnly)).toBe(true);
    expect(await position(s.v)).toBe(0n);
    expect((await s.v.sim.snapshot(policy.markets)).orders).toEqual([]);
    expect(s.r.flat).toBe(true);
    expect(s.r.closeOut.flat).toBe(true);
    expect(s.state).toBe('done, flat');
    expect(s.r.check.ok).toBe(true);
    // no replacement stop was placed on the venue
    expect(s.v.stops).toHaveLength(0);
  });

  it('with the default two confirmations it ends one cycle later', async () => {
    const s = await run({ venueStops: ON });
    expect(s.r.cycles).toBe(4);
    expect(s.r.stopReason).toBe(`kill switch: ${MISSING}`);
    expect(reconcileTrips(s.receipts)).toHaveLength(1);
    expect((await s.store.view(s.now)).stopped).toBe(true);
    // cycle 3 counted the first miss and went on; cycle 4 confirmed it. Baseline plus four cycles.
    expect(s.listings).toBe(5);
    expect(s.askedAfterDelete.every((i) => i.reduceOnly)).toBe(true);
    expect(s.r.flat).toBe(true);
    expect(await position(s.v)).toBe(0n);
    expect(s.lines.some((l) => l.includes('missing on 2 cycle(s) in a row'))).toBe(true);
  });

  it('runs like a session without the flag while the account has no venue stop', async () => {
    const quiet = (): void => undefined;
    const off = await run({ onWait: quiet });
    const on = await run({ venueStops: ON, onWait: quiet });
    expect(on.r.stopReason).toBe('time is up');
    expect(on.r.cycles).toBe(off.r.cycles);
    expect(on.listings).toBe(on.r.cycles + 1);
    expect(on.v.asked).toEqual(off.v.asked);
    expect(on.r.counts).toEqual(off.r.counts);
    expect(trips(on.receipts)).toEqual([]);
    expect((await on.store.view(on.now)).stopped).toBe(false);
  });

  it('a stop that fires and closes its position does not end the session', async () => {
    const s = await run({
      venueStops: ON_FIRST_MISS,
      onWait: async (n, st) => {
        if (n === 1) st.openWithStop();
        if (n === 2) await st.fireStop();
      },
    });
    // the stop did its job: gone from the venue together with the long
    expect(s.v.fired).toHaveLength(1);
    expect(s.v.fired[0]?.filled).toBe(s.v.fired[0]?.quantity);
    expect(s.v.fired[0]?.error).toBeUndefined();
    expect(s.v.stops).toHaveLength(0);
    expect(s.r.stopReason).toBe('time is up');
    expect(s.r.cycles).toBe(5);
    expect(trips(s.receipts)).toEqual([]);
    expect((await s.store.view(s.now)).stopped).toBe(false);
  });

  it('one listing that leaves the stop out does not end the session with two confirmations', async () => {
    const glitch = (call: number, real: () => Promise<Listing>): Promise<Listing> =>
      // call 1 is the baseline, call 4 is cycle 3: the stop is there, the listing says it is not
      call === 4 ? Promise.resolve([]) : real();
    const onWait = (n: number, st: Story): void => {
      if (n === 1) st.openWithStop();
    };
    const s = await run({ venueStops: ON, onWait, stops: glitch });
    expect(s.r.stopReason).toBe('time is up');
    expect(s.r.cycles).toBe(5);
    expect(trips(s.receipts)).toEqual([]);
    expect((await s.store.view(s.now)).stopped).toBe(false);
    expect(s.v.stops).toHaveLength(1);

    // with one confirmation the same listing ends the session: the reason the default is two
    const strict = await run({ venueStops: ON_FIRST_MISS, onWait, stops: glitch });
    expect(strict.r.cycles).toBe(3);
    expect(strict.r.stopReason).toBe(`kill switch: ${MISSING}`);
    expect((await strict.store.view(strict.now)).stopped).toBe(true);
  });

  it('refuses to start on a venue that cannot list stop orders, before anything is written', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'cgp-stops-session-'));
    await expect(plainSession(ON, dir)).rejects.toThrow(
      'venueStops is on, but this venue cannot list stop orders; not starting',
    );
    expect(existsSync(join(dir, 'session.jsonl'))).toBe(false);
    expect(existsSync(join(dir, 'status.json'))).toBe(false);
  });

  it('refuses to start when the first listing cannot be read', async () => {
    await expect(
      run({ venueStops: ON, stops: () => Promise.reject(new Error('indexer said no')) }),
    ).rejects.toThrow(
      "venueStops is on, but the venue's stop orders could not be read at start: indexer said no; not starting",
    );
  });

  it('a listing that fails like a network read pauses the session and trips nothing', async () => {
    const onWait = (n: number, st: Story): void => {
      if (n === 1) st.openWithStop();
    };
    const s = await run({
      venueStops: ON_FIRST_MISS,
      onWait,
      // call 3 is cycle 2, with the long open and its stop on the venue
      stops: (call, real) => (call === 3 ? Promise.reject(new Error('fetch failed')) : real()),
    });
    expect(s.r.rpc.pauses).toBe(1);
    expect(s.lines.some((l) => l.startsWith('[rpc] pausing quotes: fetch failed'))).toBe(true);
    expect(s.r.stopReason).toBe('time is up');
    expect(trips(s.receipts)).toEqual([]);
    expect((await s.store.view(s.now)).stopped).toBe(false);
    expect(s.r.flat).toBe(true);
  });

  it('a listing that fails in another way ends the session with the normal close-out, without the stop', async () => {
    const s = await run({
      venueStops: ON_FIRST_MISS,
      onWait: (n, st) => {
        if (n === 1) st.openWithStop();
      },
      stops: (call, real) => (call === 3 ? Promise.reject(new Error('unexpected answer')) : real()),
    });
    expect(s.r.stopReason).toBe('error: unexpected answer');
    expect(s.r.cycles).toBe(2);
    expect(trips(s.receipts)).toEqual([]);
    expect(s.receipts.some((x) => x.kind === 'session_aborted')).toBe(true);
    expect((await s.store.view(s.now)).stopped).toBe(false);
    expect(s.r.flat).toBe(true);
    expect(await position(s.v)).toBe(0n);
  });
});

describe('FAILURE_LOOP in the session loop', () => {
  it('after three venue rejections in a row the session still closes its position at the close-out', async () => {
    const root = await mkdtemp(join(tmpdir(), 'cgp-loop-session-'));
    let clock = NOW;
    const sim = new SimVenue(simMarkets(NOW), { collateral: usd('2000'), now: () => clock });
    const asked: OrderIntent[] = [];
    // the venue rejects every order that is not a reduce-only close, with a named error that is not benign
    const venue: Venue = {
      mode: sim.mode,
      account: sim.account,
      sender: sim.sender,
      snapshot: (n) => sim.snapshot(n),
      sizing: (m, i) => sim.sizing(m, i),
      place: (m, i) => {
        asked.push(i);
        if (!i.reduceOnly) {
          return Promise.resolve({ ok: false, filled: 0n, errorName: 'InsufficientCollateral' });
        }
        return sim.place(m, i);
      },
      cancel: (m, order) => sim.cancel(m, order),
      close: () => sim.close(),
    };
    const held = sim.market(BTC).minQuantity * 2n;
    let waits = 0;
    const journalPath = join(root, 'session.jsonl');
    const r = await runSession({
      venue,
      policy,
      journalPath,
      statusPath: join(root, 'status.json'),
      signer,
      now: () => clock,
      wait: (sec) => {
        waits += 1;
        // a long appears after the first cycle; the close-out has to close it
        if (waits === 1) sim.setPosition(BTC, held);
        clock += sec;
        for (const m of policy.markets) sim.setMark(m, sim.market(m).markPrice);
        return Promise.resolve();
      },
      log: () => undefined,
      approve: () => Promise.resolve(false),
      seconds: 180,
      cycleSec: 60,
      probeEvery: 0,
      quoteNotional: usd('10.5'),
      bandBps: 40,
      minGas: 0n,
      closeoutPauseSec: 0,
    });
    // three rejected openings, then FAILURE_LOOP blocked every further opening before the venue
    const openings = asked.filter((i) => !i.reduceOnly);
    expect(openings).toHaveLength(3);
    expect(r.blockedCodes['FAILURE_LOOP']).toBeGreaterThan(0);
    expect(r.stopReason).toBe('time is up');
    // the close-out's reduce-only close was let through and filled
    const closes = asked.filter((i) => i.reduceOnly);
    expect(closes).toMatchObject([{ market: BTC, side: 'short', reduceOnly: true, quantity: held }]);
    expect(asked.at(-1)?.reduceOnly).toBe(true);
    expect((await sim.snapshot([BTC])).account.positions[BTC] ?? 0n).toBe(0n);
    expect(r.flat).toBe(true);
    expect(r.check.ok).toBe(true);
    const receipts = await readJournal(journalPath);
    expect(receipts.some((x) => x.kind === 'session_aborted')).toBe(true);
    expect(receipts.filter((x) => x.kind === 'kill_switch')).toEqual([]);
  });
});
