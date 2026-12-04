// A send that fails must end in a result, not in a throw. Before a signature exists the result says that
// nothing was signed. Once a signature exists it is never dropped: the result carries it, the engine keeps
// the order counted, and a kill-switch flatten goes on to the next cancel and to the reduces.
// No network and no real key: an in-memory RPC, fixtures, and a seed made from a label.
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { privateKeyToAccount } from 'viem/accounts';
import { describe, expect, it } from 'vitest';

import { SolanaRpcError, type SignatureStatus } from '../src/chain/solana/rpc.js';
import { GuardedSender } from '../src/chain/solana/sender.js';
import { signerFromSeed, type DelegateSigner } from '../src/chain/solana/signer.js';
import type { GuardExpectation } from '../src/chain/solana/txguard.js';
import { encodeCancelOrder, VELOCITY_PROGRAM_ID } from '../src/chain/solana/velocity-ix.js';
import { buildOrderMessage } from '../src/chain/solana/velocity-tx.js';
import { Engine } from '../src/engine/engine.js';
import { policyHash } from '../src/gate/policy.js';
import type { OrderIntent } from '../src/gate/types.js';
import { Journal } from '../src/receipts/journal.js';
import {
  VelocityVenue,
  type BuildInput,
  type SendResult,
  type VelocityOpenOrder,
  type VelocitySender,
} from '../src/venue/velocity.js';
import { NOW, openLedger } from './fixtures.js';
import { healthPolicy, ONE_SOL, USD } from './fixtures/solana/market.js';
import { FakeRpc } from './fixtures/solana/rpc.js';
import { ADDR, FixtureReader, FixtureSender, SOLANA_ON, userView } from './fixtures/solana/velocity.js';
import { b58, cat, key } from './fixtures/solana/wire.js';

// anvil test key 0 (public, allowlisted in .gitleaks.toml): signs receipts only
const receiptSigner = privateKeyToAccount(
  '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80',
);

/** A node that takes the bytes and then fails the call, names another signature, or fails status reads. */
class FlakyRpc extends FakeRpc {
  sendFails: Error | undefined;
  echo: string | undefined;
  /** What the next status reads give; an Error is a read that fails. Empty: the fixture's own answer. */
  statusScript: (Error | SignatureStatus | undefined)[] = [];

  override async sendTransaction(wire: Uint8Array): Promise<string> {
    if (this.sendFails !== undefined) {
      this.calls.push('sendTransaction');
      this.sent.push(wire);
      throw this.sendFails;
    }
    const real = await super.sendTransaction(wire);
    return this.echo ?? real;
  }

  override getSignatureStatus(): Promise<SignatureStatus | undefined> {
    if (this.statusScript.length === 0) return super.getSignatureStatus();
    this.calls.push('getSignatureStatus');
    const next = this.statusScript.shift();
    return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
  }
}

/** A sender on fixtures whose steps can be made to fail. */
class TroubleSender extends FixtureSender {
  /** Blockhash reads that fail before the next one works. */
  blockhashFailures = 0;
  /** Returned next to the signature, as from a node that did not take the send. */
  sendError: string | undefined;
  /** Thrown by signAndSend or confirm, as from a sender that breaks its own promise not to throw. */
  throwOnSend: Error | undefined;
  throwOnConfirm: Error | undefined;

  override latestBlockhash(): Promise<string> {
    if (this.blockhashFailures === 0) return super.latestBlockhash();
    this.blockhashFailures -= 1;
    this.blockhashCalls += 1;
    return Promise.reject(new Error('getLatestBlockhash: HTTP 429'));
  }

  override async signAndSend(
    message: Uint8Array,
    expectation: GuardExpectation,
    what: string,
  ): Promise<SendResult> {
    if (this.throwOnSend !== undefined) throw this.throwOnSend;
    const r = await super.signAndSend(message, expectation, what);
    return r.sent && this.sendError !== undefined ? { ...r, sendError: this.sendError } : r;
  }

  override confirm(): Promise<{ ok: boolean; error?: string }> {
    return this.throwOnConfirm === undefined ? super.confirm() : Promise.reject(this.throwOnConfirm);
  }
}

const delegateSigner = (): DelegateSigner => signerFromSeed(key('delegate-seed'));

/** The signature id of the n-th transaction the node was handed: base58 of its 64 signature bytes. */
const idOf = (rpc: FakeRpc, n = 0): string => b58((rpc.sent[n] ?? new Uint8Array(65)).subarray(1, 65));

function senderRig(over: { signer?: DelegateSigner; attempts?: number; maxReadFailures?: number } = {}) {
  const signer = over.signer ?? delegateSigner();
  const rpc = new FlakyRpc();
  const sender = new GuardedSender({
    env: SOLANA_ON,
    rpc,
    signer,
    confirm: () => Promise.resolve(true),
    attempts: over.attempts ?? 5,
    ...(over.maxReadFailures === undefined ? {} : { maxReadFailures: over.maxReadFailures }),
    sleep: () => Promise.resolve(),
  });
  const accounts = {
    programId: VELOCITY_PROGRAM_ID,
    state: b58(key('state')),
    user: b58(key('user-account')),
    delegate: signer.address,
    remaining: [b58(key('oracle')), b58(key('perp-market'))],
  };
  const expectation: GuardExpectation = {
    accounts,
    action: { kind: 'cancel', orderId: 7 },
    recentBlockhash: rpc.blockhash,
  };
  const message = buildOrderMessage({
    payer: signer.address,
    programId: accounts.programId,
    state: accounts.state,
    user: accounts.user,
    remaining: accounts.remaining,
    recentBlockhash: rpc.blockhash,
    data: encodeCancelOrder(7),
  });
  return { rpc, sender, expectation, message };
}

describe('guarded sender: once a signature exists nothing throws', () => {
  it('a node that refuses the send: the result carries the signature made here and the refusal', async () => {
    const { rpc, sender, expectation, message } = senderRig();
    const refusal = 'sendTransaction: Transaction simulation failed: custom program error: 0x1788';
    rpc.sendFails = new SolanaRpcError(refusal);
    const r = await sender.signAndSend(message, expectation, 'cancel order 7 on SOL-PERP');
    expect(rpc.sent).toHaveLength(1);
    expect(r).toEqual({ sent: true, signature: idOf(rpc), sendError: refusal });
  });

  it('a send that fails on the way (HTTP 429, a timeout) is the same: signed, reported, not thrown', async () => {
    for (const failure of [
      new SolanaRpcError('sendTransaction: HTTP 429'),
      new Error('The operation was aborted due to timeout'),
    ]) {
      const { rpc, sender, expectation, message } = senderRig();
      rpc.sendFails = failure;
      const r = await sender.signAndSend(message, expectation, 'x');
      expect(r).toEqual({ sent: true, signature: idOf(rpc), sendError: failure.message });
    }
  });

  it('names the signature it made, not the one the node answers with', async () => {
    const { rpc, sender, expectation, message } = senderRig();
    rpc.echo = b58(cat(key('another-signature-1'), key('another-signature-2')));
    const r = await sender.signAndSend(message, expectation, 'x');
    if (!r.sent) throw new Error(r.reason);
    expect(r.signature).toBe(idOf(rpc));
    expect(r.signature).not.toBe(rpc.echo);
    expect(r.sendError).toContain(rpc.echo);
  });

  it('keeps a long answer from the node short in the result', async () => {
    const { rpc, sender, expectation, message } = senderRig();
    rpc.echo = 'x'.repeat(5000);
    const r = await sender.signAndSend(message, expectation, 'x');
    if (!r.sent) throw new Error(r.reason);
    expect(r.signature).toBe(idOf(rpc));
    expect(r.sendError).toContain('another signature');
    expect((r.sendError ?? '').length).toBeLessThan(200);
  });

  it('a clean send carries no send error', async () => {
    const { rpc, sender, expectation, message } = senderRig();
    const r = await sender.signAndSend(message, expectation, 'x');
    expect(r).toEqual({ sent: true, signature: idOf(rpc) });
    expect('sendError' in r).toBe(false);
  });

  it('a signer that fails: not sent, with the reason, and the node never sees a byte', async () => {
    const good = delegateSigner();
    const broken: DelegateSigner = {
      address: good.address,
      sign: () => {
        throw new Error('the key could not be used');
      },
    };
    const { rpc, sender, expectation, message } = senderRig({ signer: broken });
    const r = await sender.signAndSend(message, expectation, 'x');
    expect(r).toEqual({
      sent: false,
      reason: expect.stringContaining('the key could not be used') as unknown,
    });
    expect(rpc.sent).toEqual([]);
    expect(rpc.calls).not.toContain('sendTransaction');
  });

  it('a status read that fails is a read that saw nothing: a later one can still confirm', async () => {
    const { rpc, sender } = senderRig();
    rpc.statusScript = [new SolanaRpcError('getSignatureStatuses: HTTP 429'), undefined, { confirmed: true }];
    expect(await sender.confirm('sig')).toEqual({ ok: true });
    expect(rpc.calls.filter((c) => c === 'getSignatureStatus')).toHaveLength(3);
  });

  it('gives up after three failed status reads in a row, and says the transaction may still land', async () => {
    const { rpc, sender } = senderRig({ attempts: 30 });
    rpc.statusScript = Array.from({ length: 30 }, () => new SolanaRpcError('getSignatureStatuses: HTTP 503'));
    const r = await sender.confirm('sig');
    expect(r.ok).toBe(false);
    expect(r.error).toContain('getSignatureStatuses: HTTP 503');
    expect(r.error).toContain('it may still land');
    // a dead node costs three reads, not thirty timeouts
    expect(rpc.calls.filter((c) => c === 'getSignatureStatus')).toHaveLength(3);
  });

  it('the number of failed reads in a row it gives up after can be set', async () => {
    const { rpc, sender } = senderRig({ attempts: 30, maxReadFailures: 1 });
    rpc.statusScript = [undefined, new SolanaRpcError('getSignatureStatuses: HTTP 503'), { confirmed: true }];
    const r = await sender.confirm('sig');
    expect(r.ok).toBe(false);
    expect(r.error).toContain('it may still land');
    expect(rpc.calls.filter((c) => c === 'getSignatureStatus')).toHaveLength(2);
  });

  it('failed reads that are not in a row do not end the wait early, and the last one is named', async () => {
    const { rpc, sender } = senderRig({ attempts: 5 });
    const down = (): Error => new SolanaRpcError('getSignatureStatuses: HTTP 502');
    rpc.statusScript = [down(), undefined, down(), down(), undefined];
    const r = await sender.confirm('sig');
    expect(r.ok).toBe(false);
    expect(r.error).toContain('not confirmed after 5 status reads');
    expect(r.error).toContain('getSignatureStatuses: HTTP 502');
    expect(r.error).toContain('it may still land');
    expect(rpc.calls.filter((c) => c === 'getSignatureStatus')).toHaveLength(5);
  });

  it('an on-chain failure seen after a failed read is still reported as one', async () => {
    const { rpc, sender } = senderRig();
    rpc.statusScript = [
      new SolanaRpcError('getSignatureStatuses: HTTP 429'),
      { confirmed: false, error: '{"InstructionError":[0,"Custom"]}' },
    ];
    const r = await sender.confirm('sig');
    expect(r.ok).toBe(false);
    expect(r.error).toContain('failed on chain');
  });
});

const bid = (over: Partial<OrderIntent> = {}): OrderIntent => ({
  market: 'SOL-PERP',
  side: 'long',
  orderType: 'post_only',
  price: 99n * USD,
  quantity: ONE_SOL / 10n,
  reduceOnly: false,
  agent: 'test',
  ...over,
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

async function venueRig(
  over: { reader?: FixtureReader; sender?: VelocitySender; build?: (i: BuildInput) => Uint8Array } = {},
) {
  const reader = over.reader ?? new FixtureReader();
  const sender = over.sender ?? new FixtureSender();
  const venue = await VelocityVenue.create({
    env: SOLANA_ON,
    reader,
    sender,
    userAccount: ADDR.user,
    now: () => NOW,
    ...(over.build === undefined ? {} : { build: over.build }),
  });
  const market = (await venue.snapshot(['SOL-PERP'])).markets['SOL-PERP'];
  if (market === undefined) throw new Error('no market');
  return { reader, venue, market };
}

const NOT_SENT = {
  ok: false,
  filled: 0n,
  errorName: 'NotSent',
  error: expect.stringContaining('nothing was signed') as unknown,
};

describe('Velocity adapter, place: a failure is a result', () => {
  it('the account cannot be read: nothing is signed, and the result says so', async () => {
    const sender = new FixtureSender();
    const { venue, reader, market } = await venueRig({ sender });
    reader.failNext = 'user';
    const r = await venue.place(market, bid());
    expect(r).toEqual(NOT_SENT);
    expect(r.error).toContain('fixture: user failed');
    expect(sender.sent).toEqual([]);
    expect(sender.blockhashCalls).toBe(0);
  });

  it('the markets cannot be read: nothing is signed', async () => {
    const sender = new FixtureSender();
    const { venue, reader, market } = await venueRig({ sender });
    reader.failNext = 'markets';
    expect(await venue.place(market, bid())).toEqual(NOT_SENT);
    expect(sender.sent).toEqual([]);
  });

  it('no recent blockhash: nothing is signed', async () => {
    const sender = new TroubleSender();
    const { venue, market } = await venueRig({ sender });
    sender.blockhashFailures = 1;
    const r = await venue.place(market, bid());
    expect(r).toEqual(NOT_SENT);
    expect(r.error).toContain('getLatestBlockhash: HTTP 429');
    expect(sender.sent).toEqual([]);
    // the next order goes through as usual
    expect((await venue.place(market, bid())).ok).toBe(true);
  });

  it('a message builder that throws: nothing is signed', async () => {
    const sender = new FixtureSender();
    const { venue, market } = await venueRig({
      sender,
      build: () => {
        throw new Error('the builder broke');
      },
    });
    const r = await venue.place(market, bid());
    expect(r).toEqual(NOT_SENT);
    expect(r.error).toContain('the builder broke');
    expect(sender.sent).toEqual([]);
  });

  it('signed, the node did not take it and it never showed up: uncertain, with the signature and both reasons', async () => {
    const sender = new TroubleSender();
    const { venue, market } = await venueRig({ sender });
    sender.sendError = 'sendTransaction: HTTP 429';
    sender.confirmResult = { ok: false, error: 'not confirmed after 30 status reads; it may still land' };
    const r = await venue.place(market, bid());
    expect(r).toMatchObject({ ok: false, txHash: b58(key('signature-1')), filled: 0n, uncertain: true });
    expect(r.error).toContain('sendTransaction: HTTP 429');
    expect(r.error).toContain('not confirmed after 30 status reads; it may still land');
    expect(sender.sent).toHaveLength(1);
  });

  it('signed, the send call failed, but the transaction landed: it is a sent order', async () => {
    const sender = new TroubleSender();
    const { venue, reader, market } = await venueRig({ sender });
    sender.sendError = 'sendTransaction: fetch failed';
    sender.onSend = () => {
      reader.userNow = userView({ nextOrderId: 8, openOrders: [resting(7)] });
    };
    const r = await venue.place(market, bid());
    expect(r).toEqual({ ok: true, txHash: b58(key('signature-1')), orderId: 7n, filled: 0n });
  });

  it('a sender that throws: uncertain, because it is not known whether anything was signed', async () => {
    const sender = new TroubleSender();
    const { venue, market } = await venueRig({ sender });
    sender.throwOnSend = new Error('socket hang up');
    const r = await venue.place(market, bid());
    expect(r).toEqual({
      ok: false,
      filled: 0n,
      error: expect.stringContaining('socket hang up') as unknown,
      uncertain: true,
    });
  });

  it('a status check that throws: uncertain, with the signature', async () => {
    const sender = new TroubleSender();
    const { venue, market } = await venueRig({ sender });
    sender.throwOnConfirm = new Error('getSignatureStatuses: HTTP 502');
    const r = await venue.place(market, bid());
    expect(r).toMatchObject({ ok: false, txHash: b58(key('signature-1')), filled: 0n, uncertain: true });
    expect(r.error).toContain('getSignatureStatuses: HTTP 502');
  });
});

describe('Velocity adapter, cancel: a failure is a result', () => {
  const order = { market: 'SOL-PERP', orderId: 7n };

  it('the account cannot be read, or there is no blockhash: nothing is signed', async () => {
    const sender = new TroubleSender();
    const { venue, reader, market } = await venueRig({ sender });
    reader.failNext = 'user';
    const unread = await venue.cancel(market, order);
    expect(unread).toEqual({ ok: false, error: expect.stringContaining('nothing was signed') as unknown });
    expect(unread.error).toContain('fixture: user failed');
    sender.blockhashFailures = 1;
    const stale = await venue.cancel(market, order);
    expect(stale).toEqual({ ok: false, error: expect.stringContaining('nothing was signed') as unknown });
    expect(stale.error).toContain('getLatestBlockhash: HTTP 429');
    expect(sender.sent).toEqual([]);
  });

  it('signed and then not confirmed: failed, with the signature and both reasons', async () => {
    const sender = new TroubleSender();
    const { venue, market } = await venueRig({ sender });
    sender.sendError = 'sendTransaction: Transaction simulation failed';
    sender.confirmResult = { ok: false, error: 'not confirmed after 30 status reads; it may still land' };
    const r = await venue.cancel(market, order);
    expect(r).toEqual({
      ok: false,
      txHash: b58(key('signature-1')),
      error: expect.stringContaining('sendTransaction: Transaction simulation failed') as unknown,
    });
    expect(r.error).toContain('it may still land');
  });

  it('a sender or a status check that throws: failed, never thrown', async () => {
    const sender = new TroubleSender();
    const { venue, market } = await venueRig({ sender });
    sender.throwOnSend = new Error('socket hang up');
    expect(await venue.cancel(market, order)).toEqual({
      ok: false,
      error: expect.stringContaining('socket hang up') as unknown,
    });
    sender.throwOnSend = undefined;
    sender.throwOnConfirm = new Error('getSignatureStatuses: HTTP 502');
    expect(await venue.cancel(market, order)).toEqual({
      ok: false,
      txHash: b58(key('signature-1')),
      error: expect.stringContaining('getSignatureStatuses: HTTP 502') as unknown,
    });
  });
});

async function engineRig(over: { reader?: FixtureReader; sender?: VelocitySender } = {}) {
  const r = await venueRig(over);
  const dir = await mkdtemp(join(tmpdir(), 'cgp-send-failure-'));
  const journal = await Journal.open(join(dir, 'j.jsonl'), receiptSigner, policyHash(healthPolicy));
  const released: string[] = [];
  const engine = new Engine({
    venue: r.venue,
    policy: healthPolicy,
    journal,
    now: () => NOW,
    ledger: {
      ...openLedger(),
      release: (id: string) => {
        released.push(id);
        return Promise.resolve();
      },
    },
  });
  const executions = (): [unknown, unknown][] =>
    journal.receipts.filter((x) => x.kind === 'execution').map((x) => [x.data['action'], x.data['ok']]);
  return { ...r, engine, journal, released, executions };
}

/** The real sender over a node that takes every transaction and then fails the call; nothing ever lands. */
function lostSends(attempts = 1) {
  const signer = delegateSigner();
  const rpc = new FlakyRpc();
  rpc.sendFails = new SolanaRpcError('sendTransaction: Transaction simulation failed: custom program error');
  rpc.status = undefined;
  const sender = new GuardedSender({
    env: SOLANA_ON,
    rpc,
    signer,
    confirm: () => Promise.resolve(true),
    attempts,
    sleep: () => Promise.resolve(),
  });
  return { signer, rpc, sender };
}

describe('through the engine: every attempt gets a receipt', () => {
  it('an opening that failed before its signature gives the daily notional back', async () => {
    const sender = new TroubleSender();
    const { engine, journal, released } = await engineRig({ sender });
    sender.blockhashFailures = 1;
    const r = await engine.submit(bid());
    expect(r.decision.message).toBe('Allowed: within your limits');
    expect(r.execution?.result).toMatchObject({ ok: false, errorName: 'NotSent', filled: 0n });
    expect(released).toEqual([r.receipt.hash]);
    const exec = journal.receipts.at(-1);
    expect(exec?.kind).toBe('execution');
    expect(exec?.data).toMatchObject({ action: 'place', ok: false, errorName: 'NotSent' });
    expect(exec?.data['txHash']).toBeUndefined();
    expect(exec?.data['uncertain']).toBeUndefined();
  });

  it('an opening that was signed and then lost stays counted, and its receipt names the signature', async () => {
    const { signer, rpc, sender } = lostSends(2);
    const reader = new FixtureReader(userView({ delegate: signer.address }));
    const { engine, journal, released } = await engineRig({ reader, sender });
    const r = await engine.submit(bid());
    expect(r.decision.message).toBe('Allowed: within your limits');
    expect(rpc.sent).toHaveLength(1);
    expect(r.execution?.result).toMatchObject({ ok: false, txHash: idOf(rpc), filled: 0n, uncertain: true });
    expect(r.execution?.result.error).toContain('Transaction simulation failed');
    expect(released).toEqual([]);
    expect(journal.receipts.at(-1)?.data).toMatchObject({
      action: 'place',
      ok: false,
      txHash: idOf(rpc),
      uncertain: true,
    });
  });

  it('failed sends count as venue failures: at the policy limit openings stop, and a reduce still goes out', async () => {
    const limit = healthPolicy.maxConsecutiveFailures;
    const sender = new TroubleSender();
    const { engine } = await engineRig({ sender });
    sender.blockhashFailures = limit;
    for (let i = 0; i < limit; i++) {
      const r = await engine.submit(bid());
      expect(r.execution?.result).toMatchObject({ ok: false, errorName: 'NotSent' });
    }
    expect(engine.memory.consecutiveFailures).toBe(limit);
    const next = await engine.submit(bid());
    expect(next.decision.codes).toEqual(['FAILURE_LOOP']);
    expect(next.decision.message).toBe('Blocked by your rule: FAILURE_LOOP');
    expect(next.execution).toBeUndefined();
    // the way out stays open, and a send that works clears the count
    const reduce = await engine.submit(
      bid({ side: 'short', orderType: 'ioc', reduceOnly: true, quantity: ONE_SOL, price: 99n * USD }),
    );
    expect(reduce.decision.message).toBe('Allowed: within your limits');
    expect(reduce.execution?.result.ok).toBe(true);
    expect(engine.memory.consecutiveFailures).toBe(0);
  });

  it('kill switch: a cancel that fails before its signature does not stop the next cancel or the reduce', async () => {
    const sender = new TroubleSender();
    const reader = new FixtureReader(userView({ openOrders: [resting(5), resting(6)] }));
    const { engine, executions } = await engineRig({ reader, sender });
    sender.blockhashFailures = 1;
    const out = await engine.kill('operator stop');
    expect(out.plan.cancels).toHaveLength(2);
    expect(out.plan.reduces).toHaveLength(1);
    // the first cancel had no blockhash; the second cancel and the reduce were still signed
    expect(sender.sent.map((s) => s.expectation.action)).toEqual([
      { kind: 'cancel', orderId: 6 },
      expect.objectContaining({ kind: 'place' }),
    ]);
    expect(executions()).toEqual([
      ['cancel', false],
      ['cancel', true],
      ['place', true],
    ]);
    expect(engine.killSwitch.tripped).toBe(true);
  });

  it('kill switch: every send is lost after its signature: each cancel and the reduce is still tried and receipted', async () => {
    const { signer, rpc, sender } = lostSends();
    const reader = new FixtureReader(
      userView({ delegate: signer.address, openOrders: [resting(5), resting(6)] }),
    );
    const { engine, journal, executions } = await engineRig({ reader, sender });
    const out = await engine.kill('operator stop');
    expect(rpc.sent).toHaveLength(3);
    expect(executions()).toEqual([
      ['cancel', false],
      ['cancel', false],
      ['place', false],
    ]);
    const signed = journal.receipts.filter((x) => x.kind === 'execution').map((x) => x.data['txHash']);
    expect(signed).toEqual([idOf(rpc, 0), idOf(rpc, 1), idOf(rpc, 2)]);
    expect(out.problems).toHaveLength(1);
    expect(out.problems[0]).toContain('SOL-PERP');
  });

  it('the keeper: a reduce whose send is lost is receipted, and the tick ends without a throw', async () => {
    const { signer, rpc, sender } = lostSends();
    // 2 SOL long, 11 dUSDT of collateral at the 100 USD mark: maintenance 10 -> health 9, under reduceAtHealth 25
    const reader = new FixtureReader(userView({ delegate: signer.address, quoteBalance: 1_000_000n }));
    const { engine, executions } = await engineRig({ reader, sender });
    const k = await engine.keep();
    if (k?.step.action !== 'reduce') throw new Error(`expected a reduce, got ${String(k?.step.action)}`);
    expect(k.sent).toHaveLength(1);
    expect(k.sent[0]?.execution?.result).toMatchObject({ ok: false, txHash: idOf(rpc), uncertain: true });
    expect(executions()).toEqual([
      ['keeper', true],
      ['place', false],
    ]);
  });
});
