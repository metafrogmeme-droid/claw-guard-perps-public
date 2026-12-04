// The pre-send simulation check: what the node says about running the exact bytes, asked before the owner is
// asked and before anything is signed.
//
// A Solana node can run a transaction against its own state without sending it (simulateTransaction, a read).
// The node does the same on its own when a transaction is sent (preflight), but by then the signature exists.
// Asking first puts that answer in front of the signature: an order that can open or add, and that the node
// says would fail, is never signed, and the owner is not asked about it. An exit is treated differently (below).
//
// What is run: the message that would be signed, byte for byte, behind one all-zero signature. The node is
// told not to check the signature and to keep the blockhash as written. Nothing here signs or sends.
//
// Codes (the message is one of the three verdict wordings):
//   TX_NOT_SIMULATED      the simulation could not be run, or its answer could not be read: the node did not
//                         answer, refused the request, or answered with something else than a result
//   TX_SIMULATION_FAILED  the node ran the bytes and the run ended in an error
//
// What the codes do depends on what the transaction is:
//   an exit (a cancel, or an order marked reduce-only)  -> "Needs your OK: <code>". It is not held back: the
//       owner is asked, with the code, and the result carries the wording whether it is signed or not.
//   anything else (an order that can open or add, a change to a resting order)  -> "Blocked by your rule:
//       <code>". Nobody is asked and nothing is signed.
// An exit is there to take risk off: a cancel removes a resting order, and a reduce-only order is one the
// program is expected not to let open or add (as Drift v2 does; not run against the devnet program). If exits
// were held back too, a node that cannot simulate (a rate limit, an outage) would stop every cancel and every
// reduce, and this tool could no longer act on the account.
//
// What a clean run does not show: that the transaction still passes when it lands (the account and the prices
// move on), that the order rests or fills, or that the node tells the truth. It is one more check before the
// signature, next to the transaction guard and not in its place.
import { ALLOWED_MESSAGE, verdictMessage } from '../../gate/codes.js';
import { encodeTransaction } from './message.js';
import type { SimulationResult, TransactionSimulator } from './rpc.js';
import type { ExpectedAction } from './txguard.js';

/**
 * Codes the check can fire. They block, except on an exit, where they need the owner's OK. They are a list
 * of their own, next to the guard's TX_CODES.
 */
export const SIMULATION_CODES = ['TX_NOT_SIMULATED', 'TX_SIMULATION_FAILED'] as const;

export type SimulationCode = (typeof SIMULATION_CODES)[number];

/** What came of asking a node to run the bytes: its answer, or why there is none. */
export type SimulationOutcome =
  { readonly ran: true; readonly result: SimulationResult } | { readonly ran: false; readonly error: string };

export type SimulationCheck =
  | {
      /** The node ran the bytes without an error. */
      readonly verdict: 'allowed';
      /** One of the three verdict wordings. */
      readonly message: string;
      /** Compute units of the run, when the node gave them. */
      readonly unitsConsumed?: number;
    }
  | {
      /**
       * No clean run. `blocked`: the transaction stops here. `needs_ok`: it is an exit and goes on to the
       * owner, who is shown the code.
       */
      readonly verdict: 'blocked' | 'needs_ok';
      readonly code: SimulationCode;
      /** One of the three verdict wordings: the code and nothing from the node. */
      readonly message: string;
      /** Why, in this tool's words, with the node's own text cut short. One line. It is not part of the message. */
      readonly detail: string;
    };

/**
 * Whether a transaction is an exit: a cancel, or an order marked reduce-only. Called with the action of an
 * expectation the transaction guard has passed, it is a statement about the bytes: the guard checks the kind
 * of instruction and the reduce-only mark in them. A change to a resting order is not an exit, whatever it
 * sets: it can also raise the size or the price.
 */
export function isExit(action: ExpectedAction): boolean {
  return action.kind === 'cancel' || (action.kind === 'place' && action.order.reduceOnly);
}

/** The longest piece of a node's text that is passed on. */
const MAX_OUTSIDE_TEXT = 160;
const PROGRAM_LOG = 'Program log: ';

/**
 * Text from a node, made fit for one line of output: printable ASCII only, runs of anything else as one space,
 * cut at `max` characters. A node's answer is text from outside, and it can hold anything.
 */
export function outsideText(text: string, max = MAX_OUTSIDE_TEXT): string {
  const line = text.replace(/[^\x21-\x7e]+/g, ' ').trim();
  return line.length > max ? `${line.slice(0, max)}...` : line;
}

/**
 * Decide about one simulation outcome. Pure, and it never throws. `exit` says that the transaction is an exit
 * (see isExit); left out, a transaction without a clean run is held back.
 */
export function checkSimulation(outcome: SimulationOutcome, exit = false): SimulationCheck {
  const unclean = (code: SimulationCode, detail: string): SimulationCheck => {
    const verdict = exit ? 'needs_ok' : 'blocked';
    return { verdict, code, message: verdictMessage(verdict, [code]), detail };
  };
  if (!outcome.ran) {
    return unclean('TX_NOT_SIMULATED', `the simulation could not be run: ${outsideText(outcome.error)}`);
  }
  const { error, logs, unitsConsumed } = outcome.result;
  if (error === undefined) {
    return {
      verdict: 'allowed',
      message: ALLOWED_MESSAGE,
      ...(unitsConsumed === undefined ? {} : { unitsConsumed }),
    };
  }
  // The program's own last line says more than the runtime's closing line, which repeats the error.
  const last = logs.findLast((l) => l.startsWith(PROGRAM_LOG)) ?? logs.at(-1);
  return unclean(
    'TX_SIMULATION_FAILED',
    `the node says the transaction would fail: ${outsideText(error)}${
      last === undefined ? '' : `; last log line: ${outsideText(last)}`
    }`,
  );
}

/**
 * One line for the operator about what the node said. It is a note, not a verdict: none of the three wordings
 * is in it, and no result depends on it.
 */
export function simulationLine(check: SimulationCheck): string {
  switch (check.verdict) {
    case 'allowed': {
      const units =
        check.unitsConsumed === undefined ? '' : ` (${String(check.unitsConsumed)} compute units)`;
      return `the node ran these bytes without an error${units}; nothing is signed yet`;
    }
    case 'needs_ok':
      return `${check.code}: ${check.detail}; a cancel or a reduce-only order is not held back, so you are asked next; nothing is signed yet`;
    case 'blocked':
      return `${check.code}: ${check.detail}; nothing was signed`;
  }
}

const NO_SIGNATURE = new Uint8Array(64);

/** The wire transaction that is simulated: `message` behind one all-zero signature. */
export function unsignedWire(message: Uint8Array): Uint8Array {
  return encodeTransaction(NO_SIGNATURE, message);
}

/** Ask the node to run `message`. It does not throw: a call that fails is an outcome with the reason. */
export async function simulateMessage(
  simulator: TransactionSimulator,
  message: Uint8Array,
): Promise<SimulationOutcome> {
  try {
    return { ran: true, result: await simulator.simulateTransaction(unsignedWire(message)) };
  } catch (e) {
    return { ran: false, error: e instanceof Error ? e.message : String(e) };
  }
}
