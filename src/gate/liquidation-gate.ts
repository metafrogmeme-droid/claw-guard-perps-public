// The liquidation guard. Pure: (intent, policy, market, account) -> codes. It runs next to the pre-trade gate
// for a policy that sets minHealth, and its codes are merged into the same decision with the same three
// wordings. The gate's own BLOCK_CODES and evaluate() are not changed, so a policy without health limits
// decides exactly as before.
//
// Rules, for an order that is not a verified reduce:
//   HEALTH_UNKNOWN            the venue reports no health, or the projection cannot be made: unknown blocks
//   ACCOUNT_BEING_LIQUIDATED  the venue flags the account (being liquidated or bankrupt), with or without health
//   LIQ_BUFFER_LOW            health after the order would be below minHealth
//   LIQ_BUFFER_THIN           health after the order would be below okHealth: needs the owner's OK
// A verified reduce fires none of them. It is how the account gets out, and in the model it cannot lower health.
import { isFlagged, projectHealth } from '../risk/liquidation.js';
import {
  LIQ_BLOCK_CODES,
  LIQ_OK_CODES,
  verdictMessage,
  type LiqBlockCode,
  type LiqOkCode,
  type LiquidationCode,
} from './codes.js';
import { evaluate, isReducing, type GateInput } from './gate.js';
import { isWellFormed } from './shape.js';
import type { Decision } from './types.js';

export type LiquidationInput = Pick<GateInput, 'intent' | 'policy' | 'market' | 'account'>;

export interface LiquidationCheck {
  /** Every rule that fired, blocking ones first. Empty when the guard has nothing to add. */
  readonly codes: readonly LiquidationCode[];
  readonly blocks: readonly LiqBlockCode[];
  readonly holds: readonly LiqOkCode[];
  readonly details: Readonly<Record<string, string>>;
  /** Health now and after the order, for the receipt. Set when the guard is on and the numbers are known. */
  readonly health?: {
    readonly before: number;
    readonly after: number;
    readonly distanceBeforeBps?: bigint;
    readonly distanceAfterBps?: bigint;
  };
}

const NOTHING: LiquidationCheck = { codes: [], blocks: [], holds: [], details: {} };

export function checkLiquidation(input: LiquidationInput): LiquidationCheck {
  const { intent, policy, market, account } = input;
  const floor = policy.minHealth;
  // off without minHealth; a malformed intent is the gate's to block (INTENT_MALFORMED)
  if (floor === undefined || !isWellFormed(intent)) return NOTHING;
  const position = account.positions[intent.market] ?? 0n;
  const reducing = isReducing(position, intent);
  const p = projectHealth({
    facts: account.health,
    position,
    grossNotional: account.grossNotional,
    market,
    intent,
  });
  const health = p.known
    ? {
        before: p.before,
        after: p.after,
        ...(p.distanceBeforeBps === undefined ? {} : { distanceBeforeBps: p.distanceBeforeBps }),
        ...(p.distanceAfterBps === undefined ? {} : { distanceAfterBps: p.distanceAfterBps }),
      }
    : undefined;
  const seen = health === undefined ? {} : { health };
  if (reducing) return { ...NOTHING, ...seen };

  const fired = new Map<LiquidationCode, string>();
  if (isFlagged(account)) {
    fired.set(
      'ACCOUNT_BEING_LIQUIDATED',
      'the venue says the account is being liquidated; only reducing orders pass',
    );
  }
  if (!p.known) {
    fired.set(
      'HEALTH_UNKNOWN',
      `account health is unknown (${p.why}); an opening order needs a known health`,
    );
  } else if (p.after < floor) {
    fired.set(
      'LIQ_BUFFER_LOW',
      `health after this order would be ${p.after} (now ${p.before}), your floor is ${floor}`,
    );
  } else if (policy.okHealth !== undefined && p.after < policy.okHealth) {
    fired.set(
      'LIQ_BUFFER_THIN',
      `health after this order would be ${p.after} (now ${p.before}), your OK line is ${policy.okHealth}`,
    );
  }
  const blocks = LIQ_BLOCK_CODES.filter((c) => fired.has(c));
  const holds = LIQ_OK_CODES.filter((c) => fired.has(c));
  const details: Record<string, string> = {};
  for (const [k, v] of fired) details[k] = v;
  return { codes: [...blocks, ...holds], blocks, holds, details, ...seen };
}

/**
 * Merge a liquidation check into the pre-trade gate's decision. Nothing fired: the decision is returned as it
 * is. A blocking code: the order is blocked, the gate's blocking codes come first and a hold is dropped, as the
 * gate drops holds when a rule blocks. A hold only: it joins the gate's holds, and changes nothing when the
 * gate already blocks.
 */
export function mergeLiquidation(decision: Decision, check: LiquidationCheck): Decision {
  if (check.codes.length === 0) return decision;
  const details = { ...decision.details, ...check.details };
  if (check.blocks.length > 0) {
    const codes = [...(decision.verdict === 'blocked' ? decision.codes : []), ...check.blocks];
    return {
      verdict: 'blocked',
      codes,
      message: verdictMessage('blocked', codes),
      notional: decision.notional,
      details,
    };
  }
  if (decision.verdict === 'blocked') return { ...decision, details };
  const codes = [...decision.codes, ...check.holds];
  return {
    verdict: 'needs_ok',
    codes,
    message: verdictMessage('needs_ok', codes),
    notional: decision.notional,
    details,
  };
}

/** The gate and the liquidation guard on the same input, merged. */
export function evaluateWithLiquidation(input: GateInput): Decision {
  return mergeLiquidation(evaluate(input), checkLiquidation(input));
}
