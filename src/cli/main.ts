#!/usr/bin/env node
// claw-guard CLI. Somnia Tokyo testnet only.
//   doctor               network, gas, margin, link status, policy markets
//   demo --sim | --live  scripted agent + band maker through the gate, receipts + trace
//   verify <journal>     check the hash chain and signatures
//   trace <journal>      write the HTML trace
//   deploy-receipts      deploy ClawGuardReceipts (run `forge build` in contracts/ first)
//   anchor <journal> --address 0x..  anchor a journal's receipts on-chain
//   fund [--yes]         funding check: gas, margin, voucher; --yes claims the voucher when a claim would pass
//   fill --sim | --live [--yes] [--market M]  one minimal taker order (Needs your OK), then a reduce-only close
//   rest --sim | --live [--market M]  one resting post-only bid (Allowed), for the Reactivity demo
//   guard-state status|init|pause [--reason r]|resume
//                        read or create the local stop, daily counter and host pause flag; pause and resume
//                        set the flag. No key. See docs/GUARD_STATE.md
//   oneshot --sim | --live --side long|short --offset-bps N
//                        ETH-only one post-only order under the one-shot caps (not the session defaults).
//                        Prints the exact order and asks [y/N]. Does not accept --yes. Rest is 15 minutes,
//                        then cancel or reduce-only close. No requote.
//   session --sim | --live [--hours H] [--cycle S] [--probe N] [--call-timeout S] [--grace S] [--closeout S]
//                        [--rules file.json] (session rules: docs/SESSION_RULES.md)
//                        long run under the session policy; every call time-bounded, a deadline watchdog and
//                        SIGTERM/SIGINT run the close-out; exit 0 only when it ends confirmed flat (2 = NOT flat)
//                        [--strategy band|skew] [--skew-config f.json] (docs/STRATEGY_RULES.md)
//                        [--stall S] watchdog closes out after S s without loop progress (default 900, 0 = off)
//                        writes <out>.summary.json and a machine report <out>.report.md
//   report <summary.json> [--out f.md]  render the machine session report from a saved summary
//   kill [--reason r]    trip the kill switch now: cancel resting orders, reduce positions (live).
//                        Exit 2 when a fresh read does not confirm the account is flat.
//   stop [--reason r]    remote stop: anchor a signed kill-switch receipt on-chain (no venue access)
//   rearm <stop-journal> anchor a re-arm receipt on the same journal
//   probes --dry | --live  the probe matrix (docs/PROBES.md): 65 wrong orders through the real gate, a fence
//                        that lets only the one control quote reach the venue, a signed receipt per probe,
//                        markdown + JSON summary; --live also anchors the journal on Tokyo testnet
//   watch [--react] [--seconds N]  Somnia Reactivity (somnia_watch) on ClawGuardReceipts; --react trips the
//                        local kill switch the moment an on-chain stop lands for this signer. Heartbeat and stall
//                        detector on each socket; ends on time even if a call hangs (hard stop at N + 120 s)
//   --vault file.json    doctor, rest, fill, kill and session only: trade FOR a dreamDEX vault account through the
//                        linked bot key, under that vault's caps (docs/VAULT_ACCOUNT.md; the vault link model is
//                        unconfirmed). Every other command refuses it.
//   --venue name         only with CGP_SOLANA=1 (admin, Solana devnet; docs/SOLANA.md). Off: refused, and not in
//                        the usage text. `doctor --venue velocity-devnet` is read-only; `demo --venue
//                        velocity-devnet` asks at the terminal before every signature; `demo --sim --venue
//                        solana-sim` runs in memory. Every other command refuses a Solana venue.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';

import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';

import { isKey } from '../chain/solana/base58.js';
import { httpRpc } from '../chain/solana/rpc.js';
import type { Confirm } from '../chain/solana/sender.js';
import { signerFromKeypairJson } from '../chain/solana/signer.js';
import { RpcVelocityReader } from '../chain/solana/velocity-reader.js';
import { DEMO_POLICY, parsePolicy, policyHash, SESSION_POLICY, type Policy } from '../gate/policy.js';
import { formatDecimal, usd } from '../gate/units.js';
import { Engine, type Approver } from '../engine/engine.js';
import { Journal, readJournal, readJournalDir } from '../receipts/journal.js';
import { anchorJournal, deployReceipts, readStopped } from '../receipts/anchor-viem.js';
import { StopWatcher, type StopCause, type WatchEvent } from '../reactivity/watch.js';
import { WsReactivityTransport } from '../reactivity/ws.js';
import { flatReasonHandler, PositionGuard } from '../reactivity/positions.js';
import { verifyChain } from '../receipts/receipt.js';
import { renderTrace } from '../trace/html.js';
import { evmAddress } from '../venue/address.js';
import { DreamdexVenue } from '../venue/dreamdex.js';
import { resolveNetwork, TOKYO_RECEIPTS, TOKYO_TESTNET, txUrl } from '../venue/network.js';
import { SimVenue } from '../venue/sim.js';
import { simMarkets } from '../venue/sim-markets.js';
import { fundingPlan } from '../venue/funding.js';
import type { Venue } from '../venue/types.js';
import { VelocityVenue } from '../venue/velocity.js';
import { runDemo } from './demo.js';
import { runFill } from './fill.js';
import { runRest } from './rest.js';
import { DEFAULT_RUNTIME_RULES, parseRuntimeRules } from './rules.js';
import { renderSessionReport } from './report.js';
import { runSession } from './session.js';
import {
  liveVelocitySender,
  runSolanaDoctor,
  runSolanaSimDemo,
  signaturePrompt,
  SOLANA_DEMO_POLICY,
} from './solana.js';
import { resolveVenueArg, usageWithVenues, venueAllowedFor, type VenueName } from './venue-arg.js';
import { probeMarkdown, runProbes } from '../engine/probes.js';
import { parseSkewConfig } from '../engine/profit-rules.js';
import { DEFAULT_STRATEGY_RULES, parseStrategyRules } from '../engine/strategy-rules.js';
import { hardBackstop } from '../runtime/watchdog.js';
import { timedVenue, withTimeout } from '../runtime/timeout.js';
import { loadEnv, ownerFrom, privateKeyFrom } from './env.js';
import { killAccountLine, killStopLine, stoppedMessage } from './stop.js';
import { parseOneshotArgs } from '../oneshot/args.js';
import { ONESHOT_POLICY, runOneshot } from '../oneshot/run.js';
import { GuardStateError, GuardStore, HOST_GUARD_DIR, HOST_GUARD_FILE } from '../guard/state.js';
import { clearHostPause, pauseText, readHostPause, setHostPause } from '../guard/pause.js';
import {
  parseVaultConfig,
  VAULT_COUNTER_ROOT,
  VaultDayStore,
  VaultGuard,
  vaultTarget,
  type VaultConfig,
} from '../vault/index.js';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    sim: { type: 'boolean' },
    dry: { type: 'boolean' },
    live: { type: 'boolean' },
    policy: { type: 'string' },
    env: { type: 'string' },
    out: { type: 'string' },
    cycles: { type: 'string' },
    market: { type: 'string' },
    reason: { type: 'string' },
    address: { type: 'string' },
    yes: { type: 'boolean' },
    react: { type: 'boolean' },
    seconds: { type: 'string' },
    hours: { type: 'string' },
    cycle: { type: 'string' },
    probe: { type: 'string' },
    strategy: { type: 'string' },
    'skew-config': { type: 'string' },
    'call-timeout': { type: 'string' },
    grace: { type: 'string' },
    closeout: { type: 'string' },
    rules: { type: 'string' },
    stall: { type: 'string' },
    side: { type: 'string' },
    'offset-bps': { type: 'string' },
    vault: { type: 'string' },
    venue: { type: 'string' },
  },
});
const cmd = positionals[0] ?? 'help';
const log = (s: string): void => {
  process.stdout.write(`${s}\n`);
};
const nowSec = (): number => Math.floor(Date.now() / 1000);

/**
 * Live and sim submits share the host guard files. Missing, corrupt, or stopped state refuses the run, and so
 * does the host pause flag when it is on or cannot be read (the refusal goes to runs/host-pause.log).
 */
async function requireHostGuard(now: number): Promise<GuardStore> {
  const store = new GuardStore(HOST_GUARD_FILE, HOST_GUARD_DIR);
  const view = await store.view(now);
  if (view.stopped) throw new GuardStateError('stop', view.stopReason ?? 'local stop is on');
  const flag = await store.pause({ command: cmd, scope: 'start', now });
  if (flag.state !== 'off') throw new GuardStateError('paused', `${pauseText(flag)}; ${cmd} not started`);
  return store;
}

function headSha(): string {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  } catch {
    return 'unknown';
  }
}

async function loadPolicy(): Promise<Policy> {
  if (values.policy === undefined)
    return parsePolicy(cmd === 'session' || cmd === 'probes' ? SESSION_POLICY : DEMO_POLICY);
  if (values.policy === 'session') return parsePolicy(SESSION_POLICY);
  if (values.policy === 'demo') return parsePolicy(DEMO_POLICY);
  return parsePolicy(JSON.parse(await readFile(values.policy, 'utf8')));
}

/** Bound for one-off network steps in the CLI (connect, stop flag read, anchoring), in ms. */
const STEP_MS = 60_000;

/** Commands wired for a vault account. Every other command refuses --vault. */
const VAULT_COMMANDS: readonly string[] = ['doctor', 'rest', 'fill', 'kill', 'session'];

/** Sender of a --sim vault run whose config names no botKey. The sim has no key; this only keeps it apart. */
const SIM_VAULT_SENDER = '0x0000000000000000000000000000000000000b07';

/** The vault config from --vault, or undefined. Example: docs/vault-account.example.json. */
async function loadVault(): Promise<VaultConfig | undefined> {
  if (values.vault === undefined) return undefined;
  return parseVaultConfig(JSON.parse(await readFile(values.vault, 'utf8')));
}

/** Sim options for a vault run: the sim account is the vault account, the sender a separate key. */
function simVault(vault: VaultConfig | undefined): { account?: `0x${string}`; sender?: `0x${string}` } {
  return vault === undefined ? {} : { account: vault.vaultAccount, sender: vault.botKey ?? SIM_VAULT_SENDER };
}

/**
 * The vault guard for a venue: the live venue's verified chain id, or Tokyo testnet for the sim (which stands in
 * for it). The per-vault daily counter lives in runs/vaults/<account>/.
 */
function vaultGuard(vault: VaultConfig, venue: Venue): VaultGuard {
  return VaultGuard.create({
    config: vault,
    chainId: venue instanceof DreamdexVenue ? venue.chainId : TOKYO_TESTNET.chainId,
    counter: new VaultDayStore(VAULT_COUNTER_ROOT, vault.vaultAccount),
  });
}

async function liveVenue(vault?: VaultConfig): Promise<DreamdexVenue> {
  const env = loadEnv(values.env);
  const owner = vaultTarget(ownerFrom(env), vault);
  return withTimeout(
    DreamdexVenue.create({
      privateKey: privateKeyFrom(env),
      network: resolveNetwork(env),
      now: nowSec,
      ...(owner === undefined ? {} : { owner }),
    }),
    STEP_MS,
    'connect to the venue',
  );
}

const reportName = (path: string): string => (path.split('/').pop() ?? path).replace(/\.summary\.json$/, '');

/** Writes `<base>.report.md`; a failure is logged, never fatal (the summary is already on disk). */
async function writeSessionReport(base: string, summary: unknown): Promise<void> {
  try {
    await writeFile(`${base}.report.md`, renderSessionReport(summary, { name: reportName(base) }));
    log(`${iso()} report written to ${base}.report.md`);
  } catch (e) {
    log(`${iso()} report not written: ${e instanceof Error ? e.message : String(e)}`);
  }
}

const ttyApprover: Approver = async (intent, decision) => {
  if (values.yes === true) return true;
  if (!process.stdin.isTTY) return false;
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const a = await rl.question(
    `${decision.message} for ${intent.agent} ${intent.side} ${intent.market}. OK? [y/N] `,
  );
  rl.close();
  return a.trim().toLowerCase() === 'y';
};

function receiptsAddress(env: Readonly<Record<string, string | undefined>>): `0x${string}` {
  const a = values.address ?? env['RECEIPTS_ADDRESS'] ?? TOKYO_RECEIPTS;
  if (!/^0x[0-9a-fA-F]{40}$/.test(a)) throw new Error(`receipts address ${a} is not an address`);
  return a as `0x${string}`;
}

async function onChainStop(): Promise<{ signer: `0x${string}`; stopped: boolean }> {
  const env = loadEnv(values.env);
  const signer = privateKeyToAccount(privateKeyFrom(env)).address;
  const stopped = await withTimeout(
    readStopped(resolveNetwork(env), receiptsAddress(env), signer),
    STEP_MS,
    'read the on-chain stop',
  );
  return { signer, stopped };
}

/** Live trading (and doctor) refuses while this signer's on-chain stop is on. */
async function assertNotStopped(): Promise<void> {
  const { signer, stopped } = await onChainStop();
  if (stopped) throw new Error(stoppedMessage(signer, values.env));
}

const stamp = (): string => new Date().toISOString().replace(/[:.]/g, '-');
const iso = (): string => new Date().toISOString();

function describe(ev: WatchEvent): string {
  const extra =
    ev.name === 'Anchored' ? ` verdict ${String(ev.verdict)} receipt ${String(ev.receiptHash)}` : '';
  const flag = ev.stoppedAfter === undefined ? '' : ` | isStopped after = ${String(ev.stoppedAfter)}`;
  return `${ev.name} journal ${ev.journal} seq ${ev.seq.toString()}${extra}${flag}`;
}

async function writeTrace(
  journalPath: string,
  outPath: string,
  explorer: string | undefined,
  baseDecimals?: Readonly<Record<string, number>>,
): Promise<void> {
  const receipts = await readJournal(journalPath);
  const check = await verifyChain(receipts);
  const dec = baseDecimals ?? Object.fromEntries(simMarkets(0).map((m) => [m.market, m.baseDecimals]));
  await writeFile(
    outPath,
    renderTrace(receipts, check, {
      title: `Claw Guard Perps trace: ${journalPath}`,
      baseDecimals: dec,
      ...(explorer === undefined ? {} : { explorerTx: explorer }),
    }),
  );
  log(`trace written to ${outPath}`);
}

// ---- Solana (Velocity devnet), behind CGP_SOLANA. Logic and tests: src/cli/solana.ts, docs/SOLANA.md. ----

const SOLANA_DEVNET_RPC = 'https://api.devnet.solana.com';

/** The RPC URL and the user account, from the environment or the env file. No key is read here. */
function solanaSettings(env: Readonly<Record<string, string | undefined>>): {
  rpcUrl: string;
  userAccount: string;
} {
  const userAccount = env['VELOCITY_USER_ACCOUNT'];
  if (userAccount === undefined || !isKey(userAccount)) {
    throw new Error(
      'VELOCITY_USER_ACCOUNT is missing or not a base58 address (the Velocity user account the delegate trades for).',
    );
  }
  return { rpcUrl: env['SOLANA_RPC_URL'] ?? SOLANA_DEVNET_RPC, userAccount };
}

async function solanaPolicy(): Promise<Policy> {
  return values.policy === undefined ? parsePolicy(SOLANA_DEMO_POLICY) : loadPolicy();
}

const solanaDecimals = (policy: Policy): Record<string, number> =>
  Object.fromEntries(policy.markets.map((m) => [m, 9]));

/** Read-only. Needs the delegate's public address, never its key. */
async function solanaDoctor(): Promise<void> {
  const env = loadEnv(values.env);
  const { rpcUrl, userAccount } = solanaSettings(env);
  const delegate = env['SOLANA_DELEGATE_ADDRESS'];
  if (delegate === undefined || !isKey(delegate)) {
    throw new Error(
      'SOLANA_DELEGATE_ADDRESS is missing or not a base58 address (the delegate public key; doctor needs no private key).',
    );
  }
  await withTimeout(
    runSolanaDoctor({
      env,
      reader: new RpcVelocityReader(httpRpc(rpcUrl)),
      delegate,
      userAccount,
      policy: await solanaPolicy(),
      now: nowSec,
      log,
    }),
    STEP_MS * 2,
    'read Velocity on Solana devnet',
  );
}

/** In memory: no network, no key. The journal goes to runs/solana-sim/, which the host guard does not read. */
async function solanaSimDemo(): Promise<void> {
  const base = values.out ?? `runs/solana-sim/${stamp()}`;
  await mkdir(dirname(`${base}.jsonl`), { recursive: true });
  const r = await runSolanaSimDemo({
    env: loadEnv(values.env),
    journalPath: `${base}.jsonl`,
    signer: privateKeyToAccount(generatePrivateKey()),
    log,
    startAt: nowSec(),
  });
  if (!r.check.ok) process.exitCode = 2;
  await writeTrace(`${base}.jsonl`, `${base}.html`, undefined, solanaDecimals(r.engine.policy));
}

/**
 * Asked before every signature on Solana devnet: orders, cancels and kill-switch reduces alike. It needs a
 * terminal and the typed word yes. --yes is not read here, and without a terminal nothing is signed. By the
 * time it is asked the node has been asked to run the bytes (the [simulation] line above the prompt). For a
 * cancel or a reduce-only order it did not run cleanly, the prompt starts with "Needs your OK: <code>".
 */
const ttySignatureConfirm: Confirm = async (r) => {
  if (!process.stdin.isTTY) return false;
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const a = await rl.question(signaturePrompt(r));
  rl.close();
  return a.trim().toLowerCase() === 'yes';
};

/** Live on Solana devnet with the delegate key. Every signature is confirmed at the terminal. */
async function velocityDemo(): Promise<void> {
  const env = loadEnv(values.env);
  const { rpcUrl, userAccount } = solanaSettings(env);
  const keyPath = env['SOLANA_DELEGATE_KEYPAIR'];
  if (keyPath === undefined || keyPath === '') {
    throw new Error(
      'SOLANA_DELEGATE_KEYPAIR is not set (path to the delegate keypair file, kept outside the repo).',
    );
  }
  const rpc = httpRpc(rpcUrl);
  // The node is asked to run each transaction before the prompt is shown. Without a clean run an order that
  // can open or add is not signed; a cancel or a reduce-only order is still offered, and the prompt says so.
  const sender = liveVelocitySender({
    env,
    rpc,
    signer: signerFromKeypairJson(await readFile(keyPath, 'utf8')),
    confirm: ttySignatureConfirm,
    log,
  });
  const policy = await solanaPolicy();
  const ledger = await requireHostGuard(nowSec());
  const venue = await withTimeout(
    VelocityVenue.create({ env, reader: new RpcVelocityReader(rpc), sender, userAccount, now: nowSec }),
    STEP_MS,
    'connect to Velocity on Solana devnet',
  );
  // Receipts are signed by the gate signer (an EVM-style key, as for dreamDEX), not by the delegate.
  const gateKey = env['GATE_SIGNER_PRIVATE_KEY'];
  const receiptKey =
    gateKey !== undefined && /^0x[0-9a-fA-F]{64}$/.test(gateKey)
      ? (gateKey as `0x${string}`)
      : generatePrivateKey();
  if (receiptKey !== gateKey)
    log('receipts are signed with a one-off key (GATE_SIGNER_PRIVATE_KEY is not set)');
  const base = values.out ?? `runs/velocity/${stamp()}`;
  await mkdir(dirname(`${base}.jsonl`), { recursive: true });
  try {
    const r = await runDemo({
      venue,
      policy,
      ledger,
      journalPath: `${base}.jsonl`,
      signer: privateKeyToAccount(receiptKey),
      now: nowSec,
      wait: (sec) => new Promise((res) => setTimeout(res, sec * 1000)),
      log,
      approve: ttyApprover,
      cycles: Number(values.cycles ?? '1'),
      showcaseMarket: values.market ?? 'SOL-PERP',
      quoteNotional: usd('10.5'),
    });
    log(`scripted agent: ${String(r.scriptMatches)}/${String(r.scriptTotal)} verdicts as written`);
  } finally {
    await venue.close();
  }
  await writeTrace(`${base}.jsonl`, `${base}.html`, undefined, solanaDecimals(policy));
}

/** --venue for this run. Without the option nothing Solana is touched and the env file is not read here. */
function venueForRun(): VenueName {
  const name = resolveVenueArg(values.venue, values.venue === undefined ? process.env : loadEnv(values.env));
  if (!venueAllowedFor(cmd, name)) {
    throw new Error(`${cmd} is not wired for --venue ${name}; see docs/SOLANA.md for the commands that are`);
  }
  if (name !== 'dreamdex' && values.vault !== undefined) throw new Error('--vault works on dreamDEX only');
  return name;
}

async function main(): Promise<void> {
  const venueName = venueForRun();
  if (values.vault !== undefined && !VAULT_COMMANDS.includes(cmd)) {
    throw new Error(
      `${cmd} is not wired for a vault account; --vault works with ${VAULT_COMMANDS.join(', ')} (docs/VAULT_ACCOUNT.md)`,
    );
  }
  switch (cmd) {
    case 'doctor': {
      if (venueName === 'velocity-devnet') {
        await solanaDoctor();
        return;
      }
      const policy = await loadPolicy();
      const vault = await loadVault();
      // preflight: the on-chain stop must be off before a live run
      const st = await onChainStop();
      log(`on-chain stop (isStopped ${st.signer}) = ${String(st.stopped)}`);
      if (st.stopped) throw new Error(stoppedMessage(st.signer, values.env));
      const v = await liveVenue(vault);
      try {
        log(`network Tokyo testnet (chain ${String(v.chainId)}), mode ${v.mode}`);
        log(`account ${v.account}, sender ${v.sender}`);
        if (vault !== undefined) {
          // Read-only. bind throws when the venue does not trade the vault account through a separate key.
          const g = vaultGuard(vault, v);
          g.bind(v);
          const c = vault.caps;
          log(
            `vault account ${vault.vaultAccount} (link model unconfirmed, docs/VAULT_ACCOUNT.md): caps order ${formatDecimal(c.maxOrderNotionalUsd, 18)}, position ${formatDecimal(c.maxPositionNotionalUsd, 18)}, daily ${formatDecimal(c.maxDailyNotionalUsd, 18)} USDso`,
          );
          try {
            const used = await new VaultDayStore(VAULT_COUNTER_ROOT, vault.vaultAccount).view(nowSec());
            log(`vault daily counter today ${formatDecimal(used, 18)} USDso`);
          } catch (e) {
            log(`vault daily counter: unreadable (${e instanceof Error ? e.message : String(e)})`);
          }
        }
        log(`gas balance ${formatDecimal(await v.gasBalance(), 18)} STT`);
        const s = await v.snapshot(policy.markets);
        log(
          `margin equity ${formatDecimal(s.account.equity, 18)} USDso, open orders ${String(s.orders.length)}, positions ${String(Object.values(s.account.positions).filter((p) => p !== 0n).length)}`,
        );
        for (const m of Object.values(s.markets)) {
          const age = nowSec() - m.markUpdatedAt;
          let link = '';
          if (v.mode === 'linked-bot-key') {
            const l = await v.linkStatus(m);
            link = `, link place=${String(l.place)} cancel=${String(l.cancel)}`;
          }
          log(
            `  ${m.market}: mark ${formatDecimal(m.markPrice, 18)} (${String(age)}s old), imf ${String(m.initialMarginBps)} bps${link}`,
          );
        }
        // Read-only check for session rule 5 (venueStops): what the reconcile would watch. A failed listing is
        // printed and does not fail doctor; the rule is off by default.
        try {
          const stops = await v.stops(policy.markets);
          log(`venue stops (stop-losses held by the venue for this account): ${String(stops.length)}`);
          for (const x of stops) {
            log(
              `  ${x.market}: protects ${x.protects}, trigger ${formatDecimal(x.trigger, 18)}, quantity ${x.quantity === 0n ? 'whole position' : x.quantity.toString()} (id ${x.id})`,
            );
          }
        } catch (e) {
          log(`venue stops: could not be listed (${e instanceof Error ? e.message : String(e)})`);
        }
        log(`policy ${policyHash(policy)}`);
        const plan = fundingPlan(await v.fundingFacts());
        log(plan.ready ? 'funding: ready for a live run' : 'funding: not ready');
        for (const st of plan.steps) log(`  ${st.code}: ${st.text}`);
      } finally {
        await v.close();
      }
      return;
    }
    case 'demo': {
      if (venueName === 'solana-sim') {
        if (values.sim !== true || values.live === true) {
          throw new Error('demo --venue solana-sim runs in memory: use demo --sim --venue solana-sim');
        }
        await solanaSimDemo();
        return;
      }
      if (venueName === 'velocity-devnet') {
        if (values.sim === true) {
          throw new Error(
            'demo --venue velocity-devnet is live on Solana devnet; for a run with no network use demo --sim --venue solana-sim',
          );
        }
        await velocityDemo();
        return;
      }
      if (values.live === true) await assertNotStopped();
      if (values.sim === values.live) throw new Error('pick one: demo --sim or demo --live');
      const policy = await loadPolicy();
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const base = values.out ?? `runs/${values.sim === true ? 'sim' : 'live'}-${stamp}`;
      let venue: Venue;
      let sim: SimVenue | undefined;
      let clock = nowSec();
      let signerKey: `0x${string}`;
      const ledger = await requireHostGuard(nowSec());
      if (values.sim === true) {
        sim = new SimVenue(simMarkets(clock), { collateral: usd('40'), now: () => clock, seed: 7 });
        venue = sim;
        signerKey = generatePrivateKey();
      } else {
        venue = await liveVenue();
        signerKey = privateKeyFrom(loadEnv(values.env));
      }
      try {
        const r = await runDemo({
          venue,
          policy,
          ledger,
          journalPath: `${base}.jsonl`,
          signer: privateKeyToAccount(signerKey),
          now: () => (sim === undefined ? nowSec() : clock),
          wait: (sec) => {
            if (sim !== undefined) {
              clock += sec;
              return Promise.resolve();
            }
            return new Promise((res) => setTimeout(res, sec * 1000));
          },
          log,
          approve: sim === undefined ? ttyApprover : (intent) => Promise.resolve(intent.agent === 'operator'),
          ...(sim === undefined ? {} : { sim }),
          cycles: Number(values.cycles ?? (sim === undefined ? '1' : '4')),
          showcaseMarket: values.market ?? 'BTC-PERP',
          quoteNotional: usd('10.5'),
        });
        log(`scripted agent: ${String(r.scriptMatches)}/${String(r.scriptTotal)} verdicts as written`);
      } finally {
        await venue.close();
      }
      await writeTrace(
        `${base}.jsonl`,
        `${base}.html`,
        sim === undefined ? TOKYO_TESTNET.explorerTx : undefined,
      );
      return;
    }
    case 'fill': {
      if (values.live === true) await assertNotStopped();
      if (values.sim === values.live) throw new Error('pick one: fill --sim or fill --live');
      const ledger = await requireHostGuard(nowSec());
      const policy = await loadPolicy();
      const vault = await loadVault();
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const base = values.out ?? `runs/fill-${values.sim === true ? 'sim' : 'live'}-${stamp}`;
      const clock = nowSec();
      const venue: Venue =
        values.sim === true
          ? new SimVenue(simMarkets(clock), {
              collateral: usd('40'),
              now: () => clock,
              seed: 7,
              ...simVault(vault),
            })
          : await liveVenue(vault);
      const signerKey = values.sim === true ? generatePrivateKey() : privateKeyFrom(loadEnv(values.env));
      try {
        const r = await runFill({
          venue,
          policy,
          ledger,
          ...(vault === undefined ? {} : { vault: vaultGuard(vault, venue) }),
          journalPath: `${base}.jsonl`,
          signer: privateKeyToAccount(signerKey),
          now: values.sim === true ? () => clock : nowSec,
          log,
          approve: ttyApprover,
          market: values.market ?? 'BTC-PERP',
          notional: usd('10.5'),
        });
        process.exitCode = r.flat && r.check.ok ? 0 : 1;
      } finally {
        await venue.close();
      }
      await writeTrace(
        `${base}.jsonl`,
        `${base}.html`,
        values.sim === true ? undefined : TOKYO_TESTNET.explorerTx,
      );
      return;
    }
    case 'verify': {
      const path = positionals[1];
      if (path === undefined) throw new Error('usage: verify <journal.jsonl>');
      const r = await verifyChain(await readJournal(path));
      log(r.ok ? `OK: ${String(r.count)} receipts, head ${r.head}` : `FAILED: ${JSON.stringify(r.problems)}`);
      process.exitCode = r.ok ? 0 : 1;
      return;
    }
    case 'trace': {
      const path = positionals[1];
      if (path === undefined) throw new Error('usage: trace <journal.jsonl> [--out file.html]');
      await writeTrace(path, values.out ?? path.replace(/\.jsonl$/, '') + '.html', TOKYO_TESTNET.explorerTx);
      return;
    }
    case 'deploy-receipts': {
      const env = loadEnv(values.env);
      const net = resolveNetwork(env);
      const r = await deployReceipts(net, privateKeyFrom(env));
      log(`ClawGuardReceipts at ${r.address}\n  ${txUrl(net, r.txHash)}`);
      return;
    }
    case 'anchor': {
      const path = positionals[1];
      const address = values.address;
      if (path === undefined || address === undefined || !/^0x[0-9a-fA-F]{40}$/.test(address)) {
        throw new Error('usage: anchor <journal.jsonl> --address 0xReceiptsContract');
      }
      const receipts = await readJournal(path);
      const check = await verifyChain(receipts);
      if (!check.ok) throw new Error('journal does not verify; refusing to anchor it');
      const env = loadEnv(values.env);
      const net = resolveNetwork(env);
      const r = await anchorJournal(net, privateKeyFrom(env), address as `0x${string}`, receipts);
      log(`journal ${r.journal}: on-chain next seq ${r.nextSeq.toString()}`);
      for (const h of r.txHashes) log(`  ${txUrl(net, h)}`);
      return;
    }
    case 'fund': {
      const v = await liveVenue();
      try {
        const facts = await v.fundingFacts();
        const plan = fundingPlan(facts);
        log(
          `gas ${formatDecimal(facts.gas, 18)} STT, margin equity ${formatDecimal(facts.equity, 18)} USDso`,
        );
        log(
          `voucher ${JSON.stringify(facts.voucher, (_k, x: unknown) => (typeof x === 'bigint' ? String(x) : x))}`,
        );
        for (const st of plan.steps) log(`  ${st.code}: ${st.text}`);
        if (plan.canClaim && values.yes === true) {
          const hash = await v.claimVoucher();
          log(`voucher claimed\n  ${txUrl(resolveNetwork(loadEnv(values.env)), hash)}`);
        }
        process.exitCode = plan.ready || (plan.canClaim && values.yes === true) ? 0 : 2;
      } finally {
        await v.close();
      }
      return;
    }
    case 'kill': {
      const policy = await loadPolicy();
      const vault = await loadVault();
      const env = loadEnv(values.env);
      const v = await liveVenue(vault);
      try {
        const journal = await Journal.open(
          values.out ?? 'runs/kill.jsonl',
          privateKeyToAccount(privateKeyFrom(env)),
          policyHash(policy),
        );
        const e = new Engine({
          venue: v,
          policy,
          journal,
          now: nowSec,
          ledger: new GuardStore(HOST_GUARD_FILE, HOST_GUARD_DIR),
          ...(vault === undefined ? {} : { vault: vaultGuard(vault, v) }),
        });
        const outcome = await e.kill(values.reason ?? 'operator');
        let flat = false;
        try {
          const s = await e.snapshot();
          flat = s.orders.length === 0 && Object.values(s.account.positions).every((p) => p === 0n);
          log(killAccountLine(s.orders.length, Object.keys(s.account.positions).length, flat));
          if (!flat) {
            for (const sk of outcome.plan.skipped)
              log(`NOT flat: ${sk.market} position ${sk.position.toString()}: ${sk.why}`);
            for (const p of outcome.problems) log(`NOT flat: ${p}`);
            if (outcome.plan.skipped.length === 0 && outcome.problems.length === 0)
              log('NOT flat: orders or positions remain after the reduce');
            process.exitCode = 2;
          }
        } catch (err) {
          flat = false;
          process.exitCode = 2;
          log(
            `NOT flat: could not read the account to confirm it is flat (${err instanceof Error ? err.message : String(err)})`,
          );
        }
        const st = await onChainStop();
        log(killStopLine(st.stopped, flat));
      } finally {
        await v.close();
      }
      return;
    }
    case 'rest': {
      const ledger = await requireHostGuard(nowSec());
      if (values.live === true) await assertNotStopped();
      const policy = await loadPolicy();
      const vault = await loadVault();
      const signer =
        values.live === true
          ? privateKeyToAccount(privateKeyFrom(loadEnv(values.env)))
          : privateKeyToAccount(generatePrivateKey());
      const venue: Venue =
        values.live === true
          ? await liveVenue(vault)
          : new SimVenue(simMarkets(nowSec()), { collateral: usd('40'), now: nowSec, ...simVault(vault) });
      try {
        await runRest({
          venue,
          policy,
          ledger,
          ...(vault === undefined ? {} : { vault: vaultGuard(vault, venue) }),
          journalPath: values.out ?? `runs/rest-${venue.mode}-${stamp()}.jsonl`,
          signer,
          now: nowSec,
          log,
          market: values.market ?? 'BTC-PERP',
          notional: usd('10.5'),
          offsetBps: 150,
        });
      } finally {
        if (venue instanceof DreamdexVenue) await venue.close();
      }
      return;
    }
    case 'session': {
      if (values.sim === values.live) throw new Error('pick one: session --sim or session --live');
      const ledger = await requireHostGuard(nowSec());
      if (values.live === true) await assertNotStopped();
      const policy = await loadPolicy();
      const vault = await loadVault();
      const env = values.live === true ? loadEnv(values.env) : {};
      const key = values.live === true ? privateKeyFrom(env) : generatePrivateKey();
      let clock = nowSec();
      const sim =
        values.sim === true
          ? new SimVenue(simMarkets(clock), {
              collateral: usd('40'),
              now: () => clock,
              seed: 7,
              ...simVault(vault),
            })
          : undefined;
      const venue: Venue = sim ?? (await liveVenue(vault));
      const vaultG = vault === undefined ? undefined : vaultGuard(vault, venue);
      const base = values.out ?? `runs/session-${venue.mode}-${stamp()}`;
      const seconds = Math.round(Number(values.hours ?? '3') * 3600);
      const callTimeoutSec = Number(values['call-timeout'] ?? '30');
      const graceSec = Number(values.grace ?? '60');
      const closeoutSec = Number(values.closeout ?? '180');
      // session rules file (bot-side, stricter only): one file, each loader reads its own sections; defaults when none
      const rulesFile: unknown =
        values.rules === undefined ? undefined : JSON.parse(await readFile(values.rules, 'utf8'));
      const strategyRules = rulesFile === undefined ? DEFAULT_STRATEGY_RULES : parseStrategyRules(rulesFile);
      const rules = rulesFile === undefined ? DEFAULT_RUNTIME_RULES : parseRuntimeRules(rulesFile);
      // SIGTERM / SIGINT / SIGHUP: stop the loop and run the close-out. A second signal exits at once (130).
      const stopCtl = new AbortController();
      let signals = 0;
      const onSignal = (sig: NodeJS.Signals): void => {
        signals += 1;
        if (signals === 1) {
          log(`${iso()} [session] ${sig}: stopping, closing out`);
          stopCtl.abort(sig);
          return;
        }
        log(`${iso()} [session] second ${sig}: exiting now without waiting for the close-out; run kill`);
        process.exit(130);
      };
      for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) process.on(sig, onSignal);
      // hard backstop: if the run (loop + grace + close-out + anchoring) is still alive after this, SIGKILL
      const backstop = hardBackstop(
        // + the RPC gate's start wait (outages inside the loop stay inside `seconds`) + the close-out retry
        // phase (its budget plus one pass that may start just before the budget ends)
        (seconds +
          rules.rpcGate.maxOutageSec +
          graceSec +
          closeoutSec +
          (rules.flatten.enabled ? rules.flatten.retryBudgetSec + rules.flatten.passTimeoutSec : 0) +
          2 * (STEP_MS / 1000)) *
          1000,
        `${base}.status.json`,
        'session still running past deadline + grace + close-out + anchoring',
      );
      try {
        const r = await runSession({
          venue,
          policy,
          ledger,
          ...(vaultG === undefined ? {} : { vault: vaultG }),
          journalPath: `${base}.jsonl`,
          statusPath: `${base}.status.json`,
          signer: privateKeyToAccount(key),
          now: () => (sim === undefined ? nowSec() : clock),
          wait: (sec) => {
            if (sim !== undefined) {
              clock += sec;
              sim.step(sec);
              return Promise.resolve();
            }
            return new Promise((res) => setTimeout(res, sec * 1000));
          },
          log: (l) => {
            log(`${iso()} ${l}`);
          },
          approve: ttyApprover,
          seconds,
          cycleSec: Number(values.cycle ?? '120'),
          probeEvery: Number(values.probe ?? '5'),
          quoteNotional: usd('10.5'),
          bandBps: 60,
          strategy: values.strategy === 'skew' ? 'skew' : 'band',
          ...(values['skew-config'] === undefined
            ? {}
            : { skew: parseSkewConfig(JSON.parse(readFileSync(values['skew-config'], 'utf8'))) }),
          profit: strategyRules.profit,
          cooldown: strategyRules.cooldown,
          minGas: 2n * 10n ** 18n,
          ...(venue instanceof DreamdexVenue ? { gasBalance: () => venue.gasBalance() } : {}),
          signal: stopCtl.signal,
          callTimeoutSec,
          // the live venue retries reads (3 x 20 s + backoff, rotating RPCs): the outer bound covers that
          readTimeoutSec: Math.max(callTimeoutSec * 2, 70),
          graceSec,
          stallSec: Number(values.stall ?? '900'),
          // live: the process clock lets the watchdog notice a paused box (wall clock jumps ahead)
          ...(sim === undefined ? { monoMs: () => performance.now() } : {}),
          closeoutSec,
          closeoutAttempts: 3,
          closeoutPauseSec: sim === undefined ? 3 : 0,
          rpcGate: rules.rpcGate,
          flatten: rules.flatten,
          venueStops: rules.venueStops,
        });
        const big = (_k: string, x: unknown): unknown => (typeof x === 'bigint' ? x.toString() : x);
        const summary = {
          ...r,
          check: { ok: r.check.ok, count: r.check.count, head: r.check.head },
          pnlUsd: formatDecimal(r.pnl, 18),
          startEquityUsd: formatDecimal(r.startEquity, 18),
          endEquityUsd: formatDecimal(r.endEquity, 18),
          anchors: [] as string[],
        };
        if (venue instanceof DreamdexVenue) {
          try {
            const a = await withTimeout(
              anchorJournal(
                resolveNetwork(env),
                key,
                receiptsAddress(env),
                await readJournal(`${base}.jsonl`),
              ),
              2 * STEP_MS,
              'anchoring',
            );
            summary.anchors = a.txHashes;
            log(
              `${iso()} anchored ${String(a.txHashes.length)} batches, journal ${a.journal}, next seq ${a.nextSeq.toString()}`,
            );
          } catch (e) {
            log(`${iso()} anchoring failed: ${e instanceof Error ? e.message : String(e)}`);
          }
        }
        const summaryJson = JSON.stringify(summary, big, 2);
        await writeFile(`${base}.summary.json`, `${summaryJson}\n`);
        log(`${iso()} summary written to ${base}.summary.json`);
        await writeSessionReport(base, JSON.parse(summaryJson));
        if (!r.flat) {
          log(`${iso()} [session] NOT flat after close-out: run \`pnpm cli kill\` now`);
          process.exitCode = 2;
        }
      } finally {
        if (venue instanceof DreamdexVenue)
          await withTimeout(venue.close(), 10_000, 'close').catch(() => undefined);
        await backstop.cancel();
        for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) process.off(sig, onSignal);
      }
      await writeTrace(
        `${base}.jsonl`,
        `${base}.html`,
        sim === undefined ? TOKYO_TESTNET.explorerTx : undefined,
      );
      return;
    }
    case 'guard-state': {
      const sub = positionals[1];
      const store = new GuardStore(HOST_GUARD_FILE, HOST_GUARD_DIR);
      if (sub === 'init') {
        const made = await GuardStore.init(HOST_GUARD_FILE, HOST_GUARD_DIR, nowSec());
        log(`guard state ${made.createdFile ? 'created at' : 'kept at'} ${HOST_GUARD_FILE}`);
        log(`day file ${made.createdDay ? 'created under' : 'kept under'} ${store.days}`);
        log(
          `host pause flag ${made.createdPause ? 'created, not paused, at' : 'kept at'} ${store.pauseFile}`,
        );
        log(`Today's count is ${formatDecimal(made.counted, 18)} USDso.`);
        log(
          'Init does not lower a count, does not replace an existing file, and does not rearm a chain stop.',
        );
        log(`HEAD ${headSha()}`);
        return;
      }
      if (sub === 'status') {
        log(`HEAD ${headSha()}`);
        log(`file ${HOST_GUARD_FILE}`);
        log(`day files ${store.days}`);
        const flag = await readHostPause(store.pauseFile);
        log(`host pause flag ${store.pauseFile}: ${flag.state === 'off' ? 'off' : pauseText(flag)}`);
        if (flag.state !== 'off') process.exitCode = 2;
        try {
          const view = await store.view(nowSec());
          log(
            `day ${view.day} used ${formatDecimal(view.used, 18)} USDso stop ${view.stopped ? 'on' : 'off'}${view.stopReason === undefined ? '' : ` (${view.stopReason})`}`,
          );
          if (view.stopped) process.exitCode = 2;
        } catch (e) {
          log(e instanceof Error ? e.message : String(e));
          process.exitCode = 2;
        }
        return;
      }
      if (sub === 'pause') {
        await setHostPause(store.pauseFile, values.reason ?? 'operator', nowSec());
        log(`host pause flag is on at ${store.pauseFile}: ${values.reason ?? 'operator'}`);
        log(
          'No command starts, no session cycle quotes and no opening order is sent until `guard-state resume`.',
        );
        log('It does not cancel a resting order by itself and it does not close a position.');
        return;
      }
      if (sub === 'resume') {
        await clearHostPause(store.pauseFile);
        log(`host pause flag is off at ${store.pauseFile}`);
        log('This does not rearm a chain stop and does not clear the local stop.');
        return;
      }
      throw new Error('usage: guard-state status|init|pause [--reason r]|resume');
    }
    case 'report': {
      const file = positionals[1];
      if (file === undefined) throw new Error('usage: report <summary.json> [--out f.md]');
      const out = values.out ?? file.replace(/\.summary\.json$/, '') + '.report.md';
      await writeFile(
        out,
        renderSessionReport(JSON.parse(await readFile(file, 'utf8')), { name: reportName(file) }),
      );
      log(`report written to ${out}`);
      return;
    }
    case 'stop':
    case 'rearm': {
      const env = loadEnv(values.env);
      const net = resolveNetwork(env);
      const key = privateKeyFrom(env);
      const policy = await loadPolicy();
      const path = cmd === 'stop' ? (values.out ?? `runs/stop-${stamp()}.jsonl`) : positionals[1];
      if (path === undefined) throw new Error('usage: rearm <stop-journal.jsonl>');
      const journal = await Journal.open(path, privateKeyToAccount(key), policyHash(policy));
      if (cmd === 'rearm' && journal.receipts.length === 0) throw new Error(`${path} is empty`);
      await journal.append(
        'kill_switch',
        cmd === 'stop'
          ? { action: 'trip', reason: values.reason ?? 'remote stop', source: 'remote' }
          : { action: 'rearm', source: 'remote' },
        nowSec(),
      );
      if (cmd === 'stop') {
        await GuardStore.tripIfPresent(
          HOST_GUARD_FILE,
          HOST_GUARD_DIR,
          values.reason ?? 'remote stop',
          nowSec(),
        );
      } else {
        try {
          await new GuardStore(HOST_GUARD_FILE, HOST_GUARD_DIR).clearFileStop();
        } catch (e) {
          if (!(e instanceof GuardStateError) || e.code !== 'missing') throw e;
        }
      }
      const r = await anchorJournal(net, key, receiptsAddress(env), journal.receipts);
      log(`${iso()} ${cmd} anchored: journal ${r.journal}, next seq ${r.nextSeq.toString()} (${path})`);
      for (const h of r.txHashes) log(`  ${txUrl(net, h)}`);
      return;
    }
    case 'probes': {
      if (values.dry === values.live) throw new Error('pick one: probes --dry or probes --live');
      const ledger = await requireHostGuard(nowSec());
      if (values.live === true) await assertNotStopped();
      const policy = await loadPolicy();
      const env = values.live === true ? loadEnv(values.env) : {};
      const key = values.live === true ? privateKeyFrom(env) : generatePrivateKey();
      const clock = nowSec();
      const venue: Venue =
        values.dry === true
          ? new SimVenue(simMarkets(clock), { collateral: usd('2000'), now: () => clock, seed: 7 })
          : timedVenue(await liveVenue());
      const base = values.out ?? `runs/probes-${values.dry === true ? 'dry' : 'live'}-${stamp()}`;
      const signer = privateKeyToAccount(key);
      const ph = policyHash(policy);
      const journal = await Journal.open(`${base}.jsonl`, signer, ph);
      if (journal.receipts.length > 0) throw new Error(`${base}.jsonl already exists; pick a new --out`);
      let anchors: `0x${string}`[] = [];
      let journalHash: `0x${string}` | undefined;
      try {
        const r = await runProbes({
          venue,
          policy,
          ledger,
          journal,
          policyHash: ph,
          now: () => (values.dry === true ? clock : nowSec()),
          log: (l) => {
            log(`${iso()} ${l}`);
          },
          quoteNotional: usd('10.5'),
        });
        if (values.live === true) {
          try {
            const a = await withTimeout(
              anchorJournal(resolveNetwork(env), key, receiptsAddress(env), journal.receipts),
              4 * STEP_MS,
              'anchoring',
            );
            anchors = a.txHashes;
            journalHash = a.journal;
            log(`${iso()} anchored ${String(a.txHashes.length)} batches, journal ${a.journal}`);
          } catch (e) {
            log(`${iso()} anchoring failed: ${e instanceof Error ? e.message : String(e)}`);
          }
        }
        const big = (_k: string, x: unknown): unknown => (typeof x === 'bigint' ? x.toString() : x);
        await writeFile(
          `${base}.summary.json`,
          `${JSON.stringify({ ...r, journal: journalHash, anchors }, big, 2)}\n`,
        );
        await writeFile(
          `${base}.md`,
          probeMarkdown(r, {
            ...(journalHash === undefined ? {} : { journal: journalHash }),
            anchors,
            explorerTx: TOKYO_TESTNET.explorerTx,
          }),
        );
        log(
          `${iso()} probes: ${String(r.passed)}/${String(r.total)} as expected, venue submits ${String(r.venueSubmits)} (expected ${String(r.expectedVenueSubmits)}), gate let through ${String(r.gateLetThrough)} (fenced), new gaps ${String(r.unexpected.length)}, receipts ${String(r.check.count)} chain ${r.check.ok ? 'ok' : 'FAILED'}`,
        );
        log(`${iso()} summary written to ${base}.summary.json and ${base}.md`);
        if (r.unexpected.length > 0 || !r.fenceOk || !r.check.ok) process.exitCode = 1;
      } finally {
        await withTimeout(venue.close(), 10_000, 'close').catch(() => undefined);
      }
      await writeTrace(
        `${base}.jsonl`,
        `${base}.html`,
        values.dry === true ? undefined : TOKYO_TESTNET.explorerTx,
      );
      return;
    }
    case 'watch': {
      const env = loadEnv(values.env);
      const net = resolveNetwork(env);
      const key = privateKeyFrom(env);
      const signer = privateKeyToAccount(key).address;
      const contract = receiptsAddress(env);
      const seconds = Number(values.seconds ?? '0');
      const policy = await loadPolicy();
      const live = await liveVenue();
      // every venue call bounded, so a hung read cannot freeze a reaction (or the shutdown behind it)
      const venue = timedVenue(live);
      const statusPath =
        (values.out ?? `runs/watch-${stamp()}.jsonl`).replace(/\.jsonl$/, '') + '.status.json';
      const backstop =
        seconds > 0
          ? hardBackstop((seconds + 120) * 1000, statusPath, 'watch still running 120 s past --seconds')
          : undefined;
      const boundedStopped = (): Promise<boolean> =>
        withTimeout(readStopped(net, contract, signer), 30_000, 'read the on-chain stop');
      let engine: Engine | undefined;
      if (values.react === true) {
        const journal = await Journal.open(
          values.out ?? `runs/watch-${stamp()}.jsonl`,
          privateKeyToAccount(key),
          policyHash(policy),
        );
        engine = new Engine({
          venue,
          policy,
          journal,
          now: nowSec,
          ledger: new GuardStore(HOST_GUARD_FILE, HOST_GUARD_DIR),
        });
      }
      const snap0 = await venue.snapshot(policy.markets);
      const wsOpts = (label: string) => ({
        log: (l: string) => {
          log(`${iso()} [${label}] ${l}`);
        },
      });
      const byPool = new Map(
        Object.entries(snap0.markets).map(([name, m]) => [m.pool.toLowerCase(), { ...m, market: name }]),
      );
      const firstBank = Object.values(snap0.markets)[0]?.marginBank;
      if (firstBank === undefined) throw new Error('no margin bank known');
      // somnia_watch is an EVM push: the margin bank and the account must be EVM addresses
      const bank = evmAddress(firstBank, 'the margin bank');
      const watched = evmAddress(venue.account, 'the venue account');
      let tripping = false;
      const trip = async (why: string): Promise<void> => {
        log(`${iso()} [react] ${why}`);
        if (engine === undefined) {
          log(`${iso()} [react] watch-only (no --react): would trip the kill switch now`);
          return;
        }
        if (tripping) return;
        tripping = true;
        try {
          const before = await engine.snapshot();
          await engine.kill(why);
          const after = await engine.snapshot();
          log(
            `${iso()} [react] kill switch on: open orders ${String(before.orders.length)} -> ${String(after.orders.length)}, positions ${String(Object.keys(before.account.positions).length)} -> ${String(Object.keys(after.account.positions).length)}`,
          );
        } finally {
          tripping = false;
        }
      };
      const onStop = (cause: StopCause): Promise<void> =>
        trip(
          cause.source === 'event'
            ? `on-chain stop: ${cause.event.name} journal ${cause.event.journal} seq ${cause.event.seq.toString()}`
            : 'on-chain stop already on at connect',
        );
      const w = new StopWatcher({
        transport: new WsReactivityTransport(net.wsRpcUrl, 30_000, wsOpts('watch')),
        contract,
        signer,
        readStopped: boundedStopped,
        onStop,
        onRearm: (ev) => {
          log(`${iso()} [react] re-armed on-chain${ev === undefined ? '' : ` (seq ${ev.seq.toString()})`}`);
          return Promise.resolve();
        },
        onEvent: (ev) => {
          log(`${iso()} [push] ${describe(ev)}`);
        },
        log: (l) => {
          log(`${iso()} ${l}`);
        },
      });
      const transport = new WsReactivityTransport(net.wsRpcUrl, 30_000, wsOpts('positions'));
      const reactor = engine;
      const listLiquidations = venue.liquidations?.bind(venue);
      const journalDirs = [
        ...new Set([HOST_GUARD_DIR, ...(values.out === undefined ? [] : [dirname(values.out)])]),
      ];
      const g = new PositionGuard({
        transport,
        marginBank: bank,
        account: watched,
        policy,
        market: (pool) => {
          const m = byPool.get(pool.toLowerCase());
          return m === undefined
            ? undefined
            : { market: m.market, baseDecimals: m.baseDecimals, markPrice: m.markPrice };
        },
        stopped: () => w.stopped === true,
        onBreach: (v) => trip(`on-chain position: ${v.message}`),
        onEvent: (ev, v) => {
          log(
            `${iso()} [push] PositionUpdated pool ${ev.pool} size ${ev.newSize.toString()} realizedPnl ${formatDecimal(ev.realizedPnl, 18)} | ${v.message}`,
          );
        },
        // who closed a position that went flat: our own fill (any verified journal on this host), the venue
        // (liquidation / backstop / ADL rows from its indexer), or unknown. Journaled with --react.
        onFlat: flatReasonHandler({
          account: watched,
          journals: async () => (await Promise.all(journalDirs.map((d) => readJournalDir(d)))).flat(),
          ...(listLiquidations === undefined ? {} : { liquidations: listLiquidations }),
          ...(reactor === undefined
            ? {}
            : { record: (c) => reactor.recordExternalClose(c, 'position-watch') }),
          now: nowSec,
          log: (l) => {
            log(`${iso()} ${l}`);
          },
          classify: { attempts: 3, waitMs: 5000 },
        }),
        log: (l) => {
          log(`${iso()} ${l}`);
        },
      });
      log(
        `${iso()} watching ${contract} for signer ${signer} and MarginBank ${bank} for account ${venue.account} over ${net.wsRpcUrl} (somnia_watch)`,
      );
      await w.start();
      await g.start();
      await new Promise<void>((resolve) => {
        if (seconds > 0) setTimeout(resolve, seconds * 1000);
        for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
          process.once(sig, () => {
            log(`${iso()} [watch] ${sig}: stopping`);
            resolve();
          });
        }
      });
      // shutdown is bounded too: a reaction stuck on the network must not keep the watcher alive
      const quiet = (p: Promise<void>, what: string): Promise<void> =>
        withTimeout(p, 15_000, what).catch((e: unknown) => {
          log(`${iso()} [watch] ${e instanceof Error ? e.message : String(e)}`);
        });
      await quiet(w.stop(), 'stop watcher');
      await quiet(g.stop(), 'stop position guard');
      await quiet(venue.close(), 'close venue');
      await backstop?.cancel();
      log(
        `${iso()} watch ended: ${String(w.events.length + g.events.length)} pushes, ${String(w.reactions + g.breaches)} reactions`,
      );
      return;
    }
    case 'oneshot': {
      const parsed = parseOneshotArgs({
        yes: values.yes,
        sim: values.sim,
        live: values.live,
        side: values.side,
        offsetBps: values['offset-bps'],
      });
      if (!parsed.ok) throw new Error(parsed.error);
      const ledger = await requireHostGuard(nowSec());
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const base = values.out ?? `runs/oneshot-${parsed.sim ? 'sim' : 'live'}-${stamp}`;
      let clock = nowSec();
      const venue: Venue = parsed.sim
        ? new SimVenue(simMarkets(clock), { collateral: usd('2000'), now: () => clock })
        : await liveVenue();
      let onChainStopFlag: boolean | undefined = false;
      if (!parsed.sim) {
        try {
          onChainStopFlag = (await onChainStop()).stopped;
        } catch {
          onChainStopFlag = undefined;
        }
      }
      const signerKey = parsed.sim ? generatePrivateKey() : privateKeyFrom(loadEnv(values.env));
      const exact: Approver = async (intent, decision) => {
        if (!process.stdin.isTTY) return false;
        const rl = createInterface({ input: process.stdin, output: process.stdout });
        const a = await rl.question(
          `${decision.message}\nApprove this exact ${intent.side} ${intent.market} limit ${intent.price.toString()} quantity ${intent.quantity.toString()}? [y/N] `,
        );
        rl.close();
        return a.trim().toLowerCase() === 'y';
      };
      try {
        const r = await runOneshot({
          venue,
          policy: ONESHOT_POLICY,
          journalPath: `${base}.jsonl`,
          signer: privateKeyToAccount(signerKey),
          now: () => (parsed.sim ? clock : nowSec()),
          wait: (sec) => {
            if (parsed.sim) {
              clock += sec;
              return Promise.resolve();
            }
            return new Promise((res) => setTimeout(res, sec * 1000));
          },
          log,
          approve: exact,
          chainId: TOKYO_TESTNET.chainId,
          onChainStop: onChainStopFlag,
          // The local stop is not passed in. runOneshot and the engine read the kill journals through the ledger.
          ledger,
          side: parsed.side,
          offsetBps: parsed.offsetBps,
        });
        log(`oneshot ${r.phase} sent=${String(r.orderSent)} flat=${String(r.flatConfirmed)}`);
        for (const reason of r.reasons) log(reason);
        const done =
          r.flatConfirmed &&
          !r.submitUnknown &&
          (r.phase === 'declined' || r.phase === 'size' || r.phase === 'sent');
        if (!done) process.exitCode = 2;
      } finally {
        await venue.close();
      }
      return;
    }
    default:
      log(
        usageWithVenues(
          'usage: claw-guard <doctor|demo --sim|demo --live|fill --sim|fill --live|oneshot --sim|--live --side long|short --offset-bps N|guard-state status|init|pause|resume|verify <journal>|trace <journal>|rest --sim|rest --live|session --sim|session --live|kill|stop|rearm <journal>|watch [--react]|report <summary.json>> [--policy file] [--env file] [--yes]',
          process.env,
        ),
      );
  }
}

main()
  .then(() => process.exit(process.exitCode ?? 0))
  .catch((e: unknown) => {
    process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n`);
    process.exit(1);
  });
