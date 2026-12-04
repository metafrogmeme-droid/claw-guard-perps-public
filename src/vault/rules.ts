// The vault gate. Pure: (action, chain, venue identity, vault config, order facts) -> codes. It runs next to the
// pre-trade gate for every place, cancel and reduce sent for a vault account, and its codes are merged into the
// same decision with the same three wordings. The gate's own BLOCK_CODES are not changed.
import { verdictMessage } from '../gate/codes.js';
import { isReducing, signedQty } from '../gate/gate.js';
import type { Decision, MarketSpec, OrderIntent } from '../gate/types.js';
import { formatDecimal, notional, PRICE_DECIMALS } from '../gate/units.js';
import { assertTestnetChainId, TOKYO_TESTNET } from '../venue/network.js';
import type { VenueMode } from '../venue/types.js';
import { isVaultAction, sameAddress, VAULT_ACTIONS, type VaultConfig } from './policy.js';

/** Codes the vault gate can fire. All of them block. Order here is the order they are reported in. */
export const VAULT_CODES = [
  'VAULT_ACTION_NOT_ALLOWED',
  'VAULT_CHAIN_REFUSED',
  'VAULT_ACCOUNT_MISMATCH',
  'VAULT_KEY_MISMATCH',
  'VAULT_COUNTER_UNREADABLE',
  'VAULT_ORDER_CAP',
  'VAULT_POSITION_CAP',
  'VAULT_DAILY_CAP',
] as const;

export type VaultCode = (typeof VAULT_CODES)[number];

/** Who the venue trades for and who signs: what the vault gate checks against the config. */
export interface VenueIdentity {
  readonly mode: VenueMode;
  /**
   * The account whose margin backs the orders. Must be the vault account. A plain string, as on the venue:
   * an address that is not the vault's EVM address (a Solana account, for one) never matches and is refused.
   */
  readonly account: string;
  /** The key that sends transactions. Must be a linked key, not the vault account itself. */
  readonly sender: string;
}

export interface VaultOrderFacts {
  readonly intent: Pick<OrderIntent, 'side' | 'price' | 'quantity'>;
  /** Undefined when the venue does not list the market (the pre-trade gate blocks that order already). */
  readonly market: Pick<MarketSpec, 'baseDecimals' | 'markPrice'> | undefined;
  /** Signed position of the vault account in this market, from the same snapshot the gate used. */
  readonly position: bigint;
  /** Today's counted notional for this vault account. Undefined when the counter could not be read. */
  readonly usedToday: bigint | undefined;
  /** Why the counter could not be read, for the receipt. */
  readonly counterError?: string;
}

export interface VaultActionInput {
  /** Untyped on purpose: anything other than place, cancel or reduce is refused. */
  readonly action: unknown;
  /** The chain id the venue verified when it connected. */
  readonly chainId: number;
  readonly venue: VenueIdentity;
  readonly config: VaultConfig;
  /** Facts for a place or reduce. Without them only the scope checks run. */
  readonly order?: VaultOrderFacts;
}

export interface VaultCheck {
  /** Every vault rule that fired, in VAULT_CODES order. Empty when the action passes. */
  readonly codes: readonly VaultCode[];
  readonly details: Readonly<Record<string, string>>;
  /** Opening notional this order adds to the vault account (0 for a verified reduce or a cancel). */
  readonly opening: bigint;
}

const fmtUsd = (raw: bigint): string => `${formatDecimal(raw, PRICE_DECIMALS)} USD`;

function describeAction(action: unknown): string {
  return typeof action === 'string' ? JSON.stringify(action.slice(0, 40)) : typeof action;
}

/** Why the sender cannot act as the linked key for this vault, or undefined when it can. */
function keyProblem(venue: VenueIdentity, config: VaultConfig): string | undefined {
  if (venue.mode === 'own-account') return 'venue is in own-account mode: the key trades its own account';
  if (sameAddress(venue.sender, venue.account))
    return `sender ${venue.sender} is the account itself, not a linked bot key`;
  if (config.botKey !== undefined && !sameAddress(venue.sender, config.botKey))
    return `sender ${venue.sender} is not the configured bot key ${config.botKey}`;
  return undefined;
}

export function checkVaultAction(input: VaultActionInput): VaultCheck {
  const { action, chainId, venue, config, order } = input;
  const fired = new Map<VaultCode, string>();
  const fire = (code: VaultCode, detail: string): void => {
    if (!fired.has(code)) fired.set(code, detail);
  };

  // 1. Scope: the action, the chain, the account and the key. These run for every action, cancels included.
  if (!isVaultAction(action)) {
    fire(
      'VAULT_ACTION_NOT_ALLOWED',
      `${describeAction(action)} is not allowed for a vault account (only ${VAULT_ACTIONS.join(', ')})`,
    );
  }
  try {
    assertTestnetChainId(chainId, TOKYO_TESTNET);
  } catch (e) {
    fire('VAULT_CHAIN_REFUSED', e instanceof Error ? e.message : String(e));
  }
  if (!sameAddress(venue.account, config.vaultAccount)) {
    fire(
      'VAULT_ACCOUNT_MISMATCH',
      `venue trades ${venue.account}, the vault account is ${config.vaultAccount}`,
    );
  }
  const key = keyProblem(venue, config);
  if (key !== undefined) fire('VAULT_KEY_MISMATCH', key);

  // 2. Caps, for an order that is not a verified reduce. A claimed reduce that does not shrink the position is
  //    capped like any opening. A verified reduce and a cancel only remove risk, so they are not capped.
  let opening = 0n;
  const capped =
    order !== undefined &&
    (action === 'place' || action === 'reduce') &&
    !isReducing(order.position, order.intent);
  if (capped) {
    if (order.usedToday === undefined) {
      fire(
        'VAULT_COUNTER_UNREADABLE',
        `vault daily counter could not be read${order.counterError === undefined ? '' : `: ${order.counterError}`}`,
      );
    }
    const m = order.market;
    const { price, quantity } = order.intent;
    if (m !== undefined && price > 0n && quantity > 0n) {
      opening = notional(price, quantity, m.baseDecimals);
      const caps = config.caps;
      if (opening > caps.maxOrderNotionalUsd) {
        fire(
          'VAULT_ORDER_CAP',
          `order is ${fmtUsd(opening)} (vault limit ${fmtUsd(caps.maxOrderNotionalUsd)})`,
        );
      }
      const mark = m.markPrice > 0n ? m.markPrice : price;
      const after = order.position + signedQty(order.intent);
      const posNotional = notional(mark, after < 0n ? -after : after, m.baseDecimals);
      if (posNotional > caps.maxPositionNotionalUsd) {
        fire(
          'VAULT_POSITION_CAP',
          `vault position would be ${fmtUsd(posNotional)} (vault limit ${fmtUsd(caps.maxPositionNotionalUsd)})`,
        );
      }
      if (order.usedToday !== undefined && order.usedToday + opening > caps.maxDailyNotionalUsd) {
        fire(
          'VAULT_DAILY_CAP',
          `vault today ${fmtUsd(order.usedToday)} + ${fmtUsd(opening)} exceeds ${fmtUsd(caps.maxDailyNotionalUsd)}`,
        );
      }
    }
  }

  const codes = VAULT_CODES.filter((c) => fired.has(c));
  const details: Record<string, string> = {};
  for (const [k, v] of fired) details[k] = v;
  return { codes, details, opening };
}

/**
 * Merge a vault check into the pre-trade gate's decision. No vault code: the decision is returned as it is.
 * Any vault code: the order is blocked, the gate's blocking codes come first, and a "Needs your OK" hold is
 * dropped, as the gate drops holds when a rule blocks. The owner is never asked about a vault-blocked order.
 */
export function mergeVault(decision: Decision, check: VaultCheck): Decision {
  if (check.codes.length === 0) return decision;
  const codes = [...(decision.verdict === 'blocked' ? decision.codes : []), ...check.codes];
  return {
    verdict: 'blocked',
    codes,
    message: verdictMessage('blocked', codes),
    notional: decision.notional,
    details: { ...decision.details, ...check.details },
  };
}
