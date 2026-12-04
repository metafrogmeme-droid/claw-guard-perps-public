// What the Velocity adapter needs from the chain, as two narrow ports. The adapter (src/venue/velocity.ts) is
// written against these, so tests run it on fixtures. The live implementations are
// src/chain/solana/velocity-reader.ts (reads over JSON-RPC) and src/chain/solana/sender.ts (guard, confirm,
// sign, send). All amounts here are in venue units: base 1e9, price 1e6, quote 1e6, margin ratios in bps.
import type { GuardExpectation } from './txguard.js';

export interface VelocityMarketView {
  readonly index: number;
  /** The on-chain market name, e.g. "SOL-PERP". It is the app's market name. */
  readonly name: string;
  /** The perp market account. */
  readonly address: string;
  /** The oracle account the market reads its price from. */
  readonly oracle: string;
  readonly stepSize: bigint;
  readonly tickSize: bigint;
  readonly minOrderSize: bigint;
  /** Initial and maintenance margin ratios, 1e4 precision (bps). */
  readonly marginRatioInitial: number;
  readonly marginRatioMaintenance: number;
  /** Oracle price, 1e6. 0 when unknown. */
  readonly oraclePrice: bigint;
  /** Unix seconds the oracle price was published. */
  readonly oracleUpdatedAt: number;
  readonly active: boolean;
}

export interface VelocityPerpPosition {
  readonly marketIndex: number;
  /** Signed base amount, 1e9. */
  readonly baseAssetAmount: bigint;
  /** Signed quote amount, 1e6: what the position cost (negative for a long). */
  readonly quoteAssetAmount: bigint;
}

export interface VelocityOpenOrder {
  readonly orderId: number;
  readonly marketIndex: number;
  readonly direction: 'long' | 'short';
  readonly price: bigint;
  readonly baseAssetAmount: bigint;
  readonly baseAssetAmountFilled: bigint;
  readonly reduceOnly: boolean;
}

export interface VelocityUserView {
  /** The user account (a program-derived address): the account the delegate trades for. */
  readonly address: string;
  /** The owner. Only the owner can withdraw. */
  readonly authority: string;
  /** The key allowed to trade for the account, or the default key when none is set. */
  readonly delegate: string;
  readonly subAccountId: number;
  /** Status bits: 1 being liquidated, 2 bankrupt, 4 reduce-only. */
  readonly status: number;
  /** The id the account's next order will get. */
  readonly nextOrderId: number;
  /** Quote token deposited, 1e6. */
  readonly quoteBalance: bigint;
  readonly perpPositions: readonly VelocityPerpPosition[];
  /** Open perp orders. */
  readonly openOrders: readonly VelocityOpenOrder[];
  /** Things the account holds that the health estimate does not model. Not empty: health is unknown. */
  readonly unmodelled: readonly string[];
}

export interface VelocityQuoteMarket {
  /** The quote spot market account (index 0). */
  readonly address: string;
  /** Its oracle account, when it has one. */
  readonly oracle?: string;
}

export interface VelocityLiquidationRecord {
  /** Unix seconds. */
  readonly ts: number;
  /** perp: a perp position was liquidated; perp_bankruptcy: the account went bankrupt; other: spot and PnL legs. */
  readonly kind: 'perp' | 'perp_bankruptcy' | 'other';
  /** The liquidated user account. */
  readonly user: string;
  readonly liquidator: string;
  readonly marketIndex?: number;
  /** Signed base amount moved, 1e9. */
  readonly baseAssetAmount?: bigint;
  /** The transaction that carried the record. */
  readonly signature: string;
}

/** Reads. None of these sends or signs anything. */
export interface VelocityReader {
  genesisHash(): Promise<string>;
  stateAddress(): Promise<string>;
  markets(): Promise<readonly VelocityMarketView[]>;
  quoteMarket(): Promise<VelocityQuoteMarket>;
  user(address: string): Promise<VelocityUserView>;
  /**
   * Whether the owner has opted in to delegate transfers between its sub-accounts. Undefined when it cannot be
   * read. A delegate can never withdraw; with this on it can move deposits between the owner's sub-accounts.
   */
  delegateTransferOptIn(authority: string): Promise<boolean | undefined>;
  /** Liquidation records that involve the user account, newest first. */
  liquidations(user: string): Promise<readonly VelocityLiquidationRecord[]>;
}

/**
 * Set on a result when the transaction went to the owner without a clean pre-send simulation. That happens
 * only for an exit (a cancel, a reduce-only order), which the simulation does not hold back.
 */
export interface SimulationNote {
  /** TX_NOT_SIMULATED or TX_SIMULATION_FAILED. */
  readonly code: string;
  /** One of the three verdict wordings: "Needs your OK: <code>". */
  readonly message: string;
}

/**
 * What became of one order message. `sent: false` means nothing was signed, with the reason. `sent: true` means
 * a signature exists: the caller goes on to confirm it, whatever the node said to the send.
 */
export type SendResult =
  | {
      readonly sent: true;
      /** The transaction's first signature, base58, as made by the sender: the id to look the transaction up by. */
      readonly signature: string;
      /**
       * Set when the node did not take the send (a refusal before it ran the transaction, an HTTP error, a
       * timeout) or answered with another signature. The transaction is signed all the same and may still land.
       */
      readonly sendError?: string;
      /** Set when it was signed without a clean simulation: an exit, and the owner said yes knowing it. */
      readonly simulation?: SimulationNote;
    }
  | {
      readonly sent: false;
      readonly reason: string;
      /**
       * Set when a check with a rule code of its own stopped the send (the pre-send simulation, for anything
       * but an exit). `reason` is then one of the three verdict wordings, and the caller records the code
       * with it.
       */
      readonly code?: string;
      /** Set when an exit went to the owner without a clean simulation and was then not signed. */
      readonly simulation?: SimulationNote;
    };

/**
 * The one path that signs. An implementation runs the transaction guard itself before it signs. The live one
 * also has the node simulate the bytes first (src/chain/solana/simulation.ts): without a clean run an order
 * that can open or add is not signed, and a cancel or a reduce-only order goes to the owner with a note.
 */
export interface VelocitySender {
  /** The delegate's public key. */
  readonly address: string;
  latestBlockhash(): Promise<string>;
  /**
   * Sign exactly `message` and send it, or say why not. `what` describes the order for a confirmation prompt.
   * Once a signature exists a failure is reported in the result (`sendError`), not thrown: a thrown error would
   * lose the signature of a transaction that may still land.
   */
  signAndSend(message: Uint8Array, expectation: GuardExpectation, what: string): Promise<SendResult>;
  /** Wait for the signature to show as confirmed. A status read that fails is not an answer about the transaction. */
  confirm(signature: string): Promise<{ readonly ok: boolean; readonly error?: string }>;
}
