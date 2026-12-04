// "The keeper never opens", checked so that it cannot pass by checking nothing: each property counts how many
// of its runs reached a reduce and fails under a floor. One property is on the pure step, one runs the engine
// against the in-memory venue and looks at what was filled. No network.
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import fc from 'fast-check';
import { privateKeyToAccount } from 'viem/accounts';
import { describe, expect, it } from 'vitest';

import { Engine } from '../src/engine/engine.js';
import { isReducing } from '../src/gate/gate.js';
import { policyHash } from '../src/gate/policy.js';
import type { AccountState, MarketSpec } from '../src/gate/types.js';
import { onGrid } from '../src/gate/units.js';
import { Journal } from '../src/receipts/journal.js';
import { keeperStep, type KeeperStep } from '../src/risk/keeper.js';
import { healthOf, projectHealth } from '../src/risk/liquidation.js';
import { SimVenue } from '../src/venue/sim.js';
import { NOW, openLedger } from './fixtures.js';
import { healthPolicy, MAINT_BPS, ONE_SOL, SOL, SOL_VENUE, USD } from './fixtures/solana/market.js';

// anvil test key 0 (public, allowlisted in .gitleaks.toml): signs receipts only
const signer = privateKeyToAccount('0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80');

const abs = (v: bigint): bigint => (v < 0n ? -v : v);

/** What must hold for every order the keeper asks for. */
function expectOnlyReduces(
  step: Extract<KeeperStep, { action: 'reduce' }>,
  account: AccountState,
  market: MarketSpec,
): void {
  const position = account.positions[market.market] ?? 0n;
  expect(step.intents).toHaveLength(1);
  for (const i of step.intents) {
    expect(i.reduceOnly).toBe(true);
    expect(isReducing(position, i)).toBe(true);
    expect(i.side).toBe(position > 0n ? 'short' : 'long');
    expect(i.quantity > 0n && i.quantity <= abs(position)).toBe(true);
    expect(i.quantity >= market.minQuantity && onGrid(i.quantity, market.lotSize)).toBe(true);
    expect(i.price > 0n && onGrid(i.price, market.tickSize)).toBe(true);
    const p = projectHealth({
      facts: account.health,
      position,
      grossNotional: account.grossNotional,
      market,
      intent: i,
    });
    expect(p.known && p.after >= p.before).toBe(true);
  }
}

describe('keeperStep never opens', () => {
  it('across accounts under the reduce line: every run that can reduce does, with a reduce only', () => {
    let reduces = 0;
    const runs = 2000;
    fc.assert(
      fc.property(
        fc.bigInt({ min: 1n, max: 10n ** 13n }),
        fc.boolean(),
        fc.bigInt({ min: 10n ** 18n, max: 10n ** 24n }),
        // maintenance as a share of collateral, in 1/10,000: 76% to 99% is health 24 down to 1
        fc.bigInt({ min: 7_600n, max: 9_900n }),
        fc.bigInt({ min: 10n ** 18n, max: 10n ** 22n }),
        fc.integer({ min: 1, max: 10_000 }),
        fc.bigInt({ min: 1n, max: 10n ** 6n }),
        fc.bigInt({ min: 1n, max: 10n ** 7n }),
        (size, short, collateral, share, mark, bps, lot, minQ) => {
          const market = { ...SOL, markPrice: mark - (mark % SOL.tickSize), lotSize: lot, minQuantity: minQ };
          const position = short ? -size : size;
          const maintenance = (collateral * share) / 10_000n;
          const account: AccountState = {
            equity: collateral,
            positions: { 'SOL-PERP': position },
            grossNotional: (market.markPrice * size) / ONE_SOL,
            openOrders: 0,
            health: { collateral, maintenance, maintenanceBps: { 'SOL-PERP': bps }, flagged: false },
          };
          const health = healthOf(collateral, maintenance);
          expect(health > 0 && health < 25).toBe(true);
          const step = keeperStep(healthPolicy, account, { 'SOL-PERP': market });
          // under the line and not at zero: the keeper reduces, or says that nothing can be reduced
          expect(step.action).not.toBe('kill');
          if (step.action !== 'reduce') {
            expect(step).toMatchObject({ action: 'none', health });
            return;
          }
          reduces += 1;
          expect(step.health).toBe(health);
          expectOnlyReduces(step, account, market);
        },
      ),
      { numRuns: runs },
    );
    // most of these accounts can be reduced; a property that never got here would prove nothing
    expect(reduces).toBeGreaterThanOrEqual((runs * 3) / 4);
  });

  it('across any account at all: kill and none carry no order, and enough runs reach a reduce', () => {
    const seen = { none: 0, reduce: 0, kill: 0 };
    const runs = 4000;
    fc.assert(
      fc.property(
        fc.bigInt({ min: -(10n ** 13n), max: 10n ** 13n }),
        fc.bigInt({ min: 0n, max: 10n ** 24n }),
        fc.bigInt({ min: 0n, max: 10n ** 24n }),
        fc.bigInt({ min: 0n, max: 10n ** 22n }),
        fc.integer({ min: 0, max: 10_000 }),
        fc.boolean(),
        fc.option(fc.boolean(), { nil: undefined }),
        fc.bigInt({ min: 1n, max: 10n ** 6n }),
        fc.bigInt({ min: 1n, max: 10n ** 7n }),
        (position, collateral, maintenance, mark, bps, flagged, known, lot, minQ) => {
          const market = { ...SOL, markPrice: mark - (mark % SOL.tickSize), lotSize: lot, minQuantity: minQ };
          const account: AccountState = {
            equity: collateral,
            positions: position === 0n ? {} : { 'SOL-PERP': position },
            grossNotional: (market.markPrice * abs(position)) / ONE_SOL,
            openOrders: 0,
            // one run in three has no health at all
            ...(known === undefined
              ? {}
              : { health: { collateral, maintenance, maintenanceBps: { 'SOL-PERP': bps }, flagged } }),
          };
          const step = keeperStep(healthPolicy, account, { 'SOL-PERP': market });
          seen[step.action] += 1;
          if (step.action !== 'reduce') {
            expect('intents' in step).toBe(false);
            return;
          }
          expect(known !== undefined && !flagged).toBe(true);
          expect(position).not.toBe(0n);
          expectOnlyReduces(step, account, market);
        },
      ),
      { numRuns: runs },
    );
    expect(seen.none + seen.reduce + seen.kill).toBe(runs);
    expect(seen.reduce).toBeGreaterThanOrEqual(50);
    expect(seen.kill).toBeGreaterThanOrEqual(50);
    expect(seen.none).toBeGreaterThanOrEqual(50);
  });
});

async function rig(collateralUsd: bigint) {
  let clock = NOW;
  const sim = new SimVenue([SOL_VENUE], {
    collateral: collateralUsd * USD,
    now: () => clock,
    seed: 1,
    maintenanceMarginBps: MAINT_BPS,
  });
  const dir = await mkdtemp(join(tmpdir(), 'cgp-keeper-never-opens-'));
  const journal = await Journal.open(join(dir, 'j.jsonl'), signer, policyHash(healthPolicy));
  const engine = new Engine({
    venue: sim,
    policy: healthPolicy,
    journal,
    now: () => clock,
    ledger: openLedger(),
  });
  return {
    sim,
    engine,
    journal,
    tick: (sec: number) => {
      clock += sec;
    },
    position: async () => (await sim.snapshot(['SOL-PERP'])).account.positions['SOL-PERP'] ?? 0n,
  };
}

describe('Engine.keep never opens (in-memory venue)', () => {
  it('whatever the market does, every fill shrinks the position and none flips or grows it', async () => {
    let runsWithFills = 0;
    let fills = 0;
    const runs = 60;
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 20 }),
        fc.boolean(),
        // collateral per SOL held, USD: 5 is exactly the maintenance requirement at the 100 USD mark
        fc.integer({ min: 6, max: 14 }),
        // marks in USD around the 100 USD entry
        fc.array(fc.integer({ min: 85, max: 115 }), { minLength: 3, maxLength: 8 }),
        async (sol, short, perSol, marks) => {
          const { sim, engine, journal, tick, position } = await rig(BigInt(sol * perSol));
          const start = (short ? -1n : 1n) * BigInt(sol) * ONE_SOL;
          sim.setPosition('SOL-PERP', start);
          let last = start;
          for (const mark of marks) {
            sim.setMark('SOL-PERP', BigInt(mark) * USD);
            tick(61);
            await engine.keep();
            const now = await position();
            // never across zero, never larger
            expect(now === 0n || now > 0n === start > 0n).toBe(true);
            expect(abs(now) <= abs(last)).toBe(true);
            last = now;
          }
          // a long is only ever sold, a short only ever bought back, and never more than was held
          expect(sim.fills.every((f) => f.market === 'SOL-PERP' && f.isBid === short)).toBe(true);
          const filled = sim.fills.reduce((sum, f) => sum + f.quantity, 0n);
          expect(filled).toBe(abs(start) - abs(last));
          // every order the engine let through for the keeper or its kill switch was a reduce-only order
          for (const r of journal.receipts) {
            if (r.kind !== 'decision' || r.data['verdict'] !== 'allowed') continue;
            expect((r.data['intent'] as Record<string, unknown>)['reduceOnly']).toBe(true);
          }
          if (sim.fills.length > 0) runsWithFills += 1;
          fills += sim.fills.length;
        },
      ),
      { numRuns: runs },
    );
    // the keeper acted in a good share of the runs: the checks above were not empty
    expect(runsWithFills).toBeGreaterThanOrEqual(runs / 3);
    expect(fills).toBeGreaterThanOrEqual(runs / 3);
  }, 60_000);
});
