// VaultGuard: the vault config, the chain the venue verified, and the vault's daily counter, held together for
// the engine. The engine asks it about every place, cancel and reduce it sends for the vault account and writes
// the answer into the journal. It cannot be built for any chain but Tokyo testnet 50383, and the engine cannot
// start with a venue that trades another account or signs with the vault account itself.
import { isReducing } from '../gate/gate.js';
import type { MarketSpec, OrderIntent } from '../gate/types.js';
import type { ReserveNo, ReserveOk } from '../guard/state.js';
import { assertTestnetChainId, TOKYO_TESTNET } from '../venue/network.js';
import type { VaultCounter } from './counter.js';
import type { VaultConfig } from './policy.js';
import { checkVaultAction, type VaultCheck, type VenueIdentity } from './rules.js';

export interface VaultGuardOptions {
  readonly config: VaultConfig;
  /** The chain id the venue read and verified when it connected. */
  readonly chainId: number;
  readonly counter: VaultCounter;
}

/** What the engine knows about an order when it asks the vault gate. */
export interface VaultOrderInput {
  readonly intent: Pick<OrderIntent, 'side' | 'price' | 'quantity'>;
  readonly market: Pick<MarketSpec, 'baseDecimals' | 'markPrice'> | undefined;
  readonly position: bigint;
}

export interface VaultOrderCheck {
  readonly action: 'place' | 'reduce';
  readonly check: VaultCheck;
  /** Written into the decision receipt under `vault`. */
  readonly record: Readonly<Record<string, unknown>>;
}

export class VaultGuard {
  private constructor(
    readonly config: VaultConfig,
    readonly chainId: number,
    private readonly counter: VaultCounter,
  ) {}

  /** Throws for any chain id but Tokyo testnet 50383 (the same check the venue runs when it connects). */
  static create(o: VaultGuardOptions): VaultGuard {
    assertTestnetChainId(o.chainId, TOKYO_TESTNET);
    return new VaultGuard(o.config, o.chainId, o.counter);
  }

  get account(): `0x${string}` {
    return this.config.vaultAccount;
  }

  /** Throws unless the venue trades the vault account and signs with a separate linked key. */
  bind(venue: VenueIdentity): void {
    const c = checkVaultAction({ action: 'place', chainId: this.chainId, venue, config: this.config });
    if (c.codes.length > 0) {
      throw new Error(
        `vault account ${this.config.vaultAccount}: refusing to start (${c.codes.join(', ')}: ${Object.values(c.details).join('; ')})`,
      );
    }
  }

  private base(action: string, check: VaultCheck): Record<string, unknown> {
    return {
      account: this.config.vaultAccount,
      chainId: this.chainId,
      action,
      codes: check.codes,
      caps: {
        maxOrderNotional: this.config.caps.maxOrderNotionalUsd,
        maxPositionNotional: this.config.caps.maxPositionNotionalUsd,
        maxDailyNotional: this.config.caps.maxDailyNotionalUsd,
      },
    };
  }

  /**
   * Check a place or reduce. Without order facts (a malformed intent) only the scope checks run; the gate
   * blocks that intent on its own. The vault counter is read for every order; a reduce passes even when it
   * cannot be read.
   */
  async checkOrder(venue: VenueIdentity, now: number, order?: VaultOrderInput): Promise<VaultOrderCheck> {
    const action = order !== undefined && isReducing(order.position, order.intent) ? 'reduce' : 'place';
    if (order === undefined) {
      const check = checkVaultAction({ action, chainId: this.chainId, venue, config: this.config });
      return { action, check, record: this.base(action, check) };
    }
    let usedToday: bigint | undefined;
    let counterError: string | undefined;
    try {
      usedToday = await this.counter.view(now);
    } catch (e) {
      counterError = e instanceof Error ? e.message : String(e);
    }
    const check = checkVaultAction({
      action,
      chainId: this.chainId,
      venue,
      config: this.config,
      order: {
        ...order,
        usedToday,
        ...(counterError === undefined ? {} : { counterError }),
      },
    });
    return {
      action,
      check,
      record: {
        ...this.base(action, check),
        ...(usedToday === undefined ? {} : { usedToday }),
        ...(counterError === undefined ? {} : { counterError }),
      },
    };
  }

  /** Check a cancel. Never capped: it only removes risk. Scope checks still apply. */
  checkCancel(venue: VenueIdentity): { check: VaultCheck; record: Readonly<Record<string, unknown>> } {
    const check = checkVaultAction({ action: 'cancel', chainId: this.chainId, venue, config: this.config });
    return { check, record: this.base('cancel', check) };
  }

  reserve(id: string, notional: bigint, now: number): Promise<ReserveOk | ReserveNo> {
    return this.counter.reserve(id, notional, now, this.config.caps.maxDailyNotionalUsd);
  }

  release(id: string, now: number): Promise<void> {
    return this.counter.release(id, now);
  }
}
