// Vault account target (docs/VAULT_ACCOUNT.md). Mocks only: the venue is the in-memory sim behind a mock linked
// bot key, the vault counter is a temp directory or an in-memory stand-in, and the no-network guard stays on.
// The vault link model is unconfirmed; these tests pin the rules the code enforces, not how dreamDEX links one.
import { readFile, writeFile } from 'node:fs/promises';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { privateKeyToAccount } from 'viem/accounts';
import { describe, expect, it } from 'vitest';

import { runRest } from '../src/cli/rest.js';
import { Engine } from '../src/engine/engine.js';
import { misbehavingScript } from '../src/engine/misbehave.js';
import { quotePrice, quoteQuantity } from '../src/engine/strategy.js';
import { DEMO_POLICY, parsePolicy, policyHash } from '../src/gate/policy.js';
import type { Decision, OrderIntent } from '../src/gate/types.js';
import { usd } from '../src/gate/units.js';
import type { OpeningLedger } from '../src/guard/state.js';
import { Journal } from '../src/receipts/journal.js';
import { verifyChain, type Receipt } from '../src/receipts/receipt.js';
import { assertTestnetChainId, TOKYO_TESTNET } from '../src/venue/network.js';
import { SimVenue } from '../src/venue/sim.js';
import { simMarkets } from '../src/venue/sim-markets.js';
import type { PlaceResult, Venue } from '../src/venue/types.js';
import {
  checkVaultAction,
  isVaultAction,
  mergeVault,
  parseVaultConfig,
  VAULT_ACTIONS,
  VAULT_CHAIN_ID,
  VAULT_CODES,
  VaultDayStore,
  VaultGuard,
  vaultDirOf,
  vaultTarget,
  type VaultActionInput,
  type VaultConfig,
  type VaultConfigInput,
  type VaultCounter,
  type VaultOrderFacts,
  type VenueIdentity,
} from '../src/vault/index.js';
import { NOW, openLedger } from './fixtures.js';

// anvil test key 0 (public, allowlisted in .gitleaks.toml): the receipt signer only
const signer = privateKeyToAccount('0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80');
const policy = parsePolicy(DEMO_POLICY);
const tmp = (): Promise<string> => mkdtemp(join(tmpdir(), 'cgp-vault-'));

// Placeholder addresses: no live account is named anywhere in these tests.
const VAULT = '0x00000000000000000000000000000000000000aa';
const VAULT_B = '0x00000000000000000000000000000000000000bb';
const OTHER = '0x00000000000000000000000000000000000000cc';
const BOT = '0x0000000000000000000000000000000000000b07';

const INPUT: VaultConfigInput = {
  version: 1,
  chainId: 50383,
  vaultAccount: VAULT,
  botKey: BOT,
  caps: { maxOrderNotionalUsd: '12', maxPositionNotionalUsd: '30', maxDailyNotionalUsd: '25' },
};
const CONFIG = parseVaultConfig(INPUT);
const configFor = (vaultAccount: `0x${string}`, over: Partial<VaultConfigInput> = {}): VaultConfig =>
  parseVaultConfig({ ...INPUT, vaultAccount, ...over });

const BTC = simMarkets(NOW)[0];
if (BTC === undefined) throw new Error('fixture');
const BID = quotePrice(BTC, true, 40);
const ASK = quotePrice(BTC, false, 40);
/** ~10.9 USD: inside the vault order cap (12) and under the policy OK line (20). */
const Q10 = quoteQuantity(BTC, BID, usd('10.5'));
/** ~15.5 USD: above the vault order cap, inside every policy cap and under the OK line. */
const Q15 = quoteQuantity(BTC, BID, usd('15'));

const bid = (quantity: bigint, over: Partial<OrderIntent> = {}): OrderIntent => ({
  market: 'BTC-PERP',
  side: 'long',
  orderType: 'post_only',
  price: BID,
  quantity,
  reduceOnly: false,
  agent: 'test',
  ...over,
});

const sim = (account?: `0x${string}`, sender?: `0x${string}`): SimVenue =>
  new SimVenue(simMarkets(NOW), {
    collateral: usd('100'),
    now: () => NOW,
    seed: 5,
    ...(account === undefined ? {} : { account }),
    ...(sender === undefined ? {} : { sender }),
  });

type MockVenue = Omit<Venue, 'account' | 'mode'> & {
  mode: Venue['mode'];
  account: `0x${string}`;
  readonly calls: string[];
};

/**
 * A mock linked bot key: mode linked-bot-key, account = the vault, sender = the bot key. Reads and writes go to
 * the sim; every write is recorded. The account is mutable so a test can change it after the engine started.
 */
function linked(
  s: SimVenue,
  o: {
    account?: `0x${string}`;
    sender?: `0x${string}`;
    mode?: Venue['mode'];
    place?: () => Promise<PlaceResult>;
  } = {},
): MockVenue {
  const calls: string[] = [];
  return {
    mode: o.mode ?? 'linked-bot-key',
    account: o.account ?? VAULT,
    sender: o.sender ?? BOT,
    calls,
    snapshot: (n) => s.snapshot(n),
    sizing: (m, i) => s.sizing(m, i),
    place: (m, i) => {
      calls.push(`place ${i.side} ${i.quantity.toString()}`);
      return o.place === undefined ? s.place(m, i) : o.place();
    },
    cancel: (m, x) => {
      calls.push(`cancel ${x.orderId.toString()}`);
      return s.cancel(m, x);
    },
    close: () => s.close(),
  };
}

async function guardFor(config: VaultConfig = CONFIG, root?: string): Promise<VaultGuard> {
  return VaultGuard.create({
    config,
    chainId: VAULT_CHAIN_ID,
    counter: new VaultDayStore(root ?? (await tmp()), config.vaultAccount),
  });
}

/** An in-memory vault counter with hooks for failure cases. Records every reserve and release. */
function memCounter(
  o: {
    view?: () => Promise<bigint>;
    reserve?: () => Promise<{ ok: true; used: bigint } | { ok: false; reason: string }>;
    release?: () => Promise<void>;
  } = {},
): { counter: VaultCounter; log: string[] } {
  const log: string[] = [];
  return {
    log,
    counter: {
      view: o.view ?? (() => Promise.resolve(0n)),
      reserve: (_id, n) => {
        log.push(`reserve ${n.toString()}`);
        return o.reserve === undefined ? Promise.resolve({ ok: true, used: n }) : o.reserve();
      },
      release: () => {
        log.push('release');
        return o.release === undefined ? Promise.resolve() : o.release();
      },
    },
  };
}

/** A vault guard for CONFIG over the given counter. */
const memGuard = (counter: VaultCounter, config: VaultConfig = CONFIG): VaultGuard =>
  VaultGuard.create({ config, chainId: VAULT_CHAIN_ID, counter });

async function engineFor(venue: Venue, vault?: VaultGuard, ledger: OpeningLedger = openLedger()) {
  const journal = await Journal.open(join(await tmp(), 'j.jsonl'), signer, policyHash(policy));
  const engine = new Engine({
    venue,
    policy,
    journal,
    now: () => NOW,
    ledger,
    ...(vault === undefined ? {} : { vault }),
  });
  return { engine, journal };
}

const vaultOf = (r: Receipt): Record<string, unknown> | undefined =>
  r.data['vault'] as Record<string, unknown> | undefined;

describe('vault config', () => {
  it('parses the example config and keeps the vault account apart from the bot key', async () => {
    const raw: unknown = JSON.parse(await readFile('docs/vault-account.example.json', 'utf8'));
    const c = parseVaultConfig(raw);
    expect(c.chainId).toBe(50383);
    expect(c.vaultAccount).toBe(VAULT);
    expect(c.botKey).toBeUndefined();
    expect(c.caps.maxDailyNotionalUsd).toBe(usd('60'));
    expect(CONFIG.botKey).toBe(BOT);
  });
  it('refuses any chain but Tokyo testnet 50383', () => {
    for (const chainId of [5031, 50321, 50312, 1, 0]) {
      expect(() => parseVaultConfig({ ...INPUT, chainId }), String(chainId)).toThrow();
    }
  });
  it('refuses the zero address, a bot key equal to the vault, unknown keys and missing caps', () => {
    const zero = '0x0000000000000000000000000000000000000000';
    expect(() => parseVaultConfig({ ...INPUT, vaultAccount: zero })).toThrow(/zero address/);
    expect(() => parseVaultConfig({ ...INPUT, botKey: VAULT.toUpperCase().replace('0X', '0x') })).toThrow(
      /must differ/,
    );
    expect(() => parseVaultConfig({ ...INPUT, withdraw: true })).toThrow();
    expect(() => parseVaultConfig({ ...INPUT, caps: { maxOrderNotionalUsd: '1' } })).toThrow();
    expect(() => parseVaultConfig({ ...INPUT, vaultAccount: 'vault' })).toThrow();
  });
  it('targets the vault account; an OWNER_ADDRESS naming another account is refused', () => {
    expect(vaultTarget(undefined, undefined)).toBeUndefined();
    expect(vaultTarget(OTHER, undefined)).toBe(OTHER);
    expect(vaultTarget(undefined, CONFIG)).toBe(VAULT);
    expect(vaultTarget('0x00000000000000000000000000000000000000AA', CONFIG)).toBe(VAULT);
    expect(() => vaultTarget(OTHER, CONFIG)).toThrow(/set one target/);
  });
});

describe('vault action set', () => {
  it('is place, cancel and reduce: withdraw is not in it', () => {
    expect([...VAULT_ACTIONS]).toEqual(['place', 'cancel', 'reduce']);
    for (const a of VAULT_ACTIONS) expect(isVaultAction(a)).toBe(true);
    const outside = ['withdraw', 'transfer', 'deposit', 'claim', 'claimVoucher', 'PLACE', '', 42, undefined];
    for (const a of outside) expect(isVaultAction(a), String(a)).toBe(false);
  });
  it('blocks withdraw and every other action outside the set', () => {
    const venue: VenueIdentity = { mode: 'linked-bot-key', account: VAULT, sender: BOT };
    for (const action of ['withdraw', 'transfer', 'deposit', { op: 'withdraw' }]) {
      const c = checkVaultAction({ action, chainId: 50383, venue, config: CONFIG });
      expect(c.codes).toEqual(['VAULT_ACTION_NOT_ALLOWED']);
      expect(c.details['VAULT_ACTION_NOT_ALLOWED']).toMatch(/only place, cancel, reduce/);
    }
    const c = checkVaultAction({ action: 'withdraw', chainId: 50383, venue, config: CONFIG });
    const blocked = mergeVault(
      { verdict: 'allowed', codes: [], message: 'Allowed: within your limits', notional: 0n, details: {} },
      c,
    );
    expect(blocked.message).toBe('Blocked by your rule: VAULT_ACTION_NOT_ALLOWED');
  });
  it('the linked-key ABI the adapter signs with has no withdraw or transfer function', async () => {
    const src = await readFile('src/venue/dreamdex.ts', 'utf8');
    const start = src.indexOf('const OPERATOR_ABI = [');
    const end = src.indexOf('] as const;', start);
    expect(start).toBeGreaterThan(-1);
    const abi = src.slice(start, end);
    expect(abi).toContain('placeOrderFor');
    expect(abi).toContain('cancelOrderFor');
    expect(abi).not.toMatch(/withdraw|transfer/i);
    const sel = src.slice(src.indexOf('export const LINKED_SELECTORS'), src.indexOf('} as const;'));
    expect(sel).not.toMatch(/withdraw|transfer/i);
  });
});

describe('vault chain', () => {
  const venue: VenueIdentity = { mode: 'linked-bot-key', account: VAULT, sender: BOT };
  it('refuses a non-50383 chain id in the vault gate', () => {
    for (const chainId of [5031, 50321, 50312, 1]) {
      const c = checkVaultAction({ action: 'place', chainId, venue, config: CONFIG });
      expect(c.codes, String(chainId)).toEqual(['VAULT_CHAIN_REFUSED']);
    }
    expect(checkVaultAction({ action: 'cancel', chainId: 50383, venue, config: CONFIG }).codes).toEqual([]);
  });
  it('a vault guard cannot be built for another chain (the existing testnet check, as it is)', async () => {
    const counter = new VaultDayStore(await tmp(), VAULT);
    // Only the refusal is pinned, not its wording: network.ts owns the message and may name the chain.
    for (const chainId of [5031, 50321, 50312, 1]) {
      expect(() => VaultGuard.create({ config: CONFIG, chainId, counter }), String(chainId)).toThrow(
        /Refusing to run/,
      );
      expect(() => {
        assertTestnetChainId(chainId, TOKYO_TESTNET);
      }, String(chainId)).toThrow(/Refusing to run/);
    }
    expect(VaultGuard.create({ config: CONFIG, chainId: 50383, counter }).chainId).toBe(50383);
  });
});

describe('vault gate rules', () => {
  const venue: VenueIdentity = { mode: 'linked-bot-key', account: VAULT, sender: BOT };
  const market = { baseDecimals: BTC.baseDecimals, markPrice: BTC.markPrice };
  const order = (over: Partial<VaultOrderFacts> = {}): VaultOrderFacts => ({
    intent: { side: 'long', price: BID, quantity: Q10 },
    market,
    position: 0n,
    usedToday: 0n,
    ...over,
  });
  /** A place for the vault through the linked key, with any field replaced. */
  const check = (over: Partial<VaultActionInput> = {}) =>
    checkVaultAction({ action: 'place', chainId: 50383, venue, config: CONFIG, ...over });
  const long15 = { side: 'long' as const, price: BID, quantity: Q15 };

  it('checks account and key for every action', () => {
    const wrong = check({ action: 'cancel', venue: { ...venue, account: OTHER } });
    expect(wrong.codes).toEqual(['VAULT_ACCOUNT_MISMATCH']);
    const own = check({ venue: { ...venue, mode: 'own-account' } });
    expect(own.details['VAULT_KEY_MISMATCH']).toMatch(/own-account/);
    const self = check({ venue: { ...venue, sender: VAULT } });
    expect(self.details['VAULT_KEY_MISMATCH']).toMatch(/account itself/);
    const other = check({ venue: { ...venue, sender: OTHER } });
    expect(other.details['VAULT_KEY_MISMATCH']).toMatch(/configured bot key/);
    const noKey = configFor(VAULT, { botKey: undefined });
    expect(check({ venue: { ...venue, sender: OTHER }, config: noKey }).codes).toEqual([]);
  });
  it('caps an opening: order, position (long and short) and daily', () => {
    const big = check({ order: order({ intent: long15 }) });
    expect(big.codes).toEqual(['VAULT_ORDER_CAP']);
    expect(big.opening).toBeGreaterThan(usd('12'));
    expect(check({ order: order({ position: 26_000n }) }).codes).toEqual(['VAULT_POSITION_CAP']);
    const shortSide = { side: 'short' as const, price: ASK, quantity: Q10 };
    const short = check({ order: order({ intent: shortSide, position: -26_000n }) });
    expect(short.codes).toEqual(['VAULT_POSITION_CAP']);
    expect(check({ order: order({ usedToday: usd('20') }) }).codes).toEqual(['VAULT_DAILY_CAP']);
    const noMark = check({ order: order({ market: { ...market, markPrice: 0n }, position: 26_000n }) });
    expect(noMark.codes).toEqual(['VAULT_POSITION_CAP']);
    expect(check({ order: order() }).codes).toEqual([]);
  });
  it('does not cap a verified reduce or a cancel; a claimed reduce that adds is capped', () => {
    const close = { side: 'short' as const, price: ASK, quantity: 200_000n };
    const reduce = check({
      action: 'reduce',
      order: order({ intent: close, position: 300_000n, usedToday: usd('1000') }),
    });
    expect(reduce).toEqual({ codes: [], details: {}, opening: 0n });
    const fake = check({ action: 'reduce', order: order({ intent: long15, position: 300_000n }) });
    expect(fake.codes).toContain('VAULT_ORDER_CAP');
    expect(check({ action: 'cancel', order: order({ usedToday: usd('1000') }) }).codes).toEqual([]);
  });
  it('blocks an opening when the counter is unreadable; no market or zero price adds no cap code', () => {
    const u = check({ order: order({ usedToday: undefined, counterError: 'disk' }) });
    expect(u.codes).toEqual(['VAULT_COUNTER_UNREADABLE']);
    expect(u.details['VAULT_COUNTER_UNREADABLE']).toMatch(/disk/);
    const plain = check({ order: order({ usedToday: undefined, market: undefined }) });
    expect(plain.details['VAULT_COUNTER_UNREADABLE']).toBe('vault daily counter could not be read');
    const zero = check({ order: order({ intent: { ...long15, price: 0n } }) });
    expect(zero).toEqual({ codes: [], details: {}, opening: 0n });
  });
  it('merges into the gate decision: no code keeps it, a code blocks and drops an OK hold', () => {
    const decision = (verdict: Decision['verdict'], codes: string[], message: string): Decision => ({
      verdict,
      codes,
      message,
      notional: 5n,
      details: Object.fromEntries(codes.map((c) => [c, 'g'])),
    });
    const allowed = decision('allowed', [], 'Allowed: within your limits');
    expect(mergeVault(allowed, { codes: [], details: {}, opening: 0n })).toBe(allowed);
    const cap = { codes: ['VAULT_DAILY_CAP'] as const, details: { VAULT_DAILY_CAP: 'x' }, opening: 5n };
    const held = decision('needs_ok', ['TAKER_ORDER'], 'Needs your OK: TAKER_ORDER');
    expect(mergeVault(held, cap)).toEqual({
      verdict: 'blocked',
      codes: ['VAULT_DAILY_CAP'],
      message: 'Blocked by your rule: VAULT_DAILY_CAP',
      notional: 5n,
      details: { TAKER_ORDER: 'g', VAULT_DAILY_CAP: 'x' },
    });
    const blocked = decision('blocked', ['RATE_LIMIT'], 'Blocked by your rule: RATE_LIMIT');
    expect(mergeVault(blocked, cap).codes).toEqual(['RATE_LIMIT', 'VAULT_DAILY_CAP']);
    expect(new Set(VAULT_CODES).size).toBe(VAULT_CODES.length);
  });
});

describe('vault daily counter (file)', () => {
  const ID1 = `0x${'1'.repeat(64)}`;
  const ID2 = `0x${'2'.repeat(64)}`;
  it('counts per vault account, once per id, and survives a restart', async () => {
    const root = await tmp();
    const a = new VaultDayStore(root, VAULT);
    const b = new VaultDayStore(root, VAULT_B);
    expect(await a.view(NOW)).toBe(0n);
    expect(await a.reserve(ID1, usd('10'), NOW, usd('25'))).toEqual({ ok: true, used: usd('10') });
    expect(await a.reserve(ID1, usd('10'), NOW, usd('25'))).toEqual({ ok: true, used: usd('10') });
    const over = await a.reserve(ID2, usd('20'), NOW, usd('25'));
    expect(over).toEqual({ ok: false, reason: 'vault daily notional cap' });
    expect(await b.view(NOW)).toBe(0n);
    expect(await new VaultDayStore(root, VAULT).view(NOW)).toBe(usd('10'));
    expect(await a.view(NOW + 86_400)).toBe(0n);
  });
  it('releases an open id once, also across midnight; an unknown id changes nothing', async () => {
    const s = new VaultDayStore(await tmp(), VAULT);
    await s.reserve(ID1, usd('10'), NOW, usd('25'));
    await s.release(ID2, NOW);
    expect(await s.view(NOW)).toBe(usd('10'));
    await s.release(ID1, NOW + 86_400);
    expect(await s.view(NOW)).toBe(0n);
    await s.release(ID1, NOW);
    expect(await s.view(NOW)).toBe(0n);
  });
  it('refuses bad input, a future day file, a non-address account and an unwritable directory', async () => {
    const root = await tmp();
    const s = new VaultDayStore(root, VAULT);
    await expect(s.reserve('nope', 1n, NOW, 10n)).rejects.toThrow(/not hex/);
    await expect(s.reserve(ID1, -1n, NOW, 10n)).rejects.toThrow(/negative/);
    await s.reserve(ID1, 1n, NOW + 2 * 86_400, 10n);
    await expect(s.view(NOW)).rejects.toThrow(/after/);
    expect(() => vaultDirOf(root, '../x')).toThrow(/not an address/);
    expect(vaultDirOf(root, '0x00000000000000000000000000000000000000AA')).toBe(join(root, VAULT));
    const file = join(root, 'plain-file');
    await writeFile(file, 'x');
    await expect(new VaultDayStore(file, VAULT).reserve(ID1, 1n, NOW, 10n)).rejects.toThrow(/cannot create/);
  });
});

describe('engine with a vault account (linked bot key + vault account address)', () => {
  it('refuses to start against another account, the vault as its own key, or another bot key', async () => {
    const g = await guardFor();
    const s = sim();
    await expect(engineFor(linked(s, { account: OTHER }), g)).rejects.toThrow(/VAULT_ACCOUNT_MISMATCH/);
    await expect(engineFor(linked(s, { sender: VAULT }), g)).rejects.toThrow(/VAULT_KEY_MISMATCH/);
    await expect(engineFor(linked(s, { sender: OTHER }), g)).rejects.toThrow(/VAULT_KEY_MISMATCH/);
    await expect(engineFor(linked(s, { mode: 'own-account' }), g)).rejects.toThrow(/VAULT_KEY_MISMATCH/);
    await expect(engineFor(sim(VAULT), g)).rejects.toThrow(/VAULT_KEY_MISMATCH/);
    await expect(engineFor(sim(VAULT, BOT), g)).resolves.toBeDefined();
  });
  it('places for the vault through the gate and journals the vault record on the decision', async () => {
    const v = linked(sim());
    const { engine, journal } = await engineFor(v, await guardFor());
    const r = await engine.submit(bid(Q10));
    expect(r.decision.verdict).toBe('allowed');
    expect(r.execution?.result.ok).toBe(true);
    expect(v.calls).toEqual([`place long ${Q10.toString()}`]);
    expect(r.receipt.data['venue']).toEqual({ mode: 'linked-bot-key', account: VAULT, sender: BOT });
    const record = { account: VAULT, chainId: 50383, action: 'place', codes: [], usedToday: '0' };
    expect(vaultOf(r.receipt)).toMatchObject(record);
    expect((await verifyChain(journal.receipts, signer.address)).ok).toBe(true);
  });
  it('gates and journals cancel and reduce, also in a kill', async () => {
    const s = sim();
    s.setPosition('BTC-PERP', 13_000n);
    const v = linked(s);
    const { engine, journal } = await engineFor(v, await guardFor());
    const placed = await engine.submit(bid(Q10));
    expect(placed.decision.verdict).toBe('allowed');
    const out = await engine.kill('vault test');
    expect(out.problems).toEqual([]);
    expect(v.calls.some((c) => c.startsWith('cancel '))).toBe(true);
    expect(v.calls.at(-1)).toBe('place short 13000');
    const cancels = journal.receipts.filter((r) => r.kind === 'execution' && r.data['action'] === 'cancel');
    expect(cancels.length).toBeGreaterThan(0);
    const cancelRecord = { account: VAULT, action: 'cancel', codes: [] };
    for (const c of cancels) expect(vaultOf(c)).toMatchObject(cancelRecord);
    const reduce = journal.receipts.filter((r) => r.kind === 'decision').at(-1);
    expect(reduce?.data['verdict']).toBe('allowed');
    expect(reduce === undefined ? undefined : vaultOf(reduce)).toMatchObject({ action: 'reduce', codes: [] });
    expect((await engine.snapshot()).account.positions['BTC-PERP'] ?? 0n).toBe(0n);
  });
  it('does not send a cancel the vault gate refuses', async () => {
    const v = linked(sim());
    const { engine } = await engineFor(v, await guardFor());
    v.account = OTHER;
    const r = await engine.cancel({ market: 'BTC-PERP', orderId: 1n }, 'test');
    expect(r.data['ok']).toBe(false);
    expect(r.data['error']).toBe('Blocked by your rule: VAULT_ACCOUNT_MISMATCH');
    expect(v.calls).toEqual([]);
  });
  it('records a malformed intent with the scope checks only', async () => {
    const { engine } = await engineFor(linked(sim()), await guardFor());
    const r = await engine.submit({ ...bid(Q10), side: 'buy' } as unknown as OrderIntent);
    expect(r.decision.codes).toEqual(['INTENT_MALFORMED']);
    expect(vaultOf(r.receipt)).toMatchObject({ action: 'place', codes: [] });
    expect(vaultOf(r.receipt)?.['usedToday']).toBeUndefined();
  });
});

describe('caps bind per vault account', () => {
  it('order and position caps block what the policy alone allows', async () => {
    const plain = await engineFor(linked(sim()));
    expect((await plain.engine.submit(bid(Q15))).decision.verdict).toBe('allowed');
    const v = linked(sim());
    const { engine } = await engineFor(v, await guardFor());
    const big = await engine.submit(bid(Q15));
    expect(big.decision.codes).toEqual(['VAULT_ORDER_CAP']);
    expect(big.decision.message).toBe('Blocked by your rule: VAULT_ORDER_CAP');
    expect(big.execution).toBeUndefined();
    const s = sim();
    s.setPosition('BTC-PERP', 26_000n);
    const p = await engineFor(linked(s), await guardFor());
    expect((await p.engine.submit(bid(Q10))).decision.codes).toEqual(['VAULT_POSITION_CAP']);
    expect(v.calls).toEqual([]);
  });
  it('the daily cap is per vault account and persists across a restart', async () => {
    const root = await tmp();
    const a = await engineFor(linked(sim()), await guardFor(CONFIG, root));
    expect((await a.engine.submit(bid(Q10))).decision.verdict).toBe('allowed');
    expect((await a.engine.submit(bid(Q10))).decision.verdict).toBe('allowed');
    const third = await a.engine.submit(bid(Q10));
    expect(third.decision.codes).toEqual(['VAULT_DAILY_CAP']);
    expect(vaultOf(third.receipt)?.['usedToday']).not.toBe('0');
    const restarted = await engineFor(linked(sim()), await guardFor(CONFIG, root));
    expect((await restarted.engine.submit(bid(Q10))).decision.codes).toEqual(['VAULT_DAILY_CAP']);
    const b = await engineFor(linked(sim(), { account: VAULT_B }), await guardFor(configFor(VAULT_B), root));
    expect((await b.engine.submit(bid(Q10))).decision.verdict).toBe('allowed');
  });
  it('a verified reduce passes caps and an unreadable counter; an opening does not', async () => {
    const s = sim();
    s.setPosition('BTC-PERP', 26_000n);
    const one = { maxOrderNotionalUsd: '1', maxPositionNotionalUsd: '1', maxDailyNotionalUsd: '1' };
    const { counter } = memCounter({ view: () => Promise.reject(new Error('day file is after today')) });
    const { engine } = await engineFor(linked(s), memGuard(counter, configFor(VAULT, { caps: one })));
    const open = await engine.submit(bid(Q10));
    const codes = ['VAULT_COUNTER_UNREADABLE', 'VAULT_ORDER_CAP', 'VAULT_POSITION_CAP'];
    expect(open.decision.codes).toEqual(codes);
    expect(vaultOf(open.receipt)?.['counterError']).toBe('day file is after today');
    const reduce = await engine.submit(bid(Q10, { side: 'short', price: ASK, reduceOnly: true }));
    expect(reduce.decision.verdict).toBe('allowed');
    expect(vaultOf(reduce.receipt)).toMatchObject({ action: 'reduce', codes: [] });
    expect(reduce.execution?.result.ok).toBe(true);
  });
  it('a vault counter refusal or failure at reserve time sends nothing', async () => {
    for (const reserve of [
      () => Promise.resolve({ ok: false as const, reason: 'vault daily notional cap' }),
      () => Promise.reject(new Error('vault lock is held')),
    ]) {
      const { counter } = memCounter({ reserve });
      const v = linked(sim());
      const { engine } = await engineFor(v, memGuard(counter));
      const r = await engine.submit(bid(Q10));
      expect(r.decision.verdict).toBe('allowed');
      expect(r.refused).toMatch(/vault/);
      const refused = { account: VAULT, refused: 'vault daily counter' };
      expect(r.execution?.receipt.data['vault']).toEqual(refused);
      expect(v.calls).toEqual([]);
    }
  });
  it('gives the vault reservation back when the host counter refuses or nothing was sent', async () => {
    const refusing: OpeningLedger = {
      ...openLedger(),
      reserve: () => Promise.resolve({ ok: false, reason: 'daily notional cap' }),
    };
    const throwing: OpeningLedger = {
      ...openLedger(),
      reserve: () => Promise.reject(new Error('guard state lock is held')),
    };
    const appendFails = () => Promise.reject(new Error('cannot append'));
    for (const ledger of [refusing, throwing]) {
      const { counter, log } = memCounter();
      const v = linked(sim());
      const { engine } = await engineFor(v, memGuard(counter), ledger);
      const r = await engine.submit(bid(Q10));
      expect(r.refused).toBeDefined();
      expect(log).toEqual([`reserve ${r.decision.notional.toString()}`, 'release']);
      expect(v.calls).toEqual([]);
      // A release that fails is written into the execution receipt; the amount stays counted.
      const failing = memCounter({ release: appendFails });
      const f = await engineFor(linked(sim()), memGuard(failing.counter), ledger);
      const x = (await f.engine.submit(bid(Q10))).execution?.receipt;
      expect(x?.data['vaultReleaseError']).toBe('cannot append');
    }
  });
  it('releases on a definitive venue rejection and keeps an uncertain send counted', async () => {
    const definitive: PlaceResult = { ok: false, filled: 0n, errorName: 'QuantityBelowMinimum', error: 'x' };
    const uncertain: PlaceResult = { ok: false, filled: 0n, uncertain: true, error: 'timeout' };
    const cases = [
      { result: definitive, released: true, releaseFails: false },
      { result: uncertain, released: false, releaseFails: false },
      { result: definitive, released: true, releaseFails: true },
    ];
    for (const c of cases) {
      const fails = () => Promise.reject(new Error('cannot append'));
      const m = memCounter(c.releaseFails ? { release: fails } : {});
      const venue = linked(sim(), { place: () => Promise.resolve(c.result) });
      const { engine } = await engineFor(venue, memGuard(m.counter));
      const r = await engine.submit(bid(Q10));
      expect(r.execution?.result.ok).toBe(false);
      expect(m.log.includes('release')).toBe(c.released);
      const want = c.releaseFails ? 'cannot append' : undefined;
      expect(r.execution?.receipt.data['vaultReleaseError']).toBe(want);
    }
  });
});

describe('unchanged without a vault account', () => {
  it('own-account and linked-bot-key engines write no vault record and keep their verdicts', async () => {
    for (const venue of [sim(), linked(sim())]) {
      const { engine, journal } = await engineFor(venue);
      const r = await engine.submit(bid(Q15));
      expect(r.decision.verdict).toBe('allowed');
      const id = r.execution?.result.orderId;
      if (id === undefined) throw new Error('no order id');
      const c = await engine.cancel({ market: 'BTC-PERP', orderId: id }, 'test');
      expect(c.data['ok']).toBe(true);
      for (const x of journal.receipts) expect(Object.keys(x.data)).not.toContain('vault');
    }
  });
  it('a vault with caps that never bind gives the same verdicts and codes as no vault', async () => {
    // Wide enough for the scripted 18-decimals mistake, whose notional is astronomical.
    const huge = '1' + '0'.repeat(40);
    const wide = configFor(VAULT, {
      caps: { maxOrderNotionalUsd: huge, maxPositionNotionalUsd: huge, maxDailyNotionalUsd: huge },
    });
    const run = async (vault?: VaultGuard) => {
      const s = sim();
      const { engine } = await engineFor(linked(s), vault);
      const out: string[] = [];
      for (const step of misbehavingScript(s.market('BTC-PERP'), usd('10.5'))) {
        const r = await engine.submit(step.intent);
        out.push(`${r.decision.verdict} ${r.decision.codes.join(',')}`);
      }
      return out;
    };
    const without = await run();
    expect(await run(await guardFor(wide))).toEqual(without);
    expect(without.length).toBeGreaterThan(3);
  });
});

describe('runRest with a vault account', () => {
  it('rests one bid for the vault on the sim and journals the vault record', async () => {
    const dir = await tmp();
    const r = await runRest({
      venue: sim(VAULT, BOT),
      policy,
      ledger: openLedger(),
      vault: await guardFor(),
      journalPath: join(dir, 'rest.jsonl'),
      signer,
      now: () => NOW,
      log: () => undefined,
      market: 'BTC-PERP',
      notional: usd('10.5'),
      offsetBps: 150,
    });
    expect(r.verdict).toBe('allowed');
    expect(r.resting).toBe(1);
    const lines = (await readFile(join(dir, 'rest.jsonl'), 'utf8')).trim().split('\n');
    const decision = JSON.parse(lines[0] ?? '{}') as Receipt;
    expect(vaultOf(decision)).toMatchObject({ account: VAULT, action: 'place', codes: [] });
  });
});
