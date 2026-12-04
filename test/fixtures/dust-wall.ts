// Synthetic fixture for the dust-wall case (referred to as Aetherion C-001: "dust orders filling the book can
// delete stop-losses"). It is NOT a recording of the venue and NOT the audit's text; the finding itself was not
// available when this was written. It is a small model built from that one sentence and from what the venue
// SDK documents about its own stop orders, so that the host-side stops can be exercised against a venue that
// misbehaves in that way. No network, no key, no real order.
//
// What the model does while the wall is up (`wall = true`):
//
//   1. Venue stop-loss. A trader's stop on the venue is an entry in the venue's own registry. When the mark
//      crosses its trigger it fires once and the entry is consumed, whether or not the order it places closes
//      anything. With the wall up that order meets only dust, so the entry is gone and the position is open.
//   2. Orders that cross the book. `effect = 'dust-fills'`: an immediate-or-cancel order fills one dust lot and
//      the rest is cancelled. `effect = 'rejects'`: the venue rejects it with an error that is not a benign
//      market outcome.
//   3. Resting orders. `evictResting()` deletes the account's resting orders on the venue side, without a
//      cancel from the bot.
//
// The out-of-gas case, as the mechanism of C-001 was later described to us:
//
//   4. A venue stop is placed with prepaid gas. When it fires, its closing order is matched against the bids
//      at the top of the book, one fill per bid, and each fill costs gas. `bidWall(market, count, size)` puts
//      `count` bids of `size` there. With bids of the pool minimum a large stop needs many fills. If they cost
//      more than the prepaid gas, the fire runs out of gas: nothing fills, the gas is spent, and the venue
//      deletes the stop. The gas figures are synthetic.
//   5. `venue.stops(markets)` lists the stops the venue still holds for the account.
//
// Whether dreamDEX does each of these, and under which error names, is for the venue and the audit to say.
// The tests only need a venue that deletes its own stops and gets in the way of exits.
import type { OrderIntent } from '../../src/gate/types.js';
import { floorToGrid } from '../../src/gate/units.js';
import { SimVenue, simMarkets } from '../../src/venue/index.js';
import type { PlaceResult, Venue } from '../../src/venue/types.js';

/** Error name the synthetic wall uses when it rejects. Deliberately not a real pool error. */
export const WALL_REJECT = 'SyntheticDustWallRevert';
/** Error the fixture records when a stop's fire runs out of its prepaid gas. Also synthetic. */
export const STOP_OUT_OF_GAS = 'SyntheticStopOutOfGas';
/** Gas one fill costs while a stop is matched. A made-up figure; only the ratio to the prepaid gas matters. */
export const GAS_PER_FILL = 60_000n;

const NO_CAP = 10n ** 40n;

/** A stop-loss held by the venue for a long position: it fires when the mark is at or below `trigger`. */
export interface VenueStop {
  readonly id: number;
  readonly market: string;
  readonly trigger: bigint;
  readonly quantity: bigint;
  /** Gas paid up front for the fire. Unset: the stop is not gas-limited (the #58 cases). */
  readonly prepaidGas?: bigint;
}

export interface FiredStop extends VenueStop {
  /** Base quantity the stop's own order closed. */
  readonly filled: bigint;
  readonly error?: string;
  /** Gas the fire spent, for a stop with prepaid gas. */
  readonly gasUsed?: bigint;
}

export interface DustWall {
  /** The venue the bot talks to. */
  readonly venue: Venue;
  /** The simulated account and book behind it, for assertions and for moving the scenario along. */
  readonly sim: SimVenue;
  /** True while the top of the book is a wall of dust orders. */
  wall: boolean;
  effect: 'dust-fills' | 'rejects';
  /** Stop-losses the venue still holds for the account. */
  readonly stops: VenueStop[];
  /** Stop-losses the venue consumed, with what each one closed. */
  readonly fired: FiredStop[];
  /** Resting orders of the account the venue deleted. */
  readonly evicted: bigint[];
  /** Every order the bot asked the venue to place, in order. */
  readonly asked: OrderIntent[];
  addStop(market: string, trigger: bigint, quantity: bigint, prepaidGas?: bigint): VenueStop;
  /** Put `count` resting bids of `size` at the top of a market's book. A count of 0 removes them. */
  bidWall(market: string, count: number, size: bigint): void;
  /** Move a mark (one tick of the venue), then let the venue fire any stop it crossed. */
  setMark(market: string, price: bigint): Promise<void>;
  evictResting(): Promise<void>;
}

export function dustWall(o: {
  collateral: bigint;
  now: () => number;
  dust: bigint;
  seed?: number;
}): DustWall {
  const stops: VenueStop[] = [];
  const fired: FiredStop[] = [];
  const evicted: bigint[] = [];
  const asked: OrderIntent[] = [];
  const bids = new Map<string, { count: bigint; size: bigint }>();
  /** Fills a sell of `quantity` needs: one per wall bid it consumes, plus one for whatever is left behind it. */
  const fillsFor = (market: string, quantity: bigint): bigint => {
    const wall = bids.get(market);
    if (wall === undefined || wall.count === 0n || wall.size <= 0n) return 1n;
    const needed = (quantity + wall.size - 1n) / wall.size;
    if (needed <= wall.count) return needed;
    return wall.count + 1n;
  };
  let nextStop = 1;
  const w: { wall: boolean; effect: 'dust-fills' | 'rejects' } = { wall: false, effect: 'dust-fills' };
  const sim = new SimVenue(simMarkets(o.now()), {
    collateral: o.collateral,
    now: o.now,
    ...(o.seed === undefined ? {} : { seed: o.seed }),
    // read on every crossing order: one dust lot while the wall stands, no cap otherwise
    get maxIocFill(): bigint {
      return w.wall && w.effect === 'dust-fills' ? o.dust : NO_CAP;
    },
  });
  const rejected = (): PlaceResult => ({
    ok: false,
    filled: 0n,
    errorName: WALL_REJECT,
    error: `synthetic: ${WALL_REJECT}`,
  });
  const venue: Venue = {
    mode: sim.mode,
    account: sim.account,
    sender: sim.sender,
    snapshot: (names) => sim.snapshot(names),
    sizing: (m, i) => sim.sizing(m, i),
    place: (m, i) => {
      asked.push(i);
      if (w.wall && w.effect === 'rejects' && i.orderType === 'ioc') return Promise.resolve(rejected());
      return sim.place(m, i);
    },
    cancel: (m, order) => sim.cancel(m, order),
    close: () => sim.close(),
    stops: (markets) =>
      Promise.resolve(
        stops
          .filter((s) => markets.includes(s.market))
          .map((s) => ({
            id: String(s.id),
            market: s.market,
            protects: 'long' as const,
            trigger: s.trigger,
            quantity: s.quantity,
          })),
      ),
  };
  return {
    venue,
    sim,
    get wall(): boolean {
      return w.wall;
    },
    set wall(v: boolean) {
      w.wall = v;
    },
    get effect(): 'dust-fills' | 'rejects' {
      return w.effect;
    },
    set effect(v: 'dust-fills' | 'rejects') {
      w.effect = v;
    },
    stops,
    fired,
    evicted,
    asked,
    addStop(market, trigger, quantity, prepaidGas) {
      const stop: VenueStop = {
        id: nextStop++,
        market,
        trigger,
        quantity,
        ...(prepaidGas === undefined ? {} : { prepaidGas }),
      };
      stops.push(stop);
      return stop;
    },
    bidWall(market, count, size) {
      if (count <= 0) bids.delete(market);
      else bids.set(market, { count: BigInt(count), size });
    },
    async setMark(market, price) {
      sim.setMark(market, price);
      const m = sim.market(market);
      for (const stop of [...stops]) {
        if (stop.market !== market || price > stop.trigger) continue;
        if (stop.prepaidGas !== undefined) {
          const gas = fillsFor(market, stop.quantity) * GAS_PER_FILL;
          if (gas > stop.prepaidGas) {
            // out of gas during the tick: nothing fills, the prepaid gas is gone, the venue deletes the stop
            stops.splice(stops.indexOf(stop), 1);
            fired.push({ ...stop, filled: 0n, error: STOP_OUT_OF_GAS, gasUsed: stop.prepaidGas });
            continue;
          }
        }
        // the venue fires the stop as its own closing order, 1% through the mark
        let result: PlaceResult;
        if (w.wall && w.effect === 'rejects') result = rejected();
        else
          result = await sim.place(m, {
            market,
            side: 'short',
            orderType: 'ioc',
            price: floorToGrid((price * 9_900n) / 10_000n, m.tickSize),
            quantity: stop.quantity,
            reduceOnly: true,
            agent: 'venue-stop',
            reason: 'venue stop-loss fired',
          });
        // consumed either way: after the fire the venue holds no stop for this position
        stops.splice(stops.indexOf(stop), 1);
        const error = result.ok ? undefined : (result.errorName ?? result.error);
        fired.push({
          ...stop,
          filled: result.filled,
          ...(error === undefined ? {} : { error }),
          ...(stop.prepaidGas === undefined
            ? {}
            : { gasUsed: fillsFor(market, stop.quantity) * GAS_PER_FILL }),
        });
      }
    },
    async evictResting() {
      const snap = await sim.snapshot([]);
      for (const order of snap.orders) {
        await sim.cancel(sim.market(order.market), order);
        evicted.push(order.orderId);
      }
    },
  };
}
