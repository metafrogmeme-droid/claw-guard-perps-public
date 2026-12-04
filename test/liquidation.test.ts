// The liquidation guard: account health 0-100 and distance to liquidation, now and projected after an intent,
// and the four codes it adds next to the pre-trade gate.
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { BLOCK_CODES, LIQ_BLOCK_CODES, LIQ_OK_CODES, OK_CODES } from '../src/gate/codes.js';
import { evaluate, isReducing } from '../src/gate/gate.js';
import { checkLiquidation, evaluateWithLiquidation, mergeLiquidation } from '../src/gate/liquidation-gate.js';
import { DEMO_POLICY, parsePolicy, policyHash, SESSION_POLICY } from '../src/gate/policy.js';
import type { AccountState, OrderIntent } from '../src/gate/types.js';
import { distanceToLiqBps, healthOf, projectHealth } from '../src/risk/liquidation.js';
import { input, policy as demoPolicy } from './fixtures.js';
import {
  accountWith,
  facts,
  HEALTH_POLICY_INPUT,
  healthPolicy,
  MAINT_BPS,
  ONE_SOL,
  SOL,
  USD,
} from './fixtures/solana/market.js';

const order = (over: Partial<OrderIntent> = {}): OrderIntent => ({
  market: 'SOL-PERP',
  side: 'long',
  orderType: 'post_only',
  price: 100n * USD,
  quantity: ONE_SOL,
  reduceOnly: false,
  agent: 'test',
  ...over,
});

const gate = (account: AccountState, intent: OrderIntent, policy = healthPolicy) =>
  input({ intent, policy, market: SOL, account });

describe('health 0-100', () => {
  it('is the share of collateral that maintenance margin leaves free, rounded down', () => {
    expect(healthOf(1000n * USD, 50n * USD)).toBe(95);
    expect(healthOf(1000n * USD, 500n * USD)).toBe(50);
    expect(healthOf(1000n * USD, 999n * USD)).toBe(0);
    expect(healthOf(1000n * USD, 333n * USD)).toBe(66);
    expect(healthOf(3n, 1n)).toBe(66);
  });

  it('is 100 with no maintenance requirement and 0 with no collateral left', () => {
    expect(healthOf(1000n * USD, 0n)).toBe(100);
    expect(healthOf(0n, 0n)).toBe(100);
    expect(healthOf(0n, 1n)).toBe(0);
    expect(healthOf(-5n * USD, 0n)).toBe(0);
    expect(healthOf(-5n * USD, 10n * USD)).toBe(0);
    expect(healthOf(100n * USD, 100n * USD)).toBe(0);
    expect(healthOf(100n * USD, 250n * USD)).toBe(0);
  });

  it('stays in 0..100 and never rises with more maintenance (property)', () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: -(10n ** 24n), max: 10n ** 24n }),
        fc.bigInt({ min: -(10n ** 20n), max: 10n ** 24n }),
        fc.bigInt({ min: 0n, max: 10n ** 24n }),
        (collateral, maintenance, more) => {
          const h = healthOf(collateral, maintenance);
          expect(Number.isInteger(h) && h >= 0 && h <= 100).toBe(true);
          expect(healthOf(collateral, maintenance + more)).toBeLessThanOrEqual(h);
        },
      ),
    );
  });
});

describe('distance to liquidation', () => {
  it('is the uniform adverse move, in bps of gross exposure, that uses up the buffer', () => {
    // 1000 collateral, 50 maintenance, 1000 gross: a 95% move
    expect(distanceToLiqBps(1000n * USD, 50n * USD, 1000n * USD)).toBe(9500n);
    // 100 collateral, 50 maintenance, 1000 gross: a 5% move
    expect(distanceToLiqBps(100n * USD, 50n * USD, 1000n * USD)).toBe(500n);
    expect(distanceToLiqBps(100n * USD, 50n * USD + 1n, 1000n * USD)).toBe(499n);
  });
  it('is 0 at or past the maintenance line, and undefined with no exposure', () => {
    expect(distanceToLiqBps(50n * USD, 50n * USD, 1000n * USD)).toBe(0n);
    expect(distanceToLiqBps(10n * USD, 50n * USD, 1000n * USD)).toBe(0n);
    expect(distanceToLiqBps(1000n * USD, 0n, 0n)).toBeUndefined();
  });
});

describe('projected health after an intent', () => {
  it('reports before and after for an opening order', () => {
    // flat, 1000 collateral; long 10 SOL at 100 = 1000 notional, 5% maintenance = 50
    const p = projectHealth({
      facts: facts(1000n, 0n),
      position: 0n,
      grossNotional: 0n,
      market: SOL,
      intent: { side: 'long', quantity: 10n * ONE_SOL },
    });
    expect(p).toEqual({
      known: true,
      before: 100,
      after: 95,
      maintenanceAfter: 50n * USD,
      distanceBeforeBps: undefined,
      distanceAfterBps: 9500n,
    });
  });

  it('keeps what the venue already counts and adds only the change on this market', () => {
    // 200 maintenance already (other markets, resting orders); adding 10 SOL adds 50
    const p = projectHealth({
      facts: facts(1000n, 200n),
      position: 20n * ONE_SOL,
      grossNotional: 4000n * USD,
      market: SOL,
      intent: { side: 'long', quantity: 10n * ONE_SOL },
    });
    if (!p.known) throw new Error(p.why);
    expect(p.before).toBe(80);
    expect(p.maintenanceAfter).toBe(250n * USD);
    expect(p.after).toBe(75);
    expect(p.distanceBeforeBps).toBe(2000n);
    expect(p.distanceAfterBps).toBe(1500n);
  });

  it('raises health for a reduce and for a full close', () => {
    const half = projectHealth({
      facts: facts(100n, 50n),
      position: 10n * ONE_SOL,
      grossNotional: 1000n * USD,
      market: SOL,
      intent: { side: 'short', quantity: 5n * ONE_SOL },
    });
    if (!half.known) throw new Error(half.why);
    expect([half.before, half.after]).toEqual([50, 75]);
    const all = projectHealth({
      facts: facts(100n, 50n),
      position: -10n * ONE_SOL,
      grossNotional: 1000n * USD,
      market: SOL,
      intent: { side: 'long', quantity: 10n * ONE_SOL },
    });
    if (!all.known) throw new Error(all.why);
    expect([all.before, all.after, all.distanceAfterBps]).toEqual([50, 100, undefined]);
  });

  it('rounds the added maintenance up, never down', () => {
    // 1 lot of SOL at 100 USD = 0.01 USD notional; 5% = 0.0005 USD exactly; at 3 bps it is not whole
    const p = projectHealth({
      facts: { ...facts(1n, 0n), maintenanceBps: { 'SOL-PERP': 3 } },
      position: 0n,
      grossNotional: 0n,
      market: { ...SOL, markPrice: 100n * USD + 1n },
      intent: { side: 'long', quantity: 100_000n },
    });
    if (!p.known) throw new Error(p.why);
    const exactTimes = (100n * USD + 1n) * 100_000n * 3n;
    const div = 10_000n * 10n ** 9n;
    expect(p.maintenanceAfter).toBe(exactTimes / div + 1n);
  });

  it.each([
    ['no health facts from the venue', { facts: undefined }],
    ['no market row', { market: undefined }],
    ['no mark price', { market: { ...SOL, markPrice: 0n } }],
    ['no maintenance ratio for the market', { facts: { ...facts(1000n, 0n), maintenanceBps: {} } }],
    ['a zero maintenance ratio', { facts: { ...facts(1000n, 0n), maintenanceBps: { 'SOL-PERP': 0 } } }],
    [
      'a fractional maintenance ratio',
      { facts: { ...facts(1000n, 0n), maintenanceBps: { 'SOL-PERP': 2.5 } } },
    ],
  ])('is unknown with %s', (_name, over) => {
    const p = projectHealth({
      facts: facts(1000n, 0n),
      position: 0n,
      grossNotional: 0n,
      market: SOL,
      intent: { side: 'long', quantity: ONE_SOL },
      ...over,
    });
    expect(p.known).toBe(false);
  });
});

// A state the properties run on: collateral, maintenance already counted, a signed position, mark and ratio.
interface State {
  readonly collateral: bigint;
  readonly maintenance: bigint;
  readonly positionLots: bigint;
  readonly mark: bigint;
  readonly bps: number;
  readonly side: 'long' | 'short';
}

const stateArb: fc.Arbitrary<State> = fc.record({
  collateral: fc.bigInt({ min: 0n, max: 10n ** 24n }),
  maintenance: fc.bigInt({ min: 0n, max: 10n ** 24n }),
  positionLots: fc.bigInt({ min: -(10n ** 7n), max: 10n ** 7n }),
  mark: fc.bigInt({ min: 1n, max: 10n ** 24n }),
  bps: fc.integer({ min: 1, max: 10_000 }),
  side: fc.constantFrom<'long' | 'short'>('long', 'short'),
});

function project(s: State, quantity: bigint) {
  const position = s.positionLots * SOL.lotSize;
  const abs = position < 0n ? -position : position;
  const p = projectHealth({
    facts: {
      collateral: s.collateral,
      maintenance: s.maintenance,
      maintenanceBps: { 'SOL-PERP': s.bps },
      flagged: false,
    },
    position,
    grossNotional: (s.mark * abs) / 10n ** 9n,
    market: { ...SOL, markPrice: s.mark },
    intent: { side: s.side, quantity },
  });
  if (!p.known) throw new Error(p.why);
  return { p, position };
}

describe('properties', () => {
  it('health never rises with a bigger opening size', () => {
    fc.assert(
      fc.property(
        stateArb,
        fc.bigInt({ min: 1n, max: 10n ** 8n }),
        fc.bigInt({ min: 0n, max: 10n ** 8n }),
        (s, lotsA, extra) => {
          const a = lotsA * SOL.lotSize;
          const b = (lotsA + extra) * SOL.lotSize;
          const position = s.positionLots * SOL.lotSize;
          // openings only: an order that shrinks the position is a reduce, covered by the next property
          fc.pre(!isReducing(position, { side: s.side, quantity: a }));
          fc.pre(!isReducing(position, { side: s.side, quantity: b }));
          const small = project(s, a).p;
          const big = project(s, b).p;
          expect(big.after).toBeLessThanOrEqual(small.after);
          expect(big.maintenanceAfter >= small.maintenanceAfter).toBe(true);
        },
      ),
      { numRuns: 2000 },
    );
  });

  it('an opening that adds to the position never projects higher health than now', () => {
    fc.assert(
      fc.property(stateArb, fc.bigInt({ min: 1n, max: 10n ** 8n }), (s, lots) => {
        const position = s.positionLots * SOL.lotSize;
        fc.pre(position === 0n || position > 0n === (s.side === 'long'));
        const { p } = project(s, lots * SOL.lotSize);
        expect(p.after).toBeLessThanOrEqual(p.before);
      }),
      { numRuns: 2000 },
    );
  });

  it('a verified reduce never lowers health', () => {
    fc.assert(
      fc.property(stateArb, fc.bigInt({ min: 1n, max: 10n ** 7n }), (s, lots) => {
        const position = s.positionLots * SOL.lotSize;
        const quantity = lots * SOL.lotSize;
        const side = position > 0n ? 'short' : 'long';
        fc.pre(isReducing(position, { side, quantity }));
        const { p } = project({ ...s, side }, quantity);
        expect(p.after).toBeGreaterThanOrEqual(p.before);
        expect(p.maintenanceAfter <= s.maintenance).toBe(true);
      }),
      { numRuns: 2000 },
    );
  });

  it('unknown health always blocks an opening, whatever the rest says', () => {
    const unknownArb = fc.constantFrom<Partial<AccountState['health']> | 'none'>(
      'none',
      { maintenanceBps: {} },
      { maintenanceBps: { 'SOL-PERP': 0 } },
      { maintenanceBps: { 'ETH-PERP': 500 } },
    );
    fc.assert(
      fc.property(
        unknownArb,
        fc.bigInt({ min: 0n, max: 10n ** 6n }),
        fc.bigInt({ min: 1n, max: 10n ** 6n }),
        fc.constantFrom<'long' | 'short'>('long', 'short'),
        (how, collateralUsd, lots, side) => {
          const base = accountWith(0n, collateralUsd);
          const { health: baseHealth, ...rest } = base;
          const account: AccountState =
            how === 'none' || baseHealth === undefined
              ? rest
              : { ...rest, health: { ...baseHealth, ...how } };
          const d = evaluateWithLiquidation(gate(account, order({ side, quantity: lots * SOL.lotSize })));
          expect(d.verdict).toBe('blocked');
          expect(d.codes).toContain('HEALTH_UNKNOWN');
          expect(d.message).toBe(`Blocked by your rule: ${d.codes.join(', ')}`);
        },
      ),
      { numRuns: 500 },
    );
  });
});

describe('codes', () => {
  it('adds three blocking codes and one OK code, apart from the gate lists', () => {
    expect(LIQ_BLOCK_CODES).toEqual(['HEALTH_UNKNOWN', 'ACCOUNT_BEING_LIQUIDATED', 'LIQ_BUFFER_LOW']);
    expect(LIQ_OK_CODES).toEqual(['LIQ_BUFFER_THIN']);
    const all = [...BLOCK_CODES, ...OK_CODES, ...LIQ_BLOCK_CODES, ...LIQ_OK_CODES];
    expect(new Set(all).size).toBe(all.length);
    for (const c of [...LIQ_BLOCK_CODES, ...LIQ_OK_CODES]) {
      expect((BLOCK_CODES as readonly string[]).includes(c)).toBe(false);
      expect((OK_CODES as readonly string[]).includes(c)).toBe(false);
    }
  });
});

describe('the guard next to the gate', () => {
  it('allows an opening that leaves health above both lines', () => {
    // 1000 collateral, long 10 SOL: health 95
    const d = evaluateWithLiquidation(gate(accountWith(0n, 1000n), order({ quantity: 10n * ONE_SOL })));
    expect(d.verdict).toBe('allowed');
    expect(d.message).toBe('Allowed: within your limits');
  });

  it('holds an opening that leaves health under okHealth for the owner', () => {
    // 100 collateral, long 9 SOL = 900 notional, maintenance 45: health 55 (ok line 60, floor 40)
    const d = evaluateWithLiquidation(gate(accountWith(0n, 100n), order({ quantity: 9n * ONE_SOL })));
    expect(d.verdict).toBe('needs_ok');
    expect(d.codes).toEqual(['LIQ_BUFFER_THIN']);
    expect(d.message).toBe('Needs your OK: LIQ_BUFFER_THIN');
    expect(d.details['LIQ_BUFFER_THIN']).toContain('55');
  });

  it('blocks an opening that leaves health under minHealth', () => {
    // 100 collateral, long 13 SOL = 1300 notional, maintenance 65: health 35
    const d = evaluateWithLiquidation(gate(accountWith(0n, 100n), order({ quantity: 13n * ONE_SOL })));
    expect(d.verdict).toBe('blocked');
    expect(d.codes).toEqual(['LIQ_BUFFER_LOW']);
    expect(d.message).toBe('Blocked by your rule: LIQ_BUFFER_LOW');
    expect(d.details['LIQ_BUFFER_LOW']).toContain('35');
  });

  it('blocks at exactly one under the line and passes at the line', () => {
    // 100 collateral: 12 SOL -> maintenance 60 -> health 40 (at the floor: not blocked, but under the OK line)
    const at = evaluateWithLiquidation(gate(accountWith(0n, 100n), order({ quantity: 12n * ONE_SOL })));
    expect(at.codes).toEqual(['LIQ_BUFFER_THIN']);
    const under = evaluateWithLiquidation(
      gate(accountWith(0n, 100n), order({ quantity: 12n * ONE_SOL + SOL.lotSize * 2000n })),
    );
    expect(under.codes).toEqual(['LIQ_BUFFER_LOW']);
  });

  it('blocks every opening while the account is being liquidated', () => {
    const d = evaluateWithLiquidation(
      gate(accountWith(5n, 1000n, { flagged: true }), order({ quantity: ONE_SOL })),
    );
    expect(d.verdict).toBe('blocked');
    expect(d.codes).toEqual(['ACCOUNT_BEING_LIQUIDATED']);
  });

  it('blocks an opening when the venue gives no health', () => {
    const { health: _none, ...account } = accountWith(0n, 1000n);
    const d = evaluateWithLiquidation(gate(account, order()));
    expect(d.codes).toEqual(['HEALTH_UNKNOWN']);
    expect(d.message).toBe('Blocked by your rule: HEALTH_UNKNOWN');
  });

  it('lets a verified reduce through with low, unknown or flagged health', () => {
    const reduce = order({ side: 'short', quantity: 5n * ONE_SOL, reduceOnly: true, orderType: 'ioc' });
    const low = accountWith(10n, 60n); // maintenance 50 of 60: health 16
    expect(evaluateWithLiquidation(gate(low, reduce)).verdict).toBe('allowed');
    expect(evaluateWithLiquidation(gate(accountWith(10n, 60n, { flagged: true }), reduce)).verdict).toBe(
      'allowed',
    );
    const { health: _none, ...unknown } = low;
    expect(evaluateWithLiquidation(gate(unknown, reduce)).verdict).toBe('allowed');
    expect(checkLiquidation(gate(low, reduce)).codes).toEqual([]);
  });

  it('does not treat a flip as a reduce', () => {
    // long 10 SOL, sell 30: ends short 20 = 2000 notional, maintenance 100 of 100 collateral
    const d = evaluateWithLiquidation(
      gate(accountWith(10n, 100n), order({ side: 'short', quantity: 30n * ONE_SOL })),
    );
    expect(d.codes).toContain('LIQ_BUFFER_LOW');
  });

  it('puts the gate codes first and drops a hold when something blocks', () => {
    const policy = parsePolicy({ ...HEALTH_POLICY_INPUT, needsOkForTaker: true, maxOrderNotionalUsd: '500' });
    // 13 SOL = 1300 notional: over the order cap and health 35
    const d = evaluateWithLiquidation(
      gate(accountWith(0n, 100n), order({ quantity: 13n * ONE_SOL, orderType: 'ioc' }), policy),
    );
    expect(d.verdict).toBe('blocked');
    expect(d.codes).toEqual(['ORDER_NOTIONAL_CAP', 'LIQ_BUFFER_LOW']);
    // a hold from the gate plus a hold from the guard: both are asked
    const two = evaluateWithLiquidation(
      gate(
        accountWith(0n, 100n),
        order({ quantity: 4n * ONE_SOL + 5n * ONE_SOL, orderType: 'ioc', price: 100n * USD }),
        parsePolicy({ ...HEALTH_POLICY_INPUT, needsOkForTaker: true }),
      ),
    );
    expect(two.verdict).toBe('needs_ok');
    expect(two.codes).toEqual(['TAKER_ORDER', 'LIQ_BUFFER_THIN']);
    expect(two.message).toBe('Needs your OK: TAKER_ORDER, LIQ_BUFFER_THIN');
  });

  it('keeps a gate block as it is when the guard only has a hold', () => {
    const policy = parsePolicy({ ...HEALTH_POLICY_INPUT, maxOrderNotionalUsd: '500' });
    const d = evaluateWithLiquidation(gate(accountWith(0n, 100n), order({ quantity: 9n * ONE_SOL }), policy));
    expect(d.verdict).toBe('blocked');
    expect(d.codes).toEqual(['ORDER_NOTIONAL_CAP']);
  });

  it('returns the gate decision itself when it has nothing to add', () => {
    const g = gate(accountWith(0n, 1000n), order({ quantity: ONE_SOL }));
    const decision = evaluate(g);
    expect(mergeLiquidation(decision, checkLiquidation(g))).toBe(decision);
  });

  it('is off without minHealth: a dreamDEX policy decides exactly as before', () => {
    const { health: _none, ...account } = accountWith(0n, 1000n);
    for (const acct of [account, accountWith(0n, 1n), accountWith(5n, 1000n, { flagged: true })]) {
      const g = input({ account: acct });
      expect(checkLiquidation(g).codes).toEqual([]);
      expect(evaluateWithLiquidation(g)).toEqual(evaluate(g));
    }
    expect(demoPolicy.minHealth).toBeUndefined();
  });

  it('adds nothing for a malformed intent (the gate blocks it)', () => {
    const bad = { ...order(), quantity: 5 } as unknown as OrderIntent;
    const g = gate(accountWith(0n, 1000n), bad);
    expect(checkLiquidation(g).codes).toEqual([]);
    expect(evaluateWithLiquidation(g).codes).toEqual(['INTENT_MALFORMED']);
  });

  it('reports health before and after for the receipt', () => {
    const c = checkLiquidation(gate(accountWith(0n, 100n), order({ quantity: 9n * ONE_SOL })));
    expect(c.health).toEqual({ before: 100, after: 55, distanceAfterBps: 611n });
    expect(MAINT_BPS).toBe(500);
  });
});

describe('policy fields', () => {
  it('leaves the hash of every existing policy as it was on main', () => {
    expect(policyHash(parsePolicy(DEMO_POLICY))).toBe(
      '0xe906e0bddca7d0d4cf99d7a739c4c21fbe4ed17bb9bdf7bb625629c79918b976',
    );
    expect(policyHash(parsePolicy(SESSION_POLICY))).toBe(
      '0xc05599778481185a47cdf1be590152c410d91987698d92ab63e6c72b389dc945',
    );
  });

  it('makes the three health limits part of the hash', () => {
    const base = policyHash(healthPolicy);
    expect(base).not.toBe(policyHash(parsePolicy(DEMO_POLICY)));
    for (const over of [{ minHealth: 41 }, { okHealth: 61 }, { reduceAtHealth: 24 }]) {
      expect(policyHash(parsePolicy({ ...HEALTH_POLICY_INPUT, ...over }))).not.toBe(base);
    }
  });

  it('accepts whole numbers 0-100 in a sensible order only', () => {
    expect(healthPolicy.minHealth).toBe(40);
    expect(healthPolicy.okHealth).toBe(60);
    expect(healthPolicy.reduceAtHealth).toBe(25);
    const bad = (over: Record<string, unknown>): void => {
      expect(() => parsePolicy({ ...HEALTH_POLICY_INPUT, ...over })).toThrow();
    };
    bad({ minHealth: 101 });
    bad({ minHealth: -1 });
    bad({ minHealth: 40.5 });
    bad({ okHealth: 39 }); // under minHealth
    bad({ reduceAtHealth: 41 }); // above minHealth
    const { minHealth: _m, ...noMin } = HEALTH_POLICY_INPUT;
    expect(() => parsePolicy(noMin)).toThrow(); // okHealth and reduceAtHealth need minHealth
    const { okHealth: _o, reduceAtHealth: _r, ...onlyMin } = HEALTH_POLICY_INPUT;
    expect(parsePolicy(onlyMin).minHealth).toBe(40);
  });
});
