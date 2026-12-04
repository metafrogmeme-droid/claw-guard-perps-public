// The one place that signs a Solana transaction. It takes message bytes and the expectation they were built
// for, and signs only after, in this order: the flag is on, the transaction guard passes on those exact
// bytes, the expectation names this key as the delegate, the node is on devnet, the node has been asked to
// run those same bytes (when a simulator is given: src/chain/solana/simulation.ts), and the owner says yes.
// Then it signs that same buffer and sends it. There is no method here that signs arbitrary bytes, so a
// signed-message (off-chain) order cannot be produced.
//
// The simulation comes before the owner is asked. Without a clean run:
//   an order that can open or add, or a change to a resting order, is a refusal with a rule code. Nobody is
//     asked about it and nothing is signed.
//   an exit (a cancel, a reduce-only order) is not held back. The owner is asked as for any signature, and
//     the request says that the node did not run the bytes cleanly. Whatever comes of it, the result carries
//     that note.
// What an exit is comes from the expectation the guard has just checked against the bytes, so it is the bytes
// that say it and not the caller.
//
// After the signature. A signed transaction can land whatever the node answered to the send, and for as long
// as its blockhash is valid. So nothing here throws once a signature exists: the result always carries the
// signature, computed from the bytes signed here and not taken from the node's answer, and a send the node did
// not take is reported next to it. A status read that fails counts as a read that saw nothing.
import { encodeBase58 } from './base58.js';
import type { Env } from './flag.js';
import { requireSolana } from './flag.js';
import { encodeTransaction } from './message.js';
import { requireDevnet } from './network.js';
import type { SignatureStatus, SolanaRpc, TransactionSimulator } from './rpc.js';
import type { DelegateSigner } from './signer.js';
import {
  checkSimulation,
  isExit,
  simulateMessage,
  simulationLine,
  type SimulationCode,
} from './simulation.js';
import { guardTransaction, type GuardExpectation } from './txguard.js';
import type { SendResult, SimulationNote, VelocitySender } from './velocity-ports.js';

export interface ConfirmRequest {
  /** A plain description of the order, for the prompt. */
  readonly what: string;
  readonly expectation: GuardExpectation;
  readonly message: Uint8Array;
  /**
   * Set when the owner is asked about an exit the node did not run cleanly: the code, the verdict wording for
   * it ("Needs your OK: <code>") and, in one line, what the node said. Whoever asks must show it. Absent
   * after a clean run and when there is no simulator.
   */
  readonly simulation?: {
    readonly code: SimulationCode;
    readonly message: string;
    readonly detail: string;
  };
}

/** Asked before every signature. Anything but true means no signature. */
export type Confirm = (request: ConfirmRequest) => Promise<boolean>;

export interface GuardedSenderOptions {
  readonly env: Env;
  readonly rpc: SolanaRpc;
  /**
   * Runs the bytes without sending them. When given, every transaction is simulated before the owner is asked.
   * Without a clean run nothing but an exit is signed, and an exit only with the owner's yes to a request that
   * says so. It should be the node `rpc` talks to: that is the one whose cluster is checked first. The live
   * command always gives one (src/cli/solana.ts).
   */
  readonly simulator?: TransactionSimulator;
  readonly signer: DelegateSigner;
  readonly confirm: Confirm;
  /** Told, in one line, what the node said about each simulation. For the terminal; no result depends on it. */
  readonly note?: (line: string) => void;
  /** Status reads before a send counts as not confirmed. Default 30. */
  readonly attempts?: number;
  /** Wait between status reads, ms. Default 1000. */
  readonly waitMs?: number;
  /**
   * Failed status reads in a row before the wait is given up. Default 3: a node that does not answer would
   * otherwise cost one request timeout per status read.
   */
  readonly maxReadFailures?: number;
  readonly sleep?: (ms: number) => Promise<void>;
}

const msg = (e: unknown): string => (e instanceof Error ? e.message : String(e));
/** A node's answer is text from outside: keep what goes into a result short. */
const brief = (text: string): string => (text.length > 120 ? `${text.slice(0, 120)}...` : text);
/** Pass a line to the operator's note. A note that cannot be written must not change what is signed. */
const tell = (note: ((line: string) => void) | undefined, line: string): void => {
  try {
    note?.(line);
  } catch {
    // the result of the check stands without the note
  }
};

export class GuardedSender implements VelocitySender {
  readonly address: string;

  constructor(private readonly o: GuardedSenderOptions) {
    requireSolana(o.env);
    this.address = o.signer.address;
  }

  latestBlockhash(): Promise<string> {
    return this.o.rpc.getLatestBlockhash();
  }

  async signAndSend(message: Uint8Array, expectation: GuardExpectation, what: string): Promise<SendResult> {
    // Set below when an exit goes on without a clean simulation. Every result from then on carries it.
    let simulation: SimulationNote | undefined;
    const noted = (): { simulation?: SimulationNote } => (simulation === undefined ? {} : { simulation });
    const no = (reason: string): SendResult => ({ sent: false, reason, ...noted() });
    const guard = guardTransaction(message, expectation);
    if (!guard.ok) return no(guard.message);
    if (expectation.accounts.delegate !== this.address) {
      return no('the transaction was built for another delegate key than the one loaded');
    }
    try {
      await requireDevnet(this.o.rpc);
    } catch (e) {
      return no(msg(e));
    }
    let request: ConfirmRequest = { what, expectation, message };
    if (this.o.simulator !== undefined) {
      // The same buffer that is signed below, behind an empty signature. The guard passed above, so the
      // action in the expectation is what the bytes hold: an exit is read from them.
      const check = checkSimulation(
        await simulateMessage(this.o.simulator, message),
        isExit(expectation.action),
      );
      tell(this.o.note, simulationLine(check));
      // Without a clean run: no prompt, unless it is an exit.
      if (check.verdict === 'blocked') return { sent: false, reason: check.message, code: check.code };
      if (check.verdict === 'needs_ok') {
        const { code, message: wording, detail } = check;
        simulation = { code, message: wording };
        request = { ...request, simulation: { code, message: wording, detail } };
      }
    }
    let yes: boolean;
    try {
      yes = await this.o.confirm(request);
    } catch (e) {
      return no(`not confirmed: ${msg(e)}`);
    }
    if (!yes) return no('not confirmed by the owner; nothing was signed');
    let wire: Uint8Array;
    let signature: string;
    try {
      const signed = this.o.signer.sign(message);
      wire = encodeTransaction(signed, message);
      signature = encodeBase58(signed);
    } catch (e) {
      return no(`could not sign: ${msg(e)}; nothing was sent`);
    }
    // A signature exists from here on, so nothing below throws.
    let echoed: string;
    try {
      echoed = await this.o.rpc.sendTransaction(wire);
    } catch (e) {
      return { sent: true, signature, sendError: msg(e), ...noted() };
    }
    if (echoed !== signature) {
      return {
        sent: true,
        signature,
        sendError: `the node answered with another signature: ${brief(echoed)}`,
        ...noted(),
      };
    }
    return { sent: true, signature, ...noted() };
  }

  async confirm(signature: string): Promise<{ ok: boolean; error?: string }> {
    const attempts = this.o.attempts ?? 30;
    const giveUpAfter = this.o.maxReadFailures ?? 3;
    const wait = this.o.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
    let failed = 0;
    let failedInARow = 0;
    let lastReadError = '';
    for (let i = 0; i < attempts; i++) {
      let status: SignatureStatus | undefined;
      try {
        status = await this.o.rpc.getSignatureStatus(signature);
        failedInARow = 0;
      } catch (e) {
        // The read saw nothing. It says nothing about the transaction, which may be in flight.
        failed += 1;
        failedInARow += 1;
        lastReadError = msg(e);
        if (failedInARow >= giveUpAfter) {
          return {
            ok: false,
            error: `gave up after ${String(failedInARow)} status reads failed in a row (${lastReadError}); it may still land`,
          };
        }
      }
      if (status?.error !== undefined)
        return { ok: false, error: `the transaction failed on chain: ${status.error}` };
      if (status?.confirmed === true) return { ok: true };
      await wait(this.o.waitMs ?? 1000);
    }
    const reads = `not confirmed after ${String(attempts)} status reads`;
    return {
      ok: false,
      error:
        failed === 0
          ? `${reads}; it may still land`
          : `${reads}, ${String(failed)} of them failed (last: ${lastReadError}); it may still land`,
    };
  }
}
