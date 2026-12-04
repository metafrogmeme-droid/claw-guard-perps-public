// The live reader: Velocity accounts over JSON-RPC, decoded by hand. No SDK.
//
// Offsets come from the published IDL (velocity v2.169.0): the account structs are fixed-layout (repr C, no
// implicit padding), so a field sits at the sum of the sizes before it, after the 8-byte account
// discriminator. They were checked on 2 Dec 2026 against devnet: the three perp markets, both spot markets,
// the oracle accounts and a user account decode to their on-chain names, grid and plausible prices
// (test/fixtures/solana/devnet-accounts.ts holds those market and oracle bytes).
//
// Every account is checked before a byte of it is trusted: owned by the Velocity program, the right
// discriminator, the exact length. Anything else is an error, never a guess. The user account is decoded only
// as far as the health estimate needs; whatever the account holds beyond a quote deposit and plain perp
// positions is listed as unmodelled, which makes health unknown (src/venue/velocity.ts).
//
// Not checked against live data: the liquidation event layout (no liquidation of a known account was at hand)
// and the meaning of single bits in UserStats.delegate_permissions (any bit set is reported as opted in).
import { createHash } from 'node:crypto';

import { decodeKey, encodeBase58 } from './base58.js';
import { ByteReader } from './bytes.js';
import type { AccountInfo, SolanaRpc } from './rpc.js';
import { VELOCITY_PROGRAM_ID } from './velocity-ix.js';
import type {
  VelocityLiquidationRecord,
  VelocityMarketView,
  VelocityOpenOrder,
  VelocityPerpPosition,
  VelocityQuoteMarket,
  VelocityReader,
  VelocityUserView,
} from './velocity-ports.js';

const sha8 = (text: string): Uint8Array =>
  new Uint8Array(createHash('sha256').update(text).digest().subarray(0, 8));

/** Anchor account discriminators: sha256("account:<Name>")[0..8]. */
export const ACCOUNT = {
  user: { name: 'User', size: 4496 },
  userStats: { name: 'UserStats', size: 240 },
  perpMarket: { name: 'PerpMarket', size: 1560 },
  spotMarket: { name: 'SpotMarket', size: 1064 },
  state: { name: 'State', size: 1752 },
  pythLazerOracle: { name: 'PythLazerOracle', size: 48 },
} as const;

export const accountDiscriminator = (name: string): Uint8Array => sha8(`account:${name}`);
/** Anchor event discriminator: sha256("event:<Name>")[0..8]. */
export const eventDiscriminator = (name: string): Uint8Array => sha8(`event:${name}`);

// Field offsets (bytes from the start of the account data, discriminator included).
const USER = {
  authority: 8,
  delegate: 40,
  spotPositions: 104,
  perpPositions: 424,
  orders: 1064,
  nextOrderId: 4456,
  subAccountId: 4466,
  status: 4468,
  poolId: 4475,
} as const;
const SPOT_POSITION = {
  size: 40,
  count: 8,
  scaledBalance: 0,
  marketIndex: 32,
  balanceType: 34,
  openOrders: 35,
} as const;
const PERP_POSITION = {
  size: 80,
  count: 8,
  baseAssetAmount: 8,
  quoteAssetAmount: 16,
  isolatedScaledBalance: 64,
  marketIndex: 76,
  positionFlag: 79,
} as const;
const ORDER = {
  size: 104,
  count: 32,
  price: 8,
  baseAssetAmount: 16,
  baseAssetAmountFilled: 24,
  orderId: 80,
  marketIndex: 84,
  status: 86,
  marketType: 88,
  direction: 91,
  reduceOnly: 92,
} as const;
const PERP_MARKET = {
  oracle: 312,
  name: 424,
  stepSize: 544,
  tickSize: 552,
  marginRatioInitial: 616,
  marginRatioMaintenance: 620,
  marketIndex: 640,
  status: 642,
  minOrderSize: 792,
  lastOraclePrice: 848,
  lastOraclePriceTs: 888,
} as const;
const SPOT_MARKET = { oracle: 40, cumulativeDepositInterest: 328, decimals: 696, marketIndex: 700 } as const;
const ORACLE = { price: 8, publishTimeMicros: 16, exponent: 32 } as const;
const USER_STATS = { authority: 8, delegatePermissions: 176 } as const;

const ORDER_STATUS_OPEN = 1;
const MARKET_TYPE_PERP = 1;
const MARKET_STATUS_ACTIVE = 1;
const BALANCE_TYPE_BORROW = 1;
/** scaled balance x cumulative interest carries 19 decimals; a token amount has the mint's. */
const SPOT_BALANCE_DECIMALS = 19;
const DEFAULT_KEY = encodeBase58(new Uint8Array(32));
const LOG_DATA_PREFIX = 'Program data: ';

export class VelocityAccountError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'VelocityAccountError';
  }
}

const view = (data: Uint8Array): DataView => new DataView(data.buffer, data.byteOffset, data.byteLength);
const keyAt = (data: Uint8Array, offset: number): string => encodeBase58(data.subarray(offset, offset + 32));
const same = (a: Uint8Array, b: Uint8Array): boolean =>
  a.length === b.length && a.every((x, i) => x === b[i]);

/** The account's data after the three checks: owner, discriminator, exact length. */
export function checked(
  info: AccountInfo | undefined,
  kind: { readonly name: string; readonly size: number },
  address: string,
): Uint8Array {
  if (info === undefined) throw new VelocityAccountError(`${kind.name} account ${address} does not exist`);
  if (info.owner !== VELOCITY_PROGRAM_ID) {
    throw new VelocityAccountError(`${kind.name} account ${address} is not owned by the Velocity program`);
  }
  if (info.data.length !== kind.size) {
    throw new VelocityAccountError(
      `${kind.name} account ${address} is ${String(info.data.length)} bytes, expected ${String(kind.size)}; the layout this build knows does not fit`,
    );
  }
  if (!same(info.data.subarray(0, 8), accountDiscriminator(kind.name))) {
    throw new VelocityAccountError(`account ${address} is not a ${kind.name} account`);
  }
  return info.data;
}

const text = (data: Uint8Array, offset: number, length: number): string =>
  Buffer.from(data.subarray(offset, offset + length))
    .toString('utf8')
    .replace(/[\0 ]+$/, '');

/** Perp market facts without the oracle's own price: grid, ratios, and the price the market last stored. */
export function decodePerpMarket(data: Uint8Array, address: string): VelocityMarketView {
  const v = view(data);
  const stored = v.getBigInt64(PERP_MARKET.lastOraclePrice, true);
  return {
    index: v.getUint16(PERP_MARKET.marketIndex, true),
    name: text(data, PERP_MARKET.name, 32),
    address,
    oracle: keyAt(data, PERP_MARKET.oracle),
    stepSize: v.getBigUint64(PERP_MARKET.stepSize, true),
    tickSize: v.getBigUint64(PERP_MARKET.tickSize, true),
    minOrderSize: v.getBigUint64(PERP_MARKET.minOrderSize, true),
    marginRatioInitial: v.getUint32(PERP_MARKET.marginRatioInitial, true),
    marginRatioMaintenance: v.getUint32(PERP_MARKET.marginRatioMaintenance, true),
    oraclePrice: stored > 0n ? stored : 0n,
    oracleUpdatedAt: Number(v.getBigInt64(PERP_MARKET.lastOraclePriceTs, true)),
    active: data[PERP_MARKET.status] === MARKET_STATUS_ACTIVE,
  };
}

/**
 * A PythLazer oracle account: a signed price with a decimal exponent and a publish time in microseconds.
 * Returns the price at 1e6 (rounded down) and the publish time in unix seconds, or undefined when the account
 * is not one or holds no usable price.
 */
export function decodeOracle(
  info: AccountInfo | undefined,
): { price: bigint; updatedAt: number } | undefined {
  if (info?.owner !== VELOCITY_PROGRAM_ID || info.data.length !== ACCOUNT.pythLazerOracle.size)
    return undefined;
  if (!same(info.data.subarray(0, 8), accountDiscriminator(ACCOUNT.pythLazerOracle.name))) return undefined;
  const v = view(info.data);
  const raw = v.getBigInt64(ORACLE.price, true);
  const exponent = v.getInt32(ORACLE.exponent, true);
  const shift = 6 + exponent;
  if (raw <= 0n || shift < -18 || shift > 18) return undefined;
  const price = shift >= 0 ? raw * 10n ** BigInt(shift) : raw / 10n ** BigInt(-shift);
  const updatedAt = Number(v.getBigUint64(ORACLE.publishTimeMicros, true) / 1_000_000n);
  return price > 0n ? { price, updatedAt } : undefined;
}

export interface SpotMarketFacts {
  readonly index: number;
  readonly decimals: number;
  readonly cumulativeDepositInterest: bigint;
  readonly oracle: string;
}

export function decodeSpotMarket(data: Uint8Array): SpotMarketFacts {
  const v = view(data);
  const lo = v.getBigUint64(SPOT_MARKET.cumulativeDepositInterest, true);
  const hi = v.getBigUint64(SPOT_MARKET.cumulativeDepositInterest + 8, true);
  return {
    index: v.getUint16(SPOT_MARKET.marketIndex, true),
    decimals: v.getUint32(SPOT_MARKET.decimals, true),
    cumulativeDepositInterest: (hi << 64n) | lo,
    oracle: keyAt(data, SPOT_MARKET.oracle),
  };
}

/** The user account as far as the health estimate needs it. `quote` is the quote spot market (index 0). */
export function decodeUser(data: Uint8Array, address: string, quote: SpotMarketFacts): VelocityUserView {
  const v = view(data);
  const unmodelled: string[] = [];
  let quoteBalance = 0n;
  for (let i = 0; i < SPOT_POSITION.count; i++) {
    const at = USER.spotPositions + i * SPOT_POSITION.size;
    const scaled = v.getBigUint64(at + SPOT_POSITION.scaledBalance, true);
    const market = v.getUint16(at + SPOT_POSITION.marketIndex, true);
    if (data[at + SPOT_POSITION.openOrders] !== 0)
      unmodelled.push(`open spot orders in market ${String(market)}`);
    if (scaled === 0n) continue;
    if (market !== quote.index) unmodelled.push(`a spot balance in market ${String(market)}`);
    else if (data[at + SPOT_POSITION.balanceType] === BALANCE_TYPE_BORROW)
      unmodelled.push('a borrow of the quote asset');
    else {
      const down = 10n ** BigInt(SPOT_BALANCE_DECIMALS - quote.decimals);
      quoteBalance += (scaled * quote.cumulativeDepositInterest) / down;
    }
  }
  const perpPositions: VelocityPerpPosition[] = [];
  for (let i = 0; i < PERP_POSITION.count; i++) {
    const at = USER.perpPositions + i * PERP_POSITION.size;
    const baseAssetAmount = v.getBigInt64(at + PERP_POSITION.baseAssetAmount, true);
    const quoteAssetAmount = v.getBigInt64(at + PERP_POSITION.quoteAssetAmount, true);
    const marketIndex = v.getUint16(at + PERP_POSITION.marketIndex, true);
    const isolated = v.getBigUint64(at + PERP_POSITION.isolatedScaledBalance, true);
    if (isolated !== 0n || data[at + PERP_POSITION.positionFlag] !== 0) {
      unmodelled.push(`an isolated or flagged position in market ${String(marketIndex)}`);
    }
    if (baseAssetAmount === 0n && quoteAssetAmount === 0n) continue;
    if (baseAssetAmount === 0n) unmodelled.push(`unsettled PnL in market ${String(marketIndex)}`);
    perpPositions.push({ marketIndex, baseAssetAmount, quoteAssetAmount });
  }
  const openOrders: VelocityOpenOrder[] = [];
  for (let i = 0; i < ORDER.count; i++) {
    const at = USER.orders + i * ORDER.size;
    if (data[at + ORDER.status] !== ORDER_STATUS_OPEN) continue;
    const marketIndex = v.getUint16(at + ORDER.marketIndex, true);
    if (data[at + ORDER.marketType] !== MARKET_TYPE_PERP) {
      unmodelled.push(`an open spot order in market ${String(marketIndex)}`);
      continue;
    }
    openOrders.push({
      orderId: v.getUint32(at + ORDER.orderId, true),
      marketIndex,
      direction: data[at + ORDER.direction] === 0 ? 'long' : 'short',
      price: v.getBigUint64(at + ORDER.price, true),
      baseAssetAmount: v.getBigUint64(at + ORDER.baseAssetAmount, true),
      baseAssetAmountFilled: v.getBigUint64(at + ORDER.baseAssetAmountFilled, true),
      reduceOnly: data[at + ORDER.reduceOnly] === 1,
    });
  }
  if (data[USER.poolId] !== 0) unmodelled.push(`pool id ${String(data[USER.poolId])}`);
  return {
    address,
    authority: keyAt(data, USER.authority),
    delegate: keyAt(data, USER.delegate),
    subAccountId: v.getUint16(USER.subAccountId, true),
    status: data[USER.status] ?? 0,
    nextOrderId: v.getUint32(USER.nextOrderId, true),
    quoteBalance,
    perpPositions,
    openOrders,
    unmodelled,
  };
}

/** `LiquidationType`, in IDL order. */
const LIQUIDATE_PERP = 0;
const PERP_BANKRUPTCY = 4;
/** Sizes of the sub-records that sit between liquidate_perp and perp_bankruptcy. */
const LIQUIDATE_PERP_SIZE = 66;
const BEFORE_PERP_BANKRUPTCY = 68 + 52 + 52;

/**
 * One `LiquidationRecord` event from the bytes of a "Program data:" log line, or undefined when the bytes are
 * another event or do not decode. Only what the close classifier reads is taken.
 */
export function decodeLiquidationEvent(
  bytes: Uint8Array,
  signature: string,
): VelocityLiquidationRecord | undefined {
  if (bytes.length < 8 || !same(bytes.subarray(0, 8), eventDiscriminator('LiquidationRecord')))
    return undefined;
  const r = new ByteReader(bytes.subarray(8));
  const ts = Number(r.i64());
  const type = r.u8();
  const user = encodeBase58(r.take(32));
  const liquidator = encodeBase58(r.take(32));
  r.take(16 + 16 + 8 + 2 + 1); // margin requirement, total collateral, margin freed, liquidation id, bankrupt
  r.take(r.u32() * 4); // cancelled order ids
  const perp = new ByteReader(r.take(LIQUIDATE_PERP_SIZE));
  const marketIndex = perp.u16();
  perp.i64(); // oracle price
  const baseAssetAmount = perp.i64();
  r.take(BEFORE_PERP_BANKRUPTCY);
  const bankruptMarket = r.u16();
  if (r.bad) return undefined;
  const base = { ts, user, liquidator, signature };
  if (type === LIQUIDATE_PERP) return { ...base, kind: 'perp', marketIndex, baseAssetAmount };
  if (type === PERP_BANKRUPTCY) return { ...base, kind: 'perp_bankruptcy', marketIndex: bankruptMarket };
  return { ...base, kind: 'other' };
}

export interface RpcReaderOptions {
  /** How many of the account's latest transactions to scan for liquidation records. Default 20. */
  readonly liquidationScan?: number;
}

export class RpcVelocityReader implements VelocityReader {
  private perpAddresses: string[] | undefined;
  private quoteAddress: string | undefined;
  private state: string | undefined;

  constructor(
    private readonly rpc: SolanaRpc,
    private readonly o: RpcReaderOptions = {},
  ) {}

  genesisHash(): Promise<string> {
    return this.rpc.getGenesisHash();
  }

  private byKind(kind: { readonly name: string; readonly size: number }) {
    return this.rpc.getProgramAccounts(VELOCITY_PROGRAM_ID, [
      { dataSize: kind.size },
      { memcmp: { offset: 0, bytes: accountDiscriminator(kind.name) } },
    ]);
  }

  async stateAddress(): Promise<string> {
    if (this.state === undefined) {
      const rows = await this.byKind(ACCOUNT.state);
      const [only] = rows;
      if (rows.length !== 1 || only === undefined) {
        throw new VelocityAccountError(`found ${String(rows.length)} state accounts, expected exactly one`);
      }
      checked(only.account, ACCOUNT.state, only.address);
      this.state = only.address;
    }
    return this.state;
  }

  async markets(): Promise<readonly VelocityMarketView[]> {
    // the market accounts are found once; later reads fetch them and their oracles by address
    this.perpAddresses ??= (await this.byKind(ACCOUNT.perpMarket)).map((r) => r.address);
    const addresses = this.perpAddresses;
    const infos = await this.rpc.getAccounts(addresses);
    const stored = addresses.map((a, i) => decodePerpMarket(checked(infos[i], ACCOUNT.perpMarket, a), a));
    const oracles = await this.rpc.getAccounts(stored.map((m) => m.oracle));
    return stored
      .map((m, i) => {
        const live = decodeOracle(oracles[i]);
        return live === undefined ? m : { ...m, oraclePrice: live.price, oracleUpdatedAt: live.updatedAt };
      })
      .sort((a, b) => a.index - b.index);
  }

  private async quoteFacts(): Promise<{ address: string; facts: SpotMarketFacts }> {
    if (this.quoteAddress === undefined) {
      const rows = await this.byKind(ACCOUNT.spotMarket);
      const quote = rows.find(
        (r) => decodeSpotMarket(checked(r.account, ACCOUNT.spotMarket, r.address)).index === 0,
      );
      if (quote === undefined) throw new VelocityAccountError('no quote spot market (index 0) found');
      this.quoteAddress = quote.address;
    }
    const address = this.quoteAddress;
    return {
      address,
      facts: decodeSpotMarket(checked(await this.rpc.getAccount(address), ACCOUNT.spotMarket, address)),
    };
  }

  async quoteMarket(): Promise<VelocityQuoteMarket> {
    const { address, facts } = await this.quoteFacts();
    return { address, ...(facts.oracle === DEFAULT_KEY ? {} : { oracle: facts.oracle }) };
  }

  async user(address: string): Promise<VelocityUserView> {
    if (decodeKey(address) === undefined)
      throw new VelocityAccountError('the user account is not a base58 address');
    const [info, quote] = await Promise.all([this.rpc.getAccount(address), this.quoteFacts()]);
    return decodeUser(checked(info, ACCOUNT.user, address), address, quote.facts);
  }

  async delegateTransferOptIn(authority: string): Promise<boolean | undefined> {
    const key = decodeKey(authority);
    if (key === undefined) return undefined;
    const rows = await this.rpc.getProgramAccounts(VELOCITY_PROGRAM_ID, [
      { dataSize: ACCOUNT.userStats.size },
      { memcmp: { offset: 0, bytes: accountDiscriminator(ACCOUNT.userStats.name) } },
      { memcmp: { offset: USER_STATS.authority, bytes: key } },
    ]);
    const [only] = rows;
    if (rows.length !== 1 || only === undefined) return undefined;
    return checked(only.account, ACCOUNT.userStats, only.address)[USER_STATS.delegatePermissions] !== 0;
  }

  async liquidations(user: string): Promise<readonly VelocityLiquidationRecord[]> {
    const signatures = await this.rpc.getSignaturesForAddress(user, this.o.liquidationScan ?? 20);
    const out: VelocityLiquidationRecord[] = [];
    for (const s of signatures) {
      if (s.failed) continue;
      const logs = (await this.rpc.getTransactionLogs(s.signature)) ?? [];
      for (const line of logs) {
        if (!line.startsWith(LOG_DATA_PREFIX)) continue;
        const bytes = Uint8Array.from(Buffer.from(line.slice(LOG_DATA_PREFIX.length), 'base64'));
        const record = decodeLiquidationEvent(bytes, s.signature);
        if (record !== undefined) out.push(record);
      }
    }
    return out;
  }
}
