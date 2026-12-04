// The venue's liquidation flag has to reach the keeper and the gate also when the venue reports no health.
// Velocity leaves health out whenever the account holds something the estimate does not model (a spot
// balance, unsettled PnL of a closed position). An account the venue is already liquidating must still trip
// the kill switch and must still be named in the block. No network: fixtures only.
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import fc from 'fast-check';
import { privateKeyToAccount } from 'viem/accounts';
import { describe, expect, it } from 'vitest';

import { Engine } from '../src/engine/engine.js';
import { evaluate } from '../src/gate/gate.js';
import { checkLiquidation, evaluateWithLiquidation } from '../src/gate/liquidation-gate.js';
import { parsePolicy, policyHash } from '../src/gate/policy.js';
import type { AccountState, OrderIntent } from '../src/gate/types.js';
import { Journal } from '../src/receipts/journal.js';
import { keeperStep } from '../src/risk/keeper.js';
import { isFlagged } from '../src/risk/liquidation.js';
import { VelocityVenue, type VelocityOpenOrder, type VelocityUserView } from '../src/venue/velocity.js';
import { input, NOW, openLedger } from './fixtures.js';
import {
  accountWith,
  HEALTH_POLICY_INPUT,
  healthPolicy,
  ONE_SOL,
  SOL,
  USD,
} from './fixtures/solana/market.js';
import { ADDR, FixtureReader, FixtureSender, SOLANA_ON, userView } from './fixtures/solana/velocity.js';

// anvil test key 0 (public, allowlisted in .gitleaks.toml): signs receipts only
const receiptSigner = privateKeyToAccount(
  '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80',
);
const markets = { 'SOL-PERP': SOL };
const KEEPER_REASON = 'keeper: the venue says the account is being liquidated';

/** An account with a 10 SOL long whose health the venue does not report. */
function noHealth(over: Partial<AccountState> = {}): AccountState {
  const { health: _none, ...account } = accountWith(10n, 60n);
  return { ...account, ...over };
}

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

describe('isFlagged', () => {
  it('is true when the venue flags the account, with or without a health figure', () => {
    expect(isFlagged(accountWith(1n, 1000n, { flagged: true }))).toBe(true);
    expect(isFlagged(noHealth({ flagged: true }))).toBe(true);
    expect(isFlagged({ ...accountWith(1n, 1000n), flagged: true })).toBe(true);
  });

  it('is false when nothing flags it', () => {
    expect(isFlagged(accountWith(1n, 1000n))).toBe(false);
    expect(isFlagged(noHealth())).toBe(false);
    expect(isFlagged(noHealth({ flagged: false }))).toBe(false);
  });
});

describe('the keeper and a flag without health', () => {
  it('trips the kill switch on the flag alone, and invents no health number', () => {
    const step = keeperStep(healthPolicy, noHealth({ flagged: true }), markets);
    expect(step).toEqual({ action: 'kill', reason: KEEPER_REASON });
    expect(step.action === 'kill' ? step.health : 'not a kill').toBeUndefined();
  });

  it('still does nothing when health is unknown and nothing is flagged', () => {
    expect(keeperStep(healthPolicy, noHealth(), markets)).toEqual({
      action: 'none',
      why: 'account health is unknown',
    });
    expect(keeperStep(healthPolicy, noHealth({ flagged: false }), markets).action).toBe('none');
  });

  it('stays off for a policy without reduceAtHealth, flag or not', () => {
    const off = parsePolicy({ ...HEALTH_POLICY_INPUT, reduceAtHealth: undefined });
    expect(keeperStep(off, noHealth({ flagged: true }), markets).action).toBe('none');
  });

  it('with health known, the flag on the account counts like the flag in the health facts', () => {
    // 1 SOL against 1,000 of collateral: health 99, far above the reduce line
    const step = keeperStep(healthPolicy, { ...accountWith(1n, 1000n), flagged: true }, markets);
    expect(step).toEqual({ action: 'kill', health: 99, reason: KEEPER_REASON });
  });

  it('without health it kills exactly when flagged and never builds an order (property)', () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: -(10n ** 13n), max: 10n ** 13n }),
        fc.bigInt({ min: 0n, max: 10n ** 24n }),
        fc.option(fc.boolean(), { nil: undefined }),
        (position, equity, flagged) => {
          const size = position < 0n ? -position : position;
          const account: AccountState = {
            equity,
            positions: position === 0n ? {} : { 'SOL-PERP': position },
            grossNotional: (SOL.markPrice * size) / ONE_SOL,
            openOrders: 0,
            ...(flagged === undefined ? {} : { flagged }),
          };
          const step = keeperStep(healthPolicy, account, markets);
          expect(step.action).toBe(flagged === true ? 'kill' : 'none');
        },
      ),
      { numRuns: 500 },
    );
  });
});

describe('the gate and a flag without health', () => {
  it('names both rules when an opening meets a flagged account with no health', () => {
    const d = evaluateWithLiquidation(gate(noHealth({ flagged: true }), order()));
    expect(d.verdict).toBe('blocked');
    expect(d.codes).toEqual(['HEALTH_UNKNOWN', 'ACCOUNT_BEING_LIQUIDATED']);
    expect(d.message).toBe('Blocked by your rule: HEALTH_UNKNOWN, ACCOUNT_BEING_LIQUIDATED');
    expect(d.details['ACCOUNT_BEING_LIQUIDATED']).toContain('being liquidated');
  });

  it('blocks an opening on the flag also when the health number looks fine', () => {
    const d = evaluateWithLiquidation(gate({ ...accountWith(5n, 1000n), flagged: true }, order()));
    expect(d.verdict).toBe('blocked');
    expect(d.codes).toEqual(['ACCOUNT_BEING_LIQUIDATED']);
  });

  it('still lets a verified reduce out of a flagged account with no health', () => {
    const reduce = order({ side: 'short', quantity: 5n * ONE_SOL, reduceOnly: true, orderType: 'ioc' });
    const flagged = noHealth({ flagged: true });
    expect(checkLiquidation(gate(flagged, reduce)).codes).toEqual([]);
    expect(evaluateWithLiquidation(gate(flagged, reduce)).verdict).toBe('allowed');
  });

  it('adds nothing for a policy without minHealth: the gate decides as before', () => {
    const plain = parsePolicy({
      ...HEALTH_POLICY_INPUT,
      minHealth: undefined,
      okHealth: undefined,
      reduceAtHealth: undefined,
    });
    const flagged = gate(noHealth({ flagged: true }), order(), plain);
    expect(checkLiquidation(flagged).codes).toEqual([]);
    expect(evaluateWithLiquidation(flagged)).toEqual(evaluate(flagged));
  });

  it('a flag set to false changes nothing', () => {
    const d = evaluateWithLiquidation(gate(noHealth({ flagged: false }), order()));
    expect(d.codes).toEqual(['HEALTH_UNKNOWN']);
  });
});

const resting = (orderId: number): VelocityOpenOrder => ({
  orderId,
  marketIndex: 0,
  direction: 'long',
  price: 99_000_000n,
  baseAssetAmount: 100_000_000n,
  baseAssetAmountFilled: 0n,
  reduceOnly: false,
});

async function venueRig(user: Partial<VelocityUserView> = {}) {
  const reader = new FixtureReader(userView(user));
  const sender = new FixtureSender();
  const venue = await VelocityVenue.create({
    env: SOLANA_ON,
    reader,
    sender,
    userAccount: ADDR.user,
    now: () => NOW,
  });
  return { reader, sender, venue };
}

const UNMODELLED = ['unsettled PnL in market 1'];

describe('Velocity snapshot: the status bits survive unknown health', () => {
  it('being liquidated (1), bankrupt (2) or both, with health unknown: the account is flagged', async () => {
    for (const status of [1, 2, 3, 5]) {
      const { venue } = await venueRig({ status, unmodelled: UNMODELLED });
      const { account } = await venue.snapshot(['SOL-PERP']);
      expect(account.health).toBeUndefined();
      expect(account.flagged).toBe(true);
    }
  });

  it('with health known, the flag is on the account and in the health facts', async () => {
    const { venue } = await venueRig({ status: 1 });
    const { account } = await venue.snapshot(['SOL-PERP']);
    expect(account.health?.flagged).toBe(true);
    expect(account.flagged).toBe(true);
  });

  it('an account the venue has not taken over carries no flag key at all', async () => {
    for (const status of [0, 4]) {
      for (const unmodelled of [[], UNMODELLED]) {
        const { venue } = await venueRig({ status, unmodelled });
        const { account } = await venue.snapshot(['SOL-PERP']);
        expect('flagged' in account).toBe(false);
        expect(account.health?.flagged ?? false).toBe(false);
      }
    }
  });
});

async function engineRig(user: Partial<VelocityUserView>) {
  const r = await venueRig(user);
  const dir = await mkdtemp(join(tmpdir(), 'cgp-liq-flag-'));
  const journal = await Journal.open(join(dir, 'j.jsonl'), receiptSigner, policyHash(healthPolicy));
  const engine = new Engine({
    venue: r.venue,
    policy: healthPolicy,
    journal,
    now: () => NOW,
    ledger: openLedger(),
  });
  return { ...r, engine, journal };
}

describe('Engine.keep on Velocity: flagged, health unknown', () => {
  it('trips the kill switch, cancels, sends only the reduce, and blocks the next opening by name', async () => {
    const { engine, sender, journal } = await engineRig({
      status: 1,
      unmodelled: UNMODELLED,
      openOrders: [resting(5)],
    });
    const k = await engine.keep();
    expect(k?.step).toEqual({ action: 'kill', reason: KEEPER_REASON });
    expect(engine.killSwitch.tripped).toBe(true);
    expect(engine.killSwitch.reason).toBe(KEEPER_REASON);
    expect(journal.receipts.some((r) => r.kind === 'kill_switch' && r.data['action'] === 'trip')).toBe(true);
    // one cancel, then one reduce-only sell of the whole 2 SOL long; nothing that opens
    expect(sender.sent.map((s) => s.expectation.action)).toEqual([
      { kind: 'cancel', orderId: 5 },
      {
        kind: 'place',
        order: expect.objectContaining({
          direction: 'short',
          reduceOnly: true,
          baseAssetAmount: 2_000_000_000n,
        }) as unknown,
      },
    ]);
    const open = await engine.submit(
      order({ price: 99n * USD, quantity: ONE_SOL / 10n, orderType: 'post_only' }),
    );
    expect(open.decision.verdict).toBe('blocked');
    expect(open.decision.codes).toContain('KILL_SWITCH_ACTIVE');
    expect(open.decision.codes).toContain('HEALTH_UNKNOWN');
    expect(open.decision.codes).toContain('ACCOUNT_BEING_LIQUIDATED');
    expect(open.decision.message).toBe(`Blocked by your rule: ${open.decision.codes.join(', ')}`);
    expect(sender.sent).toHaveLength(2);
  });

  it('does nothing and writes nothing when health is unknown and the venue flags nothing', async () => {
    const { engine, sender, journal } = await engineRig({ status: 0, unmodelled: UNMODELLED });
    const k = await engine.keep();
    expect(k?.step).toEqual({ action: 'none', why: 'account health is unknown' });
    expect(engine.killSwitch.tripped).toBe(false);
    expect(journal.receipts).toHaveLength(0);
    expect(sender.sent).toEqual([]);
  });

  it('a reduce-only status (4) is not a liquidation: no kill switch', async () => {
    const { engine } = await engineRig({ status: 4, unmodelled: UNMODELLED });
    expect((await engine.keep())?.step.action).toBe('none');
    expect(engine.killSwitch.tripped).toBe(false);
  });
});
