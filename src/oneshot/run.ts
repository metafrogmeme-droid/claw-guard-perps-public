// One post-only ETH order, then cancel or reduce-only close. No requote. No second opening.
import type { LocalAccount } from 'viem';

import type { Approver } from '../engine/engine.js';
import { Engine } from '../engine/engine.js';
import { pauseText } from '../guard/pause.js';
import type { OpeningLedger } from '../guard/state.js';
import { sessionLossStop } from '../engine/profit-rules.js';
import { policyHash, type Policy } from '../gate/policy.js';
import { notional } from '../gate/units.js';
import { Journal } from '../receipts/journal.js';
import { closeOut } from '../runtime/closeout.js';
import { withTimeout } from '../runtime/timeout.js';
import type { Venue, VenueSnapshot } from '../venue/types.js';
import {
  DAILY_COUNTER_NOTE,
  EXPIRY_NOTE,
  ONESHOT_MARKET,
  ONESHOT_POLICY,
  ONESHOT_POLL_SEC,
  ONESHOT_SESSION_LOSS,
  cardIntent,
  formatOrderCard,
  orderCard,
  policyMismatch,
  preflight,
  previewCard,
  type OrderCard,
  type PreflightFacts,
} from './budget.js';

export interface OneshotOptions {
  readonly venue: Venue;
  readonly policy: Policy;
  readonly journalPath: string;
  readonly signer: LocalAccount;
  readonly now: () => number;
  readonly wait: (sec: number) => Promise<void>;
  readonly log: (line: string) => void;
  /** Owner answer for this exact order. The CLI never wires a constant yes. */
  readonly approve: Approver;
  readonly chainId: number;
  readonly onChainStop: boolean | undefined;
  /**
   * Host guard: the kill journals, the guard file, and the daily counter. Required. The local stop is read
   * through it at preflight, and again by the engine before the gate and under the lock before the venue call.
   * There is no option that states the stop is off.
   */
  readonly ledger: OpeningLedger;
  readonly side: 'long' | 'short';
  readonly offsetBps: number;
  readonly submitTimeoutMs?: number;
}

export interface OneshotResult {
  readonly phase: 'preflight' | 'size' | 'blocked' | 'declined' | 'sent' | 'unknown';
  readonly reasons: readonly string[];
  readonly card?: OrderCard;
  /** True only after place() was invoked. */
  readonly orderSent: boolean;
  /** The place call did not return. A later flat read is not a confirmation. */
  readonly submitUnknown: boolean;
  /** True only from a read that is allowed to count: no send, a rejected send plus a flat read, or close-out. */
  readonly flatConfirmed: boolean;
  readonly dailyNote: string;
  readonly expiryNote: string;
}

function flatSnap(s: VenueSnapshot | undefined): boolean {
  if (s === undefined) return false;
  return s.orders.length === 0 && Object.values(s.account.positions).every((p) => p === 0n);
}

export async function runOneshot(o: OneshotOptions): Promise<OneshotResult> {
  const base = {
    dailyNote: DAILY_COUNTER_NOTE,
    expiryNote: EXPIRY_NOTE,
    orderSent: false,
    submitUnknown: false,
    flatConfirmed: false,
  };
  const mismatch = policyMismatch(o.policy);
  if (mismatch !== undefined) return { ...base, phase: 'preflight', reasons: [mismatch] };
  if (!Number.isInteger(o.offsetBps) || o.offsetBps < 1 || o.offsetBps > o.policy.maxPriceDeviationBps)
    return {
      ...base,
      phase: 'preflight',
      reasons: [`offset must be a whole number of bps from 1 to ${String(o.policy.maxPriceDeviationBps)}`],
    };

  // Host pause flag, before the account is read or an order is built. On or unreadable: nothing is built.
  const flag = await o.ledger.pause({ command: 'oneshot', scope: 'order', now: o.now() });
  if (flag.state !== 'off') {
    o.log(`no order built: ${pauseText(flag)}`);
    return { ...base, phase: 'preflight', reasons: [pauseText(flag)] };
  }

  let snap: VenueSnapshot;
  try {
    snap = await o.venue.snapshot([ONESHOT_MARKET]);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return { ...base, phase: 'preflight', reasons: [`account snapshot failed: ${msg}`] };
  }
  // The local stop is read here, not handed in: a kill journal that tripped or became unreadable after the
  // command started has to refuse the order.
  let localStop: boolean | undefined;
  let stopDetail: string | undefined;
  try {
    const view = await o.ledger.view(o.now());
    localStop = view.stopped;
    stopDetail = view.stopReason;
  } catch (e) {
    localStop = undefined;
    stopDetail = e instanceof Error ? e.message : String(e);
  }
  const facts: PreflightFacts = {
    chainId: o.chainId,
    now: o.now(),
    market: ONESHOT_MARKET,
    snapshot: snap,
    onChainStop: o.onChainStop,
    localStop,
  };
  const refused = preflight(facts);
  if (refused.length > 0) {
    if (localStop !== false) {
      const why = `local stop ${localStop === undefined ? 'could not be read' : 'is on'}${stopDetail === undefined ? '' : `: ${stopDetail}`}`;
      o.log(`no order built: ${why}`);
      if (stopDetail !== undefined) refused.push(why);
    }
    return {
      ...base,
      phase: 'preflight',
      reasons: refused,
      flatConfirmed: flatSnap(snap) && localStop !== true,
    };
  }
  const market = snap.markets[ONESHOT_MARKET];
  if (market === undefined) return { ...base, phase: 'preflight', reasons: ['ETH-PERP missing'] };

  const card = orderCard(market, o.side, o.offsetBps, o.now());
  if (card === undefined)
    return {
      ...base,
      phase: 'size',
      reasons: [
        'no lot stays within 100 USDso at both the limit and the mark and at or above the venue minimum',
      ],
      flatConfirmed: true,
    };
  const intent = cardIntent(card);
  let sizing;
  try {
    sizing = await o.venue.sizing(market, intent);
  } catch {
    sizing = undefined;
  }
  const preview = previewCard(card, market, snap.account, sizing, o.now());
  o.log(formatOrderCard(card, preview));

  const journal = await Journal.open(o.journalPath, o.signer, policyHash(o.policy));
  let answer = false;
  const engine = new Engine({
    venue: o.venue,
    policy: o.policy,
    journal,
    now: o.now,
    approve: () => Promise.resolve(answer),
    confirmAllowed: () => Promise.resolve(answer),
    ledger: o.ledger,
    command: 'oneshot',
  });

  if (preview.verdict === 'blocked') {
    const r = await engine.submit(intent);
    return {
      ...base,
      phase: 'blocked',
      reasons: r.decision.codes.length > 0 ? [...r.decision.codes] : [r.decision.message],
      card,
      flatConfirmed: true,
    };
  }
  answer = await o.approve(intent, preview);
  if (!answer) {
    await engine.submit(intent);
    return {
      ...base,
      phase: 'declined',
      reasons: ['owner did not approve this exact order'],
      card,
      flatConfirmed: true,
    };
  }

  let submitUnknown = false;
  let sent: Awaited<ReturnType<Engine['submit']>> | undefined;
  try {
    sent = await withTimeout(engine.submit(intent), o.submitTimeoutMs ?? 30_000, 'oneshot place');
  } catch (e) {
    submitUnknown = true;
    o.log(`place did not return: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (sent?.refused !== undefined) {
    // The host guard refused after the owner said yes: local stop on, guard state unreadable, or the daily
    // counter. place() was not called.
    o.log(`not sent: ${sent.refused}`);
    return {
      ...base,
      phase: 'blocked',
      reasons: [`not sent: ${sent.refused}`],
      card,
      flatConfirmed: true,
    };
  }
  const execution = sent?.execution;
  const orderSent = execution !== undefined || submitUnknown;
  if (sent !== undefined && execution === undefined) {
    o.log(`not sent: fresh check ${sent.decision.verdict}: ${sent.decision.message}`);
    return {
      ...base,
      phase: 'blocked',
      reasons: [`fresh check ${sent.decision.verdict}: ${sent.decision.message}`],
      card,
      flatConfirmed: true,
    };
  }
  if (execution !== undefined && !execution.result.ok) {
    let after: VenueSnapshot | undefined;
    try {
      after = await o.venue.snapshot([ONESHOT_MARKET]);
    } catch {
      after = undefined;
    }
    return {
      ...base,
      phase: 'sent',
      reasons: [execution.result.errorName ?? execution.result.error ?? 'venue rejected the order'],
      card,
      orderSent: true,
      flatConfirmed: flatSnap(after),
    };
  }

  if (!submitUnknown && execution !== undefined) {
    const deadline = card.expiresAtSec;
    let why = 'rest window ended';
    while (o.now() < deadline) {
      // The order is already resting. If the host pause flag turns on, end the rest and close out now:
      // the cancel and the reduce-only close only remove risk.
      const held = await o.ledger.pause({ command: 'oneshot', scope: 'rest', now: o.now() });
      if (held.state !== 'off') {
        why = pauseText(held);
        break;
      }
      let s: VenueSnapshot;
      try {
        s = await engine.snapshot();
      } catch (e) {
        why = `snapshot failed during rest: ${e instanceof Error ? e.message : String(e)}`;
        break;
      }
      const loss = sessionLossStop(snap.account.equity, s.account.equity, {
        maxSessionLossUsd: ONESHOT_SESSION_LOSS,
      });
      if (loss !== undefined) {
        why = loss;
        break;
      }
      if (await engine.watch()) {
        why = 'drawdown stop';
        break;
      }
      const pos = s.account.positions[ONESHOT_MARKET] ?? 0n;
      const posNotional = notional(
        s.markets[ONESHOT_MARKET]?.markPrice ?? 0n,
        pos < 0n ? -pos : pos,
        market.baseDecimals,
      );
      if (pos !== 0n && posNotional > o.policy.maxPositionNotionalUsd) {
        why = 'filled position is above the 100 USDso mark cap';
        break;
      }
      const resting =
        execution.result.orderId !== undefined &&
        s.orders.some((x) => x.orderId === execution.result.orderId);
      if (pos !== 0n || !resting) {
        why = pos !== 0n ? 'order filled' : 'resting order is gone';
        break;
      }
      if (o.now() + ONESHOT_POLL_SEC > deadline) break;
      const before = o.now();
      await o.wait(ONESHOT_POLL_SEC);
      if (o.now() <= before) {
        why = 'clock did not advance; leaving the order for close-out';
        break;
      }
    }
    o.log(why);
  }

  if (submitUnknown) {
    let seen: VenueSnapshot | undefined;
    try {
      seen = await o.venue.snapshot([ONESHOT_MARKET]);
    } catch {
      seen = undefined;
    }
    if (!flatSnap(seen) && seen !== undefined) {
      const co = await closeOut(engine, {
        reason: 'oneshot place did not return',
        budgetMs: 20_000,
        stepMs: 5_000,
        attempts: 2,
        pauseMs: 0,
        backoffMs: 0,
        log: o.log,
      });
      return {
        ...base,
        phase: 'unknown',
        reasons: ['place did not return; close-out ran because the account showed exposure'],
        card,
        orderSent: true,
        submitUnknown: true,
        flatConfirmed: co.flat,
      };
    }
    return {
      ...base,
      phase: 'unknown',
      reasons: ['place did not return; a read with no position is not confirmation that nothing landed'],
      card,
      orderSent: true,
      submitUnknown: true,
      flatConfirmed: false,
    };
  }

  const co = await closeOut(engine, {
    reason: 'oneshot end',
    budgetMs: 20_000,
    stepMs: 5_000,
    attempts: 3,
    pauseMs: 0,
    backoffMs: 0,
    stop: engine.killSwitch.tripped,
    log: o.log,
  });
  return {
    ...base,
    phase: 'sent',
    reasons: co.flat ? [] : ['close-out did not confirm the account flat', ...co.errors],
    card,
    orderSent,
    flatConfirmed: co.flat,
  };
}

export { ONESHOT_POLICY };
