// FAILURE_LOOP at the engine: after three venue rejections in a row everything stays blocked except a
// verified reduce-only close. In-process only: the simulated venue, a temp journal, no network.
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { privateKeyToAccount } from 'viem/accounts';
import { describe, expect, it } from 'vitest';

import { Engine } from '../src/engine/engine.js';
import { SESSION_POLICY, parsePolicy, policyHash } from '../src/gate/policy.js';
import type { OrderIntent } from '../src/gate/types.js';
import { usd } from '../src/gate/units.js';
import { Journal } from '../src/receipts/journal.js';
import { SimVenue, simMarkets } from '../src/venue/index.js';
import type { Venue } from '../src/venue/types.js';
import { NOW } from './fixtures.js';

// anvil test key 0 (public, allowlisted in .gitleaks.toml)
const signer = privateKeyToAccount('0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80');
const policy = parsePolicy(SESSION_POLICY);
const BTC = 'BTC-PERP';

/** The simulated venue with a switch that makes it reject every order, and a record of what it was asked. */
async function setup() {
  const sim = new SimVenue(simMarkets(NOW), { collateral: usd('2000'), now: () => NOW });
  const state = { rejecting: false };
  const asked: OrderIntent[] = [];
  const venue: Venue = {
    mode: sim.mode,
    account: sim.account,
    sender: sim.sender,
    snapshot: (n) => sim.snapshot(n),
    sizing: (m, i) => sim.sizing(m, i),
    place: (m, i) => {
      asked.push(i);
      if (state.rejecting)
        return Promise.resolve({ ok: false, filled: 0n, errorName: 'InsufficientCollateral' });
      return sim.place(m, i);
    },
    cancel: (m, o) => sim.cancel(m, o),
    close: () => sim.close(),
  };
  const dir = await mkdtemp(join(tmpdir(), 'cgp-loop-'));
  const journal = await Journal.open(join(dir, 'j.jsonl'), signer, policyHash(policy));
  const engine = new Engine({ venue, policy, journal, now: () => NOW });
  const btc = sim.market(BTC);
  const held = btc.minQuantity * 2n;
  sim.setPosition(BTC, held);
  const open: OrderIntent = {
    market: BTC,
    side: 'long',
    orderType: 'post_only',
    price: btc.markPrice - btc.tickSize,
    quantity: btc.minQuantity,
    reduceOnly: false,
    agent: 'test',
  };
  const close = (quantity: bigint, reduceOnly = true): OrderIntent => ({
    market: BTC,
    side: 'short',
    orderType: 'ioc',
    price: btc.markPrice - btc.tickSize * 10n,
    quantity,
    reduceOnly,
    agent: 'test',
  });
  /** Three opening orders the venue rejects: the engine is now at the failure limit. */
  const threeRejections = async (): Promise<void> => {
    state.rejecting = true;
    for (let k = 0; k < 3; k++) {
      const r = await engine.submit(open);
      expect(r.decision.verdict).toBe('allowed');
      expect(r.execution?.result.ok).toBe(false);
    }
    expect(engine.memory.consecutiveFailures).toBe(3);
  };
  const position = async (): Promise<bigint> => (await sim.snapshot([BTC])).account.positions[BTC] ?? 0n;
  return { sim, state, asked, engine, btc, held, open, close, threeRejections, position };
}

describe('engine at the failure limit', () => {
  it('blocks an opening and does not send it', async () => {
    const s = await setup();
    await s.threeRejections();
    const before = s.asked.length;
    const r = await s.engine.submit(s.open);
    expect(r.decision.verdict).toBe('blocked');
    expect(r.decision.codes).toEqual(['FAILURE_LOOP']);
    expect(r.execution).toBeUndefined();
    expect(s.asked).toHaveLength(before);
  });

  it('still sends a verified reduce-only close, and a successful close resets the count', async () => {
    const s = await setup();
    await s.threeRejections();
    s.state.rejecting = false;
    const r = await s.engine.submit(s.close(s.held));
    expect(r.decision).toMatchObject({ verdict: 'allowed', codes: [], notional: 0n });
    expect(r.execution?.result).toMatchObject({ ok: true, filled: s.held });
    expect(await s.position()).toBe(0n);
    // the venue answered ok, so the count is back at zero and an opening passes again
    expect(s.engine.memory.consecutiveFailures).toBe(0);
    expect((await s.engine.submit(s.open)).decision.verdict).toBe('allowed');
  });

  it('keeps sending the close while the venue keeps rejecting it, and keeps openings blocked', async () => {
    const s = await setup();
    await s.threeRejections();
    const before = s.asked.length;
    for (let k = 0; k < 3; k++) {
      const r = await s.engine.submit(s.close(s.held));
      expect(r.decision.verdict).toBe('allowed');
      expect(r.execution?.result.ok).toBe(false);
    }
    expect(s.asked).toHaveLength(before + 3);
    expect(s.asked.slice(before).every((i) => i.reduceOnly)).toBe(true);
    expect(s.engine.memory.consecutiveFailures).toBe(6);
    expect((await s.engine.submit(s.open)).decision.codes).toEqual(['FAILURE_LOOP']);
    expect(await s.position()).toBe(s.held);
  });

  it('blocks a close that is not flagged, and a close sized from a stale position', async () => {
    const s = await setup();
    await s.threeRejections();
    s.state.rejecting = false;
    const before = s.asked.length;

    // it would reduce, but the reduce flag is not set
    const unflagged = await s.engine.submit(s.close(s.held, false));
    expect(unflagged.decision.codes).toEqual(['FAILURE_LOOP']);

    // the caller sized the close from an older read; the position has halved since
    s.sim.setPosition(BTC, s.held / 2n);
    const stale = await s.engine.submit(s.close(s.held));
    expect(stale.decision.verdict).toBe('blocked');
    expect(stale.decision.codes).toEqual(expect.arrayContaining(['FAILURE_LOOP', 'NOT_REDUCING']));
    expect(stale.receipt.data['position']).toBe((s.held / 2n).toString());

    expect(s.asked).toHaveLength(before);
    // sized to what is open now, it goes out
    const fresh = await s.engine.submit(s.close(s.held / 2n));
    expect(fresh.execution?.result.ok).toBe(true);
    expect(await s.position()).toBe(0n);
  });

  it('lets the kill switch flatten after three rejections', async () => {
    const s = await setup();
    await s.threeRejections();
    s.state.rejecting = false;
    const outcome = await s.engine.kill('operator');
    expect(outcome.problems).toEqual([]);
    expect(await s.position()).toBe(0n);
  });
});
