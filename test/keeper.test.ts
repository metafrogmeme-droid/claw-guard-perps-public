// The keeper: below reduceAtHealth it sends only reduce-only orders, through the gate; at health 0 or on a
// liquidation flag it trips the kill switch; it never opens.
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import fc from 'fast-check';
import { privateKeyToAccount } from 'viem/accounts';
import { describe, expect, it } from 'vitest';

import { runSession } from '../src/cli/session.js';
import { Engine } from '../src/engine/engine.js';
import { isReducing } from '../src/gate/gate.js';
import { parsePolicy, policyHash } from '../src/gate/policy.js';
import type { AccountState } from '../src/gate/types.js';
import { onGrid, usd } from '../src/gate/units.js';
import { Journal } from '../src/receipts/journal.js';
import { verifyChain } from '../src/receipts/receipt.js';
import { healthOf, projectHealth } from '../src/risk/liquidation.js';
import { keeperStep } from '../src/risk/keeper.js';
import { SimVenue } from '../src/venue/sim.js';
import { NOW, openLedger, policy as demoPolicy } from './fixtures.js';
import {
  accountWith,
  HEALTH_POLICY_INPUT,
  healthPolicy,
  MAINT_BPS,
  ONE_SOL,
  SOL,
  SOL_VENUE,
  USD,
} from './fixtures/solana/market.js';

// anvil test key 0 (public, allowlisted in .gitleaks.toml): signs receipts only
const signer = privateKeyToAccount('0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80');
const markets = { 'SOL-PERP': SOL };

describe('keeperStep (pure)', () => {
  it('does nothing when the policy has no reduceAtHealth', () => {
    expect(keeperStep(demoPolicy, accountWith(10n, 60n), markets).action).toBe('none');
  });

  it('does nothing at or above reduceAtHealth', () => {
    // 10 SOL, maintenance 50: collateral 100 -> health 50; collateral 67 -> health 25 (at the line)
    expect(keeperStep(healthPolicy, accountWith(10n, 100n), markets)).toMatchObject({
      action: 'none',
      health: 50,
    });
    expect(keeperStep(healthPolicy, accountWith(10n, 67n), markets)).toMatchObject({
      action: 'none',
      health: 25,
    });
    expect(keeperStep(healthPolicy, accountWith(0n, 100n), markets)).toMatchObject({
      action: 'none',
      health: 100,
    });
  });

  it('does nothing when health is unknown (the gate already blocks openings)', () => {
    const { health: _none, ...account } = accountWith(10n, 60n);
    expect(keeperStep(healthPolicy, account, markets).action).toBe('none');
  });

  it('below reduceAtHealth: one reduce-only order, sized to bring health back to minHealth', () => {
    // long 10 SOL at 100, collateral 62.5: maintenance 50 -> health 20. Health 40 needs maintenance 37.5,
    // that is 7.5 SOL: sell 2.5 SOL.
    const account: AccountState = {
      ...accountWith(10n, 0n),
      equity: (125n * USD) / 2n,
      health: {
        collateral: (125n * USD) / 2n,
        maintenance: 50n * USD,
        maintenanceBps: { 'SOL-PERP': MAINT_BPS },
        flagged: false,
      },
    };
    const step = keeperStep(healthPolicy, account, markets);
    if (step.action !== 'reduce') throw new Error(`expected a reduce, got ${step.action}`);
    expect(step.health).toBe(20);
    expect(step.target).toBe(40);
    expect(step.intents).toHaveLength(1);
    const [intent] = step.intents;
    expect(intent).toMatchObject({
      market: 'SOL-PERP',
      side: 'short',
      orderType: 'ioc',
      quantity: (5n * ONE_SOL) / 2n,
      reduceOnly: true,
      agent: 'keeper',
    });
    expect(intent !== undefined && intent.price < SOL.markPrice && onGrid(intent.price, SOL.tickSize)).toBe(
      true,
    );
  });

  it('buys back a short', () => {
    const step = keeperStep(healthPolicy, accountWith(-10n, 60n), markets);
    if (step.action !== 'reduce') throw new Error(`expected a reduce, got ${step.action}`);
    expect(step.intents[0]).toMatchObject({ side: 'long', reduceOnly: true });
    expect((step.intents[0]?.price ?? 0n) > SOL.markPrice).toBe(true);
  });

  it('closes the whole position when even that does not reach minHealth, or when the rest would be dust', () => {
    // maintenance from elsewhere (95 in all, 10 of it from 2 SOL) keeps health low whatever SOL does
    const stuck = accountWith(2n, 100n, { maintenance: 95n * USD });
    const a = keeperStep(healthPolicy, stuck, markets);
    if (a.action !== 'reduce') throw new Error(`expected a reduce, got ${a.action}`);
    expect(a.intents[0]?.quantity).toBe(2n * ONE_SOL);
    // 10 SOL carry 50 of the 95: selling 7 of them is enough for health 40
    const enough = keeperStep(healthPolicy, accountWith(10n, 100n, { maintenance: 95n * USD }), markets);
    if (enough.action !== 'reduce') throw new Error(`expected a reduce, got ${enough.action}`);
    expect(enough.intents[0]?.quantity).toBe(7n * ONE_SOL);
    // a position of 1.5 lots short of the size that restores health: the remainder would be under the minimum
    const position = 3n * SOL.lotSize + SOL.lotSize / 2n;
    const dust: AccountState = {
      equity: 1n,
      positions: { 'SOL-PERP': position },
      grossNotional: (position * 100n * USD) / ONE_SOL,
      openOrders: 0,
      health: {
        collateral: 20n,
        maintenance: 17n,
        maintenanceBps: { 'SOL-PERP': MAINT_BPS },
        flagged: false,
      },
    };
    const b = keeperStep(healthPolicy, dust, { 'SOL-PERP': { ...SOL, minQuantity: 2n * SOL.lotSize } });
    if (b.action !== 'reduce') throw new Error(`expected a reduce, got ${b.action}`);
    expect(b.intents[0]?.quantity).toBe(3n * SOL.lotSize);
  });

  it('picks the position with the largest maintenance share', () => {
    const ETH = { ...SOL, market: 'ETH-PERP', markPrice: 2000n * USD };
    const account: AccountState = {
      equity: 300n * USD,
      positions: { 'SOL-PERP': 10n * ONE_SOL, 'ETH-PERP': -2n * ONE_SOL },
      grossNotional: 5000n * USD,
      openOrders: 0,
      health: {
        collateral: 300n * USD,
        maintenance: 250n * USD,
        maintenanceBps: { 'SOL-PERP': 500, 'ETH-PERP': 500 },
        flagged: false,
      },
    };
    const step = keeperStep(healthPolicy, account, { 'SOL-PERP': SOL, 'ETH-PERP': ETH });
    if (step.action !== 'reduce') throw new Error(`expected a reduce, got ${step.action}`);
    expect(step.intents[0]).toMatchObject({ market: 'ETH-PERP', side: 'long' });
  });

  it('says so when health is low and nothing can be reduced', () => {
    const noMark = keeperStep(healthPolicy, accountWith(10n, 60n), { 'SOL-PERP': { ...SOL, markPrice: 0n } });
    expect(noMark).toMatchObject({ action: 'none', health: 16 });
    const noRow = keeperStep(healthPolicy, accountWith(10n, 60n), {});
    expect(noRow.action).toBe('none');
    const flat = keeperStep(
      healthPolicy,
      {
        ...accountWith(0n, 100n),
        health: { collateral: 100n, maintenance: 90n, maintenanceBps: {}, flagged: false },
      },
      markets,
    );
    expect(flat).toMatchObject({ action: 'none', health: 10 });
  });

  it('health 0 -> kill switch', () => {
    const step = keeperStep(healthPolicy, accountWith(10n, 50n), markets);
    expect(step).toMatchObject({ action: 'kill', health: 0 });
    if (step.action === 'kill') expect(step.reason).toContain('health 0');
  });

  it('flagged by the venue -> kill switch, whatever the health number says', () => {
    const step = keeperStep(healthPolicy, accountWith(1n, 1000n, { flagged: true }), markets);
    expect(step.action).toBe('kill');
    if (step.action === 'kill') expect(step.reason).toContain('liquidat');
  });

  it('never opens: every intent is reduce-only, reducing, on the grid and no larger than the position (property)', () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: -(10n ** 13n), max: 10n ** 13n }),
        fc.bigInt({ min: 0n, max: 10n ** 24n }),
        fc.bigInt({ min: 0n, max: 10n ** 24n }),
        fc.bigInt({ min: 0n, max: 10n ** 22n }),
        fc.integer({ min: 0, max: 10_000 }),
        fc.boolean(),
        fc.bigInt({ min: 1n, max: 10n ** 6n }),
        fc.bigInt({ min: 1n, max: 10n ** 7n }),
        (position, collateral, maintenance, mark, bps, flagged, lot, minQ) => {
          const market = { ...SOL, markPrice: mark - (mark % SOL.tickSize), lotSize: lot, minQuantity: minQ };
          const abs = position < 0n ? -position : position;
          const account: AccountState = {
            equity: collateral,
            positions: position === 0n ? {} : { 'SOL-PERP': position },
            grossNotional: (market.markPrice * abs) / ONE_SOL,
            openOrders: 0,
            health: { collateral, maintenance, maintenanceBps: { 'SOL-PERP': bps }, flagged },
          };
          const step = keeperStep(healthPolicy, account, { 'SOL-PERP': market });
          if (step.action !== 'reduce') return;
          expect(flagged).toBe(false);
          expect(healthOf(collateral, maintenance)).toBeLessThan(25);
          expect(step.intents).toHaveLength(1);
          for (const i of step.intents) {
            expect(i.reduceOnly).toBe(true);
            expect(isReducing(position, i)).toBe(true);
            expect(i.quantity <= abs && i.quantity >= minQ && onGrid(i.quantity, lot)).toBe(true);
            expect(i.side).toBe(position > 0n ? 'short' : 'long');
            expect(i.price > 0n && onGrid(i.price, market.tickSize)).toBe(true);
            // the remainder is zero, unclosable anyway (under one lot), or still a placeable size
            const rest = abs - i.quantity;
            expect(rest < lot || rest >= minQ).toBe(true);
            const p = projectHealth({
              facts: account.health,
              position,
              grossNotional: account.grossNotional,
              market,
              intent: i,
            });
            expect(p.known && p.after >= p.before).toBe(true);
          }
        },
      ),
      { numRuns: 3000 },
    );
  });
});

async function rig(over: { collateral?: string; policy?: typeof healthPolicy } = {}) {
  let clock = NOW;
  const sim = new SimVenue([SOL_VENUE], {
    collateral: usd(over.collateral ?? '100'),
    now: () => clock,
    seed: 1,
    maintenanceMarginBps: MAINT_BPS,
  });
  const policy = over.policy ?? healthPolicy;
  const dir = await mkdtemp(join(tmpdir(), 'cgp-keeper-'));
  const journal = await Journal.open(join(dir, 'j.jsonl'), signer, policyHash(policy));
  const engine = new Engine({ venue: sim, policy, journal, now: () => clock, ledger: openLedger() });
  return {
    sim,
    journal,
    engine,
    dir,
    tick: (sec: number) => {
      clock += sec;
    },
    position: async () => (await sim.snapshot(['SOL-PERP'])).account.positions['SOL-PERP'] ?? 0n,
  };
}

describe('the simulated venue reports health when asked to', () => {
  it('adds health facts to the snapshot only with maintenanceMarginBps', async () => {
    const { sim } = await rig();
    sim.setPosition('SOL-PERP', 10n * ONE_SOL);
    const s = await sim.snapshot(['SOL-PERP']);
    expect(s.account.health).toEqual({
      collateral: 100n * USD,
      maintenance: 50n * USD,
      maintenanceBps: { 'SOL-PERP': MAINT_BPS },
      flagged: false,
    });
    sim.setFlagged(true);
    expect((await sim.snapshot(['SOL-PERP'])).account.health?.flagged).toBe(true);
    const plain = new SimVenue([SOL_VENUE], { collateral: usd('100'), now: () => NOW });
    expect('health' in (await plain.snapshot(['SOL-PERP'])).account).toBe(false);
  });

  it('sizes a reduce from the position, also when free collateral is gone', async () => {
    const { sim } = await rig();
    sim.setPosition('SOL-PERP', 10n * ONE_SOL);
    sim.setMark('SOL-PERP', 95n * USD);
    const reduce = {
      market: 'SOL-PERP',
      side: 'short' as const,
      orderType: 'ioc' as const,
      price: 94n * USD,
      quantity: ONE_SOL,
      reduceOnly: true,
      agent: 't',
    };
    expect(await sim.sizing(sim.market('SOL-PERP'), reduce)).toEqual({
      priceable: true,
      placeable: true,
      maxQuantity: 10n * ONE_SOL,
    });
    const open = await sim.sizing(sim.market('SOL-PERP'), { ...reduce, side: 'long', reduceOnly: false });
    expect(open.placeable).toBe(false);
  });
});

describe('Engine.keep (journaled)', () => {
  it('is off for a policy without reduceAtHealth and reads nothing', async () => {
    const { engine, sim, journal } = await rig({
      policy: parsePolicy({ ...HEALTH_POLICY_INPUT, reduceAtHealth: undefined }),
    });
    sim.setPosition('SOL-PERP', 10n * ONE_SOL);
    sim.setMark('SOL-PERP', 94n * USD);
    expect(await engine.keep()).toBeUndefined();
    expect(journal.receipts).toHaveLength(0);
  });

  it('writes nothing while health is fine', async () => {
    const { engine, sim, journal } = await rig();
    sim.setPosition('SOL-PERP', 10n * ONE_SOL);
    const k = await engine.keep();
    expect(k?.step).toMatchObject({ action: 'none', health: 50 });
    expect(journal.receipts).toHaveLength(0);
    expect(sim.fills).toHaveLength(0);
  });

  it('below reduceAtHealth sends only a reduce-only order, through the gate, with receipts', async () => {
    const { engine, sim, journal, position } = await rig();
    sim.setPosition('SOL-PERP', 10n * ONE_SOL);
    // mark 100 -> 96: equity 60, maintenance 48, health 20
    sim.setMark('SOL-PERP', 96n * USD);
    const k = await engine.keep();
    if (k?.step.action !== 'reduce') throw new Error('expected a reduce');
    expect(k.step.health).toBe(20);
    expect(k.sent).toHaveLength(1);
    expect(k.sent[0]?.decision.verdict).toBe('allowed');
    expect(k.sent[0]?.decision.message).toBe('Allowed: within your limits');
    expect(k.sent[0]?.execution?.result.ok).toBe(true);
    // the sim fills the IOC at the mark: 2.5 SOL sold, 7.5 left, health back at 40
    expect(sim.fills).toEqual([
      expect.objectContaining({ market: 'SOL-PERP', isBid: false, quantity: (5n * ONE_SOL) / 2n }),
    ]);
    expect(await position()).toBe((15n * ONE_SOL) / 2n);
    const after = (await sim.snapshot(['SOL-PERP'])).account.health;
    expect(after === undefined ? -1 : healthOf(after.collateral, after.maintenance)).toBe(40);
    // journal: keeper note, decision, execution; the decision is a reduce-only order by the keeper
    expect(journal.receipts.map((r) => [r.kind, r.data['action']])).toEqual([
      ['execution', 'keeper'],
      ['decision', undefined],
      ['execution', 'place'],
    ]);
    const note = journal.receipts[0]?.data ?? {};
    expect(note).toMatchObject({ step: 'reduce', health: 20, reduceAtHealth: 25, target: 40 });
    const intent = journal.receipts[1]?.data['intent'] as Record<string, unknown>;
    expect(intent).toMatchObject({ agent: 'keeper', reduceOnly: true, side: 'short' });
    expect(engine.killSwitch.tripped).toBe(false);
    expect((await verifyChain(journal.receipts, signer.address)).ok).toBe(true);
    // health is fine again: the next tick sends nothing
    expect((await engine.keep())?.step.action).toBe('none');
    expect(sim.fills).toHaveLength(1);
  });

  it('the rate limit applies to the keeper too: a blocked reduce is receipted and not sent', async () => {
    const { engine, sim, journal, position } = await rig();
    sim.setPosition('SOL-PERP', 10n * ONE_SOL);
    sim.setMark('SOL-PERP', 96n * USD);
    engine.memory = { ...engine.memory, recentOrders: Array.from({ length: 12 }, () => NOW - 5) };
    const k = await engine.keep();
    if (k?.step.action !== 'reduce') throw new Error('expected a reduce');
    expect(k.sent[0]?.decision.verdict).toBe('blocked');
    expect(k.sent[0]?.decision.codes).toEqual(['RATE_LIMIT']);
    expect(k.sent[0]?.decision.message).toBe('Blocked by your rule: RATE_LIMIT');
    expect(k.sent[0]?.execution).toBeUndefined();
    expect(sim.fills).toHaveLength(0);
    expect(await position()).toBe(10n * ONE_SOL);
    expect(journal.receipts.map((r) => r.kind)).toEqual(['execution', 'decision']);
  });

  it('health 0 trips the kill switch: cancel, reduce to flat, openings blocked', async () => {
    const { engine, sim, journal, position } = await rig();
    sim.setPosition('SOL-PERP', 10n * ONE_SOL);
    // mark 100 -> 94: equity 40, maintenance 47: health 0
    sim.setMark('SOL-PERP', 94n * USD);
    const k = await engine.keep();
    expect(k?.step.action).toBe('kill');
    expect(engine.killSwitch.tripped).toBe(true);
    expect(engine.killSwitch.reason).toContain('health 0');
    expect(engine.killSwitch.reason).not.toContain('manual');
    expect(await position()).toBe(0n);
    const trip = journal.receipts.find((r) => r.kind === 'kill_switch');
    expect(trip?.data).toMatchObject({ action: 'trip', closeReason: 'kill_switch' });
    // everything the venue saw was a sell that shrank the long
    expect(sim.fills.every((f) => !f.isBid)).toBe(true);
    // an opening is now blocked by the gate
    const open = await engine.submit({
      market: 'SOL-PERP',
      side: 'long',
      orderType: 'post_only',
      price: 93n * USD,
      quantity: SOL.minQuantity,
      reduceOnly: false,
      agent: 'test',
    });
    expect(open.decision.codes).toContain('KILL_SWITCH_ACTIVE');
    // already tripped: the keeper does not trip or flatten a second time
    const before = journal.receipts.length;
    expect(await engine.keep()).toBeUndefined();
    expect(journal.receipts).toHaveLength(before);
  });

  it('a liquidation flag trips the kill switch even with a high health number', async () => {
    const { engine, sim, journal } = await rig({ collateral: '1000' });
    sim.setPosition('SOL-PERP', ONE_SOL);
    sim.setFlagged(true);
    const k = await engine.keep();
    expect(k?.step.action).toBe('kill');
    expect(engine.killSwitch.tripped).toBe(true);
    expect(engine.killSwitch.reason).toContain('liquidat');
    expect(journal.receipts.some((r) => r.kind === 'kill_switch' && r.data['action'] === 'trip')).toBe(true);
  });

  it('never opens across a falling market (every fill shrinks the position)', async () => {
    const { engine, sim, position, tick } = await rig();
    sim.setPosition('SOL-PERP', 10n * ONE_SOL);
    let last = await position();
    for (const mark of [99n, 98n, 97n, 96n, 95n, 94n, 93n, 92n, 91n, 90n]) {
      sim.setMark('SOL-PERP', mark * USD);
      tick(61);
      await engine.keep();
      const now = await position();
      expect(now >= 0n && now <= last).toBe(true);
      last = now;
    }
    expect(sim.fills.every((f) => !f.isBid)).toBe(true);
  });
});

describe('the session runs the keeper every cycle', () => {
  it('ends on a keeper kill the way it ends on a drawdown trip', async () => {
    let clock = NOW;
    const venue = new SimVenue([SOL_VENUE], {
      collateral: usd('1000'),
      now: () => clock,
      seed: 3,
      maintenanceMarginBps: MAINT_BPS,
    });
    // a session starts flat; the venue flags the account before the first cycle
    venue.setFlagged(true);
    const dir = await mkdtemp(join(tmpdir(), 'cgp-keeper-session-'));
    const lines: string[] = [];
    const r = await runSession({
      venue,
      policy: healthPolicy,
      journalPath: join(dir, 's.jsonl'),
      statusPath: join(dir, 'status.json'),
      signer,
      now: () => clock,
      wait: (sec) => {
        clock += sec;
        return Promise.resolve();
      },
      log: (l) => lines.push(l),
      approve: () => Promise.resolve(false),
      seconds: 600,
      cycleSec: 60,
      probeEvery: 0,
      quoteNotional: usd('10.5'),
      bandBps: 40,
      minGas: 10n,
      gasBalance: () => Promise.resolve(100n),
    });
    expect(r.stopReason).toContain('kill switch');
    expect(r.stopReason).toContain('liquidat');
    expect(r.cycles).toBe(1);
    expect(r.check.ok).toBe(true);
  });
});
