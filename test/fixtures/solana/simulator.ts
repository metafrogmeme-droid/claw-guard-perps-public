// An in-memory node that can also simulate, for the pre-send simulation tests: the fixture RPC plus the
// simulateTransaction read, answered from a script. Nothing here touches a network or holds a key.
import type { SimulationResult, TransactionSimulator } from '../../../src/chain/solana/rpc.js';
import { FakeRpc, VELOCITY } from './rpc.js';

/** A run the node finished without an error. */
export const CLEAN_RUN: SimulationResult = {
  logs: [
    `Program ${VELOCITY} invoke [1]`,
    'Program log: Instruction: CancelOrder',
    `Program ${VELOCITY} consumed 41234 of 200000 compute units`,
    `Program ${VELOCITY} success`,
  ],
  unitsConsumed: 41_234,
};

/**
 * A run the program ended with a custom error, in the shape a node reports one. The error name and number are
 * made up for the test (6010 is 0x177a); they are not read from the Velocity program.
 */
export const FAILED_RUN: SimulationResult = {
  error: '{"InstructionError":[0,{"Custom":6010}]}',
  logs: [
    `Program ${VELOCITY} invoke [1]`,
    'Program log: Instruction: PlacePerpOrder',
    'Program log: AnchorError occurred. Error Code: InsufficientCollateral. Error Number: 6010.',
    `Program ${VELOCITY} consumed 18220 of 200000 compute units`,
    `Program ${VELOCITY} failed: custom program error: 0x177a`,
  ],
  unitsConsumed: 18_220,
};

export class SimulatingRpc extends FakeRpc implements TransactionSimulator {
  /** What the next simulations answer, in order. An Error is a call that fails. */
  script: (SimulationResult | Error)[] = [];
  /** What a simulation answers once the script is used up. */
  otherwise: SimulationResult | Error = CLEAN_RUN;
  /** Every wire transaction handed in for simulation. */
  readonly simulated: Uint8Array[] = [];

  simulateTransaction(wire: Uint8Array): Promise<SimulationResult> {
    this.calls.push('simulateTransaction');
    this.simulated.push(wire);
    const next = this.script.shift() ?? this.otherwise;
    return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
  }
}
