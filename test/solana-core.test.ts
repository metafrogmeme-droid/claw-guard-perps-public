// The small Solana pieces: base58, the byte reader, message encoding, the ed25519 signer, the guarded sender
// and the JSON-RPC client. Offline: keys are made in the test and never written, the node is a function.
import { generateKeyPairSync, verify } from 'node:crypto';

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { evmAddress, isEvmAddress } from '../src/venue/address.js';
import { decodeBase58, decodeKey, encodeBase58, isKey } from '../src/chain/solana/base58.js';
import { ByteReader, ByteWriter } from '../src/chain/solana/bytes.js';
import { SolanaDisabledError } from '../src/chain/solana/flag.js';
import {
  decodeMessage,
  encodeLegacyMessage,
  encodeTransaction,
  isSigner,
  isWritable,
} from '../src/chain/solana/message.js';
import { httpRpc, SolanaRpcError } from '../src/chain/solana/rpc.js';
import { GuardedSender } from '../src/chain/solana/sender.js';
import { signerFromKeypairJson, signerFromSeed } from '../src/chain/solana/signer.js';
import type { GuardExpectation } from '../src/chain/solana/txguard.js';
import {
  decodeOrderInstruction,
  encodeCancelOrder,
  encodeModifyOrder,
  encodePlacePerpOrder,
  instructionName,
  NO_CHANGES,
  VELOCITY_PROGRAM_ID,
} from '../src/chain/solana/velocity-ix.js';
import { buildOrderMessage } from '../src/chain/solana/velocity-tx.js';
import { FakeRpc } from './fixtures/solana/rpc.js';
import {
  b58,
  cancelData,
  key,
  modifyData,
  placeData,
  PLAIN_ORDER,
  shortvec,
  unb58,
} from './fixtures/solana/wire.js';

describe('base58', () => {
  it('encodes and decodes known values', () => {
    expect(encodeBase58(new Uint8Array(32))).toBe('11111111111111111111111111111111');
    expect(encodeBase58(Uint8Array.from([0, 0, 1]))).toBe('112');
    expect(encodeBase58(new Uint8Array(0))).toBe('');
    expect(decodeBase58('112')).toEqual(Uint8Array.from([0, 0, 1]));
    expect(encodeBase58(unb58(VELOCITY_PROGRAM_ID))).toBe(VELOCITY_PROGRAM_ID);
    expect(decodeKey(VELOCITY_PROGRAM_ID)).toEqual(unb58(VELOCITY_PROGRAM_ID));
  });

  it('agrees with the independent encoder in the fixtures, both ways (property)', () => {
    fc.assert(
      fc.property(fc.uint8Array({ minLength: 1, maxLength: 80 }), (bytes) => {
        const text = encodeBase58(bytes);
        expect(text).toBe(b58(bytes));
        expect(decodeBase58(text)).toEqual(bytes);
      }),
    );
  });

  it('refuses characters outside the alphabet, an empty string, and keys of another length', () => {
    for (const bad of ['', '0', 'O', 'I', 'l', 'abc def', 'vELoC1+'])
      expect(decodeBase58(bad)).toBeUndefined();
    expect(decodeKey('112')).toBeUndefined();
    expect(isKey(VELOCITY_PROGRAM_ID)).toBe(true);
    expect(isKey('112')).toBe(false);
    expect(isKey(5)).toBe(false);
  });
});

describe('byte reader and writer', () => {
  it('round-trips every width', () => {
    const w = new ByteWriter()
      .u8(7)
      .u16(65_535)
      .u32(4_294_967_295)
      .u64(2n ** 64n - 1n)
      .i64(-5n)
      .bool(true)
      .bool(false);
    w.option<number>(null, () => undefined)
      .option(9, (x) => w.u8(x))
      .compactU16(300)
      .bytes([1, 2]);
    const r = new ByteReader(w.done());
    expect([r.u8(), r.u16(), r.u32(), r.u64(), r.i64(), r.bool(), r.bool()]).toEqual([
      7,
      65_535,
      4_294_967_295,
      2n ** 64n - 1n,
      -5n,
      true,
      false,
    ]);
    expect(r.option(() => r.u8())).toBeNull();
    expect(r.option(() => r.u8())).toBe(9);
    expect(r.compactU16()).toBe(300);
    expect(r.offset).toBe(30);
    expect(r.remaining).toBe(2);
    expect([...r.take(2)]).toEqual([1, 2]);
    expect(r.done()).toBe(true);
    expect(r.error).toBe('ok');
  });

  it('compact-u16 matches the wire format for every length (property)', () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 65_535 }), (n) => {
        const bytes = new ByteWriter().compactU16(n).done();
        expect([...bytes]).toEqual(shortvec(n));
        const r = new ByteReader(bytes);
        expect(r.compactU16()).toBe(n);
        expect(r.done()).toBe(true);
      }),
    );
  });

  it('turns bad, and stays bad, on short input and odd tags', () => {
    const short = new ByteReader(Uint8Array.from([1]));
    expect(short.u32()).toBe(0);
    expect(short.bad).toBe(true);
    expect(short.u64()).toBe(0n);
    expect(short.compactU16()).toBe(0);
    expect(short.done()).toBe(false);
    expect(short.error).toContain('ends after 1 bytes');
    expect(new ByteReader(Uint8Array.from([2])).bool()).toBe(false);
    const tag = new ByteReader(Uint8Array.from([5]));
    tag.tag(5, 'kind');
    expect(tag.error).toContain('kind tag 5');
    const option = new ByteReader(Uint8Array.from([2, 9]));
    expect(option.option(() => option.u8())).toBeNull();
    expect(option.bad).toBe(true);
    const left = new ByteReader(Uint8Array.from([1, 2]));
    left.u8();
    expect(left.done()).toBe(false);
    expect(left.error).toContain('1 byte(s) left over');
    expect(new ByteReader(new Uint8Array(4)).take(-1)).toHaveLength(0);
  });

  it('refuses a compact-u16 written the long way, too large, or too long', () => {
    for (const bytes of [
      [0x80, 0x00],
      [0x81, 0x80, 0x00],
      [0xff, 0xff, 0x04],
      [0x80, 0x80, 0x80, 0x01],
      [0x80],
    ]) {
      const r = new ByteReader(Uint8Array.from(bytes));
      r.compactU16();
      expect(r.bad, JSON.stringify(bytes)).toBe(true);
    }
  });
});

describe('message encoding', () => {
  const payer = b58(key('delegate'));
  const input = {
    payer,
    programId: VELOCITY_PROGRAM_ID,
    state: b58(key('state')),
    user: b58(key('user-account')),
    remaining: [b58(key('oracle')), b58(key('perp-market'))],
    recentBlockhash: b58(key('recent-blockhash')),
    data: encodeCancelOrder(7),
  };

  it('builds a legacy message with the payer first, then writable, then read-only keys', () => {
    const d = decodeMessage(buildOrderMessage(input));
    if (!d.ok) throw new Error(d.error);
    expect(d.message.header).toEqual({
      numRequiredSignatures: 1,
      numReadonlySigned: 0,
      numReadonlyUnsigned: 4,
    });
    expect(d.message.accountKeys).toEqual([
      payer,
      input.user,
      input.state,
      ...input.remaining,
      VELOCITY_PROGRAM_ID,
    ]);
    expect(d.message.accountKeys.map((_, i) => isWritable(d.message, i))).toEqual([
      true,
      true,
      false,
      false,
      false,
      false,
    ]);
    expect(d.message.accountKeys.map((_, i) => isSigner(d.message, i))).toEqual([
      true,
      false,
      false,
      false,
      false,
      false,
    ]);
    expect(d.message.instructions[0]?.accounts).toEqual([2, 1, 0, 3, 4]);
  });

  it('keeps the strongest flags of a key used twice and orders read-only signers before writable keys', () => {
    const other = b58(key('second-signer'));
    const bytes = encodeLegacyMessage({
      payer,
      recentBlockhash: input.recentBlockhash,
      instructions: [
        {
          programId: VELOCITY_PROGRAM_ID,
          accounts: [
            { pubkey: input.user, signer: false, writable: false },
            { pubkey: other, signer: true, writable: false },
            { pubkey: input.user, signer: false, writable: true },
          ],
          data: new Uint8Array([1]),
        },
      ],
    });
    const d = decodeMessage(bytes);
    if (!d.ok) throw new Error(d.error);
    expect(d.message.header).toEqual({
      numRequiredSignatures: 2,
      numReadonlySigned: 1,
      numReadonlyUnsigned: 1,
    });
    expect(d.message.accountKeys).toEqual([payer, other, input.user, VELOCITY_PROGRAM_ID]);
  });

  it('refuses a key or blockhash that is not 32 bytes of base58', () => {
    expect(() => buildOrderMessage({ ...input, user: 'nope' })).toThrow(/account key/);
    expect(() => buildOrderMessage({ ...input, recentBlockhash: '112' })).toThrow(/blockhash/);
  });

  it('wraps one signature and the message as a wire transaction', () => {
    const message = buildOrderMessage(input);
    const wire = encodeTransaction(new Uint8Array(64).fill(9), message);
    expect(wire[0]).toBe(1);
    expect(wire.length).toBe(1 + 64 + message.length);
    expect(() => encodeTransaction(new Uint8Array(63), message)).toThrow(/64 bytes/);
  });
});

describe('instruction data', () => {
  it('encodes exactly what the independent fixture encoder does', () => {
    const hexOf = (b: Uint8Array): string => Buffer.from(b).toString('hex');
    const params = {
      orderType: 1,
      marketType: 1,
      direction: 0,
      userOrderId: 0,
      baseAssetAmount: 100_000_000n,
      price: 91_000_000n,
      marketIndex: 0,
      reduceOnly: false,
      postOnly: 1,
      bitFlags: 0,
      maxTs: null,
      triggerPrice: null,
      triggerCondition: 0,
      oraclePriceOffset: null,
      auctionDuration: null,
      auctionStartPrice: null,
      auctionEndPrice: null,
      builderIdx: null,
      builderFeeTenthBps: null,
    };
    expect(hexOf(encodePlacePerpOrder(params))).toBe(hexOf(placeData(PLAIN_ORDER)));
    const full = {
      ...params,
      maxTs: 5n,
      triggerPrice: 6n,
      oraclePriceOffset: -7n,
      auctionDuration: 8,
      auctionStartPrice: 9n,
      auctionEndPrice: 10n,
      builderIdx: 1,
      builderFeeTenthBps: 12,
    };
    expect(hexOf(encodePlacePerpOrder(full))).toBe(
      hexOf(
        placeData({
          ...PLAIN_ORDER,
          maxTs: 5n,
          triggerPrice: 6n,
          oraclePriceOffset: -7n,
          auctionDuration: 8,
          auctionStartPrice: 9n,
          auctionEndPrice: 10n,
          builderIdx: 1,
          builderFeeTenthBps: 12,
        }),
      ),
    );
    expect(decodeOrderInstruction('place_perp_order', encodePlacePerpOrder(full))).toEqual({
      ok: true,
      instruction: { kind: 'place', params: full },
    });
    expect(hexOf(encodeCancelOrder(7))).toBe(hexOf(cancelData(7)));
    expect(hexOf(encodeCancelOrder(null))).toBe(hexOf(cancelData(undefined)));
    const changes = {
      ...NO_CHANGES,
      direction: 1,
      baseAssetAmount: 2n,
      price: 3n,
      reduceOnly: true,
      postOnly: 2,
      bitFlags: 1,
      maxTs: 4n,
      triggerPrice: 5n,
      triggerCondition: 1,
      oraclePriceOffset: -6n,
      auctionDuration: 7,
      auctionStartPrice: 8n,
      auctionEndPrice: 9n,
      policy: 1,
    };
    expect(hexOf(encodeModifyOrder(7, changes))).toBe(hexOf(modifyData(7, changes)));
    expect(decodeOrderInstruction('modify_order', encodeModifyOrder(null, changes))).toEqual({
      ok: true,
      instruction: { kind: 'modify', orderId: null, params: changes },
    });
    expect(decodeOrderInstruction('cancel_order', encodeCancelOrder(7).subarray(0, 10)).ok).toBe(false);
  });

  it('names the instructions it knows', () => {
    expect(instructionName(encodeCancelOrder(1))).toBe('cancel_order');
    expect(instructionName(placeData(PLAIN_ORDER))).toBe('place_perp_order');
    expect(instructionName(Uint8Array.from([1, 2, 3]))).toBeUndefined();
    expect(instructionName(new Uint8Array(8))).toBeUndefined();
  });
});

function throwaway() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const seed = new Uint8Array(privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(-32));
  const pub = new Uint8Array(publicKey.export({ format: 'der', type: 'spki' }).subarray(-32));
  return { seed, pub, publicKey };
}

describe('delegate signer', () => {
  it('derives the address from the seed and signs so that the public key verifies', () => {
    const { seed, pub, publicKey } = throwaway();
    const signer = signerFromSeed(seed);
    expect(signer.address).toBe(b58(pub));
    const message = key('some message');
    const signature = signer.sign(message);
    expect(signature).toHaveLength(64);
    expect(verify(null, message, publicKey, signature)).toBe(true);
    expect(() => signerFromSeed(new Uint8Array(31))).toThrow(/32 bytes/);
  });

  it('reads a keypair file (64 byte values) and refuses anything else without quoting it', () => {
    const { seed, pub } = throwaway();
    const file = JSON.stringify([...seed, ...pub]);
    expect(signerFromKeypairJson(file).address).toBe(b58(pub));
    const wrongPub = JSON.stringify([...seed, ...key('another public key')]);
    for (const bad of [
      'not json',
      '{}',
      '[1,2,3]',
      JSON.stringify([...seed, ...pub, 0]),
      JSON.stringify([...seed, ...pub].map((b, i) => (i === 3 ? 256 : b))),
      wrongPub,
    ]) {
      let message = '';
      try {
        signerFromKeypairJson(bad);
      } catch (e) {
        message = e instanceof Error ? e.message : String(e);
      }
      expect(message).toMatch(/^the keypair file/);
      expect(message).not.toContain(String(seed[0] ?? '') + ',' + String(seed[1] ?? ''));
    }
  });
});

describe('guarded sender', () => {
  function rig(over: { confirm?: () => Promise<boolean>; env?: Record<string, string> } = {}) {
    const { seed, pub, publicKey } = throwaway();
    const signer = signerFromSeed(seed);
    const rpc = new FakeRpc();
    const asked: string[] = [];
    const sender = new GuardedSender({
      env: over.env ?? { CGP_SOLANA: '1' },
      rpc,
      signer,
      confirm:
        over.confirm ??
        ((r) => {
          asked.push(r.what);
          return Promise.resolve(true);
        }),
      attempts: 3,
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
    return { rpc, sender, expectation, message, asked, publicKey, pub };
  }

  it('guards, checks the cluster, asks, signs that buffer and sends it', async () => {
    const { rpc, sender, expectation, message, asked, publicKey } = rig();
    expect(await sender.latestBlockhash()).toBe(rpc.blockhash);
    const r = await sender.signAndSend(message, expectation, 'cancel order 7 on SOL-PERP');
    if (!r.sent) throw new Error(r.reason);
    expect(asked).toEqual(['cancel order 7 on SOL-PERP']);
    const wire = rpc.sent[0] ?? new Uint8Array();
    expect(Buffer.from(wire.subarray(65)).equals(Buffer.from(message))).toBe(true);
    expect(verify(null, message, publicKey, wire.subarray(1, 65))).toBe(true);
    expect(r.signature).toBe(b58(wire.subarray(1, 65)));
    // the order of the checks: the cluster is read before anyone is asked, and nothing is sent before a yes
    expect(rpc.calls).toEqual(['getLatestBlockhash', 'getGenesisHash', 'sendTransaction']);
  });

  it('refuses bytes the guard blocks, before the cluster is read or anyone is asked', async () => {
    const { rpc, sender, expectation, message, asked } = rig();
    const other = { ...expectation, action: { kind: 'cancel' as const, orderId: 8 } };
    expect(await sender.signAndSend(message, other, 'x')).toEqual({
      sent: false,
      reason: 'Blocked by your rule: TX_INTENT_MISMATCH',
    });
    expect(await sender.signAndSend(Uint8Array.from([1, 2, 3]), expectation, 'x')).toEqual({
      sent: false,
      reason: 'Blocked by your rule: TX_UNDECODABLE',
    });
    expect(asked).toEqual([]);
    expect(rpc.calls).toEqual([]);
    expect(rpc.sent).toEqual([]);
  });

  it('refuses a message built for another delegate key', async () => {
    const { sender } = rig();
    const elsewhere = rig();
    const r = await sender.signAndSend(elsewhere.message, elsewhere.expectation, 'x');
    expect(r).toEqual({
      sent: false,
      reason: 'the transaction was built for another delegate key than the one loaded',
    });
  });

  it('refuses off devnet, and without a yes, and when the prompt fails', async () => {
    const mainnet = rig();
    mainnet.rpc.genesis = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';
    const r = await mainnet.sender.signAndSend(mainnet.message, mainnet.expectation, 'x');
    expect(r.sent).toBe(false);
    expect(!r.sent && r.reason).toContain('mainnet');
    expect(mainnet.asked).toEqual([]);
    const no = rig({ confirm: () => Promise.resolve(false) });
    expect(await no.sender.signAndSend(no.message, no.expectation, 'x')).toEqual({
      sent: false,
      reason: 'not confirmed by the owner; nothing was signed',
    });
    const broken = rig({ confirm: () => Promise.reject(new Error('no terminal')) });
    expect(await broken.sender.signAndSend(broken.message, broken.expectation, 'x')).toEqual({
      sent: false,
      reason: 'not confirmed: no terminal',
    });
    expect([...mainnet.rpc.sent, ...no.rpc.sent, ...broken.rpc.sent]).toEqual([]);
  });

  it('cannot be made while the flag is off', () => {
    expect(() => rig({ env: {} })).toThrow(SolanaDisabledError);
  });

  it('waits for the confirmation, and reports a failure or a timeout', async () => {
    const { rpc, sender } = rig();
    expect(await sender.confirm('sig')).toEqual({ ok: true });
    rpc.status = { confirmed: false, error: '{"InstructionError":[0,"Custom"]}' };
    const failed = await sender.confirm('sig');
    expect(failed.ok).toBe(false);
    expect(failed.error).toContain('failed on chain');
    rpc.status = undefined;
    const timeout = await sender.confirm('sig');
    expect(timeout).toEqual({ ok: false, error: 'not confirmed after 3 status reads; it may still land' });
    rpc.status = { confirmed: false };
    expect((await sender.confirm('sig')).ok).toBe(false);
    // the default wait is a real timer: one short round with it
    const real = new GuardedSender({
      env: { CGP_SOLANA: '1' },
      rpc,
      signer: signerFromSeed(key('seed')),
      confirm: () => Promise.resolve(true),
      attempts: 1,
      waitMs: 1,
    });
    expect((await real.confirm('sig')).ok).toBe(false);
  });
});

describe('JSON-RPC client', () => {
  /** A node that answers each method from a table and records the requests. */
  function node(answers: Readonly<Record<string, unknown>>, status = 200) {
    const requests: { method: string; params: unknown[] }[] = [];
    const fetchFn = (_url: string, init: RequestInit): Promise<Response> => {
      const body = JSON.parse(typeof init.body === 'string' ? init.body : '{}') as {
        id: number;
        method: string;
        params: unknown[];
      };
      requests.push({ method: body.method, params: body.params });
      const answer = answers[body.method];
      const payload =
        answer instanceof Error
          ? { jsonrpc: '2.0', id: body.id, error: { code: -32000, message: answer.message } }
          : { jsonrpc: '2.0', id: body.id, result: answer };
      return Promise.resolve(new Response(JSON.stringify(payload), { status }));
    };
    return { requests, rpc: httpRpc('https://node.example', fetchFn) };
  }
  const data = Buffer.from([1, 2, 3]).toString('base64');
  const account = { owner: VELOCITY_PROGRAM_ID, data: [data, 'base64'], executable: false, lamports: 42 };

  it('reads accounts, balances, blockhash, signatures, logs and status', async () => {
    const { rpc, requests } = node({
      getGenesisHash: 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG',
      getAccountInfo: { value: account },
      getMultipleAccounts: { value: [account, null] },
      getProgramAccounts: [
        { pubkey: VELOCITY_PROGRAM_ID, account },
        { pubkey: 'x', account: null },
      ],
      getBalance: { value: 7 },
      getLatestBlockhash: { value: { blockhash: 'hash', lastValidBlockHeight: 1 } },
      getSignaturesForAddress: [
        { signature: 'a', blockTime: 5, err: null },
        { signature: 'b', blockTime: null, err: { InstructionError: [0, 'Custom'] } },
      ],
      getTransaction: { meta: { logMessages: ['one', 2, 'three'] } },
      sendTransaction: 'sent-signature',
      getSignatureStatuses: { value: [{ confirmationStatus: 'finalized', err: null }] },
    });
    expect(await rpc.getGenesisHash()).toBe('EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG');
    const want = {
      owner: VELOCITY_PROGRAM_ID,
      data: Uint8Array.from([1, 2, 3]),
      executable: false,
      lamports: 42n,
    };
    expect(await rpc.getAccount('addr')).toEqual(want);
    expect(await rpc.getAccounts(['a', 'b'])).toEqual([want, undefined]);
    expect(await rpc.getAccounts([])).toEqual([]);
    expect(
      await rpc.getProgramAccounts(VELOCITY_PROGRAM_ID, [
        { dataSize: 3 },
        { memcmp: { offset: 0, bytes: Uint8Array.from([0, 1]) } },
      ]),
    ).toEqual([{ address: VELOCITY_PROGRAM_ID, account: want }]);
    expect(await rpc.getBalance('addr')).toBe(7n);
    expect(await rpc.getLatestBlockhash()).toBe('hash');
    expect(await rpc.getSignaturesForAddress('addr', 2)).toEqual([
      { signature: 'a', blockTime: 5, failed: false },
      { signature: 'b', blockTime: undefined, failed: true },
    ]);
    expect(await rpc.getTransactionLogs('a')).toEqual(['one', 'three']);
    expect(await rpc.sendTransaction(Uint8Array.from([9, 9]))).toBe('sent-signature');
    expect(await rpc.getSignatureStatus('a')).toEqual({ confirmed: true });
    const gpa = requests.find((r) => r.method === 'getProgramAccounts');
    expect(gpa?.params[1]).toMatchObject({
      filters: [{ dataSize: 3 }, { memcmp: { offset: 0, bytes: '12' } }],
    });
    expect(requests.find((r) => r.method === 'sendTransaction')?.params[0]).toBe(
      Buffer.from([9, 9]).toString('base64'),
    );
  });

  it('answers undefined for what a node does not have', async () => {
    const { rpc } = node({
      getAccountInfo: { value: null },
      getTransaction: null,
      getSignatureStatuses: { value: [null] },
    });
    expect(await rpc.getAccount('addr')).toBeUndefined();
    expect(await rpc.getTransactionLogs('a')).toBeUndefined();
    expect(await rpc.getSignatureStatus('a')).toBeUndefined();
    const failed = node({
      getSignatureStatuses: { value: [{ confirmationStatus: 'processed', err: { e: 1 } }] },
    });
    expect(await failed.rpc.getSignatureStatus('a')).toEqual({ confirmed: false, error: '{"e":1}' });
  });

  it('turns RPC errors, HTTP errors and odd answers into errors', async () => {
    const { rpc } = node({
      getGenesisHash: new Error('node is behind'),
      getAccountInfo: { value: { owner: 'x', data: ['zz', 'base58'] } },
      getBalance: { value: 'seven' },
      getLatestBlockhash: { value: {} },
    });
    await expect(rpc.getGenesisHash()).rejects.toThrow(/getGenesisHash: node is behind/);
    await expect(rpc.getAccount('a')).rejects.toThrow(/not base64/);
    await expect(rpc.getBalance('a')).rejects.toThrow(SolanaRpcError);
    await expect(rpc.getLatestBlockhash()).rejects.toThrow(/something else than text/);
    await expect(node({}, 503).rpc.getGenesisHash()).rejects.toThrow(/HTTP 503/);
    const noMessage = node({ getGenesisHash: 'x' });
    const bare = httpRpc('https://node.example', () =>
      Promise.resolve(new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: 1 } }))),
    );
    await expect(bare.getGenesisHash()).rejects.toThrow(/RPC error/);
    expect(await noMessage.rpc.getGenesisHash()).toBe('x');
  });

  it('uses the global fetch by default, which tests have disabled', async () => {
    await expect(httpRpc('https://api.devnet.solana.com').getGenesisHash()).rejects.toThrow(
      /network is disabled in tests/,
    );
  });
});

describe('EVM addresses', () => {
  it('narrows a venue address for EVM-only code and refuses a Solana one', () => {
    const a = '0x478769e1177c0773c43a593dccc4ad15f15f1394';
    expect(isEvmAddress(a)).toBe(true);
    expect(evmAddress(a, 'the margin bank')).toBe(a);
    expect(isEvmAddress(VELOCITY_PROGRAM_ID)).toBe(false);
    expect(() => evmAddress(VELOCITY_PROGRAM_ID, 'the venue account')).toThrow(
      /the venue account is not an EVM address/,
    );
  });
});
