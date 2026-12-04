// The Solana commands on fixtures: the read-only doctor and the scripted sim demo. No network, no key.
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { privateKeyToAccount } from 'viem/accounts';
import { describe, expect, it } from 'vitest';

import { SOLANA_OFF_MESSAGE } from '../src/chain/solana/flag.js';
import { readOnlySender, runSolanaDoctor, runSolanaSimDemo, SOLANA_DEMO_POLICY } from '../src/cli/solana.js';
import { DEMO_POLICY, parsePolicy } from '../src/gate/policy.js';
import { readJournal } from '../src/receipts/journal.js';
import { SolanaSimVenue, solanaSimMarkets, withExtraTransfer } from '../src/venue/solana-sim.js';
import { NOW } from './fixtures.js';
import { ONE_SOL, USD } from './fixtures/solana/market.js';
import {
  ADDR,
  FixtureReader,
  MAINNET_GENESIS,
  marketViews,
  SOLANA_ON,
  userView,
} from './fixtures/solana/velocity.js';
import { b58, key } from './fixtures/solana/wire.js';

// anvil test key 0 (public, allowlisted in .gitleaks.toml): signs receipts only
const signer = privateKeyToAccount('0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80');
const fullPolicy = parsePolicy(SOLANA_DEMO_POLICY);
/** The demo policy for the two markets the fixture account's venue lists. */
const policy = parsePolicy({
  ...SOLANA_DEMO_POLICY,
  markets: ['SOL-PERP', 'BTC-PERP'],
  pinnedBaseDecimals: { 'SOL-PERP': 9, 'BTC-PERP': 9 },
});

async function doctor(reader: FixtureReader, over: { delegate?: string; policy?: typeof policy } = {}) {
  const lines: string[] = [];
  const r = await runSolanaDoctor({
    env: SOLANA_ON,
    reader,
    delegate: over.delegate ?? ADDR.delegate,
    userAccount: ADDR.user,
    policy: over.policy ?? policy,
    now: () => NOW,
    log: (l) => lines.push(l),
  });
  return { ...r, lines, text: lines.join('\n') };
}

describe('doctor --venue velocity-devnet', () => {
  it('reports the account read-only and signs nothing', async () => {
    const reader = new FixtureReader();
    const d = await doctor(reader);
    expect(d.warnings).toEqual([]);
    expect(d.health).toBe(99);
    expect(d.text).toContain('network Solana devnet');
    expect(d.text).toContain(`user account ${ADDR.user}, owner ${ADDR.owner}, delegate ${ADDR.delegate}`);
    expect(d.text).toContain('it cannot withdraw');
    expect(d.text).toContain('delegate transfers: off');
    expect(d.text).toContain('collateral 1010 USD, gross exposure 200 USD, open orders 0, positions 1');
    expect(d.text).toContain('position SOL-PERP: 2');
    expect(d.text).toContain('health 99 of 100');
    expect(d.text).toContain('distance to liquidation 50000 bps');
    expect(d.text).toContain(
      'SOL-PERP: oracle 100 (5s old), tick 0.00001, lot 0.0001, initial margin 2000 bps, maintenance 500 bps',
    );
    expect(d.text).toContain('minHealth 40, okHealth 60, reduceAtHealth 25');
    expect(d.text).toContain('doctor: no warnings');
  });

  it('warns when the owner has opted in to delegate transfers', async () => {
    const reader = new FixtureReader();
    reader.optIn = true;
    const d = await doctor(reader);
    expect(d.warnings).toHaveLength(1);
    expect(d.warnings[0]).toContain('opted in to delegate transfers');
    expect(d.text).toContain('doctor: 1 warning(s)');
    reader.optIn = undefined;
    expect((await doctor(reader)).warnings[0]).toContain(
      'could not read whether delegate transfers are allowed',
    );
  });

  it('warns about stale prices, unknown health, venue status and a market the venue does not list', async () => {
    const [sol, btc] = marketViews();
    if (sol === undefined || btc === undefined) throw new Error('fixture');
    const stale = await doctor(
      new FixtureReader(userView(), [
        { ...sol, oracleUpdatedAt: NOW - 86_400 },
        { ...btc, oraclePrice: 0n },
      ]),
      { policy: fullPolicy },
    );
    expect(stale.warnings.join('\n')).toContain('SOL-PERP oracle price is 86400s old (policy limit 120s)');
    expect(stale.warnings.join('\n')).toContain('MARK_STALE');
    expect(stale.warnings.join('\n')).toContain('BTC-PERP has no oracle price');
    expect(stale.warnings.join('\n')).toContain('ETH-PERP is in the policy but not listed on Velocity');

    const unknown = await doctor(
      new FixtureReader(userView({ unmodelled: ['a borrow of the quote asset'], status: 7 })),
    );
    expect(unknown.health).toBeUndefined();
    const text = unknown.warnings.join('\n');
    expect(text).toContain('account health is unknown (a borrow of the quote asset)');
    expect(text).toContain('HEALTH_UNKNOWN');
    expect(text).toContain('being liquidated');
    expect(text).toContain('bankrupt');
    expect(text).toContain('reduce-only mode');
  });

  it('warns when health is under reduceAtHealth and when the policy has no health limits', async () => {
    // 2 SOL long, 1 dUSDT deposited: collateral 11, maintenance 10 -> health 9
    const low = await doctor(new FixtureReader(userView({ quoteBalance: 1_000_000n })));
    expect(low.health).toBe(9);
    expect(low.warnings.join('\n')).toContain('below reduceAtHealth 25');
    const flat = await doctor(new FixtureReader(userView({ perpPositions: [] })));
    expect(flat.text).toContain('distance to liquidation n/a (no exposure)');
    const off = await doctor(new FixtureReader(), {
      policy: parsePolicy({ ...DEMO_POLICY, markets: ['SOL-PERP'], pinnedBaseDecimals: { 'SOL-PERP': 9 } }),
    });
    expect(off.warnings.join('\n')).toContain('the liquidation guard is off');
    expect(off.text).toContain('minHealth unset');
  });

  it('refuses mainnet, a key that is not the delegate, and a flag that is off', async () => {
    const mainnet = new FixtureReader();
    mainnet.genesis = MAINNET_GENESIS;
    await expect(doctor(mainnet)).rejects.toThrow(/mainnet/);
    await expect(doctor(new FixtureReader(), { delegate: b58(key('another-key')) })).rejects.toThrow(
      /delegate/,
    );
    await expect(
      runSolanaDoctor({
        env: {},
        reader: new FixtureReader(),
        delegate: ADDR.delegate,
        userAccount: ADDR.user,
        policy,
        now: () => NOW,
        log: () => undefined,
      }),
    ).rejects.toThrow(SOLANA_OFF_MESSAGE);
  });

  it('uses a sender that cannot sign', async () => {
    const s = readOnlySender(ADDR.delegate);
    expect(s.address).toBe(ADDR.delegate);
    await expect(s.latestBlockhash()).rejects.toThrow(/read-only/);
    expect(await s.signAndSend(new Uint8Array(), {} as never, 'x')).toEqual({
      sent: false,
      reason: 'this command is read-only; nothing is signed',
    });
    expect((await s.confirm('x')).ok).toBe(false);
  });
});

describe('the Solana sim venue', () => {
  const sim = () => new SolanaSimVenue({ env: SOLANA_ON, now: () => NOW });

  it('lists the three Velocity markets at 9 base decimals with base58 identities', async () => {
    const v = sim();
    expect(v.mode).toBe('sim');
    expect(v.chain).toBe('solana');
    expect(v.account).toMatch(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/);
    expect(v.sender).not.toBe(v.account);
    const s = await v.snapshot(['SOL-PERP', 'BTC-PERP', 'ETH-PERP']);
    expect(Object.values(s.markets).map((m) => [m.market, m.baseDecimals])).toEqual([
      ['SOL-PERP', 9],
      ['BTC-PERP', 9],
      ['ETH-PERP', 9],
    ]);
    expect(s.markets['SOL-PERP']).toMatchObject({
      tickSize: 10n ** 13n,
      lotSize: 100_000n,
      markPrice: 100n * USD,
    });
    expect(s.account.health).toEqual({
      collateral: 100n * USD,
      maintenance: 0n,
      maintenanceBps: { 'SOL-PERP': 500, 'BTC-PERP': 500, 'ETH-PERP': 500 },
      flagged: false,
    });
    expect(
      solanaSimMarkets(NOW)
        .map((m) => m.pool)
        .every((p) => p !== v.account),
    ).toBe(true);
    await v.close();
  });

  it('guards every order as a real Velocity message before the in-memory fill', async () => {
    const v = sim();
    const m = (await v.snapshot(['SOL-PERP'])).markets['SOL-PERP'];
    if (m === undefined) throw new Error('no market');
    const bid = {
      market: 'SOL-PERP',
      side: 'long' as const,
      orderType: 'post_only' as const,
      price: 99n * USD,
      quantity: ONE_SOL / 10n,
      reduceOnly: false,
      agent: 't',
    };
    const placed = await v.place(m, bid);
    expect(placed.ok).toBe(true);
    expect(placed.txHash).toMatch(/^[1-9A-HJ-NP-Za-km-z]{80,90}$/);
    expect(v.guarded.map((g) => g.message)).toEqual(['Allowed: within your limits']);
    const sized = await v.sizing(m, bid);
    expect(sized.priceable).toBe(true);
    const cancelled = await v.cancel(m, { market: 'SOL-PERP', orderId: placed.orderId ?? 0n });
    expect(cancelled.ok).toBe(true);
    expect(cancelled.txHash).not.toBe(placed.txHash);
    expect(v.guarded).toHaveLength(2);
  });

  it('never fills an order whose transaction the guard blocks', async () => {
    const v = sim();
    const m = (await v.snapshot(['SOL-PERP'])).markets['SOL-PERP'];
    if (m === undefined) throw new Error('no market');
    const take = {
      market: 'SOL-PERP',
      side: 'long' as const,
      orderType: 'ioc' as const,
      price: 101n * USD,
      quantity: ONE_SOL,
      reduceOnly: false,
      agent: 't',
    };
    v.buildNextWith(withExtraTransfer);
    expect(await v.place(m, take)).toEqual({
      ok: false,
      filled: 0n,
      errorName: 'TX_PROGRAM_NOT_ALLOWED',
      error: 'Blocked by your rule: TX_PROGRAM_NOT_ALLOWED, TX_INTENT_MISMATCH',
    });
    expect(v.inner.fills).toEqual([]);
    // the builder is used once: the next order is the adapter's own again
    expect((await v.place(m, take)).ok).toBe(true);
    expect(v.inner.fills).toHaveLength(1);
    v.buildNextWith(withExtraTransfer);
    expect(await v.cancel(m, { market: 'SOL-PERP', orderId: 1n })).toEqual({
      ok: false,
      error: 'Blocked by your rule: TX_PROGRAM_NOT_ALLOWED, TX_INTENT_MISMATCH',
    });
    // a failed in-memory cancel carries no transaction id
    expect(await v.cancel(m, { market: 'SOL-PERP', orderId: 99n })).toEqual({
      ok: false,
      error: 'sim: OrderNotFound',
    });
  });

  it('refuses an order that does not convert exactly, or a market it does not have', async () => {
    const v = sim();
    const m = (await v.snapshot(['SOL-PERP'])).markets['SOL-PERP'];
    if (m === undefined) throw new Error('no market');
    const odd = {
      market: 'SOL-PERP',
      side: 'long' as const,
      orderType: 'post_only' as const,
      price: 99n * USD + 1n,
      quantity: ONE_SOL,
      reduceOnly: false,
      agent: 't',
    };
    expect(await v.place(m, odd)).toMatchObject({ ok: false, errorName: 'UnitsNotExact' });
    expect(await v.place({ ...m, market: 'DOGE-PERP' }, { ...odd, price: 99n * USD })).toMatchObject({
      ok: false,
      errorName: 'UnitsNotExact',
    });
    expect(v.guarded).toEqual([]);
  });
});

describe('demo --sim --venue solana-sim', () => {
  it('runs the scripted story with receipts: allowed, held, blocked, guarded, keeper, kill switch', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'cgp-solana-demo-'));
    const lines: string[] = [];
    const r = await runSolanaSimDemo({
      env: SOLANA_ON,
      journalPath: join(dir, 'demo.jsonl'),
      signer,
      log: (l) => lines.push(l),
      startAt: NOW,
    });
    expect(r.verdicts).toEqual([
      'Allowed: within your limits -> sent',
      'Needs your OK: LIQ_BUFFER_THIN (owner said yes) -> sent',
      'Blocked by your rule: VENUE_MAX_SIZE, LIQ_BUFFER_LOW',
      'Allowed: within your limits -> not sent: Blocked by your rule: TX_PROGRAM_NOT_ALLOWED, TX_INTENT_MISMATCH',
      'Allowed: within your limits -> sent',
      'Blocked by your rule: KILL_SWITCH_ACTIVE, ACCOUNT_BEING_LIQUIDATED',
    ]);
    const text = lines.join('\n');
    expect(text).toContain('health now 55');
    expect(text).toContain('SOL-PERP falls to 95; health 22');
    expect(text).toContain('[keeper] health 22 is below 25; reducing SOL-PERP toward health 40');
    expect(text).toContain('health now 40');
    expect(text).toContain('[kill switch] keeper: the venue says the account is being liquidated');
    expect(text).toContain('position after the kill switch: 0 SOL');
    expect(r.engine.killSwitch.tripped).toBe(true);
    expect(r.check.ok).toBe(true);
    // every verdict line is one of the three wordings, alone or followed by what the venue did
    for (const v of r.verdicts) {
      expect(v).toMatch(
        /^(Allowed: within your limits|Blocked by your rule: [A-Z_, ]+|Needs your OK: [A-Z_, ]+)( \(owner said yes\))?( -> .*)?$/,
      );
    }
    // nothing but sells after the position was opened: the keeper and the kill switch only reduced
    const fills = r.venue.inner.fills;
    expect(fills[0]).toMatchObject({ isBid: true, quantity: 9n * ONE_SOL });
    expect(fills.slice(1).every((f) => !f.isBid)).toBe(true);
    // the journal on disk verifies on its own
    const receipts = await readJournal(join(dir, 'demo.jsonl'));
    expect(receipts.length).toBe(r.check.count);
    expect(receipts.some((x) => x.data['action'] === 'keeper')).toBe(true);
    expect(receipts.some((x) => x.kind === 'kill_switch' && x.data['action'] === 'trip')).toBe(true);
    // the guard's refusal is in the journal as the venue's answer
    expect(receipts.some((x) => x.data['errorName'] === 'TX_PROGRAM_NOT_ALLOWED')).toBe(true);
  });

  it('refuses while the flag is off', async () => {
    await expect(
      runSolanaSimDemo({
        env: {},
        journalPath: '/nonexistent/never-written.jsonl',
        signer,
        log: () => undefined,
        startAt: NOW,
      }),
    ).rejects.toThrow(SOLANA_OFF_MESSAGE);
  });
});
