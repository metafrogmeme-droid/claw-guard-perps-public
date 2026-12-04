// A fixture-backed Velocity account for the adapter tests: market rows as read from devnet on 2 Dec 2026
// (grid, margin ratios), a hand-written user account, and a sender that records what it was asked to sign.
// Nothing here touches a network or holds a key.
import type { GuardExpectation } from '../../../src/chain/solana/txguard.js';
import type {
  SendResult,
  VelocityLiquidationRecord,
  VelocityMarketView,
  VelocityQuoteMarket,
  VelocityReader,
  VelocitySender,
  VelocityUserView,
} from '../../../src/venue/velocity.js';
import { NOW } from '../../fixtures.js';
import { b58, key } from './wire.js';

export const DEVNET_GENESIS = 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG';
export const MAINNET_GENESIS = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';

export const ADDR = {
  state: b58(key('velocity-state')),
  user: b58(key('user-account')),
  owner: b58(key('owner')),
  delegate: b58(key('delegate')),
  liquidator: b58(key('liquidator')),
  quoteMarket: b58(key('quote-spot-market')),
  solMarket: b58(key('sol-perp-market')),
  btcMarket: b58(key('btc-perp-market')),
  solOracle: b58(key('sol-oracle')),
  btcOracle: b58(key('btc-oracle')),
  blockhash: b58(key('recent-blockhash')),
} as const;

/** SOL-PERP and BTC-PERP: grid and margin ratios as on devnet; prices set for round numbers. */
export function marketViews(now = NOW): VelocityMarketView[] {
  return [
    {
      index: 0,
      name: 'SOL-PERP',
      address: ADDR.solMarket,
      oracle: ADDR.solOracle,
      stepSize: 100_000n,
      tickSize: 10n,
      minOrderSize: 100_000n,
      marginRatioInitial: 2000,
      marginRatioMaintenance: 500,
      oraclePrice: 100_000_000n, // 100 USD
      oracleUpdatedAt: now - 5,
      active: true,
    },
    {
      index: 1,
      name: 'BTC-PERP',
      address: ADDR.btcMarket,
      oracle: ADDR.btcOracle,
      stepSize: 100_000n,
      tickSize: 100_000n,
      minOrderSize: 100_000n,
      marginRatioInitial: 500,
      marginRatioMaintenance: 200,
      oraclePrice: 76_000_000_000n, // 76,000 USD
      oracleUpdatedAt: now - 5,
      active: true,
    },
  ];
}

/** 1,000 dUSDT deposited, long 2 SOL bought at 95, no orders. */
export function userView(over: Partial<VelocityUserView> = {}): VelocityUserView {
  return {
    address: ADDR.user,
    authority: ADDR.owner,
    delegate: ADDR.delegate,
    subAccountId: 0,
    status: 0,
    nextOrderId: 7,
    quoteBalance: 1_000_000_000n,
    perpPositions: [{ marketIndex: 0, baseAssetAmount: 2_000_000_000n, quoteAssetAmount: -190_000_000n }],
    openOrders: [],
    unmodelled: [],
    ...over,
  };
}

export class FixtureReader implements VelocityReader {
  genesis = DEVNET_GENESIS;
  marketsNow: VelocityMarketView[];
  userNow: VelocityUserView;
  records: VelocityLiquidationRecord[] = [];
  optIn: boolean | undefined = false;
  quote: VelocityQuoteMarket = { address: ADDR.quoteMarket };
  readonly calls: string[] = [];
  /** Set to make the next read of that kind fail. */
  failNext: string | undefined;

  constructor(user: VelocityUserView = userView(), markets: VelocityMarketView[] = marketViews()) {
    this.userNow = user;
    this.marketsNow = markets;
  }

  private note(what: string): void {
    this.calls.push(what);
    if (this.failNext === what) {
      this.failNext = undefined;
      throw new Error(`fixture: ${what} failed`);
    }
  }

  genesisHash(): Promise<string> {
    this.note('genesisHash');
    return Promise.resolve(this.genesis);
  }
  stateAddress(): Promise<string> {
    this.note('stateAddress');
    return Promise.resolve(ADDR.state);
  }
  markets(): Promise<readonly VelocityMarketView[]> {
    this.note('markets');
    return Promise.resolve(this.marketsNow);
  }
  quoteMarket(): Promise<VelocityQuoteMarket> {
    this.note('quoteMarket');
    return Promise.resolve(this.quote);
  }
  user(address: string): Promise<VelocityUserView> {
    this.note('user');
    if (address !== this.userNow.address)
      return Promise.reject(new Error(`fixture: no user account ${address}`));
    return Promise.resolve(this.userNow);
  }
  delegateTransferOptIn(): Promise<boolean | undefined> {
    this.note('delegateTransferOptIn');
    return Promise.resolve(this.optIn);
  }
  liquidations(): Promise<readonly VelocityLiquidationRecord[]> {
    this.note('liquidations');
    return Promise.resolve(this.records);
  }
}

export interface Sent {
  readonly message: Uint8Array;
  readonly expectation: GuardExpectation;
  readonly what: string;
}

export class FixtureSender implements VelocitySender {
  readonly address: string;
  readonly sent: Sent[] = [];
  blockhashCalls = 0;
  /** What the "chain" does once a message is accepted (for example: the order now rests on the book). */
  onSend: ((s: Sent) => void) | undefined;
  /** Set to refuse the next signature, as an owner who answers no. */
  refuse: string | undefined;
  confirmResult: { ok: boolean; error?: string } = { ok: true };

  constructor(address: string = ADDR.delegate) {
    this.address = address;
  }

  latestBlockhash(): Promise<string> {
    this.blockhashCalls += 1;
    return Promise.resolve(ADDR.blockhash);
  }
  signAndSend(message: Uint8Array, expectation: GuardExpectation, what: string): Promise<SendResult> {
    if (this.refuse !== undefined) return Promise.resolve({ sent: false, reason: this.refuse });
    const s = { message, expectation, what };
    this.sent.push(s);
    this.onSend?.(s);
    return Promise.resolve({ sent: true, signature: b58(key(`signature-${String(this.sent.length)}`)) });
  }
  confirm(): Promise<{ ok: boolean; error?: string }> {
    return Promise.resolve(this.confirmResult);
  }
}

export const SOLANA_ON = { CGP_SOLANA: '1' } as const;
