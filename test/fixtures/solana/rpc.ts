// An in-memory Solana RPC for tests, and hand-written account and event bytes. The offsets here are written
// from the published Velocity IDL (v2.169.0) on their own, not imported from the reader under test.
import type {
  AccountInfo,
  ProgramAccountFilter,
  SignatureInfo,
  SignatureStatus,
  SolanaRpc,
} from '../../../src/chain/solana/rpc.js';
import { DEVNET_ACCOUNTS, DEVNET_STATE_ADDRESS } from './devnet-accounts.js';
import { b58, cat, hex, i64, key, u16, u32, u64, unb58 } from './wire.js';

export const VELOCITY = 'vELoC1audYbSYVRXn1vPaV8Axoa9oU6BYmNGZZBDZ1P';
export const DEVNET_GENESIS = 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG';

/** Account discriminators as the IDL lists them (hex). */
export const ACCOUNT_DISC = {
  User: '9f755fe3ef973aec',
  UserStats: 'b0df881b7a4f20e3',
  PerpMarket: '0adf0c2c6bf537f7',
  SpotMarket: '64b1086ba8414127',
  State: 'd8926b5e684bb6b1',
  PythLazerOracle: '9f07a1f922517985',
} as const;
export const LIQUIDATION_EVENT_DISC = '7f11006cb60de735';

const owned = (data: Uint8Array, owner = VELOCITY): AccountInfo => ({
  owner,
  data,
  executable: false,
  lamports: 1n,
});

export class FakeRpc implements SolanaRpc {
  genesis = DEVNET_GENESIS;
  readonly accounts = new Map<string, AccountInfo>();
  signatures: SignatureInfo[] = [];
  readonly logs = new Map<string, readonly string[]>();
  readonly sent: Uint8Array[] = [];
  readonly calls: string[] = [];
  blockhash = b58(key('recent-blockhash'));
  status: SignatureStatus | undefined = { confirmed: true };
  /** Runs when a transaction is accepted, to move the fake chain on. */
  onSend: ((wire: Uint8Array) => void) | undefined;

  /** Loads the accounts recorded from devnet plus a state account. */
  static devnet(): FakeRpc {
    const rpc = new FakeRpc();
    for (const a of DEVNET_ACCOUNTS) rpc.accounts.set(a.address, owned(hex(a.data)));
    const state = new Uint8Array(1752);
    state.set(hex(ACCOUNT_DISC.State));
    rpc.accounts.set(DEVNET_STATE_ADDRESS, owned(state));
    return rpc;
  }

  put(address: string, data: Uint8Array, owner = VELOCITY): void {
    this.accounts.set(address, owned(data, owner));
  }

  getGenesisHash(): Promise<string> {
    this.calls.push('getGenesisHash');
    return Promise.resolve(this.genesis);
  }
  getAccount(address: string): Promise<AccountInfo | undefined> {
    this.calls.push('getAccount');
    return Promise.resolve(this.accounts.get(address));
  }
  getAccounts(addresses: readonly string[]): Promise<(AccountInfo | undefined)[]> {
    this.calls.push('getAccounts');
    return Promise.resolve(addresses.map((a) => this.accounts.get(a)));
  }
  getProgramAccounts(
    programId: string,
    filters: readonly ProgramAccountFilter[],
  ): Promise<{ address: string; account: AccountInfo }[]> {
    this.calls.push('getProgramAccounts');
    const match = (a: AccountInfo): boolean =>
      a.owner === programId &&
      filters.every((f) => {
        if (f.dataSize !== undefined && a.data.length !== f.dataSize) return false;
        const m = f.memcmp;
        return m === undefined || m.bytes.every((b, i) => a.data[m.offset + i] === b);
      });
    return Promise.resolve(
      [...this.accounts.entries()]
        .filter(([, a]) => match(a))
        .map(([address, account]) => ({ address, account })),
    );
  }
  getBalance(): Promise<bigint> {
    this.calls.push('getBalance');
    return Promise.resolve(5_000_000n);
  }
  getLatestBlockhash(): Promise<string> {
    this.calls.push('getLatestBlockhash');
    return Promise.resolve(this.blockhash);
  }
  getSignaturesForAddress(): Promise<SignatureInfo[]> {
    this.calls.push('getSignaturesForAddress');
    return Promise.resolve(this.signatures);
  }
  getTransactionLogs(signature: string): Promise<readonly string[] | undefined> {
    this.calls.push('getTransactionLogs');
    return Promise.resolve(this.logs.get(signature));
  }
  sendTransaction(wire: Uint8Array): Promise<string> {
    this.calls.push('sendTransaction');
    this.sent.push(wire);
    this.onSend?.(wire);
    // a node answers with the first signature of the transaction, base58
    return Promise.resolve(b58(wire.subarray(1, 65)));
  }
  getSignatureStatus(): Promise<SignatureStatus | undefined> {
    this.calls.push('getSignatureStatus');
    return Promise.resolve(this.status);
  }
}

export interface RawSpotPosition {
  readonly marketIndex: number;
  readonly scaledBalance: bigint;
  readonly borrow?: boolean;
  readonly openOrders?: number;
}
export interface RawPerpPosition {
  readonly marketIndex: number;
  readonly baseAssetAmount: bigint;
  readonly quoteAssetAmount: bigint;
  readonly isolatedScaledBalance?: bigint;
  readonly positionFlag?: number;
}
export interface RawOrder {
  readonly orderId: number;
  readonly marketIndex: number;
  readonly price: bigint;
  readonly baseAssetAmount: bigint;
  readonly filled?: bigint;
  /** 0 Init, 1 Open, 2 Filled, 3 Canceled. Default 1. */
  readonly status?: number;
  /** 0 Spot, 1 Perp. Default 1. */
  readonly marketType?: number;
  readonly short?: boolean;
  readonly reduceOnly?: boolean;
}
export interface RawUser {
  readonly authority: Uint8Array;
  readonly delegate: Uint8Array;
  readonly spot?: readonly RawSpotPosition[];
  readonly perp?: readonly RawPerpPosition[];
  readonly orders?: readonly RawOrder[];
  readonly nextOrderId?: number;
  readonly subAccountId?: number;
  readonly status?: number;
  readonly poolId?: number;
}

/** A 4,496-byte User account, field by field at the IDL's offsets. */
export function userAccountBytes(u: RawUser): Uint8Array {
  const d = new Uint8Array(4496);
  const put = (at: number, bytes: Uint8Array | readonly number[]): void => {
    d.set(bytes, at);
  };
  put(0, hex(ACCOUNT_DISC.User));
  put(8, u.authority);
  put(40, u.delegate);
  put(72, Buffer.from('Main Account'.padEnd(32, ' ')));
  (u.spot ?? []).forEach((s, i) => {
    const at = 104 + i * 40;
    put(at, u64(s.scaledBalance));
    put(at + 32, u16(s.marketIndex));
    put(at + 34, [s.borrow === true ? 1 : 0, s.openOrders ?? 0]);
  });
  (u.perp ?? []).forEach((p, i) => {
    const at = 424 + i * 80;
    put(at + 8, i64(p.baseAssetAmount));
    put(at + 16, i64(p.quoteAssetAmount));
    put(at + 64, u64(p.isolatedScaledBalance ?? 0n));
    put(at + 76, u16(p.marketIndex));
    put(at + 79, [p.positionFlag ?? 0]);
  });
  (u.orders ?? []).forEach((o, i) => {
    const at = 1064 + i * 104;
    put(at + 8, u64(o.price));
    put(at + 16, u64(o.baseAssetAmount));
    put(at + 24, u64(o.filled ?? 0n));
    put(at + 80, u32(o.orderId));
    put(at + 84, u16(o.marketIndex));
    put(at + 86, [o.status ?? 1, 1, o.marketType ?? 1]);
    put(at + 91, [o.short === true ? 1 : 0, o.reduceOnly === true ? 1 : 0]);
  });
  put(4456, u32(u.nextOrderId ?? 1));
  put(4466, u16(u.subAccountId ?? 0));
  put(4468, [u.status ?? 0]);
  put(4475, [u.poolId ?? 0]);
  return d;
}

/** A 240-byte UserStats account: authority at 8, delegate permissions at 176. */
export function userStatsBytes(authority: Uint8Array, delegatePermissions: number): Uint8Array {
  const d = new Uint8Array(240);
  d.set(hex(ACCOUNT_DISC.UserStats));
  d.set(authority, 8);
  d[176] = delegatePermissions;
  return d;
}

/** A 48-byte PythLazer oracle account. */
export function oracleBytes(price: bigint, exponent: number, publishMicros: bigint): Uint8Array {
  const d = new Uint8Array(48);
  d.set(hex(ACCOUNT_DISC.PythLazerOracle));
  d.set(i64(price), 8);
  d.set(u64(publishMicros), 16);
  d.set(u32(exponent >>> 0), 32);
  return d;
}

export interface RawLiquidation {
  readonly ts: number;
  /** LiquidationType index: 0 LiquidatePerp, 1 LiquidateSpot, 4 PerpBankruptcy. */
  readonly type: number;
  readonly user: Uint8Array;
  readonly liquidator: Uint8Array;
  readonly cancelledOrderIds?: readonly number[];
  readonly perpMarketIndex?: number;
  readonly perpBaseAssetAmount?: bigint;
  readonly bankruptcyMarketIndex?: number;
}

/** The "Program data:" log line of a LiquidationRecord event, field by field in IDL order. */
export function liquidationLog(l: RawLiquidation): string {
  const cancelled = l.cancelledOrderIds ?? [];
  const bytes = cat(
    hex(LIQUIDATION_EVENT_DISC),
    i64(BigInt(l.ts)),
    [l.type],
    l.user,
    l.liquidator,
    new Uint8Array(16 + 16 + 8 + 2), // margin requirement, total collateral, margin freed, liquidation id
    [l.type === 4 ? 1 : 0], // bankrupt
    u32(cancelled.length),
    cancelled.flatMap(u32),
    // liquidate_perp: market index, oracle price, base amount, then 48 more bytes
    u16(l.perpMarketIndex ?? 0),
    i64(91_000_000n),
    i64(l.perpBaseAssetAmount ?? 0n),
    new Uint8Array(48),
    new Uint8Array(68 + 52 + 52), // liquidate_spot, borrow-for-perp-pnl, perp-pnl-for-deposit
    // perp_bankruptcy: market index, pnl, if payment, two empty options, funding delta
    u16(l.bankruptcyMarketIndex ?? 0),
    new Uint8Array(16 + 16),
    [0, 0],
    new Uint8Array(16),
    new Uint8Array(50), // spot_bankruptcy
    [0], // bit flags
  );
  return `Program data: ${Buffer.from(bytes).toString('base64')}`;
}

export { unb58 };
