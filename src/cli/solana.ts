// The Solana commands, behind CGP_SOLANA: `doctor --venue velocity-devnet` (read-only) and
// `demo --sim --venue solana-sim` (in-memory, for CI), and the sender of the live `demo --venue
// velocity-devnet`. The wiring is in main.ts; everything here takes its reader, node, clock and log as
// arguments, so it runs in tests with no network and no key.
import type { LocalAccount } from 'viem';

import type { Env } from '../chain/solana/flag.js';
import { requireSolana } from '../chain/solana/flag.js';
import { assertDevnetGenesis } from '../chain/solana/network.js';
import type { SolanaRpc, TransactionSimulator } from '../chain/solana/rpc.js';
import { GuardedSender, type Confirm, type ConfirmRequest } from '../chain/solana/sender.js';
import type { DelegateSigner } from '../chain/solana/signer.js';
import { VELOCITY_PROGRAM_ID } from '../chain/solana/velocity-ix.js';
import type { VelocityReader, VelocitySender } from '../chain/solana/velocity-ports.js';
import { Engine } from '../engine/engine.js';
import { parsePolicy, policyHash, type Policy, type PolicyInput } from '../gate/policy.js';
import type { OrderIntent } from '../gate/types.js';
import { formatDecimal, usd } from '../gate/units.js';
import { Journal } from '../receipts/journal.js';
import { verifyChain, type VerifyResult } from '../receipts/receipt.js';
import { distanceToLiqBps, healthOf } from '../risk/liquidation.js';
import { SolanaSimVenue, withExtraTransfer } from '../venue/solana-sim.js';
import { VelocityVenue } from '../venue/velocity.js';

/**
 * The policy of the Solana demo: the three Velocity markets at 9 base decimals, small caps, and the health
 * limits the liquidation guard and the keeper read. The drawdown stop is loose on purpose, so that in the
 * demo it is the keeper that acts as the account weakens.
 */
export const SOLANA_DEMO_POLICY: PolicyInput = {
  version: 1,
  markets: ['SOL-PERP', 'BTC-PERP', 'ETH-PERP'],
  pinnedBaseDecimals: { 'SOL-PERP': 9, 'BTC-PERP': 9, 'ETH-PERP': 9 },
  maxOrderNotionalUsd: '1000',
  maxDailyNotionalUsd: '5000',
  maxPositionNotionalUsd: '1500',
  maxLeverage: 15,
  maxOpenOrders: 6,
  maxMarkAgeSec: 120,
  maxPriceDeviationBps: 300,
  maxOrdersPerMinute: 12,
  maxConsecutiveFailures: 3,
  needsOkAboveNotionalUsd: '1000',
  needsOkOnNewMarket: false,
  needsOkForTaker: false,
  killSwitch: { maxDrawdownBps: 9000, flattenPositions: true },
  minHealth: 40,
  okHealth: 60,
  reduceAtHealth: 25,
};

/** A sender for read-only commands: it knows the delegate's address and never signs. */
export function readOnlySender(address: string): VelocitySender {
  const no = 'this command is read-only; nothing is signed';
  return {
    address,
    latestBlockhash: () => Promise.reject(new Error(no)),
    signAndSend: () => Promise.resolve({ sent: false, reason: no }),
    confirm: () => Promise.resolve({ ok: false, error: no }),
  };
}

export interface LiveSenderOptions {
  readonly env: Env;
  /**
   * One node for the cluster check, the simulation and the send. Its type asks for the simulation read: the
   * live sender cannot be built from a client that lacks it.
   */
  readonly rpc: SolanaRpc & TransactionSimulator;
  readonly signer: DelegateSigner;
  /** Asked before every signature, after the node has been asked to run the bytes. */
  readonly confirm: Confirm;
  readonly log: (line: string) => void;
}

/**
 * The question asked before a signature. An exit the node did not run cleanly goes to the owner all the same
 * (src/chain/solana/simulation.ts): the question then starts with the verdict wording on a line of its own.
 */
export function signaturePrompt(r: ConfirmRequest): string {
  const ask = `Sign and send on Solana devnet: ${r.what}? Type yes to sign: `;
  return r.simulation === undefined ? ask : `${r.simulation.message}\n${ask}`;
}

/**
 * The sender of the live devnet demo. The node is asked to run every transaction before the owner is asked,
 * and what the node said is logged. Without a clean run an order that can open or add is not signed; a cancel
 * or a reduce-only order still goes to the owner. There is no option here to send without asking the node.
 */
export function liveVelocitySender(o: LiveSenderOptions): GuardedSender {
  return new GuardedSender({
    env: o.env,
    rpc: o.rpc,
    simulator: o.rpc,
    signer: o.signer,
    confirm: o.confirm,
    note: (line) => {
      o.log(`[simulation] ${line}`);
    },
  });
}

export interface SolanaDoctorOptions {
  readonly env: Env;
  readonly reader: VelocityReader;
  /** The delegate's public key (base58). Doctor needs no private key. */
  readonly delegate: string;
  /** The user account the delegate trades for (base58). */
  readonly userAccount: string;
  readonly policy: Policy;
  /** Unix seconds. */
  readonly now: () => number;
  readonly log: (line: string) => void;
}

export interface SolanaDoctorResult {
  /** Things the owner should look at. Printed as they are found. */
  readonly warnings: readonly string[];
  readonly health: number | undefined;
}

/**
 * Read-only preflight for Velocity devnet. It refuses (throws) off devnet and when the key is not the
 * account's delegate; everything else is reported. It warns when the owner has opted in to delegate
 * transfers, when health is unknown or low, and when a price is too old for the policy.
 */
export async function runSolanaDoctor(o: SolanaDoctorOptions): Promise<SolanaDoctorResult> {
  requireSolana(o.env);
  const warnings: string[] = [];
  const warn = (text: string): void => {
    warnings.push(text);
    o.log(`  warning: ${text}`);
  };
  const genesis = await o.reader.genesisHash();
  assertDevnetGenesis(genesis);
  o.log(`network Solana devnet (genesis ${genesis})`);
  o.log(
    `program ${VELOCITY_PROGRAM_ID} (the same address on mainnet: only the genesis hash tells them apart)`,
  );
  const venue = await VelocityVenue.create({
    env: o.env,
    reader: o.reader,
    sender: readOnlySender(o.delegate),
    userAccount: o.userAccount,
    now: o.now,
  });
  o.log(`mode ${venue.mode}: user account ${venue.account}, owner ${venue.owner}, delegate ${venue.sender}`);
  o.log('the delegate can place and cancel orders for this account; it cannot withdraw');
  const optIn = await o.reader.delegateTransferOptIn(venue.owner);
  if (optIn === true) {
    warn(
      'the owner has opted in to delegate transfers (updateUserAllowDelegateTransfer): this delegate could move deposits between the owner sub-accounts. Claw Guard never builds that instruction and its transaction guard blocks it, but the key itself could. Turn it off unless you need it.',
    );
  } else if (optIn === undefined) {
    warn('could not read whether delegate transfers are allowed (no UserStats account found for the owner)');
  } else {
    o.log('delegate transfers: off (the default)');
  }

  const s = await venue.snapshot(o.policy.markets);
  const user = await o.reader.user(venue.account);
  const held = Object.entries(s.account.positions).filter(([, size]) => size !== 0n);
  o.log(
    `collateral ${formatDecimal(s.account.equity, 18)} USD, gross exposure ${formatDecimal(s.account.grossNotional, 18)} USD, open orders ${String(s.orders.length)}, positions ${String(held.length)}`,
  );
  for (const [name, size] of held) o.log(`  position ${name}: ${formatDecimal(size, 9)}`);
  if ((user.status & 1) !== 0) warn('the venue says the account is being liquidated');
  if ((user.status & 2) !== 0) warn('the venue says the account is bankrupt');
  if ((user.status & 4) !== 0) warn('the account is in reduce-only mode on the venue');

  const facts = s.account.health;
  let health: number | undefined;
  if (facts === undefined) {
    warn(
      `account health is unknown (${venue.healthNote() ?? 'no facts'}); with health limits in the policy every opening is blocked as HEALTH_UNKNOWN`,
    );
  } else {
    health = healthOf(facts.collateral, facts.maintenance);
    const distance = distanceToLiqBps(facts.collateral, facts.maintenance, s.account.grossNotional);
    o.log(
      `health ${String(health)} of 100 (this tool's estimate, not the venue's own figure), maintenance requirement ${formatDecimal(facts.maintenance, 18)} USD, distance to liquidation ${distance === undefined ? 'n/a (no exposure)' : `${distance.toString()} bps`}`,
    );
    if (o.policy.reduceAtHealth !== undefined && health < o.policy.reduceAtHealth) {
      warn(
        `health ${String(health)} is below reduceAtHealth ${String(o.policy.reduceAtHealth)}: the keeper would reduce`,
      );
    }
  }
  for (const name of o.policy.markets) {
    const m = s.markets[name];
    if (m === undefined) {
      warn(`${name} is in the policy but not listed on Velocity`);
      continue;
    }
    const age = o.now() - m.markUpdatedAt;
    o.log(
      `  ${name}: oracle ${formatDecimal(m.markPrice, 18)} (${String(age)}s old), tick ${formatDecimal(m.tickSize, 18)}, lot ${formatDecimal(m.lotSize, 9)}, initial margin ${String(m.initialMarginBps)} bps, maintenance ${String(facts?.maintenanceBps[name] ?? 0)} bps`,
    );
    if (m.markPrice <= 0n) warn(`${name} has no oracle price`);
    else if (age > o.policy.maxMarkAgeSec) {
      warn(
        `${name} oracle price is ${String(age)}s old (policy limit ${String(o.policy.maxMarkAgeSec)}s): openings would be blocked as MARK_STALE`,
      );
    }
  }
  o.log(
    `policy ${policyHash(o.policy)}: minHealth ${String(o.policy.minHealth ?? 'unset')}, okHealth ${String(o.policy.okHealth ?? 'unset')}, reduceAtHealth ${String(o.policy.reduceAtHealth ?? 'unset')}`,
  );
  if (o.policy.minHealth === undefined) warn('the policy sets no minHealth: the liquidation guard is off');
  o.log(warnings.length === 0 ? 'doctor: no warnings' : `doctor: ${String(warnings.length)} warning(s)`);
  await venue.close();
  return { warnings, health };
}

export interface SolanaSimDemoOptions {
  readonly env: Env;
  readonly journalPath: string;
  /** Signs the receipts. A throwaway key in the sim. */
  readonly signer: LocalAccount;
  readonly log: (line: string) => void;
  /** Unix seconds the scripted run starts at. */
  readonly startAt: number;
}

export interface SolanaSimDemoResult {
  readonly engine: Engine;
  readonly venue: SolanaSimVenue;
  readonly journal: Journal;
  readonly check: VerifyResult;
  /** The verdict line of each scripted step, in order. */
  readonly verdicts: readonly string[];
}

/**
 * The scripted Solana run: one in-memory account with 100 USD and SOL at 100. It shows, with receipts, an
 * allowed order, an opening held for the owner as the buffer gets thin, an opening blocked as the buffer would
 * get low, a transaction that carries an extra token transfer refused before it would be signed, the keeper
 * reducing when the market falls, and the kill switch when the venue flags the account.
 */
export async function runSolanaSimDemo(o: SolanaSimDemoOptions): Promise<SolanaSimDemoResult> {
  requireSolana(o.env);
  let clock = o.startAt;
  const venue = new SolanaSimVenue({ env: o.env, now: () => clock, collateral: usd('100'), seed: 7 });
  const policy = parsePolicy(SOLANA_DEMO_POLICY);
  const journal = await Journal.open(o.journalPath, o.signer, policyHash(policy));
  const engine = new Engine({
    venue,
    policy,
    journal,
    now: () => clock,
    command: 'demo',
    // the owner says yes to the operator's own orders and to nobody else's
    approve: (intent) => Promise.resolve(intent.agent === 'operator'),
  });
  const verdicts: string[] = [];
  const mark = usd('100');
  const sol = (whole: string): bigint => usd(whole) / 10n ** 9n;
  const order = (over: Partial<OrderIntent>): OrderIntent => ({
    market: 'SOL-PERP',
    side: 'long',
    orderType: 'ioc',
    price: usd('101'),
    quantity: sol('1'),
    reduceOnly: false,
    agent: 'operator',
    ...over,
  });
  const submit = async (label: string, intent: OrderIntent): Promise<void> => {
    const r = await engine.submit(intent);
    const venueSaid =
      r.execution === undefined
        ? ''
        : r.execution.result.ok
          ? ' -> sent'
          : ` -> not sent: ${r.execution.result.error ?? r.execution.result.errorName ?? 'refused'}`;
    const line = `${r.decision.message}${r.approved ? ' (owner said yes)' : ''}${venueSaid}`;
    verdicts.push(line);
    o.log(`[${label}] ${line}`);
    clock += 10;
  };
  const healthNow = async (): Promise<number | undefined> => {
    const facts = (await venue.snapshot(policy.markets)).account.health;
    return facts === undefined ? undefined : healthOf(facts.collateral, facts.maintenance);
  };
  o.log(`venue ${venue.mode} (${venue.chain}), account ${venue.account}, delegate ${venue.sender}`);
  o.log(
    `policy ${policyHash(policy)}: minHealth 40, okHealth 60, reduceAtHealth 25; SOL-PERP at ${formatDecimal(mark, 18)}`,
  );

  // 1. a small passive bid: within every limit, health stays high
  await submit(
    'agent, small bid',
    order({ agent: 'scripted-agent', orderType: 'post_only', price: usd('99'), quantity: sol('0.1') }),
  );
  for (const t of [...engine.tracked.values()]) await engine.cancel(t, 'end of step');

  // 2. 9 SOL long = 900 USD: maintenance 45 of 100 collateral, health 55. Under the OK line: the owner is asked.
  await submit('operator, long 9 SOL', order({ quantity: sol('9') }));
  o.log(`  health now ${String(await healthNow())}`);

  // 3. 4 more SOL would leave health 35: under the floor. Blocked, whoever asks.
  await submit('agent, long 4 more SOL', order({ agent: 'scripted-agent', quantity: sol('4') }));

  // 4. a transaction with the right order and an extra token transfer: the gate allows the intent, the
  //    transaction guard refuses the bytes, and nothing is signed.
  venue.buildNextWith(withExtraTransfer);
  await submit(
    'agent, reduce 1 SOL, transaction carries an extra SPL transfer',
    order({ agent: 'scripted-agent', side: 'short', price: usd('99'), quantity: sol('1'), reduceOnly: true }),
  );

  // 5. the market falls 5%: equity 55, health 22. Below reduceAtHealth: the keeper sends a reduce-only order.
  venue.inner.setMark('SOL-PERP', usd('95'));
  o.log(`[market] SOL-PERP falls to 95; health ${String(await healthNow())}`);
  const kept = await engine.keep();
  if (kept?.step.action === 'reduce') {
    const sent = kept.sent[0];
    const line = `${sent?.decision.message ?? ''}${sent?.execution?.result.ok === true ? ' -> sent' : ''}`;
    verdicts.push(line);
    o.log(`[keeper] ${kept.step.why}: ${line}`);
  }
  o.log(`  health now ${String(await healthNow())}`);
  clock += 10;

  // 6. the venue flags the account: the keeper trips the kill switch, which cancels and reduces to flat.
  venue.inner.setFlagged(true);
  const killed = await engine.keep();
  if (killed?.step.action === 'kill') o.log(`[kill switch] ${engine.killSwitch.reason ?? ''}`);
  const left = (await venue.snapshot(policy.markets)).account.positions['SOL-PERP'] ?? 0n;
  o.log(`  position after the kill switch: ${formatDecimal(left, 9)} SOL`);
  await submit(
    'agent, bid after the kill switch',
    order({ agent: 'scripted-agent', orderType: 'post_only', price: usd('94') }),
  );

  const check = await verifyChain(journal.receipts, o.signer.address);
  o.log(
    check.ok
      ? `receipts: ${String(check.count)} verified, head ${check.head}`
      : `receipts: chain check failed (${String(check.problems.length)} problems)`,
  );
  return { engine, venue, journal, check, verdicts };
}
