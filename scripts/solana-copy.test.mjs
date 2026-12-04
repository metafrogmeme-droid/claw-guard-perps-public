// Wording check for the liquidation guard and the Solana adapter: every new code, every detail string and
// every refusal text passes the banned-word check of copy-lint, and every verdict line is one of the three
// wordings. copy-lint itself scans every tracked file; this pins the strings that are built at run time.
import { describe, expect, it } from 'vitest';

import { SOLANA_OFF_MESSAGE } from '../src/chain/solana/flag.ts';
import { assertDevnetGenesis, MAINNET_GENESIS_HASH } from '../src/chain/solana/network.ts';
import { guardTransaction, TX_CODES } from '../src/chain/solana/txguard.ts';
import { REFUSED_INSTRUCTIONS, VELOCITY_PROGRAM_ID } from '../src/chain/solana/velocity-ix.ts';
import { resolveVenueArg, usageWithVenues } from '../src/cli/venue-arg.ts';
import { LIQ_BLOCK_CODES, LIQ_OK_CODES } from '../src/gate/codes.ts';
import { checkLiquidation, mergeLiquidation } from '../src/gate/liquidation-gate.ts';
import { evaluate } from '../src/gate/gate.ts';
import { keeperStep } from '../src/risk/keeper.ts';
import { input } from '../test/fixtures.ts';
import { accountWith, healthPolicy, ONE_SOL, SOL, USD } from '../test/fixtures/solana/market.ts';
import { findBanned } from './copy-lint.mjs';

const VERDICT =
  /^(Allowed: within your limits|Blocked by your rule: [A-Z_]+(, [A-Z_]+)*|Needs your OK: [A-Z_]+(, [A-Z_]+)*)$/;

/** @param {string} text */
const clean = (text) => {
  expect(findBanned(text), text).toEqual([]);
};

const order = (/** @type {bigint} */ sol, over = {}) => ({
  market: 'SOL-PERP',
  side: 'long',
  orderType: 'post_only',
  price: 100n * USD,
  quantity: sol * ONE_SOL,
  reduceOnly: false,
  agent: 'test',
  ...over,
});

describe('new strings', () => {
  it('codes carry no banned word', () => {
    for (const code of [...LIQ_BLOCK_CODES, ...LIQ_OK_CODES, ...TX_CODES, ...REFUSED_INSTRUCTIONS])
      clean(code);
  });

  it('the liquidation guard speaks in the three wordings, with clean details', () => {
    const cases = [
      [accountWith(0n, 1000n), order(1n)],
      [accountWith(0n, 100n), order(9n)],
      [accountWith(0n, 100n), order(13n)],
      [accountWith(5n, 1000n, { flagged: true }), order(1n)],
      [{ ...accountWith(0n, 100n), health: undefined }, order(1n)],
      [accountWith(0n, 100n, { maintenanceBps: {} }), order(1n)],
    ];
    const seen = new Set();
    for (const [account, intent] of cases) {
      const g = input({ intent, policy: healthPolicy, market: SOL, account });
      const check = checkLiquidation(g);
      const decision = mergeLiquidation(evaluate(g), check);
      expect(decision.message).toMatch(VERDICT);
      clean(decision.message);
      for (const detail of Object.values(check.details)) clean(detail);
      for (const code of check.codes) seen.add(code);
    }
    expect([...seen].sort()).toEqual([...LIQ_BLOCK_CODES, ...LIQ_OK_CODES].sort());
  });

  it('the keeper explains itself cleanly', () => {
    for (const account of [
      accountWith(10n, 100n),
      accountWith(10n, 60n),
      accountWith(10n, 50n),
      accountWith(1n, 1000n, { flagged: true }),
    ]) {
      const step = keeperStep(healthPolicy, account, { 'SOL-PERP': SOL });
      clean(step.action === 'kill' ? step.reason : step.why);
      if (step.action === 'reduce') for (const i of step.intents) clean(i.reason ?? '');
    }
  });

  it('the transaction guard speaks in the three wordings, with clean details', () => {
    const expectation = {
      accounts: { programId: VELOCITY_PROGRAM_ID, state: 'a', user: 'b', delegate: 'c', remaining: [] },
      action: { kind: 'cancel', orderId: 1 },
      recentBlockhash: 'd',
    };
    for (const bytes of [
      new Uint8Array(),
      new Uint8Array(200).fill(1),
      Uint8Array.from([0xff, ...Buffer.from('solana offchain')]),
    ]) {
      const r = guardTransaction(bytes, expectation);
      expect(r.ok).toBe(false);
      expect(r.message).toMatch(VERDICT);
      clean(r.message);
      for (const detail of Object.values(r.details)) clean(detail);
    }
  });

  it('refusals and usage text are plain and clean', () => {
    clean(SOLANA_OFF_MESSAGE);
    clean(usageWithVenues('usage: claw-guard <doctor>', { CGP_SOLANA: '1' }));
    for (const attempt of [
      () => assertDevnetGenesis(MAINNET_GENESIS_HASH),
      () => assertDevnetGenesis('x'),
      () => resolveVenueArg('binance', {}),
      () => resolveVenueArg('binance', { CGP_SOLANA: '1' }),
      () => resolveVenueArg('solana-sim', {}),
    ]) {
      let message = '';
      try {
        attempt();
      } catch (e) {
        message = e instanceof Error ? e.message : String(e);
      }
      expect(message).not.toBe('');
      clean(message);
    }
  });
});
