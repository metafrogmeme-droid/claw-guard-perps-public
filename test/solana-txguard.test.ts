// The transaction guard, offline. Every message here is built byte by byte in test/fixtures/solana/wire.ts.
// Only the first one is the order the gate let through; every other one must be refused before signing.
import { describe, expect, it } from 'vitest';

import { decodeMessage } from '../src/chain/solana/message.js';
import {
  guardTransaction,
  TX_CODES,
  type ExpectedAction,
  type GuardExpectation,
} from '../src/chain/solana/txguard.js';
import {
  anchorDiscriminator,
  COMPUTE_BUDGET_PROGRAM_ID,
  VELOCITY_PROGRAM_ID,
} from '../src/chain/solana/velocity-ix.js';
import {
  advanceNonce,
  b58,
  buildMessage,
  cancelData,
  cat,
  computeUnitLimit,
  computeUnitPrice,
  DISC,
  hex,
  key,
  modifyData,
  placeData,
  PLAIN_ORDER,
  PROGRAMS,
  tokenApprove,
  tokenSetAuthority,
  tokenTransfer,
  u16,
  u64,
  type RawInstruction,
  type RawMessage,
} from './fixtures/solana/wire.js';

const delegate = key('delegate');
const owner = key('owner');
const user = key('user-account');
const state = key('state');
const oracle = key('sol-oracle');
const spotMarket = key('quote-spot-market');
const perpMarket = key('sol-perp-market');
const blockhash = key('recent-blockhash');
const stranger = key('stranger');
const tokenAccount = key('token-account');

const PLACE: ExpectedAction = {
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
};

const expected = (action: ExpectedAction = PLACE): GuardExpectation => ({
  accounts: {
    programId: VELOCITY_PROGRAM_ID,
    state: b58(state),
    user: b58(user),
    delegate: b58(delegate),
    remaining: [b58(oracle), b58(spotMarket), b58(perpMarket)],
  },
  action,
  recentBlockhash: b58(blockhash),
});

/** The Velocity instruction with the accounts the program expects: state, user, authority, then read-only extras. */
const velocityIx = (data: Uint8Array, authority = delegate): RawInstruction => ({
  program: PROGRAMS.velocity,
  accounts: [state, user, authority, oracle, spotMarket, perpMarket],
  data,
});

const base = (instructions: readonly RawInstruction[], over: Partial<RawMessage> = {}): RawMessage => ({
  signers: [delegate],
  writable: [user],
  readonly: [state, oracle, spotMarket, perpMarket, PROGRAMS.velocity],
  blockhash,
  instructions,
  ...over,
});

const budget = (data: Uint8Array): RawInstruction => ({
  program: PROGRAMS.computeBudget,
  accounts: [],
  data,
});
/** The same message shape with the ComputeBudget program among the read-only keys. */
const withBudget = (instructions: readonly RawInstruction[]): RawMessage =>
  base(instructions, {
    readonly: [state, oracle, spotMarket, perpMarket, PROGRAMS.velocity, PROGRAMS.computeBudget],
  });

const allowedMessage = buildMessage(base([velocityIx(placeData(PLAIN_ORDER))]));

function blocked(bytes: Uint8Array, code: (typeof TX_CODES)[number], exp = expected()): void {
  const r = guardTransaction(bytes, exp);
  expect(r.ok).toBe(false);
  expect(r.codes).toContain(code);
  expect(r.message).toBe(`Blocked by your rule: ${r.codes.join(', ')}`);
  expect(Object.keys(r.details)).toEqual(expect.arrayContaining([...r.codes]));
}

describe('program ids and discriminators', () => {
  it('pins the program ids', () => {
    expect(VELOCITY_PROGRAM_ID).toBe('vELoC1audYbSYVRXn1vPaV8Axoa9oU6BYmNGZZBDZ1P');
    expect(COMPUTE_BUDGET_PROGRAM_ID).toBe('ComputeBudget111111111111111111111111111111');
  });

  it('derives the Anchor discriminators the IDL lists', () => {
    for (const [name, want] of Object.entries(DISC)) {
      expect(Buffer.from(anchorDiscriminator(name)).toString('hex'), name).toBe(want);
    }
  });

  it('lists the six codes, blocking only', () => {
    expect(TX_CODES).toEqual([
      'TX_UNDECODABLE',
      'TX_LOOKUP_TABLE',
      'TX_PROGRAM_NOT_ALLOWED',
      'TX_IX_NOT_ALLOWED',
      'TX_SIGNER_MISMATCH',
      'TX_INTENT_MISMATCH',
    ]);
  });
});

describe('message decoding', () => {
  it('decodes a legacy message', () => {
    const d = decodeMessage(allowedMessage);
    if (!d.ok) throw new Error(d.error);
    expect(d.message.version).toBe('legacy');
    expect(d.message.header).toEqual({
      numRequiredSignatures: 1,
      numReadonlySigned: 0,
      numReadonlyUnsigned: 5,
    });
    expect(d.message.accountKeys[0]).toBe(b58(delegate));
    expect(d.message.accountKeys[1]).toBe(b58(user));
    expect(d.message.recentBlockhash).toBe(b58(blockhash));
    expect(d.message.instructions).toHaveLength(1);
    expect(d.message.addressTableLookups).toEqual([]);
  });

  it('decodes a v0 message with a lookup table', () => {
    const d = decodeMessage(
      buildMessage(
        base([velocityIx(placeData(PLAIN_ORDER))], {
          version: 0,
          lookups: [{ table: key('table'), writable: [3], readonly: [1, 2] }],
        }),
      ),
    );
    if (!d.ok) throw new Error(d.error);
    expect(d.message.version).toBe(0);
    expect(d.message.addressTableLookups).toEqual([
      { accountKey: b58(key('table')), writableIndexes: [3], readonlyIndexes: [1, 2] },
    ]);
  });

  it('refuses a message cut short at any byte', () => {
    for (let n = 0; n < allowedMessage.length; n++)
      expect(decodeMessage(allowedMessage.subarray(0, n)).ok).toBe(false);
  });
});

describe('allowed', () => {
  it('lets the gated place through', () => {
    const r = guardTransaction(allowedMessage, expected());
    expect(r.codes).toEqual([]);
    expect(r.ok).toBe(true);
    expect(r.message).toBe('Allowed: within your limits');
  });

  it('lets it through with one compute unit limit and one modest unit price', () => {
    const bytes = buildMessage(
      withBudget([
        budget(computeUnitLimit(200_000)),
        budget(computeUnitPrice(1_000n)),
        velocityIx(placeData(PLAIN_ORDER)),
      ]),
    );
    expect(guardTransaction(bytes, expected()).ok).toBe(true);
  });

  it('lets a v0 message through when it has no lookup table', () => {
    const bytes = buildMessage(base([velocityIx(placeData(PLAIN_ORDER))], { version: 0 }));
    expect(guardTransaction(bytes, expected()).ok).toBe(true);
  });

  it('lets a short sell with reduce-only and an expiry through when the intent says so', () => {
    const order = { ...PLAIN_ORDER, direction: 1, reduceOnly: true, postOnly: 0, maxTs: 1_796_170_000n };
    const action: ExpectedAction = {
      kind: 'place',
      order: { ...PLACE.order, direction: 'short', reduceOnly: true, postOnly: false, maxTs: 1_796_170_000n },
    };
    expect(guardTransaction(buildMessage(base([velocityIx(placeData(order))])), expected(action)).ok).toBe(
      true,
    );
  });

  it('lets a cancel of the exact order through', () => {
    const bytes = buildMessage(base([velocityIx(cancelData(272))]));
    expect(guardTransaction(bytes, expected({ kind: 'cancel', orderId: 272 })).ok).toBe(true);
  });

  it('lets a modify of the exact order with the exact changes through', () => {
    const bytes = buildMessage(base([velocityIx(modifyData(272, { price: 90_000_000n }))]));
    const action: ExpectedAction = { kind: 'modify', orderId: 272, changes: { price: 90_000_000n } };
    expect(guardTransaction(bytes, expected(action)).ok).toBe(true);
  });
});

describe('extra instructions', () => {
  const withExtra = (extra: RawInstruction, more: Partial<RawMessage> = {}): Uint8Array =>
    buildMessage(
      base([velocityIx(placeData(PLAIN_ORDER)), extra], {
        writable: [user, tokenAccount],
        readonly: [
          state,
          oracle,
          spotMarket,
          perpMarket,
          stranger,
          PROGRAMS.velocity,
          PROGRAMS.token,
          PROGRAMS.token2022,
          PROGRAMS.system,
        ],
        ...more,
      }),
    );
  const token = (data: Uint8Array, program: Uint8Array = PROGRAMS.token): RawInstruction => ({
    program,
    accounts: [tokenAccount, stranger, delegate],
    data,
  });

  it('refuses an extra SPL Transfer', () => {
    blocked(withExtra(token(tokenTransfer(1_000_000n))), 'TX_PROGRAM_NOT_ALLOWED');
  });
  it('refuses an extra SPL Approve', () => {
    blocked(withExtra(token(tokenApprove(1_000_000n))), 'TX_PROGRAM_NOT_ALLOWED');
  });
  it('refuses an extra SPL SetAuthority', () => {
    blocked(withExtra(token(tokenSetAuthority(stranger))), 'TX_PROGRAM_NOT_ALLOWED');
  });
  it('refuses the same on Token-2022', () => {
    blocked(withExtra(token(tokenTransfer(1n), PROGRAMS.token2022)), 'TX_PROGRAM_NOT_ALLOWED');
  });
  it('refuses a durable nonce (AdvanceNonceAccount first)', () => {
    const nonce: RawInstruction = {
      program: PROGRAMS.system,
      accounts: [tokenAccount, stranger, delegate],
      data: advanceNonce(),
    };
    const bytes = buildMessage(
      base([nonce, velocityIx(placeData(PLAIN_ORDER))], {
        writable: [user, tokenAccount],
        readonly: [state, oracle, spotMarket, perpMarket, stranger, PROGRAMS.velocity, PROGRAMS.system],
      }),
    );
    blocked(bytes, 'TX_PROGRAM_NOT_ALLOWED');
  });
  it('refuses the order sent to another program', () => {
    const wrong = key('look-alike-program');
    const bytes = buildMessage(
      base([{ ...velocityIx(placeData(PLAIN_ORDER)), program: wrong }], {
        readonly: [state, oracle, spotMarket, perpMarket, wrong],
      }),
    );
    blocked(bytes, 'TX_PROGRAM_NOT_ALLOWED');
  });
  it('refuses two order instructions, even two identical ones', () => {
    blocked(
      buildMessage(base([velocityIx(placeData(PLAIN_ORDER)), velocityIx(placeData(PLAIN_ORDER))])),
      'TX_INTENT_MISMATCH',
    );
  });
  it('refuses a cancel riding along with the place', () => {
    blocked(
      buildMessage(base([velocityIx(placeData(PLAIN_ORDER)), velocityIx(cancelData(1))])),
      'TX_INTENT_MISMATCH',
    );
  });
  it('refuses a message with no order instruction at all', () => {
    blocked(buildMessage(withBudget([budget(computeUnitLimit(200_000))])), 'TX_INTENT_MISMATCH');
  });
});

describe('address lookup tables', () => {
  it('refuses any lookup table', () => {
    const bytes = buildMessage(
      base([velocityIx(placeData(PLAIN_ORDER))], {
        version: 0,
        lookups: [{ table: key('table'), writable: [0], readonly: [] }],
      }),
    );
    blocked(bytes, 'TX_LOOKUP_TABLE');
  });
});

describe('Velocity instructions outside the allowlist', () => {
  const ix = (name: keyof typeof DISC, args: Uint8Array): Uint8Array =>
    buildMessage(base([velocityIx(cat(hex(DISC[name]), args))]));

  it('refuses withdraw', () => {
    blocked(ix('withdraw', cat(u16(0), u64(1_000_000n), [0])), 'TX_IX_NOT_ALLOWED');
  });
  it('refuses transferDepositByDelegate', () => {
    blocked(ix('transfer_deposit_by_delegate', cat(u16(0), u64(1_000_000n), u64(0n))), 'TX_IX_NOT_ALLOWED');
  });
  it('refuses updateUserDelegate', () => {
    blocked(ix('update_user_delegate', cat(u16(0), stranger)), 'TX_IX_NOT_ALLOWED');
  });
  it('refuses a signed-message (off-chain) order', () => {
    blocked(ix('place_signed_msg_taker_order', cat([4, 0, 0, 0], [1, 2, 3, 4], [1])), 'TX_IX_NOT_ALLOWED');
  });
  it('refuses place_orders, place-and-take and a bulk cancel', () => {
    blocked(ix('place_orders', cat([0, 0, 0, 0])), 'TX_IX_NOT_ALLOWED');
    blocked(ix('place_and_take_perp_order', cat([0])), 'TX_IX_NOT_ALLOWED');
    blocked(ix('cancel_orders', cat([0, 0, 0])), 'TX_IX_NOT_ALLOWED');
  });
  it('refuses an unknown discriminator and data shorter than one', () => {
    blocked(buildMessage(base([velocityIx(hex('0102030405060708'))])), 'TX_IX_NOT_ALLOWED');
    blocked(buildMessage(base([velocityIx(hex('45a15d'))])), 'TX_IX_NOT_ALLOWED');
  });
});

describe('parameter mismatch against the gated intent', () => {
  const place = (over: Partial<typeof PLAIN_ORDER>): Uint8Array =>
    buildMessage(base([velocityIx(placeData({ ...PLAIN_ORDER, ...over }))]));

  it.each([
    ['size', { baseAssetAmount: 100_000_001n }],
    ['side', { direction: 1 }],
    ['price', { price: 91_000_010n }],
    ['market', { marketIndex: 1 }],
    ['market type (spot)', { marketType: 0 }],
    ['reduce-only flag', { reduceOnly: true }],
    ['post-only dropped', { postOnly: 0 }],
    ['post-only slide', { postOnly: 3 }],
    ['order type market', { orderType: 0 }],
    ['order type oracle', { orderType: 4 }],
    ['IOC bit', { bitFlags: 1 }],
    ['another flag bit', { bitFlags: 2 }],
    ['user order id', { userOrderId: 7 }],
    ['an expiry the intent did not set', { maxTs: 1_796_170_000n }],
    ['trigger price', { triggerPrice: 1n }],
    ['trigger condition', { triggerCondition: 1 }],
    ['oracle offset', { oraclePriceOffset: -5n }],
    ['auction duration', { auctionDuration: 10 }],
    ['auction start', { auctionStartPrice: 1n }],
    ['auction end', { auctionEndPrice: 1n }],
    ['builder index', { builderIdx: 0 }],
    ['builder fee', { builderFeeTenthBps: 50 }],
  ])('refuses a different %s', (_name, over) => {
    blocked(place(over), 'TX_INTENT_MISMATCH');
  });

  it('refuses another user account or state account', () => {
    const otherUser = key('someone-else');
    blocked(
      buildMessage(
        base([{ ...velocityIx(placeData(PLAIN_ORDER)), accounts: [state, otherUser, delegate, oracle] }], {
          writable: [otherUser],
        }),
      ),
      'TX_INTENT_MISMATCH',
    );
    const otherState = key('other-state');
    blocked(
      buildMessage(
        base([{ ...velocityIx(placeData(PLAIN_ORDER)), accounts: [otherState, user, delegate, oracle] }], {
          readonly: [otherState, oracle, PROGRAMS.velocity],
        }),
      ),
      'TX_INTENT_MISMATCH',
    );
  });

  it('refuses another writable account next to the user account', () => {
    blocked(
      buildMessage(
        base([{ ...velocityIx(placeData(PLAIN_ORDER)), accounts: [state, user, delegate, tokenAccount] }], {
          writable: [user, tokenAccount],
          readonly: [state, PROGRAMS.velocity],
        }),
      ),
      'TX_INTENT_MISMATCH',
    );
  });

  it('refuses read-only extras other than the ones the adapter chose', () => {
    blocked(
      buildMessage(
        base([
          { ...velocityIx(placeData(PLAIN_ORDER)), accounts: [state, user, delegate, oracle, perpMarket] },
        ]),
      ),
      'TX_INTENT_MISMATCH',
    );
    blocked(
      buildMessage(
        base(
          [
            {
              ...velocityIx(placeData(PLAIN_ORDER)),
              accounts: [state, user, delegate, oracle, spotMarket, stranger],
            },
          ],
          {
            readonly: [state, oracle, spotMarket, perpMarket, stranger, PROGRAMS.velocity],
          },
        ),
      ),
      'TX_INTENT_MISMATCH',
    );
  });

  it('refuses an account key that no instruction uses', () => {
    blocked(buildMessage(withBudget([velocityIx(placeData(PLAIN_ORDER))])), 'TX_INTENT_MISMATCH');
    blocked(
      buildMessage(base([velocityIx(placeData(PLAIN_ORDER))], { writable: [user, tokenAccount] })),
      'TX_INTENT_MISMATCH',
    );
  });

  it('refuses another recent blockhash', () => {
    blocked(
      buildMessage(base([velocityIx(placeData(PLAIN_ORDER))], { blockhash: key('other-hash') })),
      'TX_INTENT_MISMATCH',
    );
  });

  it('refuses a place where a cancel was expected, and the reverse', () => {
    blocked(allowedMessage, 'TX_INTENT_MISMATCH', expected({ kind: 'cancel', orderId: 272 }));
    blocked(buildMessage(base([velocityIx(cancelData(272))])), 'TX_INTENT_MISMATCH');
  });

  it('refuses a cancel of another order, and "the most recent order"', () => {
    const exp = expected({ kind: 'cancel', orderId: 272 });
    blocked(buildMessage(base([velocityIx(cancelData(273))])), 'TX_INTENT_MISMATCH', exp);
    blocked(buildMessage(base([velocityIx(cancelData(undefined))])), 'TX_INTENT_MISMATCH', exp);
  });

  it('refuses a modify that changes anything else', () => {
    const exp = expected({ kind: 'modify', orderId: 272, changes: { price: 90_000_000n } });
    blocked(
      buildMessage(base([velocityIx(modifyData(272, { price: 90_000_001n }))])),
      'TX_INTENT_MISMATCH',
      exp,
    );
    blocked(
      buildMessage(base([velocityIx(modifyData(271, { price: 90_000_000n }))])),
      'TX_INTENT_MISMATCH',
      exp,
    );
    blocked(
      buildMessage(base([velocityIx(modifyData(undefined, { price: 90_000_000n }))])),
      'TX_INTENT_MISMATCH',
      exp,
    );
    blocked(
      buildMessage(base([velocityIx(modifyData(272, { price: 90_000_000n, baseAssetAmount: 5n }))])),
      'TX_INTENT_MISMATCH',
      exp,
    );
    blocked(
      buildMessage(base([velocityIx(modifyData(272, { price: 90_000_000n, direction: 1 }))])),
      'TX_INTENT_MISMATCH',
      exp,
    );
    blocked(
      buildMessage(base([velocityIx(modifyData(272, { price: 90_000_000n, policy: 1 }))])),
      'TX_INTENT_MISMATCH',
      exp,
    );
  });
});

describe('signers', () => {
  it('refuses a fee payer that is not the delegate', () => {
    const bytes = buildMessage(
      base([velocityIx(placeData(PLAIN_ORDER))], { signers: [stranger], readonlySigners: [delegate] }),
    );
    blocked(bytes, 'TX_SIGNER_MISMATCH');
  });
  it('refuses a second signer', () => {
    blocked(
      buildMessage(base([velocityIx(placeData(PLAIN_ORDER))], { signers: [delegate, stranger] })),
      'TX_SIGNER_MISMATCH',
    );
    blocked(
      buildMessage(base([velocityIx(placeData(PLAIN_ORDER))], { readonlySigners: [stranger] })),
      'TX_SIGNER_MISMATCH',
    );
  });
  it('refuses an authority that is not the delegate', () => {
    const bytes = buildMessage(
      base([velocityIx(placeData(PLAIN_ORDER), owner)], {
        readonly: [state, oracle, spotMarket, perpMarket, owner, PROGRAMS.velocity],
      }),
    );
    blocked(bytes, 'TX_SIGNER_MISMATCH');
  });
  it('refuses a message whose only signer is the owner', () => {
    const bytes = buildMessage(base([velocityIx(placeData(PLAIN_ORDER), owner)], { signers: [owner] }));
    blocked(bytes, 'TX_SIGNER_MISMATCH');
  });
});

describe('compute budget', () => {
  it('refuses a priority fee above the cap', () => {
    const bytes = buildMessage(
      withBudget([
        budget(computeUnitLimit(1_400_000)),
        budget(computeUnitPrice(1_000_000_000n)),
        velocityIx(placeData(PLAIN_ORDER)),
      ]),
    );
    blocked(bytes, 'TX_IX_NOT_ALLOWED');
  });
  it('refuses a unit price with no limit when the default limit puts it above the cap', () => {
    blocked(
      buildMessage(
        withBudget([budget(computeUnitPrice(1_000_000_000n)), velocityIx(placeData(PLAIN_ORDER))]),
      ),
      'TX_IX_NOT_ALLOWED',
    );
  });
  it('refuses a repeated or unknown compute budget instruction', () => {
    blocked(
      buildMessage(
        withBudget([
          budget(computeUnitLimit(1)),
          budget(computeUnitLimit(2)),
          velocityIx(placeData(PLAIN_ORDER)),
        ]),
      ),
      'TX_IX_NOT_ALLOWED',
    );
    blocked(
      buildMessage(
        withBudget([budget(Uint8Array.from([1, 0, 0, 1, 0])), velocityIx(placeData(PLAIN_ORDER))]),
      ),
      'TX_IX_NOT_ALLOWED',
    );
    blocked(
      buildMessage(
        withBudget([budget(Uint8Array.from([2, 1, 0, 0, 0, 9])), velocityIx(placeData(PLAIN_ORDER))]),
      ),
      'TX_IX_NOT_ALLOWED',
    );
    blocked(
      buildMessage(
        withBudget([
          { ...budget(computeUnitLimit(1)), accounts: [user] },
          velocityIx(placeData(PLAIN_ORDER)),
        ]),
      ),
      'TX_IX_NOT_ALLOWED',
    );
  });
});

describe('undecodable', () => {
  it('refuses garbage bytes', () => {
    blocked(Uint8Array.from([0xde, 0xad, 0xbe, 0xef]), 'TX_UNDECODABLE');
    blocked(new Uint8Array(0), 'TX_UNDECODABLE');
    blocked(new Uint8Array(300).fill(0xff), 'TX_UNDECODABLE');
    blocked(key('thirty-two-random-looking-bytes'), 'TX_UNDECODABLE');
  });
  it('refuses trailing bytes after the message', () => {
    blocked(cat(allowedMessage, [0]), 'TX_UNDECODABLE');
  });
  it('refuses trailing bytes inside the order instruction', () => {
    blocked(buildMessage(base([velocityIx(cat(placeData(PLAIN_ORDER), [0]))])), 'TX_UNDECODABLE');
    blocked(
      buildMessage(base([velocityIx(cat(cancelData(272), [9]))])),
      'TX_UNDECODABLE',
      expected({ kind: 'cancel', orderId: 272 }),
    );
  });
  it('refuses an option tag or an enum tag that is out of range', () => {
    const bytes = placeData(PLAIN_ORDER);
    const badOption = Uint8Array.from(bytes);
    badOption[8 + 25] = 2; // max_ts option tag
    blocked(buildMessage(base([velocityIx(badOption)])), 'TX_UNDECODABLE');
    const badEnum = Uint8Array.from(bytes);
    badEnum[8] = 9; // order_type
    blocked(buildMessage(base([velocityIx(badEnum)])), 'TX_UNDECODABLE');
    const badBool = Uint8Array.from(bytes);
    badBool[8 + 22] = 2; // reduce_only
    blocked(buildMessage(base([velocityIx(badBool)])), 'TX_UNDECODABLE');
  });
  it('refuses a message version other than legacy or v0', () => {
    blocked(buildMessage(base([velocityIx(placeData(PLAIN_ORDER))], { version: 1 })), 'TX_UNDECODABLE');
    blocked(buildMessage(base([velocityIx(placeData(PLAIN_ORDER))], { version: 127 })), 'TX_UNDECODABLE');
  });
  it('refuses an off-chain signed message', () => {
    blocked(
      cat(
        [0xff],
        Buffer.from('solana offchain'),
        [0],
        key('domain'),
        [0, 1],
        delegate,
        u16(5),
        Buffer.from('hello'),
      ),
      'TX_UNDECODABLE',
    );
  });
  it('refuses a duplicated account key', () => {
    const m = base([velocityIx(placeData(PLAIN_ORDER))]);
    blocked(buildMessage({ ...m, readonly: [...(m.readonly ?? []), state] }), 'TX_UNDECODABLE');
  });
  it('refuses a length prefix written the long way', () => {
    // the key count 7 written as 0x87 0x00 instead of 0x07
    const bytes = Uint8Array.from(allowedMessage);
    const long = cat(bytes.subarray(0, 3), [0x87, 0x00], bytes.subarray(4));
    blocked(long, 'TX_UNDECODABLE');
  });
  it('refuses header counts that do not fit the key list, and an index past it', () => {
    const tooMany = Uint8Array.from(allowedMessage);
    tooMany[2] = 200; // read-only unsigned count
    blocked(tooMany, 'TX_UNDECODABLE');
    const noSigner = Uint8Array.from(allowedMessage);
    noSigner[0] = 0;
    blocked(noSigner, 'TX_UNDECODABLE');
    const badIndex = Uint8Array.from(allowedMessage);
    // the program id index is the first byte after the instruction count
    const at = 3 + 1 + 7 * 32 + 32 + 1;
    badIndex[at] = 99;
    blocked(badIndex, 'TX_UNDECODABLE');
  });
  it('refuses a program key that is a signer or writable', () => {
    // the Velocity program placed among the writable keys
    const bytes = buildMessage(
      base([velocityIx(placeData(PLAIN_ORDER))], {
        writable: [user, PROGRAMS.velocity],
        readonly: [state, oracle, spotMarket, perpMarket],
      }),
    );
    blocked(bytes, 'TX_PROGRAM_NOT_ALLOWED');
  });
});

describe('never throws', () => {
  it('answers every prefix and every single-byte change of a good message with a verdict', () => {
    for (let n = 0; n <= allowedMessage.length; n++) {
      const r = guardTransaction(allowedMessage.subarray(0, n), expected());
      expect(r.ok).toBe(n === allowedMessage.length);
    }
    for (let i = 0; i < allowedMessage.length; i++) {
      const flipped = Uint8Array.from(allowedMessage);
      flipped[i] = (flipped[i] ?? 0) ^ 0x01;
      const r = guardTransaction(flipped, expected());
      // a one-bit change is never the gated order: every one of them is refused with a code
      expect(r.ok, `byte ${String(i)}`).toBe(false);
      expect(r.codes.length).toBeGreaterThan(0);
    }
  });
});
