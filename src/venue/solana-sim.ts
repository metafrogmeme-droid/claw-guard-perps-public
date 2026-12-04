// The Solana sim: the in-memory venue (src/venue/sim.ts) dressed as Velocity, for `demo --sim --venue solana-sim`
// and CI. No network and no key. It differs from the plain sim in three ways:
//   - markets have Velocity's shape (9 base decimals, the devnet grid) and base58 identities;
//   - snapshots carry health facts, so the liquidation guard and the keeper have something to act on;
//   - every order is first built as a real Velocity message and put through the transaction guard, with the
//     same builder and the same intent encoding the devnet adapter uses. Only then does the in-memory fill
//     happen. A message the guard blocks never reaches it.
// Like every Solana path it refuses while CGP_SOLANA is off.
import { createHash } from 'node:crypto';

import { encodeBase58 } from '../chain/solana/base58.js';
import type { Env } from '../chain/solana/flag.js';
import { requireSolana } from '../chain/solana/flag.js';
import { encodeLegacyMessage } from '../chain/solana/message.js';
import { guardTransaction, type ExpectedAction, type GuardResult } from '../chain/solana/txguard.js';
import { encodeCancelOrder, VELOCITY_PROGRAM_ID } from '../chain/solana/velocity-ix.js';
import { buildOrderMessage, type BuildInput, type MessageBuilder } from '../chain/solana/velocity-tx.js';
import type { OrderIntent, VenueSizing } from '../gate/types.js';
import { usd } from '../gate/units.js';
import type { RestingOrder } from '../killswitch/killswitch.js';
import { SimVenue } from './sim.js';
import type { CancelResult, PlaceResult, Venue, VenueMarket, VenueSnapshot } from './types.js';
import { encodeIntent } from './velocity.js';
import { fromVenuePrice, VELOCITY_BASE_DECIMALS } from './velocity-units.js';

/** A stand-in address: 32 bytes derived from a label. Nobody holds a key for it. */
const simKey = (label: string): string =>
  encodeBase58(new Uint8Array(createHash('sha256').update(`cgp-solana-sim:${label}`).digest()));

const SIM = {
  state: simKey('state'),
  user: simKey('user-account'),
  delegate: simKey('delegate'),
  quoteMarket: simKey('quote-spot-market'),
  blockhash: simKey('blockhash'),
} as const;

/** The SPL Token program, named here only to show the guard refusing it. */
export const SPL_TOKEN_PROGRAM_ID = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';

interface SimMarketRow {
  readonly name: string;
  readonly index: number;
  /** Venue units: step 1e9, tick 1e6, price 1e6. */
  readonly stepSize: bigint;
  readonly tickSize: bigint;
  readonly minOrderSize: bigint;
  readonly price: bigint;
}

/** Grid as read from Velocity devnet on 2 Dec 2026; round prices. */
const ROWS: readonly SimMarketRow[] = [
  {
    name: 'SOL-PERP',
    index: 0,
    stepSize: 100_000n,
    tickSize: 10n,
    minOrderSize: 100_000n,
    price: 100_000_000n,
  },
  {
    name: 'BTC-PERP',
    index: 1,
    stepSize: 100_000n,
    tickSize: 100_000n,
    minOrderSize: 100_000n,
    price: 76_000_000_000n,
  },
  {
    name: 'ETH-PERP',
    index: 2,
    stepSize: 1_000_000n,
    tickSize: 10_000n,
    minOrderSize: 1_000_000n,
    price: 2_250_000_000n,
  },
];

/** Initial margin 10% on every sim market. */
const SIM_INITIAL_MARGIN_BPS = 1000;

export function solanaSimMarkets(now: number): VenueMarket[] {
  return ROWS.map((r) => ({
    market: r.name,
    pool: simKey(`perp-market-${String(r.index)}`),
    marginBank: SIM.state,
    baseDecimals: VELOCITY_BASE_DECIMALS,
    tickSize: fromVenuePrice(r.tickSize),
    lotSize: r.stepSize,
    minQuantity: r.minOrderSize,
    markPrice: fromVenuePrice(r.price),
    markUpdatedAt: now,
    initialMarginBps: SIM_INITIAL_MARGIN_BPS,
  }));
}

/**
 * A builder that adds an SPL Token transfer out of the delegate's token account next to the right order: the
 * kind of transaction the guard exists to stop. Used by the demo and the tests.
 */
export const withExtraTransfer: MessageBuilder = (i: BuildInput) =>
  encodeLegacyMessage({
    payer: i.payer,
    recentBlockhash: i.recentBlockhash,
    instructions: [
      {
        programId: i.programId,
        accounts: [
          { pubkey: i.state, signer: false, writable: false },
          { pubkey: i.user, signer: false, writable: true },
          { pubkey: i.payer, signer: true, writable: true },
          ...i.remaining.map((pubkey) => ({ pubkey, signer: false, writable: false })),
        ],
        data: i.data,
      },
      {
        programId: SPL_TOKEN_PROGRAM_ID,
        accounts: [
          { pubkey: simKey('delegate-token-account'), signer: false, writable: true },
          { pubkey: simKey('someone-else'), signer: false, writable: true },
          { pubkey: i.payer, signer: true, writable: false },
        ],
        // Transfer (tag 3) of 1,000,000 units
        data: Uint8Array.from([3, 0x40, 0x42, 0x0f, 0, 0, 0, 0, 0]),
      },
    ],
  });

export interface SolanaSimOptions {
  /** Where CGP_SOLANA is read from. */
  readonly env: Env;
  /** Unix seconds. */
  readonly now: () => number;
  /** Starting collateral, raw USD (18 dp). Default 100. */
  readonly collateral?: bigint;
  /** Maintenance margin ratio in bps for every market. Default 500. */
  readonly maintenanceMarginBps?: number;
  readonly seed?: number;
}

export class SolanaSimVenue implements Venue {
  readonly mode = 'sim' as const;
  readonly chain = 'solana' as const;
  readonly account = SIM.user;
  readonly sender = SIM.delegate;
  /** The in-memory account behind it: marks, positions and the liquidation flag are set here. */
  readonly inner: SimVenue;
  /** Every guard verdict, in order, for the demo and the tests. */
  readonly guarded: GuardResult[] = [];
  private nextBuilder: MessageBuilder | undefined;
  private sent = 0;

  constructor(private readonly o: SolanaSimOptions) {
    requireSolana(o.env);
    this.inner = new SimVenue(solanaSimMarkets(o.now()), {
      collateral: o.collateral ?? usd('100'),
      now: o.now,
      maintenanceMarginBps: o.maintenanceMarginBps ?? 500,
      ...(o.seed === undefined ? {} : { seed: o.seed }),
    });
  }

  /** Build the next order's transaction with `builder` instead of the adapter's own. Used once. */
  buildNextWith(builder: MessageBuilder): void {
    this.nextBuilder = builder;
  }

  snapshot(names: readonly string[]): Promise<VenueSnapshot> {
    return this.inner.snapshot(names);
  }

  sizing(market: VenueMarket, intent: OrderIntent): Promise<VenueSizing> {
    return this.inner.sizing(market, intent);
  }

  /** The message for one order, guarded against what the gate let through. */
  private guard(market: VenueMarket, data: Uint8Array, action: ExpectedAction): GuardResult {
    const index = ROWS.find((r) => r.name === market.market)?.index ?? 0;
    const remaining = [simKey(`oracle-${String(index)}`), SIM.quoteMarket, market.pool];
    const build = this.nextBuilder ?? buildOrderMessage;
    this.nextBuilder = undefined;
    const message = build({
      payer: this.sender,
      programId: VELOCITY_PROGRAM_ID,
      state: SIM.state,
      user: this.account,
      remaining,
      recentBlockhash: SIM.blockhash,
      data,
    });
    const verdict = guardTransaction(message, {
      accounts: {
        programId: VELOCITY_PROGRAM_ID,
        state: SIM.state,
        user: this.account,
        delegate: this.sender,
        remaining,
      },
      action,
      recentBlockhash: SIM.blockhash,
    });
    this.guarded.push(verdict);
    return verdict;
  }

  /** A base58 stand-in for a transaction signature (64 bytes derived from a counter). */
  private signature(): string {
    this.sent += 1;
    const half = (tag: string): Buffer =>
      createHash('sha256')
        .update(`cgp-solana-sim-tx-${tag}-${String(this.sent)}`)
        .digest();
    return encodeBase58(new Uint8Array(Buffer.concat([half('a'), half('b')])));
  }

  async place(market: VenueMarket, intent: OrderIntent): Promise<PlaceResult> {
    const index = ROWS.find((r) => r.name === market.market)?.index;
    const encoded =
      index === undefined ? undefined : encodeIntent(intent, index, market.baseDecimals, this.o.now());
    if (encoded === undefined) {
      return {
        ok: false,
        filled: 0n,
        errorName: 'UnitsNotExact',
        error: 'the order does not convert exactly to Velocity units',
      };
    }
    const verdict = this.guard(market, encoded.data, encoded.action);
    if (!verdict.ok) {
      return {
        ok: false,
        filled: 0n,
        errorName: verdict.codes[0] ?? 'TX_UNDECODABLE',
        error: verdict.message,
      };
    }
    const r = await this.inner.place(market, intent);
    return r.txHash === undefined ? r : { ...r, txHash: this.signature() };
  }

  async cancel(market: VenueMarket, order: RestingOrder): Promise<CancelResult> {
    const orderId = Number(order.orderId);
    const verdict = this.guard(market, encodeCancelOrder(orderId), { kind: 'cancel', orderId });
    if (!verdict.ok) return { ok: false, error: verdict.message };
    const r = await this.inner.cancel(market, order);
    return r.txHash === undefined ? r : { ...r, txHash: this.signature() };
  }

  close(): Promise<void> {
    return Promise.resolve();
  }
}
