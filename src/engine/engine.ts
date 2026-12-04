// The runner: snapshot -> gate -> decision receipt -> venue -> execution receipt. Every intent, whatever the
// verdict, leaves a signed receipt. Only "allowed" (or "needs_ok" with the owner's yes) reaches the venue.
// Cancels are not gated (they only remove risk) but are receipted.
import type { Hex } from 'viem';

import {
  EMPTY_MEMORY,
  evaluate,
  isReducing,
  recordAllowed,
  recordVenueResult,
  utcDay,
} from '../gate/gate.js';
import type { ExternalFlat } from '../guard/external-close.js';
import { pauseText } from '../guard/pause.js';
import type { OpeningLedger } from '../guard/state.js';
import { VenueStopWatch, type MissingStop } from '../guard/venue-stops.js';
import { checkLiquidation, mergeLiquidation } from '../gate/liquidation-gate.js';
import { isWellFormed, rawIntentData } from '../gate/shape.js';
import { verdictMessage } from '../gate/codes.js';
import type { Policy } from '../gate/policy.js';
import type { Decision, GateMemory, OrderIntent } from '../gate/types.js';
import {
  INITIAL_KILL_SWITCH,
  onEquity,
  planFlatten,
  reset,
  tripManually,
  type FlattenPlan,
  type KillSwitchState,
  type RestingOrder,
} from '../killswitch/killswitch.js';
import type { Journal } from '../receipts/journal.js';
import type { Receipt } from '../receipts/receipt.js';
import { keeperStep, type KeeperStep } from '../risk/keeper.js';
import type { PlaceResult, Venue, VenueSnapshot } from '../venue/types.js';
import type { VaultGuard } from '../vault/guard.js';
import { mergeVault } from '../vault/rules.js';

/** Asked when the gate says "Needs your OK". Returning false (or no approver) means no. */
export type Approver = (intent: OrderIntent, decision: Decision) => Promise<boolean>;

export interface EngineOptions {
  readonly venue: Venue;
  readonly policy: Policy;
  readonly journal: Journal;
  readonly now: () => number;
  readonly approve?: Approver;
  /**
   * Asked for an Allowed order before it is sent, when the caller wants the same explicit yes it already
   * requires for Needs your OK. Omitted keeps the old behaviour: Allowed is sent.
   */
  readonly confirmAllowed?: Approver;
  /** Host daily counter, local stop and pause flag. Omitted only in tests that do not submit for the host. */
  readonly ledger?: OpeningLedger;
  /** The CLI command this engine runs for (session, oneshot, fill, ...). Written into a host pause record. */
  readonly command?: string;
  /**
   * Reconciles in a row a venue stop must be missing before reconcileVenueStops turns the local stop on.
   * Default 1: the first reconcile that finds it gone.
   */
  readonly stopConfirmations?: number;
  /**
   * Set when the venue trades FOR a dreamDEX vault account through a linked bot key (docs/VAULT_ACCOUNT.md; the
   * vault link model is unconfirmed). Every place, cancel and reduce is then also checked against the vault's
   * scope and caps, and the answer is written into the journal. Omitted: nothing changes.
   */
  readonly vault?: VaultGuard;
}

/** What one flatten pass planned and what happened to each reduce. Cancels are receipted on their own. */
export interface FlattenOutcome {
  readonly plan: FlattenPlan;
  /** Guard blocks, venue rejections, and partial fills. Empty when every reduce filled in full. */
  readonly problems: readonly string[];
}

export interface SubmitResult {
  readonly decision: Decision;
  readonly approved: boolean;
  /** Set when confirmAllowed ran. False means the order was not sent. */
  readonly exactOk?: boolean;
  /**
   * Set when the gate passed and the host guard then refused the order before the venue call: the local stop
   * is on, the guard state could not be read, the daily counter refused, or the host pause flag is on or
   * unreadable. Nothing was sent.
   */
  readonly refused?: string;
  readonly receipt: Receipt;
  readonly execution?: { readonly result: PlaceResult; readonly receipt: Receipt };
}

/** What one keeper tick decided and what happened to the orders it sent. */
export interface KeepOutcome {
  readonly step: KeeperStep;
  /** One submit result per reduce the keeper asked for. Empty for none and kill. */
  readonly sent: readonly SubmitResult[];
  /** Set when the keeper tripped the kill switch. */
  readonly flatten?: FlattenOutcome;
}

/** Orders this engine placed and believes are resting, with the price it sent. */
export interface TrackedOrder extends RestingOrder {
  readonly side: OrderIntent['side'];
  readonly price: bigint;
}

export function intentData(i: OrderIntent): Record<string, unknown> {
  return {
    market: i.market,
    side: i.side,
    orderType: i.orderType,
    price: i.price,
    quantity: i.quantity,
    reduceOnly: i.reduceOnly,
    agent: i.agent,
    reason: i.reason,
    assumedBaseDecimals: i.assumedBaseDecimals,
    ...(i.expireTimestampNs === undefined ? {} : { expireTimestampNs: i.expireTimestampNs }),
  };
}

export class Engine {
  memory: GateMemory = EMPTY_MEMORY;
  killSwitch: KillSwitchState = INITIAL_KILL_SWITCH;
  readonly tracked = new Map<bigint, TrackedOrder>();
  private last: VenueSnapshot | undefined;
  private readonly stopWatch: VenueStopWatch;

  constructor(private readonly o: EngineOptions) {
    this.stopWatch = new VenueStopWatch(o.stopConfirmations);
    // A vault engine refuses to start against a venue that trades another account or signs as the vault.
    o.vault?.bind(o.venue);
  }

  get policy(): Policy {
    return this.o.policy;
  }

  async snapshot(extra: readonly string[] = []): Promise<VenueSnapshot> {
    const names = [...new Set([...this.o.policy.markets, ...extra])];
    const snap = await this.o.venue.snapshot(names);
    this.last = snap;
    const live = new Set(snap.orders.map((x) => x.orderId));
    for (const id of [...this.tracked.keys()]) if (!live.has(id)) this.tracked.delete(id);
    return snap;
  }

  lastSnapshot(): VenueSnapshot | undefined {
    return this.last;
  }

  private ts(): number {
    return this.o.now();
  }

  /**
   * Load today's counted notional and the local stop from the host ledger into the gate memory. Called at
   * the start of every submit, and once by a runner at start so the count is not empty before the first
   * order. Returns the error text when the ledger could not be read; openings are refused in that case.
   */
  async syncLedger(now: number = this.ts()): Promise<string | undefined> {
    if (this.o.ledger === undefined) {
      this.memory = { ...this.memory, killSwitch: this.killSwitch.tripped };
      return undefined;
    }
    try {
      const viewed = await this.o.ledger.view(now);
      const today = utcDay(now);
      const carried = this.memory.day === today ? this.memory.dailyNotional : 0n;
      this.memory = {
        ...this.memory,
        day: today,
        dailyNotional: viewed.used > carried ? viewed.used : carried,
        killSwitch: this.killSwitch.tripped || viewed.stopped,
      };
      return undefined;
    } catch (e) {
      this.memory = { ...this.memory, killSwitch: this.killSwitch.tripped };
      return e instanceof Error ? e.message : String(e);
    }
  }

  /** Run one intent through the gate and, when it passes, to the venue. */
  async submit(intent: OrderIntent): Promise<SubmitResult> {
    // Agents can hand over untyped data. A malformed intent never reaches the venue, not even for sizing,
    // and its receipt records a sanitised copy.
    const wellFormed = isWellFormed(intent);
    const loose: unknown = intent;
    const name =
      typeof loose === 'object' &&
      loose !== null &&
      typeof (loose as { market?: unknown }).market === 'string'
        ? (loose as { market: string }).market
        : undefined;
    const snap = await this.snapshot(name === undefined ? [] : [name]);
    const market = name === undefined ? undefined : snap.markets[name];
    let sizing;
    if (market !== undefined && wellFormed) {
      try {
        sizing = await this.o.venue.sizing(market, intent);
      } catch {
        sizing = undefined;
      }
    }
    const now = this.ts();
    // Missing or unreadable state blocks openings below. A verified reduce can still be sent.
    const ledgerUnread = await this.syncLedger(now);
    const gateDecision = evaluate({
      intent,
      policy: this.o.policy,
      market,
      account: snap.account,
      memory: this.memory,
      sizing,
      now,
    });
    // Vault account: the vault gate runs on the same snapshot, and a vault block wins before anyone is asked.
    const vault =
      this.o.vault === undefined
        ? undefined
        : await this.o.vault.checkOrder(
            this.o.venue,
            now,
            wellFormed
              ? { intent, market, position: snap.account.positions[intent.market] ?? 0n }
              : undefined,
          );
    // Liquidation guard: only for a policy with minHealth. Nothing fired returns the gate decision itself.
    const liquidation = checkLiquidation({ intent, policy: this.o.policy, market, account: snap.account });
    const guarded = mergeLiquidation(gateDecision, liquidation);
    const decision = vault === undefined ? guarded : mergeVault(guarded, vault.check);
    let approved = false;
    if (decision.verdict === 'needs_ok' && this.o.approve !== undefined) {
      approved = await this.o.approve(intent, decision);
    }
    let exactOk: boolean | undefined;
    if (decision.verdict === 'allowed' && this.o.confirmAllowed !== undefined) {
      exactOk = await this.o.confirmAllowed(intent, decision);
    }
    const receipt = await this.o.journal.append(
      'decision',
      {
        intent: wellFormed ? intentData(intent) : rawIntentData(intent),
        verdict: decision.verdict,
        message: decision.message,
        codes: decision.codes,
        details: decision.details,
        notional: decision.notional,
        ownerOk: decision.verdict === 'needs_ok' ? approved : undefined,
        ...(exactOk === undefined ? {} : { exactOk }),
        venue: { mode: this.o.venue.mode, account: this.o.venue.account, sender: this.o.venue.sender },
        mark: market === undefined ? undefined : { price: market.markPrice, at: market.markUpdatedAt },
        sizing,
        equity: snap.account.equity,
        position: name === undefined ? 0n : (snap.account.positions[name] ?? 0n),
        ...(liquidation.health === undefined ? {} : { health: liquidation.health }),
        ...(vault === undefined ? {} : { vault: vault.record }),
      },
      now,
    );
    const pass = (decision.verdict === 'allowed' && exactOk !== false) || approved;
    if (!pass || market === undefined || !wellFormed)
      return { decision, approved, receipt, ...(exactOk === undefined ? {} : { exactOk }) };
    // An opening is every order that is not a verified reduce. Its notional can round to zero; the host
    // checks below still apply to it. A verified reduce is sent while a stop is on: it only removes risk.
    const opening = !isReducing(snap.account.positions[intent.market] ?? 0n, intent);
    if (ledgerUnread !== undefined && opening) {
      const exec = await this.o.journal.append(
        'execution',
        { action: 'place', decision: receipt.hash, ok: false, filled: 0n, error: ledgerUnread },
        now,
      );
      return {
        decision,
        approved,
        receipt,
        ...(exactOk === undefined ? {} : { exactOk }),
        refused: ledgerUnread,
        execution: { result: { ok: false, filled: 0n, error: ledgerUnread }, receipt: exec },
      };
    }

    // Host pause flag, read for every opening after the gate and the owner's answer. On or unreadable: the
    // order is not counted and not sent, and the journal says why. A verified reduce is not checked.
    if (opening && this.o.ledger !== undefined) {
      const command = this.o.command ?? 'engine';
      const paused = await this.o.ledger.pause({ command, scope: 'order', now });
      if (paused.state !== 'off') {
        const error = pauseText(paused);
        await this.o.journal.append(
          'execution',
          {
            action: 'host_pause',
            scope: 'order',
            command,
            decision: receipt.hash,
            ok: false,
            filled: 0n,
            error,
          },
          now,
        );
        return {
          decision,
          approved,
          receipt,
          ...(exactOk === undefined ? {} : { exactOk }),
          refused: error,
        };
      }
    }

    // Vault account: count the opening against the vault's own daily cap first, so the host reserve below stays
    // the last read before the venue call. A refusal or an unreadable counter sends nothing.
    let vaultHeld: VaultGuard | undefined;
    if (opening && this.o.vault !== undefined) {
      let held: { ok: true } | { ok: false; reason: string };
      try {
        held = await this.o.vault.reserve(receipt.hash, decision.notional, now);
      } catch (e) {
        held = { ok: false, reason: e instanceof Error ? e.message : String(e) };
      }
      if (!held.ok) {
        const error = held.reason;
        const exec = await this.o.journal.append(
          'execution',
          {
            action: 'place',
            decision: receipt.hash,
            ok: false,
            filled: 0n,
            error,
            vault: { account: this.o.vault.account, refused: 'vault daily counter' },
          },
          now,
        );
        return {
          decision,
          approved,
          receipt,
          ...(exactOk === undefined ? {} : { exactOk }),
          refused: error,
          execution: { result: { ok: false, filled: 0n, error }, receipt: exec },
        };
      }
      vaultHeld = this.o.vault;
    }

    const tracked = recordAllowed(this.memory, decision, intent, now);
    if (opening && this.o.ledger !== undefined) {
      // reserve takes the lock, reads the kill journals and the guard file again, and only then counts the
      // order. This is the last read of the local stop; the venue call follows with nothing in between.
      let reserved;
      try {
        reserved = await this.o.ledger.reserve(
          receipt.hash,
          decision.notional,
          now,
          this.o.policy.maxDailyNotionalUsd,
        );
      } catch (e) {
        const error = e instanceof Error ? e.message : String(e);
        // Nothing is sent: give the vault reservation back.
        const vaultReleaseError =
          vaultHeld === undefined ? undefined : await this.releaseVault(vaultHeld, receipt.hash);
        const exec = await this.o.journal.append(
          'execution',
          {
            action: 'place',
            decision: receipt.hash,
            ok: false,
            filled: 0n,
            error,
            ...(vaultReleaseError === undefined ? {} : { vaultReleaseError }),
          },
          now,
        );
        return {
          decision,
          approved,
          receipt,
          ...(exactOk === undefined ? {} : { exactOk }),
          refused: error,
          execution: { result: { ok: false, filled: 0n, error }, receipt: exec },
        };
      }
      if (!reserved.ok) {
        const vaultReleaseError =
          vaultHeld === undefined ? undefined : await this.releaseVault(vaultHeld, receipt.hash);
        const exec = await this.o.journal.append(
          'execution',
          {
            action: 'place',
            decision: receipt.hash,
            ok: false,
            filled: 0n,
            error: reserved.reason,
            ...(vaultReleaseError === undefined ? {} : { vaultReleaseError }),
          },
          now,
        );
        return {
          decision,
          approved,
          receipt,
          ...(exactOk === undefined ? {} : { exactOk }),
          refused: reserved.reason,
          execution: { result: { ok: false, filled: 0n, error: reserved.reason }, receipt: exec },
        };
      }
      this.memory = { ...tracked, day: utcDay(now), dailyNotional: reserved.used };
    } else {
      this.memory = tracked;
    }
    // A throw leaves the reservation counted: the send may have landed. So does a result the venue marks
    // uncertain (a timeout, a failure with no named pool error) and any result that carries a transaction hash.
    const result = await this.o.venue.place(market, intent);
    let releaseError: string | undefined;
    if (
      !result.ok &&
      result.txHash === undefined &&
      result.uncertain !== true &&
      opening &&
      this.o.ledger !== undefined
    ) {
      try {
        await this.o.ledger.release(receipt.hash, this.ts());
        const back = this.memory.dailyNotional - decision.notional;
        this.memory = { ...this.memory, dailyNotional: back > 0n ? back : 0n };
      } catch (e) {
        // The amount stays counted. The execution receipt below is still written.
        releaseError = e instanceof Error ? e.message : String(e);
      }
    }
    // The vault count follows the same rule: given back only when the venue showed nothing was sent.
    let vaultReleaseError: string | undefined;
    if (vaultHeld !== undefined && !result.ok && result.txHash === undefined && result.uncertain !== true) {
      vaultReleaseError = await this.releaseVault(vaultHeld, receipt.hash);
    }
    this.memory = recordVenueResult(this.memory, result.ok || result.benign === true);
    if (result.ok && result.orderId !== undefined && result.filled < intent.quantity) {
      this.tracked.set(result.orderId, {
        market: intent.market,
        orderId: result.orderId,
        side: intent.side,
        price: intent.price,
      });
    }
    const exec = await this.o.journal.append(
      'execution',
      {
        action: 'place',
        decision: receipt.hash,
        ok: result.ok,
        txHash: result.txHash,
        orderId: result.orderId,
        filled: result.filled,
        errorName: result.errorName,
        error: result.error,
        benign: result.benign,
        uncertain: result.uncertain,
        releaseError,
        ...(vaultReleaseError === undefined ? {} : { vaultReleaseError }),
        // set by a venue whose order went to the owner without a clean pre-send simulation (Velocity)
        ...(result.simulation === undefined ? {} : { simulation: result.simulation }),
      },
      this.ts(),
    );
    return {
      decision,
      approved,
      receipt,
      ...(exactOk === undefined ? {} : { exactOk }),
      execution: { result, receipt: exec },
    };
  }

  async cancel(order: RestingOrder, why: string): Promise<Receipt> {
    const market =
      this.last?.markets[order.market] ?? (await this.snapshot([order.market])).markets[order.market];
    // Vault account: the cancel passes the vault scope check (never the caps) before it is sent.
    const vault = this.o.vault?.checkCancel(this.o.venue);
    const vaultBlocked = vault !== undefined && vault.check.codes.length > 0;
    const r =
      market === undefined
        ? { ok: false, error: 'market not listed' as string }
        : vaultBlocked
          ? { ok: false, error: verdictMessage('blocked', vault.check.codes) }
          : await this.o.venue.cancel(market, order);
    if (r.ok) this.tracked.delete(order.orderId);
    return this.o.journal.append(
      'execution',
      {
        action: 'cancel',
        market: order.market,
        orderId: order.orderId,
        why,
        ...r,
        ...(vault === undefined ? {} : { vault: vault.record }),
      },
      this.ts(),
    );
  }

  /** Give back a vault reservation. A failure is returned for the receipt; the amount then stays counted. */
  private async releaseVault(vault: VaultGuard, id: Hex): Promise<string | undefined> {
    try {
      await vault.release(id, this.ts());
      return undefined;
    } catch (e) {
      return e instanceof Error ? e.message : String(e);
    }
  }

  /** Feed the latest equity to the kill switch; flatten when it trips. Returns true when it tripped now. */
  async watch(): Promise<boolean> {
    const snap = await this.snapshot();
    const u = onEquity(this.killSwitch, snap.account.equity, this.ts(), this.o.policy);
    this.killSwitch = u.state;
    if (!u.justTripped) return false;
    await this.persistStop(u.state.reason ?? 'drawdown');
    await this.flatten(u.state.reason ?? 'drawdown');
    return true;
  }

  /**
   * The keeper tick, for a policy with reduceAtHealth (src/risk/keeper.ts). It reads the account, asks the
   * pure keeper what to do and does it:
   *   reduce: one execution receipt with action keeper, then the reduce-only order through submit, so the gate,
   *           the rate limit and the receipts apply to it like to any other order;
   *   kill:   the kill switch trips with the keeper's reason, the stop is persisted and the account is flattened.
   * It never sends an order of its own making past the gate, and it never opens. Returns undefined when the
   * keeper is off for this policy or the kill switch is already tripped (nothing is read or written then).
   */
  async keep(): Promise<KeepOutcome | undefined> {
    if (this.o.policy.reduceAtHealth === undefined || this.killSwitch.tripped) return undefined;
    const snap = await this.snapshot();
    const step = keeperStep(this.o.policy, snap.account, snap.markets);
    if (step.action === 'none') return { step, sent: [] };
    if (step.action === 'kill') {
      this.killSwitch = { ...this.killSwitch, tripped: true, trippedAt: this.ts(), reason: step.reason };
      await this.persistStop(step.reason);
      return { step, sent: [], flatten: await this.flatten(step.reason) };
    }
    await this.o.journal.append(
      'execution',
      {
        action: 'keeper',
        step: 'reduce',
        ok: true,
        filled: 0n,
        health: step.health,
        reduceAtHealth: this.o.policy.reduceAtHealth,
        target: step.target,
        why: step.why,
        reduces: step.intents.map(intentData),
      },
      this.ts(),
    );
    const sent: SubmitResult[] = [];
    for (const intent of step.intents) sent.push(await this.submit(intent));
    return { step, sent };
  }

  /** Operator stop: trip now, cancel everything, reduce positions. */
  async kill(reason: string): Promise<FlattenOutcome> {
    this.killSwitch = tripManually(this.killSwitch, this.ts(), reason);
    await this.persistStop(this.killSwitch.reason ?? reason);
    return this.flatten(this.killSwitch.reason ?? reason);
  }

  /**
   * Infra / error / end-of-session close-out: cancel everything and reduce positions WITHOUT tripping the kill
   * switch. Journals a session_aborted receipt, which does not set the on-chain stop.
   */
  async abort(reason: string): Promise<FlattenOutcome> {
    return this.flatten(reason, 'session_aborted');
  }

  /** Operator re-arm from the current equity. */
  async rearm(): Promise<Receipt> {
    const snap = await this.snapshot();
    this.killSwitch = reset(snap.account.equity);
    this.memory = { ...this.memory, killSwitch: false, consecutiveFailures: 0 };
    return this.o.journal.append('kill_switch', { action: 'rearm', equity: snap.account.equity }, this.ts());
  }

  /**
   * Compare the stop orders the venue holds for the account with the ones seen on the last call. A stop that is
   * gone while the position it protected is still open means the venue dropped that protection. The engine then
   * turns the local stop on: the kill switch in this process, the guard file, and one kill_switch trip receipt
   * that names the stop. It sends nothing: no cancel, no reduce, and no replacement stop on the venue. When the
   * kill switch is already tripped it writes one execution receipt as the alert and does not trip again.
   *
   * The stops are listed first and the account is read after. A stop that fires and closes its position while
   * this runs is then seen as gone together with its position, and is not reported.
   *
   * Returns the stops found missing on this call, or undefined when the venue cannot list its stops. Like any
   * kill-switch trip, the receipt sets the on-chain stop once the journal is anchored, and `rearm` clears it.
   */
  async reconcileVenueStops(): Promise<readonly MissingStop[] | undefined> {
    const list = this.o.venue.stops?.bind(this.o.venue);
    if (list === undefined) return undefined;
    const listed = await list(this.o.policy.markets);
    const snap = await this.snapshot();
    const missing = this.stopWatch.reconcile(listed, snap.account.positions);
    if (missing.length === 0) return missing;
    const now = this.ts();
    const names = missing.map((m) => `${m.stop.market} stop ${m.stop.id}`).join(', ');
    const reason = `venue stop missing: ${names}; position still open`;
    const stops = missing.map((m) => ({ ...m.stop, position: m.position }));
    if (this.killSwitch.tripped) {
      await this.o.journal.append(
        'execution',
        { action: 'venue_stop_missing', ok: false, filled: 0n, error: reason, stops },
        now,
      );
      return missing;
    }
    this.killSwitch = { ...this.killSwitch, tripped: true, trippedAt: now, reason };
    await this.persistStop(reason);
    await this.o.journal.append(
      'kill_switch',
      {
        action: 'trip',
        reason,
        source: 'venue-stop-reconcile',
        equity: snap.account.equity,
        peakEquity: this.killSwitch.peakEquity,
        cancels: 0,
        reduces: [],
        skipped: [],
        stops,
      },
      now,
    );
    return missing;
  }

  /**
   * Journal a position that went flat without our own close: a venue liquidation, backstop takeover, ADL, or a
   * flat with no own fill and no venue row (external_flat). One execution receipt with action external_close and
   * a closeReason. It sends nothing and trips nothing. The venue's tx hash sits in the evidence, not in txHash,
   * so it is never counted as one of our transactions.
   */
  recordExternalClose(c: ExternalFlat, source: 'position-watch' | 'session'): Promise<Receipt> {
    return this.o.journal.append(
      'execution',
      {
        action: 'external_close',
        closeReason: c.reason,
        market: c.market,
        pool: c.pool,
        source,
        from: c.from,
        to: c.to,
        label: c.label,
        evidence: c.evidence,
      },
      this.ts(),
    );
  }

  /** Record the stop in the guard file when one is attached. A failed write does not clear the in-process stop. */
  private async persistStop(reason: string): Promise<void> {
    if (this.o.ledger === undefined) return;
    try {
      await this.o.ledger.trip(reason, this.ts());
    } catch {
      // The journal trip written by flatten is the other record. Openings stay blocked in this process.
    }
  }

  private async flatten(
    reason: string,
    kind: 'kill_switch' | 'session_aborted' = 'kill_switch',
  ): Promise<FlattenOutcome> {
    const snap = await this.snapshot();
    const plan = planFlatten(this.o.policy, snap.account.positions, snap.orders, snap.markets);
    await this.o.journal.append(
      kind,
      {
        action: kind === 'kill_switch' ? 'trip' : 'abort',
        reason,
        // the same reason code an external close carries (src/guard/external-close.ts)
        closeReason: kind === 'kill_switch' ? 'kill_switch' : 'close_out',
        equity: snap.account.equity,
        peakEquity: this.killSwitch.peakEquity,
        cancels: plan.cancels.length,
        reduces: plan.reduces.map(intentData),
        skipped: plan.skipped,
      },
      this.ts(),
    );
    for (const c of plan.cancels)
      await this.cancel(c, kind === 'kill_switch' ? 'kill switch' : 'session close-out');
    const problems: string[] = [];
    for (const r of plan.reduces) {
      // submit reads the account again. A position that shrank since the plan is blocked (NOT_REDUCING)
      // instead of being sent long and flipping, because the pool will not clamp a regular order.
      const sent = await this.submit(r);
      const filled = sent.execution?.result.filled;
      if (sent.execution === undefined) {
        const codes = sent.decision.codes.join(',');
        problems.push(
          `${r.market}: reduce not sent (${sent.decision.verdict}${codes === '' ? '' : ` ${codes}`})`,
        );
      } else if (!sent.execution.result.ok) {
        const name = sent.execution.result.errorName ?? sent.execution.result.error ?? 'rejected';
        problems.push(`${r.market}: venue rejected the reduce (${name})`);
      } else if (filled === undefined || filled < r.quantity) {
        problems.push(
          `${r.market}: partial fill ${(filled ?? 0n).toString()} of ${r.quantity.toString()}; remainder is not closed yet`,
        );
      }
    }
    return { plan, problems };
  }

  head(): Hex | undefined {
    return this.o.journal.receipts.at(-1)?.hash;
  }
}
