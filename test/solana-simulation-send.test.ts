// The pre-send simulation on the send path: the node is asked to run the exact bytes before the owner is asked
// and before anything is signed. Without a clean run an order that can open or add ends in a recorded result
// with one of the three verdict wordings: no prompt, no signature, nothing sent, no throw. An exit (a cancel,
// a reduce-only order) is not held back: it goes to the owner with the same code as a need for their OK, and
// its result says so.
// No network and no real key: an in-memory node, fixtures, and a seed made from a label.
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import fc from 'fast-check';
import { privateKeyToAccount } from 'viem/accounts';
import { describe, expect, it } from 'vitest';

import { SolanaDisabledError } from '../src/chain/solana/flag.js';
import { httpRpc, SolanaRpcError } from '../src/chain/solana/rpc.js';
import { GuardedSender, type ConfirmRequest } from '../src/chain/solana/sender.js';
import { signerFromSeed, type DelegateSigner } from '../src/chain/solana/signer.js';
import type { ExpectedAction, GuardExpectation } from '../src/chain/solana/txguard.js';
import {
  encodeCancelOrder,
  encodeModifyOrder,
  NO_CHANGES,
  VELOCITY_PROGRAM_ID,
} from '../src/chain/solana/velocity-ix.js';
import { buildOrderMessage } from '../src/chain/solana/velocity-tx.js';
import { liveVelocitySender, signaturePrompt } from '../src/cli/solana.js';
import { Engine } from '../src/engine/engine.js';
import { policyHash } from '../src/gate/policy.js';
import type { OrderIntent } from '../src/gate/types.js';
import { Journal, readJournal } from '../src/receipts/journal.js';
import { verifyChain } from '../src/receipts/receipt.js';
import { renderTrace } from '../src/trace/html.js';
import {
  encodeIntent,
  VelocityVenue,
  type VelocityOpenOrder,
  type VelocityUserView,
} from '../src/venue/velocity.js';
import { NOW, openLedger } from './fixtures.js';
import { healthPolicy, ONE_SOL, USD } from './fixtures/solana/market.js';
import { FakeRpc } from './fixtures/solana/rpc.js';
import { CLEAN_RUN, FAILED_RUN, SimulatingRpc } from './fixtures/solana/simulator.js';
import { ADDR, FixtureReader, MAINNET_GENESIS, SOLANA_ON, userView } from './fixtures/solana/velocity.js';
import { b58, key } from './fixtures/solana/wire.js';

// anvil test key 0 (public, allowlisted in .gitleaks.toml): signs receipts only
const receiptSigner = privateKeyToAccount(
  '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80',
);

/** The three verdict wordings, with nothing after them. */
const WORDING =
  /^(Allowed: within your limits|Blocked by your rule: [A-Z_]+(, [A-Z_]+)*|Needs your OK: [A-Z_]+(, [A-Z_]+)*)$/;
const SIM_FAILED = 'Blocked by your rule: TX_SIMULATION_FAILED';
const NOT_SIMULATED = 'Blocked by your rule: TX_NOT_SIMULATED';
/** The same two codes on an exit: it is not held back, and the owner is asked with this. */
const OK_SIM_FAILED = 'Needs your OK: TX_SIMULATION_FAILED';
const OK_NOT_SIMULATED = 'Needs your OK: TX_NOT_SIMULATED';
const DECLINED = 'not confirmed by the owner; nothing was signed';

const down = (): Error => new SolanaRpcError('simulateTransaction: HTTP 503');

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
/** A reduce-only order, as the kill switch and the keeper send one. */
const reduceOnly = (over: Partial<OrderIntent> = {}): OrderIntent =>
  bid({ side: 'short', orderType: 'ioc', reduceOnly: true, quantity: ONE_SOL, ...over });

describe('JSON-RPC client: simulateTransaction', () => {
  /** A node that answers every call with `answer` (an Error: a JSON-RPC error) and records the requests. */
  function node(answer: unknown, status = 200) {
    const requests: { method: string; params: unknown[] }[] = [];
    const fetchFn = (_url: string, init: RequestInit): Promise<Response> => {
      const body = JSON.parse(typeof init.body === 'string' ? init.body : '{}') as {
        id: number;
        method: string;
        params: unknown[];
      };
      requests.push({ method: body.method, params: body.params });
      const payload =
        answer instanceof Error
          ? { jsonrpc: '2.0', id: body.id, error: { code: -32602, message: answer.message } }
          : { jsonrpc: '2.0', id: body.id, result: answer };
      return Promise.resolve(new Response(JSON.stringify(payload), { status }));
    };
    return { requests, rpc: httpRpc('https://node.example', fetchFn) };
  }
  const wire = Uint8Array.from([1, 2, 3, 250]);
  const value = { err: null, logs: null, accounts: null, unitsConsumed: 0, returnData: null };

  it('asks for a run of the base64 bytes at the confirmed level, with no signature check and the blockhash as written', async () => {
    const { rpc, requests } = node({
      context: { slot: 7 },
      value: { ...value, logs: ['Program log: one', 7, 'Program log: two'], unitsConsumed: 1234 },
    });
    expect(await rpc.simulateTransaction(wire)).toEqual({
      logs: ['Program log: one', 'Program log: two'],
      unitsConsumed: 1234,
    });
    expect(requests).toEqual([
      {
        method: 'simulateTransaction',
        params: [
          Buffer.from(wire).toString('base64'),
          { encoding: 'base64', commitment: 'confirmed', sigVerify: false, replaceRecentBlockhash: false },
        ],
      },
    ]);
  });

  it('reports a run that failed with the error of the node and its log lines', async () => {
    const custom = node({
      context: { slot: 7 },
      value: { ...value, err: { InstructionError: [0, { Custom: 6010 }] }, logs: ['Program log: no'] },
    });
    expect(await custom.rpc.simulateTransaction(wire)).toEqual({
      error: '{"InstructionError":[0,{"Custom":6010}]}',
      logs: ['Program log: no'],
      unitsConsumed: 0,
    });
    // an error the node names with one word comes back as that word, and no log lines as none
    const named = node({ context: { slot: 7 }, value: { err: 'BlockhashNotFound', logs: null } });
    expect(await named.rpc.simulateTransaction(wire)).toEqual({ error: 'BlockhashNotFound', logs: [] });
  });

  it('does not read an answer without a result as a clean run', async () => {
    for (const answer of [
      null,
      {},
      'ok',
      { context: { slot: 7 } },
      { context: { slot: 7 }, value: null },
      { context: { slot: 7 }, value: 'ok' },
      { context: { slot: 7 }, value: [] },
      // a node writes `err` in every answer, as null for a clean run: without it the answer is not one
      { context: { slot: 7 }, value: { logs: [], unitsConsumed: 5 } },
    ]) {
      const { rpc } = node(answer);
      await expect(rpc.simulateTransaction(wire)).rejects.toThrow(SolanaRpcError);
      await expect(rpc.simulateTransaction(wire)).rejects.toThrow(/^simulateTransaction: /);
    }
  });

  it('turns a refused request and an HTTP error into errors', async () => {
    const refused = node(new Error('invalid transaction: Transaction failed to sanitize accounts offsets'));
    await expect(refused.rpc.simulateTransaction(wire)).rejects.toThrow(
      /^simulateTransaction: invalid transaction/,
    );
    await expect(node({ value }, 429).rpc.simulateTransaction(wire)).rejects.toThrow(
      /^simulateTransaction: HTTP 429$/,
    );
  });

  it('is the one call added: the client has the reads and the one send it had, and nothing else', () => {
    expect(Object.keys(httpRpc('https://node.example')).sort()).toEqual([
      'getAccount',
      'getAccounts',
      'getBalance',
      'getGenesisHash',
      'getLatestBlockhash',
      'getProgramAccounts',
      'getSignatureStatus',
      'getSignaturesForAddress',
      'getTransactionLogs',
      'sendTransaction',
      'simulateTransaction',
    ]);
  });
});

/** A sender over an in-memory node. The prompt and the signature are noted in the node's call list, in order. */
function senderRig(
  over: {
    simulate?: boolean;
    confirm?: () => Promise<boolean>;
    note?: (line: string) => void;
    env?: Readonly<Record<string, string>>;
  } = {},
) {
  const real = signerFromSeed(key('delegate-seed'));
  const rpc = new SimulatingRpc();
  const signed: Uint8Array[] = [];
  const notes: string[] = [];
  /** Every request the owner was shown, in order. */
  const asked: ConfirmRequest[] = [];
  const signer: DelegateSigner = {
    address: real.address,
    sign: (bytes) => {
      rpc.calls.push('sign');
      signed.push(bytes);
      return real.sign(bytes);
    },
  };
  const sender = new GuardedSender({
    env: over.env ?? SOLANA_ON,
    rpc,
    ...(over.simulate === false ? {} : { simulator: rpc }),
    signer,
    confirm: (request) => {
      rpc.calls.push('ask');
      asked.push(request);
      return over.confirm === undefined ? Promise.resolve(true) : over.confirm();
    },
    note: over.note ?? ((line) => notes.push(line)),
    attempts: 2,
    sleep: () => Promise.resolve(),
  });
  const accounts = {
    programId: VELOCITY_PROGRAM_ID,
    state: b58(key('state')),
    user: b58(key('user-account')),
    delegate: real.address,
    remaining: [b58(key('oracle')), b58(key('perp-market'))],
  };
  /** Instruction data as one message, with the expectation it was built for. */
  const built = (
    data: Uint8Array,
    action: ExpectedAction,
  ): { message: Uint8Array; expectation: GuardExpectation } => ({
    expectation: { accounts, action, recentBlockhash: rpc.blockhash },
    message: buildOrderMessage({
      payer: real.address,
      programId: accounts.programId,
      state: accounts.state,
      user: accounts.user,
      remaining: accounts.remaining,
      recentBlockhash: rpc.blockhash,
      data,
    }),
  });
  /** A cancel of one order. */
  const cancel = (orderId: number) => built(encodeCancelOrder(orderId), { kind: 'cancel', orderId });
  /** An order as the adapter encodes it, with the action the guard must find in the bytes. */
  const order = (intent: OrderIntent) => {
    const encoded = encodeIntent(intent, 0, 9, NOW);
    if (encoded === undefined) throw new Error('the intent does not convert to venue units');
    return built(encoded.data, encoded.action);
  };
  /** An order that can open or add: not reduce-only. `tenths` of a SOL, so that two differ in their bytes. */
  const open = (tenths = 1) => order(bid({ quantity: (ONE_SOL / 10n) * BigInt(tenths) }));
  /** A reduce-only order. */
  const reduce = (tenths = 10) => order(reduceOnly({ quantity: (ONE_SOL / 10n) * BigInt(tenths) }));
  /** A change to a resting order (the adapter builds none; the guard knows the instruction). */
  const modify = (orderId: number) => {
    const changes = { ...NO_CHANGES, reduceOnly: true };
    return built(encodeModifyOrder(orderId, changes), { kind: 'modify', orderId, changes });
  };
  return { rpc, sender, signer, signed, notes, asked, cancel, order, open, reduce, modify, ...cancel(7) };
}

const same = (a: Uint8Array | undefined, b: Uint8Array | undefined): boolean =>
  a !== undefined && b !== undefined && Buffer.from(a).equals(Buffer.from(b));
/** The message part of a wire transaction with one signature. */
const messageOf = (wire: Uint8Array | undefined): Uint8Array => (wire ?? new Uint8Array(65)).subarray(65);
/** The signature id of the n-th transaction the node was handed. */
const idOf = (rpc: FakeRpc, n = 0): string => b58((rpc.sent[n] ?? new Uint8Array(65)).subarray(1, 65));

describe('guarded sender with a simulator', () => {
  it('guards, checks the cluster, has the node run the bytes, asks, signs and sends, in that order', async () => {
    const { rpc, sender, expectation, message } = senderRig();
    const r = await sender.signAndSend(message, expectation, 'cancel order 7 on SOL-PERP');
    expect(r).toEqual({ sent: true, signature: idOf(rpc) });
    expect(rpc.calls).toEqual(['getGenesisHash', 'simulateTransaction', 'ask', 'sign', 'sendTransaction']);
  });

  it('simulates the bytes it would sign: the same message behind an all-zero signature', async () => {
    const { rpc, sender, signed, expectation, message } = senderRig();
    await sender.signAndSend(message, expectation, 'x');
    const [simulated] = rpc.simulated;
    expect(rpc.simulated).toHaveLength(1);
    expect(simulated?.[0]).toBe(1);
    expect(simulated?.subarray(1, 65).every((b) => b === 0)).toBe(true);
    expect(same(messageOf(simulated), message)).toBe(true);
    // what was simulated is what was signed, and what was sent
    expect(same(signed[0], messageOf(simulated))).toBe(true);
    expect(same(messageOf(rpc.sent[0]), messageOf(simulated))).toBe(true);
  });

  it('an opening the node says would fail: blocked, nobody is asked, nothing is signed or sent, nothing thrown', async () => {
    const { rpc, sender, signed, open } = senderRig();
    const { message, expectation } = open();
    rpc.script = [FAILED_RUN];
    const r = await sender.signAndSend(message, expectation, 'x');
    expect(r).toEqual({ sent: false, reason: SIM_FAILED, code: 'TX_SIMULATION_FAILED' });
    expect(rpc.calls).toEqual(['getGenesisHash', 'simulateTransaction']);
    expect(signed).toEqual([]);
    expect(rpc.sent).toEqual([]);
  });

  it('a simulation that cannot be run blocks an opening the same way: without a clean run it is not signed', async () => {
    for (const failure of [
      new SolanaRpcError('simulateTransaction: HTTP 429'),
      new Error('The operation was aborted due to timeout'),
      new SolanaRpcError('simulateTransaction: the node answered without a result'),
    ]) {
      const { rpc, sender, signed, open } = senderRig();
      const { message, expectation } = open();
      rpc.script = [failure];
      const r = await sender.signAndSend(message, expectation, 'x');
      expect(r).toEqual({ sent: false, reason: NOT_SIMULATED, code: 'TX_NOT_SIMULATED' });
      expect(rpc.calls).toEqual(['getGenesisHash', 'simulateTransaction']);
      expect(signed).toEqual([]);
      expect(rpc.sent).toEqual([]);
    }
  });

  it('a simulator that throws instead of answering is a block too, not a throw', async () => {
    const { rpc, signer, signed, open } = senderRig();
    const { message, expectation } = open();
    const sender = new GuardedSender({
      env: SOLANA_ON,
      rpc,
      simulator: {
        simulateTransaction: () => {
          throw new Error('not connected');
        },
      },
      signer,
      confirm: () => Promise.resolve(true),
    });
    expect(await sender.signAndSend(message, expectation, 'x')).toEqual({
      sent: false,
      reason: NOT_SIMULATED,
      code: 'TX_NOT_SIMULATED',
    });
    expect(signed).toEqual([]);
    expect(rpc.sent).toEqual([]);
  });

  it('the checks before it come first: guarded-out bytes, another delegate key or another cluster are never simulated', async () => {
    const blocked = senderRig();
    const other = { ...blocked.expectation, action: { kind: 'cancel' as const, orderId: 8 } };
    // a guard refusal reads as before: the wording as the reason, and no code next to it
    expect(await blocked.sender.signAndSend(blocked.message, other, 'x')).toEqual({
      sent: false,
      reason: 'Blocked by your rule: TX_INTENT_MISMATCH',
    });
    expect(blocked.rpc.calls).toEqual([]);

    const elsewhere = senderRig();
    const foreign = { ...elsewhere.expectation.accounts, delegate: b58(key('another-delegate')) };
    const built = buildOrderMessage({
      payer: foreign.delegate,
      programId: foreign.programId,
      state: foreign.state,
      user: foreign.user,
      remaining: foreign.remaining,
      recentBlockhash: elsewhere.rpc.blockhash,
      data: encodeCancelOrder(7),
    });
    const r = await elsewhere.sender.signAndSend(built, { ...elsewhere.expectation, accounts: foreign }, 'x');
    expect(r.sent).toBe(false);
    expect(elsewhere.rpc.calls).toEqual([]);

    const mainnet = senderRig();
    mainnet.rpc.genesis = MAINNET_GENESIS;
    const off = await mainnet.sender.signAndSend(mainnet.message, mainnet.expectation, 'x');
    expect(off.sent).toBe(false);
    expect(!off.sent && off.reason).toContain('mainnet');
    expect(mainnet.rpc.calls).toEqual(['getGenesisHash']);

    for (const rig of [blocked, elsewhere, mainnet]) {
      expect(rig.rpc.simulated).toEqual([]);
      expect(rig.signed).toEqual([]);
      expect(rig.rpc.sent).toEqual([]);
    }
  });

  it('a clean run is not a yes: the owner is still asked, and a no means no signature', async () => {
    const { rpc, sender, signed, expectation, message } = senderRig({
      confirm: () => Promise.resolve(false),
    });
    expect(await sender.signAndSend(message, expectation, 'x')).toEqual({
      sent: false,
      reason: 'not confirmed by the owner; nothing was signed',
    });
    expect(rpc.calls).toEqual(['getGenesisHash', 'simulateTransaction', 'ask']);
    expect(signed).toEqual([]);
  });

  it('every send is simulated on its own: a clean run does not carry over to the next bytes', async () => {
    const { rpc, sender, signed, open } = senderRig();
    rpc.script = [CLEAN_RUN, FAILED_RUN, CLEAN_RUN];
    const results = [];
    for (const tenths of [1, 2, 3]) {
      const { message, expectation } = open(tenths);
      results.push(await sender.signAndSend(message, expectation, `bid ${String(tenths)}`));
    }
    expect(results.map((r) => r.sent)).toEqual([true, false, true]);
    expect(rpc.simulated).toHaveLength(3);
    expect(signed).toHaveLength(2);
    expect(same(signed[0], open(1).message)).toBe(true);
    expect(same(signed[1], open(3).message)).toBe(true);
  });

  it('an opening is not signed unless the node ran those same bytes without an error (property)', async () => {
    const answers = { clean: CLEAN_RUN, failed: FAILED_RUN } as const;
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.constantFrom('clean' as const, 'failed' as const, 'down' as const), {
          minLength: 1,
          maxLength: 6,
        }),
        async (script) => {
          const { rpc, sender, signed, open } = senderRig();
          rpc.script = script.map((s) => (s === 'down' ? down() : answers[s]));
          const wanted: Uint8Array[] = [];
          for (const [i, s] of script.entries()) {
            const { message, expectation } = open(i + 1);
            const r = await sender.signAndSend(message, expectation, 'x');
            expect(r.sent).toBe(s === 'clean');
            if (s === 'clean') wanted.push(message);
            else {
              expect(r).toEqual({
                sent: false,
                reason: s === 'failed' ? SIM_FAILED : NOT_SIMULATED,
                code: s === 'failed' ? 'TX_SIMULATION_FAILED' : 'TX_NOT_SIMULATED',
              });
            }
          }
          expect(rpc.simulated).toHaveLength(script.length);
          expect(signed).toHaveLength(wanted.length);
          expect(rpc.sent).toHaveLength(wanted.length);
          wanted.forEach((message, i) => {
            expect(same(signed[i], message)).toBe(true);
            expect(same(messageOf(rpc.sent[i]), message)).toBe(true);
          });
        },
      ),
      { numRuns: 60 },
    );
  });

  it('without a simulator the order of the steps is what it was', async () => {
    const { rpc, sender, expectation, message } = senderRig({ simulate: false });
    const r = await sender.signAndSend(message, expectation, 'x');
    expect(r).toEqual({ sent: true, signature: idOf(rpc) });
    expect(rpc.calls).toEqual(['getGenesisHash', 'ask', 'sign', 'sendTransaction']);
    expect(rpc.simulated).toEqual([]);
  });

  it('cannot be made while the flag is off, with a simulator or without', () => {
    for (const env of [{}, { CGP_SOLANA: 'yes' }, { CGP_SOLANA: 'on' }, { CGP_SOLANA: '0' }]) {
      expect(() => senderRig({ env })).toThrow(SolanaDisabledError);
      expect(() => senderRig({ env, simulate: false })).toThrow(SolanaDisabledError);
    }
  });

  it('tells the operator what the node said, in a note that is not a verdict', async () => {
    const { rpc, sender, notes, open, cancel } = senderRig();
    rpc.script = [CLEAN_RUN, FAILED_RUN, down(), FAILED_RUN];
    for (const tenths of [1, 2, 3]) {
      const { message, expectation } = open(tenths);
      await sender.signAndSend(message, expectation, 'x');
    }
    const exit = cancel(4);
    await sender.signAndSend(exit.message, exit.expectation, 'x');
    expect(notes).toHaveLength(4);
    expect(notes[0]).toContain('without an error');
    expect(notes[1]).toContain('TX_SIMULATION_FAILED');
    expect(notes[1]).toContain('{"InstructionError":[0,{"Custom":6010}]}');
    expect(notes[1]).toContain('nothing was signed');
    expect(notes[2]).toContain('TX_NOT_SIMULATED');
    expect(notes[2]).toContain('HTTP 503');
    // the cancel goes on: its line says so, and does not say that nothing was signed
    expect(notes[3]).toContain('TX_SIMULATION_FAILED');
    expect(notes[3]).toContain('not held back');
    expect(notes[3]).not.toContain('nothing was signed');
    for (const line of notes) expect(line).not.toMatch(/Allowed: |Blocked by your rule|Needs your OK/);
  });

  it('a note that cannot be written changes nothing: a clean run is sent and a failed one is blocked', async () => {
    const broken = (): void => {
      throw new Error('the terminal is gone');
    };
    const ok = senderRig({ note: broken });
    expect(await ok.sender.signAndSend(ok.message, ok.expectation, 'x')).toEqual({
      sent: true,
      signature: idOf(ok.rpc),
    });
    const bad = senderRig({ note: broken });
    bad.rpc.script = [FAILED_RUN];
    const opening = bad.open();
    expect(await bad.sender.signAndSend(opening.message, opening.expectation, 'x')).toEqual({
      sent: false,
      reason: SIM_FAILED,
      code: 'TX_SIMULATION_FAILED',
    });
    expect(bad.signed).toEqual([]);
    // and an exit still goes to the owner with its note in the result
    const exit = senderRig({ note: broken });
    exit.rpc.script = [FAILED_RUN];
    expect(await exit.sender.signAndSend(exit.message, exit.expectation, 'x')).toEqual({
      sent: true,
      signature: idOf(exit.rpc),
      simulation: { code: 'TX_SIMULATION_FAILED', message: OK_SIM_FAILED },
    });
  });
});

describe('guarded sender: an exit is not held back by the simulation', () => {
  it('a cancel the node says would fail: the owner is asked and told, and it is signed and sent with the note', async () => {
    const { rpc, sender, signed, asked, expectation, message } = senderRig();
    rpc.script = [FAILED_RUN];
    const r = await sender.signAndSend(message, expectation, 'cancel order 7 on SOL-PERP');
    expect(r).toEqual({
      sent: true,
      signature: idOf(rpc),
      simulation: { code: 'TX_SIMULATION_FAILED', message: OK_SIM_FAILED },
    });
    // the same steps as after a clean run: the node was asked first, and the owner before the signature
    expect(rpc.calls).toEqual(['getGenesisHash', 'simulateTransaction', 'ask', 'sign', 'sendTransaction']);
    expect(asked).toHaveLength(1);
    expect(asked[0]?.what).toBe('cancel order 7 on SOL-PERP');
    expect(asked[0]?.simulation?.code).toBe('TX_SIMULATION_FAILED');
    expect(asked[0]?.simulation?.message).toBe(OK_SIM_FAILED);
    expect(asked[0]?.simulation?.detail).toContain('{"InstructionError":[0,{"Custom":6010}]}');
    expect(same(signed[0], message)).toBe(true);
    expect(same(messageOf(rpc.sent[0]), message)).toBe(true);
  });

  it('a cancel the node could not run goes on the same way, as not simulated', async () => {
    for (const failure of [
      new SolanaRpcError('simulateTransaction: HTTP 429'),
      new Error('The operation was aborted due to timeout'),
      new SolanaRpcError('simulateTransaction: the node answered without a result'),
    ]) {
      const { rpc, sender, signed, asked, expectation, message } = senderRig();
      rpc.script = [failure];
      expect(await sender.signAndSend(message, expectation, 'x')).toEqual({
        sent: true,
        signature: idOf(rpc),
        simulation: { code: 'TX_NOT_SIMULATED', message: OK_NOT_SIMULATED },
      });
      expect(asked[0]?.simulation?.message).toBe(OK_NOT_SIMULATED);
      expect(asked[0]?.simulation?.detail).toContain(failure.message);
      expect(signed).toHaveLength(1);
      expect(rpc.sent).toHaveLength(1);
    }
  });

  it('a reduce-only order goes on like a cancel; the same order without the mark is blocked', async () => {
    const { rpc, sender, signed, asked, reduce, order } = senderRig();
    rpc.otherwise = down();
    const exit = reduce();
    expect(await sender.signAndSend(exit.message, exit.expectation, 'reduce')).toEqual({
      sent: true,
      signature: idOf(rpc),
      simulation: { code: 'TX_NOT_SIMULATED', message: OK_NOT_SIMULATED },
    });
    // the same side, size, price and type, not marked reduce-only: it could open or add
    const plain = order(reduceOnly({ reduceOnly: false }));
    expect(await sender.signAndSend(plain.message, plain.expectation, 'short')).toEqual({
      sent: false,
      reason: NOT_SIMULATED,
      code: 'TX_NOT_SIMULATED',
    });
    expect(asked).toHaveLength(1);
    expect(signed).toHaveLength(1);
    expect(same(signed[0], exit.message)).toBe(true);
  });

  it('a change to a resting order is not an exit, even one that sets reduce-only', async () => {
    const { rpc, sender, signed, asked, modify } = senderRig();
    const change = modify(7);
    // the guard knows the instruction, and with a clean run it would go to the owner
    expect((await sender.signAndSend(change.message, change.expectation, 'x')).sent).toBe(true);
    rpc.script = [FAILED_RUN];
    expect(await sender.signAndSend(change.message, change.expectation, 'x')).toEqual({
      sent: false,
      reason: SIM_FAILED,
      code: 'TX_SIMULATION_FAILED',
    });
    expect(asked).toHaveLength(1);
    expect(signed).toHaveLength(1);
  });

  it('the owner still decides: a no to an exit that was not simulated means no signature, and the result says both', async () => {
    const { rpc, sender, signed, asked, expectation, message } = senderRig({
      confirm: () => Promise.resolve(false),
    });
    rpc.script = [down()];
    expect(await sender.signAndSend(message, expectation, 'x')).toEqual({
      sent: false,
      reason: DECLINED,
      simulation: { code: 'TX_NOT_SIMULATED', message: OK_NOT_SIMULATED },
    });
    expect(rpc.calls).toEqual(['getGenesisHash', 'simulateTransaction', 'ask']);
    expect(asked).toHaveLength(1);
    expect(signed).toEqual([]);
    expect(rpc.sent).toEqual([]);
  });

  it('a prompt that fails, or a key that cannot sign, is a refusal that still carries the note', async () => {
    const broken = senderRig({ confirm: () => Promise.reject(new Error('the terminal is gone')) });
    broken.rpc.script = [FAILED_RUN];
    expect(await broken.sender.signAndSend(broken.message, broken.expectation, 'x')).toEqual({
      sent: false,
      reason: 'not confirmed: the terminal is gone',
      simulation: { code: 'TX_SIMULATION_FAILED', message: OK_SIM_FAILED },
    });
    expect(broken.signed).toEqual([]);

    const rig = senderRig();
    const sender = new GuardedSender({
      env: SOLANA_ON,
      rpc: rig.rpc,
      simulator: rig.rpc,
      signer: {
        address: rig.signer.address,
        sign: () => {
          throw new Error('no key');
        },
      },
      confirm: () => Promise.resolve(true),
    });
    rig.rpc.script = [FAILED_RUN];
    expect(await sender.signAndSend(rig.message, rig.expectation, 'x')).toEqual({
      sent: false,
      reason: 'could not sign: no key; nothing was sent',
      simulation: { code: 'TX_SIMULATION_FAILED', message: OK_SIM_FAILED },
    });
    expect(rig.rpc.sent).toEqual([]);
  });

  it('a clean run carries no note: the request and the result are what they were', async () => {
    const { rpc, sender, asked, reduce } = senderRig();
    const exit = reduce();
    const r = await sender.signAndSend(exit.message, exit.expectation, 'reduce');
    expect(r).toEqual({ sent: true, signature: idOf(rpc) });
    expect('simulation' in r).toBe(false);
    expect(asked).toHaveLength(1);
    expect(Object.keys(asked[0] ?? {}).sort()).toEqual(['expectation', 'message', 'what']);
  });

  it('what makes an exit is read from the bytes the guard checked, not from what the caller says', async () => {
    const { rpc, sender, signed, asked, open, reduce, cancel } = senderRig();
    rpc.otherwise = down();
    const opening = open();
    // the bytes of an opening, handed in with the expectation of a reduce-only order, or of a cancel
    for (const claimed of [reduce(1).expectation, cancel(7).expectation]) {
      const r = await sender.signAndSend(opening.message, claimed, 'x');
      expect(r).toEqual({ sent: false, reason: 'Blocked by your rule: TX_INTENT_MISMATCH' });
    }
    // the guard stopped them: the node was not asked about them, nor was the owner
    expect(rpc.calls).toEqual([]);
    expect(rpc.simulated).toEqual([]);
    expect(asked).toEqual([]);
    expect(signed).toEqual([]);
  });

  it('without a clean run an opening is never signed, and an exit only with a yes and with its note (property)', async () => {
    const answers = { clean: CLEAN_RUN, failed: FAILED_RUN } as const;
    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.record({
            kind: fc.constantFrom('open' as const, 'cancel' as const, 'reduce' as const),
            node: fc.constantFrom('clean' as const, 'failed' as const, 'down' as const),
            yes: fc.boolean(),
          }),
          { minLength: 1, maxLength: 6 },
        ),
        async (steps) => {
          let reply = false;
          const { rpc, sender, signed, asked, open, cancel, reduce } = senderRig({
            confirm: () => Promise.resolve(reply),
          });
          rpc.script = steps.map((s) => (s.node === 'down' ? down() : answers[s.node]));
          const wanted: Uint8Array[] = [];
          let prompts = 0;
          for (const [i, s] of steps.entries()) {
            const tx = s.kind === 'open' ? open(i + 1) : s.kind === 'cancel' ? cancel(i + 1) : reduce(i + 1);
            const exit = s.kind !== 'open';
            const clean = s.node === 'clean';
            const code = s.node === 'failed' ? 'TX_SIMULATION_FAILED' : 'TX_NOT_SIMULATED';
            // the owner is asked about everything but an opening without a clean run
            if (clean || exit) prompts += 1;
            reply = s.yes;
            const r = await sender.signAndSend(tx.message, tx.expectation, 'x');
            expect(asked).toHaveLength(prompts);
            expect(r.sent).toBe(s.yes && (clean || exit));
            if (!clean && !exit) {
              expect(r).toEqual({ sent: false, reason: `Blocked by your rule: ${code}`, code });
            } else if (!clean) {
              expect(r.simulation).toEqual({ code, message: `Needs your OK: ${code}` });
              expect(asked.at(-1)?.simulation?.code).toBe(code);
            } else {
              expect('simulation' in r).toBe(false);
              expect(asked.at(-1)?.simulation).toBeUndefined();
            }
            if (r.sent) wanted.push(tx.message);
          }
          expect(rpc.simulated).toHaveLength(steps.length);
          expect(asked).toHaveLength(prompts);
          expect(signed).toHaveLength(wanted.length);
          expect(rpc.sent).toHaveLength(wanted.length);
          wanted.forEach((message, i) => {
            expect(same(signed[i], message)).toBe(true);
            expect(same(messageOf(rpc.sent[i]), message)).toBe(true);
          });
        },
      ),
      { numRuns: 80 },
    );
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

/** The adapter over the real sender, a node that simulates, and the fixture account. */
async function venueRig(user: Partial<VelocityUserView> = {}, over: Parameters<typeof senderRig>[0] = {}) {
  const rig = senderRig(over);
  const reader = new FixtureReader(userView({ delegate: rig.signer.address, ...user }));
  const venue = await VelocityVenue.create({
    env: SOLANA_ON,
    reader,
    sender: rig.sender,
    userAccount: ADDR.user,
    now: () => NOW,
  });
  const market = (await venue.snapshot(['SOL-PERP'])).markets['SOL-PERP'];
  if (market === undefined) throw new Error('no market');
  return { ...rig, reader, venue, market };
}

describe('Velocity adapter: a blocked simulation is a result, and an exit goes on with a note', () => {
  it('place: the code as the error name, the wording as the text, no signature and no hash', async () => {
    const { rpc, venue, market, signed } = await venueRig();
    rpc.script = [FAILED_RUN];
    expect(await venue.place(market, bid())).toEqual({
      ok: false,
      filled: 0n,
      errorName: 'TX_SIMULATION_FAILED',
      error: SIM_FAILED,
    });
    rpc.script = [down()];
    expect(await venue.place(market, bid())).toEqual({
      ok: false,
      filled: 0n,
      errorName: 'TX_NOT_SIMULATED',
      error: NOT_SIMULATED,
    });
    expect(rpc.simulated).toHaveLength(2);
    expect(signed).toEqual([]);
    expect(rpc.sent).toEqual([]);
  });

  it('cancel: not held back. It is signed and sent, and the result says that the node did not run it cleanly', async () => {
    const { rpc, venue, market, signed, asked } = await venueRig({
      openOrders: [resting(7), resting(8)],
      nextOrderId: 9,
    });
    rpc.script = [FAILED_RUN, down()];
    expect(await venue.cancel(market, { market: 'SOL-PERP', orderId: 7n })).toEqual({
      ok: true,
      txHash: idOf(rpc, 0),
      simulation: OK_SIM_FAILED,
    });
    expect(await venue.cancel(market, { market: 'SOL-PERP', orderId: 8n })).toEqual({
      ok: true,
      txHash: idOf(rpc, 1),
      simulation: OK_NOT_SIMULATED,
    });
    // the node was asked about both before the owner was, and the owner was told
    expect(rpc.simulated).toHaveLength(2);
    expect(asked.map((a) => a.simulation?.message)).toEqual([OK_SIM_FAILED, OK_NOT_SIMULATED]);
    expect(signed).toHaveLength(2);
    expect(rpc.sent).toHaveLength(2);
  });

  it('a reduce-only order is run by the node first like any other, and is not held back either', async () => {
    const { rpc, venue, market, signed, asked } = await venueRig();
    rpc.script = [FAILED_RUN];
    expect(await venue.place(market, reduceOnly())).toEqual({
      ok: true,
      txHash: idOf(rpc),
      filled: 0n,
      simulation: OK_SIM_FAILED,
    });
    expect(rpc.simulated).toHaveLength(1);
    expect(asked[0]?.what).toContain('(reduce-only)');
    expect(asked[0]?.simulation?.message).toBe(OK_SIM_FAILED);
    expect(signed).toHaveLength(1);
  });

  it('the same order without the reduce-only mark stays blocked', async () => {
    const { rpc, venue, market, signed } = await venueRig();
    rpc.script = [down()];
    expect(await venue.place(market, reduceOnly({ reduceOnly: false }))).toEqual({
      ok: false,
      filled: 0n,
      errorName: 'TX_NOT_SIMULATED',
      error: NOT_SIMULATED,
    });
    expect(signed).toEqual([]);
  });

  it('an exit the owner says no to: failed as not confirmed, with the note next to it, and nothing signed', async () => {
    const { rpc, venue, market, signed } = await venueRig(
      { openOrders: [resting(7)], nextOrderId: 8 },
      { confirm: () => Promise.resolve(false) },
    );
    rpc.otherwise = down();
    expect(await venue.cancel(market, { market: 'SOL-PERP', orderId: 7n })).toEqual({
      ok: false,
      error: DECLINED,
      simulation: OK_NOT_SIMULATED,
    });
    expect(await venue.place(market, reduceOnly())).toEqual({
      ok: false,
      filled: 0n,
      errorName: 'NotConfirmed',
      error: DECLINED,
      simulation: OK_NOT_SIMULATED,
    });
    expect(signed).toEqual([]);
    expect(rpc.sent).toEqual([]);
  });

  it('an exit that is signed without a clean run and then not seen confirmed: the failed send, with the note', async () => {
    const { rpc, venue, market, signed } = await venueRig({ openOrders: [resting(7)], nextOrderId: 8 });
    rpc.script = [FAILED_RUN, FAILED_RUN];
    rpc.status = undefined;
    const cancelled = await venue.cancel(market, { market: 'SOL-PERP', orderId: 7n });
    expect(cancelled).toMatchObject({ ok: false, txHash: idOf(rpc, 0), simulation: OK_SIM_FAILED });
    expect(cancelled.error).toContain('it may still land');
    const reduced = await venue.place(market, reduceOnly());
    expect(reduced).toMatchObject({
      ok: false,
      txHash: idOf(rpc, 1),
      filled: 0n,
      uncertain: true,
      simulation: OK_SIM_FAILED,
    });
    expect(signed).toHaveLength(2);
  });

  it('a clean run goes out as before, and the node ran the bytes that were sent', async () => {
    const { rpc, venue, market, signed } = await venueRig({ openOrders: [resting(7)], nextOrderId: 8 });
    const r = await venue.place(market, bid());
    expect(r).toEqual({ ok: true, txHash: idOf(rpc), filled: 0n });
    expect(rpc.simulated).toHaveLength(1);
    expect(signed).toHaveLength(1);
    expect(same(messageOf(rpc.sent[0]), messageOf(rpc.simulated[0]))).toBe(true);
    // and an exit after a clean run carries no note
    const cancelled = await venue.cancel(market, { market: 'SOL-PERP', orderId: 7n });
    expect(cancelled).toEqual({ ok: true, txHash: idOf(rpc, 1) });
    expect('simulation' in cancelled).toBe(false);
    const reduced = await venue.place(market, reduceOnly());
    expect(reduced).toEqual({ ok: true, txHash: idOf(rpc, 2), filled: 0n });
    expect('simulation' in reduced).toBe(false);
  });

  it('the order after a blocked one is simulated afresh and goes out', async () => {
    const { rpc, venue, market } = await venueRig();
    rpc.script = [FAILED_RUN];
    expect((await venue.place(market, bid())).ok).toBe(false);
    expect((await venue.place(market, bid())).ok).toBe(true);
    expect(rpc.simulated).toHaveLength(2);
    expect(rpc.sent).toHaveLength(1);
  });
});

async function engineRig(user: Partial<VelocityUserView> = {}, over: Parameters<typeof senderRig>[0] = {}) {
  const r = await venueRig(user, over);
  const dir = await mkdtemp(join(tmpdir(), 'cgp-simulation-'));
  const path = join(dir, 'j.jsonl');
  const journal = await Journal.open(path, receiptSigner, policyHash(healthPolicy));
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
  return { ...r, engine, journal, path, released, executions };
}

describe('through the engine: a blocked opening is receipted and not signed; an exit goes on, and its receipt says so', () => {
  it('an opening the node says would fail: a receipt with the code and the wording, the daily notional given back', async () => {
    const { rpc, engine, journal, released, signed } = await engineRig();
    rpc.script = [FAILED_RUN];
    const r = await engine.submit(bid());
    // the gate let the intent through; it is the bytes the node would not run
    expect(r.decision.message).toBe('Allowed: within your limits');
    expect(r.execution?.result).toEqual({
      ok: false,
      filled: 0n,
      errorName: 'TX_SIMULATION_FAILED',
      error: SIM_FAILED,
    });
    expect(released).toEqual([r.receipt.hash]);
    const exec = journal.receipts.at(-1);
    expect(exec?.kind).toBe('execution');
    expect(exec?.data).toMatchObject({
      action: 'place',
      ok: false,
      errorName: 'TX_SIMULATION_FAILED',
      error: SIM_FAILED,
    });
    expect(exec?.data['txHash']).toBeUndefined();
    expect(exec?.data['uncertain']).toBeUndefined();
    expect(signed).toEqual([]);
    expect(rpc.sent).toEqual([]);
  });

  it('a simulation that cannot be run is receipted the same way, under its own code', async () => {
    const { rpc, engine, journal, released, signed } = await engineRig();
    rpc.script = [down()];
    const r = await engine.submit(bid());
    expect(r.execution?.result).toEqual({
      ok: false,
      filled: 0n,
      errorName: 'TX_NOT_SIMULATED',
      error: NOT_SIMULATED,
    });
    expect(released).toEqual([r.receipt.hash]);
    expect(journal.receipts.at(-1)?.data).toMatchObject({ action: 'place', ok: false, error: NOT_SIMULATED });
    expect(signed).toEqual([]);
  });

  it('blocked simulations count as venue failures: at the policy limit openings stop', async () => {
    const limit = healthPolicy.maxConsecutiveFailures;
    const { rpc, engine, signed } = await engineRig();
    rpc.script = Array.from({ length: limit }, () => FAILED_RUN);
    for (let i = 0; i < limit; i++) {
      const r = await engine.submit(bid());
      expect(r.execution?.result).toMatchObject({ ok: false, errorName: 'TX_SIMULATION_FAILED' });
    }
    expect(engine.memory.consecutiveFailures).toBe(limit);
    const next = await engine.submit(bid());
    expect(next.decision.message).toBe('Blocked by your rule: FAILURE_LOOP');
    expect(next.execution).toBeUndefined();
    expect(rpc.simulated).toHaveLength(limit);
    // the way out stays open: a reduce is still built, run by the node, and sent
    const reduce = await engine.submit(reduceOnly());
    expect(reduce.decision.message).toBe('Allowed: within your limits');
    expect(reduce.execution?.result.ok).toBe(true);
    expect(signed).toHaveLength(1);
    expect(engine.memory.consecutiveFailures).toBe(0);
  });

  it('kill switch: a cancel the node says would fail is not held back, and its receipt says so', async () => {
    const { rpc, engine, journal, executions, signed, asked } = await engineRig({
      openOrders: [resting(5), resting(6)],
    });
    rpc.script = [FAILED_RUN];
    const out = await engine.kill('operator stop');
    expect(out.plan.cancels).toHaveLength(2);
    expect(out.plan.reduces).toHaveLength(1);
    expect(executions()).toEqual([
      ['cancel', true],
      ['cancel', true],
      ['place', true],
    ]);
    const [first, second, third] = journal.receipts.filter((x) => x.kind === 'execution');
    expect(first?.data).toMatchObject({
      action: 'cancel',
      ok: true,
      txHash: idOf(rpc, 0),
      simulation: OK_SIM_FAILED,
    });
    // the two the node ran cleanly carry no note
    expect(second?.data['simulation']).toBeUndefined();
    expect(third?.data['simulation']).toBeUndefined();
    // all three were run by the node first, the owner was asked about all three, and all three went out
    expect(rpc.simulated).toHaveLength(3);
    expect(asked.map((a) => a.simulation?.message)).toEqual([OK_SIM_FAILED, undefined, undefined]);
    expect(signed).toHaveLength(3);
    expect(rpc.sent).toHaveLength(3);
    expect(engine.killSwitch.tripped).toBe(true);
  });

  it('kill switch with a node that cannot simulate: every cancel and the reduce still go out, each receipt with the note', async () => {
    const { rpc, engine, journal, path, executions, signed, asked } = await engineRig({
      openOrders: [resting(5), resting(6)],
    });
    rpc.otherwise = down();
    const out = await engine.kill('operator stop');
    expect(executions()).toEqual([
      ['cancel', true],
      ['cancel', true],
      ['place', true],
    ]);
    const receipts = journal.receipts.filter((x) => x.kind === 'execution');
    const notes = receipts.map((x) => x.data['simulation']);
    expect(notes).toEqual([OK_NOT_SIMULATED, OK_NOT_SIMULATED, OK_NOT_SIMULATED]);
    for (const n of notes) expect(n).toMatch(WORDING);
    // each receipt names its transaction, and none reads as a failure
    expect(receipts.map((x) => x.data['txHash'])).toEqual([idOf(rpc, 0), idOf(rpc, 1), idOf(rpc, 2)]);
    for (const x of receipts) expect(x.data['error']).toBeUndefined();
    expect(asked).toHaveLength(3);
    expect(signed).toHaveLength(3);
    expect(rpc.sent).toHaveLength(3);
    // the reduce was sent: nothing here says the venue turned it down
    for (const problem of out.problems) expect(problem).not.toContain('rejected');
    expect(engine.killSwitch.tripped).toBe(true);
    // the chain of receipts still verifies with the note in it, also when read back from the file
    expect((await verifyChain(journal.receipts, receiptSigner.address)).ok).toBe(true);
    const fromFile = await readJournal(path);
    expect((await verifyChain(fromFile, receiptSigner.address)).ok).toBe(true);
    expect(fromFile.filter((x) => x.kind === 'execution').map((x) => x.data['simulation'])).toEqual(notes);
  });

  it('with the same node an opening stays blocked, before the kill switch and after it', async () => {
    const { rpc, engine, signed } = await engineRig({ openOrders: [resting(5)] });
    rpc.otherwise = down();
    const before = await engine.submit(bid());
    expect(before.execution?.result).toEqual({
      ok: false,
      filled: 0n,
      errorName: 'TX_NOT_SIMULATED',
      error: NOT_SIMULATED,
    });
    expect(signed).toEqual([]);
    await engine.kill('operator stop');
    // one cancel and one reduce went out; a new opening is stopped by the gate now, before any bytes
    expect(signed).toHaveLength(2);
    const after = await engine.submit(bid());
    expect(after.decision.verdict).toBe('blocked');
    expect(after.execution).toBeUndefined();
    expect(signed).toHaveLength(2);
  });

  it('kill switch, and the owner says no to what the node did not run: every step is tried and receipted, nothing is signed', async () => {
    const { rpc, engine, journal, executions, signed, asked } = await engineRig(
      { openOrders: [resting(5), resting(6)] },
      { confirm: () => Promise.resolve(false) },
    );
    rpc.otherwise = down();
    const out = await engine.kill('operator stop');
    expect(executions()).toEqual([
      ['cancel', false],
      ['cancel', false],
      ['place', false],
    ]);
    const receipts = journal.receipts.filter((x) => x.kind === 'execution');
    expect(receipts.map((x) => x.data['error'])).toEqual([DECLINED, DECLINED, DECLINED]);
    expect(receipts.map((x) => x.data['simulation'])).toEqual([
      OK_NOT_SIMULATED,
      OK_NOT_SIMULATED,
      OK_NOT_SIMULATED,
    ]);
    expect(out.problems).toEqual(['SOL-PERP: venue rejected the reduce (NotConfirmed)']);
    expect(asked).toHaveLength(3);
    expect(signed).toEqual([]);
    expect(rpc.sent).toEqual([]);
    expect(engine.killSwitch.tripped).toBe(true);
  });

  it('the keeper: a reduce the node says would fail is not held back, and its receipt says so', async () => {
    // 2 SOL long, 11 dUSDT of collateral at the 100 USD mark: maintenance 10 -> health 9, under reduceAtHealth 25
    const { rpc, engine, journal, executions, signed, asked } = await engineRig({ quoteBalance: 1_000_000n });
    rpc.script = [FAILED_RUN];
    const k = await engine.keep();
    if (k?.step.action !== 'reduce') throw new Error(`expected a reduce, got ${String(k?.step.action)}`);
    expect(k.sent).toHaveLength(1);
    expect(k.sent[0]?.execution?.result).toEqual({
      ok: true,
      txHash: idOf(rpc),
      filled: 0n,
      simulation: OK_SIM_FAILED,
    });
    expect(executions()).toEqual([
      ['keeper', true],
      ['place', true],
    ]);
    expect(journal.receipts.at(-1)?.data).toMatchObject({
      action: 'place',
      ok: true,
      txHash: idOf(rpc),
      simulation: OK_SIM_FAILED,
    });
    expect(asked[0]?.simulation?.message).toBe(OK_SIM_FAILED);
    expect(signed).toHaveLength(1);
  });

  it('a receipt of an order the node ran cleanly has no note in it', async () => {
    const { engine, journal } = await engineRig();
    const r = await engine.submit(bid());
    expect(r.execution?.result.ok).toBe(true);
    const exec = journal.receipts.at(-1);
    expect(exec?.data).toMatchObject({ action: 'place', ok: true });
    expect('simulation' in (exec?.data ?? {})).toBe(false);
  });

  it('the trace shows the note next to a transaction that went out without a clean run', async () => {
    const { rpc, engine, journal } = await engineRig({ openOrders: [resting(5)] });
    const clean = renderTrace(journal.receipts, await verifyChain(journal.receipts), { title: 't' });
    expect(clean).not.toContain('TX_NOT_SIMULATED');
    rpc.otherwise = down();
    await engine.kill('operator stop');
    const html = renderTrace(journal.receipts, await verifyChain(journal.receipts), { title: 't' });
    expect(html).toContain('Chain verified');
    // one cancel and one reduce: each row says it was sent, and how
    expect(html.split(OK_NOT_SIMULATED)).toHaveLength(3);
    expect(html).not.toContain('venue said');
  });
});

describe('the question before a signature', () => {
  const { expectation, message } = senderRig();
  const ask = 'Sign and send on Solana devnet: cancel order 7 on SOL-PERP? Type yes to sign: ';

  it('is what it was for a transaction the node ran cleanly', () => {
    expect(signaturePrompt({ what: 'cancel order 7 on SOL-PERP', expectation, message })).toBe(ask);
  });

  it('starts with the wording, on a line of its own, when the node did not run the bytes cleanly', () => {
    for (const [code, wording] of [
      ['TX_NOT_SIMULATED', OK_NOT_SIMULATED],
      ['TX_SIMULATION_FAILED', OK_SIM_FAILED],
    ] as const) {
      const prompt = signaturePrompt({
        what: 'cancel order 7 on SOL-PERP',
        expectation,
        message,
        simulation: { code, message: wording, detail: 'the simulation could not be run: HTTP 503' },
      });
      expect(prompt).toBe(`${wording}\n${ask}`);
      expect(prompt.split('\n')[0]).toMatch(WORDING);
    }
  });
});

describe('the sender of the live demo', () => {
  function live(rpc: SimulatingRpc) {
    const signer = signerFromSeed(key('delegate-seed'));
    const lines: string[] = [];
    const asked: string[] = [];
    const sender = liveVelocitySender({
      env: SOLANA_ON,
      rpc,
      signer,
      confirm: ({ what }) => {
        asked.push(what);
        return Promise.resolve(true);
      },
      log: (line) => lines.push(line),
    });
    const accounts = {
      programId: VELOCITY_PROGRAM_ID,
      state: b58(key('state')),
      user: b58(key('user-account')),
      delegate: signer.address,
      remaining: [b58(key('oracle')), b58(key('perp-market'))],
    };
    const built = (
      data: Uint8Array,
      action: ExpectedAction,
    ): { message: Uint8Array; expectation: GuardExpectation } => ({
      expectation: { accounts, action, recentBlockhash: rpc.blockhash },
      message: buildOrderMessage({
        payer: signer.address,
        programId: accounts.programId,
        state: accounts.state,
        user: accounts.user,
        remaining: accounts.remaining,
        recentBlockhash: rpc.blockhash,
        data,
      }),
    });
    const encoded = encodeIntent(bid(), 0, 9, NOW);
    if (encoded === undefined) throw new Error('the intent does not convert to venue units');
    return {
      sender,
      lines,
      asked,
      cancel: built(encodeCancelOrder(7), { kind: 'cancel', orderId: 7 }),
      opening: built(encoded.data, encoded.action),
    };
  }

  it('has the node run the bytes before it asks, and logs what the node said', async () => {
    const rpc = new SimulatingRpc();
    const { sender, lines, asked, cancel, opening } = live(rpc);
    rpc.script = [FAILED_RUN];
    expect(await sender.signAndSend(opening.message, opening.expectation, 'bid 0.1 SOL')).toEqual({
      sent: false,
      reason: SIM_FAILED,
      code: 'TX_SIMULATION_FAILED',
    });
    expect(asked).toEqual([]);
    expect(rpc.sent).toEqual([]);
    expect(lines).toHaveLength(1);
    expect(lines[0]?.startsWith('[simulation] TX_SIMULATION_FAILED: ')).toBe(true);
    expect(lines[0]).toContain('nothing was signed');

    const ok = await sender.signAndSend(cancel.message, cancel.expectation, 'cancel order 7 on SOL-PERP');
    expect(ok.sent).toBe(true);
    expect(asked).toEqual(['cancel order 7 on SOL-PERP']);
    expect(lines).toHaveLength(2);
    expect(lines[1]?.startsWith('[simulation] ')).toBe(true);
    expect(lines[1]).toContain('without an error');
    expect(rpc.calls.indexOf('simulateTransaction')).toBeLessThan(rpc.calls.indexOf('sendTransaction'));
  });

  it('logs a cancel the node did not run cleanly, asks all the same, and sends it with the note', async () => {
    const rpc = new SimulatingRpc();
    const { sender, lines, asked, cancel } = live(rpc);
    rpc.script = [down()];
    const r = await sender.signAndSend(cancel.message, cancel.expectation, 'cancel order 7 on SOL-PERP');
    expect(r).toMatchObject({
      sent: true,
      simulation: { code: 'TX_NOT_SIMULATED', message: OK_NOT_SIMULATED },
    });
    expect(asked).toEqual(['cancel order 7 on SOL-PERP']);
    expect(rpc.sent).toHaveLength(1);
    expect(lines).toHaveLength(1);
    expect(lines[0]?.startsWith('[simulation] TX_NOT_SIMULATED: ')).toBe(true);
    expect(lines[0]).toContain('HTTP 503');
    expect(lines[0]).toContain('not held back');
    expect(lines[0]).not.toContain('nothing was signed');
  });

  it('is behind the flag like every Solana path', () => {
    const make = (env: Readonly<Record<string, string>>): unknown =>
      liveVelocitySender({
        env,
        rpc: new SimulatingRpc(),
        signer: signerFromSeed(key('delegate-seed')),
        confirm: () => Promise.resolve(true),
        log: () => undefined,
      });
    expect(() => make({})).toThrow(SolanaDisabledError);
    expect(() => make({ CGP_SOLANA: 'yes' })).toThrow(SolanaDisabledError);
    expect(make({ CGP_SOLANA: 'true' })).toBeInstanceOf(GuardedSender);
  });

  it('takes only a node that can simulate; one that cannot blocks every opening, and an exit goes out as not simulated', async () => {
    const rpc = new FakeRpc();
    const signer = signerFromSeed(key('delegate-seed'));
    const asked: string[] = [];
    const sender = liveVelocitySender({
      env: SOLANA_ON,
      // @ts-expect-error the fixture node has no simulateTransaction: the compiler refuses it here
      rpc,
      signer,
      confirm: ({ what }) => {
        asked.push(what);
        return Promise.resolve(true);
      },
      log: () => undefined,
    });
    const accounts = {
      programId: VELOCITY_PROGRAM_ID,
      state: b58(key('state')),
      user: b58(key('user-account')),
      delegate: signer.address,
      remaining: [b58(key('oracle')), b58(key('perp-market'))],
    };
    const message = (data: Uint8Array): Uint8Array =>
      buildOrderMessage({
        payer: signer.address,
        programId: accounts.programId,
        state: accounts.state,
        user: accounts.user,
        remaining: accounts.remaining,
        recentBlockhash: rpc.blockhash,
        data,
      });
    const encoded = encodeIntent(bid(), 0, 9, NOW);
    if (encoded === undefined) throw new Error('the intent does not convert to venue units');
    // if the type is got around, the missing call is a simulation that could not be run
    const opening = await sender.signAndSend(
      message(encoded.data),
      { accounts, action: encoded.action, recentBlockhash: rpc.blockhash },
      'bid',
    );
    expect(opening).toEqual({ sent: false, reason: NOT_SIMULATED, code: 'TX_NOT_SIMULATED' });
    expect(asked).toEqual([]);
    expect(rpc.sent).toEqual([]);
    const exit = await sender.signAndSend(
      message(encodeCancelOrder(7)),
      { accounts, action: { kind: 'cancel', orderId: 7 }, recentBlockhash: rpc.blockhash },
      'cancel',
    );
    expect(exit).toMatchObject({
      sent: true,
      simulation: { code: 'TX_NOT_SIMULATED', message: OK_NOT_SIMULATED },
    });
    expect(asked).toEqual(['cancel']);
    expect(rpc.sent).toHaveLength(1);
  });
});
