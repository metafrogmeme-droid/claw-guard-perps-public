// The transaction guard, offline: every Velocity instruction that is off the allowlist, one by one, and the
// off-chain ("signed message") path. The discriminators here are computed in this file from the IDL's
// instruction names, not taken from the code under test. No network, no real key.
import { createHash } from 'node:crypto';

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { decodeMessage, isOffchainMessage } from '../src/chain/solana/message.js';
import { GuardedSender } from '../src/chain/solana/sender.js';
import { signerFromSeed, type DelegateSigner } from '../src/chain/solana/signer.js';
import { guardTransaction, type GuardExpectation } from '../src/chain/solana/txguard.js';
import {
  instructionName,
  ORDER_INSTRUCTIONS,
  REFUSED_INSTRUCTIONS,
  VELOCITY_PROGRAM_ID,
} from '../src/chain/solana/velocity-ix.js';
import { FakeRpc } from './fixtures/solana/rpc.js';
import { SOLANA_ON } from './fixtures/solana/velocity.js';
import {
  b58,
  buildMessage,
  cat,
  key,
  orderParamsBytes,
  placeData,
  PLAIN_ORDER,
  PROGRAMS,
  u16,
  u64,
  unb58,
  type RawInstruction,
  type RawMessage,
} from './fixtures/solana/wire.js';

/** sha256("global:<name>")[0..8], the Anchor rule, written out here on its own. */
const disc = (name: string): Uint8Array =>
  new Uint8Array(createHash('sha256').update(`global:${name}`).digest().subarray(0, 8));

/** Instructions of the Velocity program (IDL v2.169.0) that a delegate key must never be made to sign. */
const MUST_REFUSE = [
  // moving money, or changing who may
  'withdraw',
  'deposit',
  'transfer_deposit',
  'transfer_deposit_by_delegate',
  'transfer_perp_position',
  'update_user_delegate',
  'update_user_allow_delegate_transfer',
  'update_user_equity_floor',
  // orders the gate did not see one by one, or that take or make at once
  'place_orders',
  'place_scale_orders',
  'place_and_take_perp_order',
  'place_and_make_perp_order',
  // signed-message (off-chain) orders
  'place_signed_msg_taker_order',
  'place_and_make_signed_msg_perp_order',
  // modify and cancel by anything but the one order id the guard compares
  'modify_order_by_user_id',
  'cancel_order_by_user_id',
  'cancel_orders',
  'cancel_orders_by_ids',
] as const;

/** Other instructions of the program, which the guard has no name for. They are refused all the same. */
const NOT_NAMED = [
  'place_spot_order',
  'place_and_take_spot_order',
  'settle_pnl',
  'liquidate_perp',
  'delete_user',
  'update_user_margin_trading_enabled',
  'initialize_user',
  'an_instruction_that_does_not_exist',
] as const;

const delegate = key('delegate');
const user = key('user-account');
const state = key('state');
const oracle = key('sol-oracle');
const spotMarket = key('quote-spot-market');
const perpMarket = key('sol-perp-market');
const blockhash = key('recent-blockhash');

const expectation: GuardExpectation = {
  accounts: {
    programId: VELOCITY_PROGRAM_ID,
    state: b58(state),
    user: b58(user),
    delegate: b58(delegate),
    remaining: [b58(oracle), b58(spotMarket), b58(perpMarket)],
  },
  action: {
    kind: 'place',
    order: {
      marketIndex: 0,
      direction: 'long',
      baseAssetAmount: 100_000_000n,
      price: 91_000_000n,
      reduceOnly: false,
      postOnly: true,
      maxTs: null,
    },
  },
  recentBlockhash: b58(blockhash),
};

const velocityIx = (data: Uint8Array): RawInstruction => ({
  program: PROGRAMS.velocity,
  accounts: [state, user, delegate, oracle, spotMarket, perpMarket],
  data,
});

const message = (instructions: readonly RawInstruction[], over: Partial<RawMessage> = {}): Uint8Array =>
  buildMessage({
    signers: [delegate],
    writable: [user],
    readonly: [state, oracle, spotMarket, perpMarket, PROGRAMS.velocity],
    blockhash,
    instructions,
    ...over,
  });

const allowedPlace = velocityIx(placeData(PLAIN_ORDER));
/** Argument bytes after the discriminator: the guard must not need to understand them to refuse. */
const SOME_ARGS = cat(u64(1_000_000n), u16(0), [1]);

describe('the fixture this file refuses from', () => {
  it('passes with the place order alone', () => {
    const r = guardTransaction(message([allowedPlace]), expectation);
    expect(r).toMatchObject({ ok: true, codes: [], message: 'Allowed: within your limits' });
  });

  it('lists the same instructions the guard names', () => {
    expect([...REFUSED_INSTRUCTIONS].sort()).toEqual([...MUST_REFUSE].sort());
    expect(new Set(MUST_REFUSE).size).toBe(MUST_REFUSE.length);
    for (const name of MUST_REFUSE) expect(ORDER_INSTRUCTIONS).not.toContain(name);
  });
});

describe('every named Velocity instruction off the allowlist', () => {
  it.each(MUST_REFUSE)('%s on its own: blocked, and the detail names it', (name) => {
    for (const data of [disc(name), cat(disc(name), SOME_ARGS)]) {
      expect(instructionName(data)).toBe(name);
      const r = guardTransaction(message([velocityIx(data)]), expectation);
      expect(r.ok).toBe(false);
      // refused as an instruction, and there is no order left that matches the intent
      expect(r.codes).toEqual(['TX_IX_NOT_ALLOWED', 'TX_INTENT_MISMATCH']);
      expect(r.details['TX_IX_NOT_ALLOWED']).toBe(`Velocity instruction ${name} is not on the allowlist`);
      expect(r.message).toBe('Blocked by your rule: TX_IX_NOT_ALLOWED, TX_INTENT_MISMATCH');
    }
  });

  it.each(MUST_REFUSE)('%s next to the allowed order, before or after it: still blocked', (name) => {
    const extra = velocityIx(cat(disc(name), SOME_ARGS));
    for (const instructions of [
      [allowedPlace, extra],
      [extra, allowedPlace],
    ]) {
      const r = guardTransaction(message(instructions), expectation);
      expect(r.ok).toBe(false);
      // the order itself matches, so the refused instruction is the only thing that fires
      expect(r.codes).toEqual(['TX_IX_NOT_ALLOWED']);
      expect(r.details['TX_IX_NOT_ALLOWED']).toBe(`Velocity instruction ${name} is not on the allowlist`);
      expect(r.message).toBe('Blocked by your rule: TX_IX_NOT_ALLOWED');
    }
  });
});

describe('Velocity instructions the guard has no name for', () => {
  it.each(NOT_NAMED)('%s: blocked as an unknown instruction', (name) => {
    const data = cat(disc(name), SOME_ARGS);
    expect(instructionName(data)).toBeUndefined();
    const alone = guardTransaction(message([velocityIx(data)]), expectation);
    expect(alone.codes).toEqual(['TX_IX_NOT_ALLOWED', 'TX_INTENT_MISMATCH']);
    expect(alone.details['TX_IX_NOT_ALLOWED']).toBe('Velocity instruction unknown is not on the allowlist');
    const beside = guardTransaction(message([allowedPlace, velocityIx(data)]), expectation);
    expect(beside.ok).toBe(false);
    expect(beside.codes).toEqual(['TX_IX_NOT_ALLOWED']);
  });

  it('data too short to carry a discriminator is an unknown instruction too', () => {
    for (const data of [
      new Uint8Array(0),
      Uint8Array.from([0x45]),
      disc('place_perp_order').subarray(0, 7),
    ]) {
      expect(instructionName(data)).toBeUndefined();
      const r = guardTransaction(message([allowedPlace, velocityIx(data)]), expectation);
      expect(r.ok).toBe(false);
      expect(r.codes).toEqual(['TX_IX_NOT_ALLOWED']);
    }
  });

  it('any data that does not start with one of the three order discriminators is refused (property)', () => {
    const allowed = ORDER_INSTRUCTIONS.map((n) => Buffer.from(disc(n)).toString('hex'));
    let checked = 0;
    fc.assert(
      fc.property(fc.uint8Array({ minLength: 0, maxLength: 96 }), (data) => {
        fc.pre(!allowed.includes(Buffer.from(data.subarray(0, 8)).toString('hex')));
        checked += 1;
        const r = guardTransaction(message([allowedPlace, velocityIx(data)]), expectation);
        expect(r.ok).toBe(false);
        expect(r.codes).toContain('TX_IX_NOT_ALLOWED');
      }),
      { numRuns: 500 },
    );
    expect(checked).toBeGreaterThanOrEqual(400);
  });
});

// What a wallet signs for an off-chain message: 0xff, "solana offchain", then a version byte and a body.
const OFFCHAIN_PREFIX = cat([0xff], Buffer.from('solana offchain'));
const offchainMessage = cat(
  OFFCHAIN_PREFIX,
  [0],
  key('domain'),
  [0, 1],
  delegate,
  u16(5),
  Buffer.from('hello'),
);

/**
 * A signed-message order as the venue's clients sign it: the borsh bytes of the order message, written out as
 * hex text, and that text signed as it is. Never a transaction.
 */
const signedMsgOrderBorsh = cat(
  disc('SignedMsgOrderParamsMessage'),
  orderParamsBytes(PLAIN_ORDER),
  u16(0), // sub account
  u64(412_000_000n), // slot
  Buffer.from('a1b2c3d4'), // uuid
  [0, 0, 0], // no take profit, no stop loss, no max margin ratio
);
const signedMsgOrderHexText = Uint8Array.from(Buffer.from(Buffer.from(signedMsgOrderBorsh).toString('hex')));

describe('off-chain signed messages', () => {
  it('knows the prefix, and only the whole prefix', () => {
    expect(OFFCHAIN_PREFIX).toHaveLength(16);
    expect(isOffchainMessage(OFFCHAIN_PREFIX)).toBe(true);
    expect(isOffchainMessage(offchainMessage)).toBe(true);
    expect(isOffchainMessage(OFFCHAIN_PREFIX.subarray(0, 15))).toBe(false);
    expect(isOffchainMessage(cat([0xff], Buffer.from('solana offchaim'), [0]))).toBe(false);
    expect(isOffchainMessage(cat([0xfe], Buffer.from('solana offchain'), [0]))).toBe(false);
    expect(isOffchainMessage(cat([0x80], OFFCHAIN_PREFIX))).toBe(false);
    expect(isOffchainMessage(new Uint8Array(0))).toBe(false);
    expect(isOffchainMessage(message([allowedPlace]))).toBe(false);
  });

  it('is refused as what it is, not by the accident of a version byte', () => {
    expect(decodeMessage(offchainMessage)).toEqual({
      ok: false,
      error: 'an off-chain signed message, not a transaction',
    });
    const r = guardTransaction(offchainMessage, expectation);
    expect(r.ok).toBe(false);
    expect(r.codes).toEqual(['TX_UNDECODABLE']);
    expect(r.details['TX_UNDECODABLE']).toContain('off-chain signed message');
    expect(r.message).toBe('Blocked by your rule: TX_UNDECODABLE');
    // the bare prefix, with nothing after it, is refused the same way
    expect(guardTransaction(OFFCHAIN_PREFIX, expectation).details['TX_UNDECODABLE']).toContain(
      'off-chain signed message',
    );
  });

  it('a signed-message order is not a transaction: its hex text and its raw bytes are both blocked', () => {
    for (const bytes of [signedMsgOrderHexText, signedMsgOrderBorsh]) {
      const r = guardTransaction(bytes, expectation);
      expect(r.ok).toBe(false);
      expect(r.codes).toEqual(['TX_UNDECODABLE']);
      expect(r.message).toBe('Blocked by your rule: TX_UNDECODABLE');
    }
  });

  it('no hex text passes the guard (property)', () => {
    fc.assert(
      fc.property(fc.uint8Array({ minLength: 0, maxLength: 300 }), (raw) => {
        const text = Uint8Array.from(Buffer.from(Buffer.from(raw).toString('hex')));
        expect(guardTransaction(text, expectation).ok).toBe(false);
      }),
      { numRuns: 300 },
    );
  });
});

describe('the sender signs nothing but a guarded transaction', () => {
  function rig() {
    const real = signerFromSeed(key('delegate-seed'));
    const signed: Uint8Array[] = [];
    const signer: DelegateSigner = {
      address: real.address,
      sign: (bytes) => {
        signed.push(bytes);
        return real.sign(bytes);
      },
    };
    const rpc = new FakeRpc();
    const asked: string[] = [];
    const sender = new GuardedSender({
      env: SOLANA_ON,
      rpc,
      signer,
      confirm: ({ what }) => {
        asked.push(what);
        return Promise.resolve(true);
      },
      sleep: () => Promise.resolve(),
    });
    const mine: GuardExpectation = {
      ...expectation,
      accounts: { ...expectation.accounts, delegate: real.address },
      recentBlockhash: rpc.blockhash,
    };
    return { sender, rpc, signed, asked, mine };
  }

  it('an off-chain message or a signed-message order: no prompt, no signature, nothing sent', async () => {
    for (const bytes of [offchainMessage, signedMsgOrderHexText, signedMsgOrderBorsh]) {
      const { sender, rpc, signed, asked, mine } = rig();
      const r = await sender.signAndSend(bytes, mine, 'a signed-message order');
      expect(r).toEqual({ sent: false, reason: 'Blocked by your rule: TX_UNDECODABLE' });
      expect(asked).toEqual([]);
      expect(signed).toEqual([]);
      expect(rpc.sent).toEqual([]);
      expect(rpc.calls).toEqual([]);
    }
  });

  it('a transaction that carries a signed-message instruction: no prompt, no signature, nothing sent', async () => {
    for (const name of ['place_signed_msg_taker_order', 'place_and_make_signed_msg_perp_order']) {
      const { sender, rpc, signed, asked, mine } = rig();
      const bytes = buildMessage({
        signers: [unb58(mine.accounts.delegate)],
        writable: [user],
        readonly: [state, oracle, spotMarket, perpMarket, PROGRAMS.velocity],
        blockhash,
        instructions: [
          {
            program: PROGRAMS.velocity,
            accounts: [state, user, unb58(mine.accounts.delegate), oracle, spotMarket, perpMarket],
            data: cat(disc(name), signedMsgOrderBorsh),
          },
        ],
      });
      const r = await sender.signAndSend(bytes, mine, name);
      expect(r).toEqual({
        sent: false,
        reason: 'Blocked by your rule: TX_IX_NOT_ALLOWED, TX_INTENT_MISMATCH',
      });
      expect(asked).toEqual([]);
      expect(signed).toEqual([]);
      expect(rpc.sent).toEqual([]);
    }
  });

  it('has one method that signs, and that one runs the guard first', () => {
    // a method added here that signs arbitrary bytes would be a way around the guard: it has to show up in this list
    expect(Object.getOwnPropertyNames(GuardedSender.prototype).sort()).toEqual([
      'confirm',
      'constructor',
      'latestBlockhash',
      'signAndSend',
    ]);
  });
});
