// The pre-send simulation check as a pure function: what a node said about running a transaction goes in, one
// of the three verdict wordings comes out. Without a clean run an exit (a cancel, a reduce-only order) is not
// held back and needs the owner's OK; anything else is blocked. With it the two helpers around the call: the
// unsigned wire bytes that are simulated, and the call that never throws. No network, no key.
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { encodeTransaction } from '../src/chain/solana/message.js';
import type { SimulationResult } from '../src/chain/solana/rpc.js';
import {
  checkSimulation,
  isExit,
  outsideText,
  SIMULATION_CODES,
  simulateMessage,
  simulationLine,
  unsignedWire,
  type SimulationOutcome,
} from '../src/chain/solana/simulation.js';
import { TX_CODES, type ExpectedOrder } from '../src/chain/solana/txguard.js';
import { NO_CHANGES } from '../src/chain/solana/velocity-ix.js';
import { BLOCK_CODES, LIQ_BLOCK_CODES, LIQ_OK_CODES, OK_CODES } from '../src/gate/codes.js';
import { CLEAN_RUN, FAILED_RUN } from './fixtures/solana/simulator.js';
import { key } from './fixtures/solana/wire.js';

/** The three verdict wordings, with nothing after them. */
const WORDING =
  /^(Allowed: within your limits|Blocked by your rule: [A-Z_]+(, [A-Z_]+)*|Needs your OK: [A-Z_]+(, [A-Z_]+)*)$/;
/** One line of printable ASCII. */
const ONE_LINE = /^[\x20-\x7e]*$/;

const ran = (result: SimulationResult): SimulationOutcome => ({ ran: true, result });
const notRun = (error: string): SimulationOutcome => ({ ran: false, error });

describe('simulation check', () => {
  it('a run without an error passes, with the allowed wording', () => {
    expect(checkSimulation(ran(CLEAN_RUN))).toEqual({
      verdict: 'allowed',
      message: 'Allowed: within your limits',
      unitsConsumed: 41_234,
    });
    // a node that gives no unit count and no log lines still ran it without an error
    const bare = checkSimulation(ran({ logs: [] }));
    expect(bare).toEqual({ verdict: 'allowed', message: 'Allowed: within your limits' });
    expect('unitsConsumed' in bare).toBe(false);
  });

  it('a run that ends in an error blocks as TX_SIMULATION_FAILED', () => {
    const c = checkSimulation(ran(FAILED_RUN));
    if (c.verdict !== 'blocked') throw new Error('expected a block');
    expect(c.code).toBe('TX_SIMULATION_FAILED');
    expect(c.message).toBe('Blocked by your rule: TX_SIMULATION_FAILED');
    // the detail has the node's error and the program's own last line, not the runtime's closing line
    expect(c.detail).toContain('{"InstructionError":[0,{"Custom":6010}]}');
    expect(c.detail).toContain('Error Code: InsufficientCollateral');
    expect(c.detail).not.toContain('failed: custom program error');
    expect(Object.keys(c).sort()).toEqual(['code', 'detail', 'message', 'verdict']);
  });

  it('an error is an error whatever it looks like: an empty text, no log lines, log lines of another kind', () => {
    for (const result of [
      { error: '', logs: [] },
      { error: 'BlockhashNotFound', logs: [] },
      { error: 'AccountNotFound', logs: ['a line that is not a program log'] },
    ] satisfies SimulationResult[]) {
      const c = checkSimulation(ran(result));
      if (c.verdict !== 'blocked') throw new Error('expected a block');
      expect(c.code).toBe('TX_SIMULATION_FAILED');
      expect(c.message).toBe('Blocked by your rule: TX_SIMULATION_FAILED');
      expect(c.detail).toContain(result.error);
    }
    // with no program log line the last line of any kind is named
    const other = checkSimulation(ran({ error: 'AccountNotFound', logs: ['first', 'the last line'] }));
    expect(other.verdict === 'blocked' && other.detail).toContain('the last line');
  });

  it('a simulation that could not be run blocks as TX_NOT_SIMULATED', () => {
    const c = checkSimulation(notRun('simulateTransaction: HTTP 429'));
    if (c.verdict !== 'blocked') throw new Error('expected a block');
    expect(c.code).toBe('TX_NOT_SIMULATED');
    expect(c.message).toBe('Blocked by your rule: TX_NOT_SIMULATED');
    expect(c.detail).toContain('simulateTransaction: HTTP 429');
  });

  it('an exit is not held back: the same two codes, as a need for the OK of the owner', () => {
    const failed = checkSimulation(ran(FAILED_RUN), true);
    const blocked = checkSimulation(ran(FAILED_RUN));
    if (failed.verdict !== 'needs_ok' || blocked.verdict !== 'blocked') throw new Error('expected both');
    expect(failed).toEqual({
      verdict: 'needs_ok',
      code: 'TX_SIMULATION_FAILED',
      message: 'Needs your OK: TX_SIMULATION_FAILED',
      // what the node said is the same text as for a block: only the verdict and its wording differ
      detail: blocked.detail,
    });
    expect(failed.detail).toContain('{"InstructionError":[0,{"Custom":6010}]}');

    const down = checkSimulation(notRun('simulateTransaction: HTTP 429'), true);
    if (down.verdict !== 'needs_ok') throw new Error('expected a need for the OK');
    expect(down.code).toBe('TX_NOT_SIMULATED');
    expect(down.message).toBe('Needs your OK: TX_NOT_SIMULATED');
    expect(down.detail).toContain('simulateTransaction: HTTP 429');
    expect(Object.keys(down).sort()).toEqual(['code', 'detail', 'message', 'verdict']);
  });

  it('a clean run is the same for an exit: allowed, and no code', () => {
    expect(checkSimulation(ran(CLEAN_RUN), true)).toEqual(checkSimulation(ran(CLEAN_RUN)));
    expect(checkSimulation(ran({ logs: [] }), true)).toEqual({
      verdict: 'allowed',
      message: 'Allowed: within your limits',
    });
  });

  it('holds back unless it is told the transaction is an exit', () => {
    for (const outcome of [ran(FAILED_RUN), notRun('timeout')]) {
      expect(checkSimulation(outcome).verdict).toBe('blocked');
      expect(checkSimulation(outcome, false).verdict).toBe('blocked');
      expect(checkSimulation(outcome, true).verdict).toBe('needs_ok');
    }
  });

  it('has two codes of its own, apart from every other rule code', () => {
    expect(SIMULATION_CODES).toEqual(['TX_NOT_SIMULATED', 'TX_SIMULATION_FAILED']);
    const others: readonly string[] = [
      ...TX_CODES,
      ...BLOCK_CODES,
      ...OK_CODES,
      ...LIQ_BLOCK_CODES,
      ...LIQ_OK_CODES,
    ];
    for (const code of SIMULATION_CODES) expect(others).not.toContain(code);
  });

  const outcomes: fc.Arbitrary<SimulationOutcome> = fc.oneof(
    fc.record({ ran: fc.constant(false as const), error: fc.string({ unit: 'binary', maxLength: 600 }) }),
    fc.record({
      ran: fc.constant(true as const),
      result: fc.record(
        {
          error: fc.string({ unit: 'binary', maxLength: 600 }),
          logs: fc.array(fc.string({ unit: 'binary', maxLength: 600 }), { maxLength: 6 }),
          unitsConsumed: fc.nat(),
        },
        { requiredKeys: ['logs'] },
      ),
    }),
  );

  it('whatever the node sends, the message is one of the three wordings and nothing else (property)', () => {
    fc.assert(
      fc.property(outcomes, fc.boolean(), (outcome, exit) => {
        const c = checkSimulation(outcome, exit);
        expect(c.message).toMatch(WORDING);
        // allowed only when the node ran the bytes and reported no error; otherwise the kind decides
        const clean = outcome.ran && outcome.result.error === undefined;
        const code = outcome.ran ? 'TX_SIMULATION_FAILED' : 'TX_NOT_SIMULATED';
        expect(c.verdict).toBe(clean ? 'allowed' : exit ? 'needs_ok' : 'blocked');
        expect(c.message).toBe(
          clean
            ? 'Allowed: within your limits'
            : exit
              ? `Needs your OK: ${code}`
              : `Blocked by your rule: ${code}`,
        );
        if (c.verdict !== 'allowed') {
          expect(c.code).toBe(code);
          // the node's text is kept to one short printable line, and out of the message
          expect(c.detail).toMatch(ONE_LINE);
          expect(c.detail.length).toBeLessThanOrEqual(420);
        }
        expect(simulationLine(c)).toMatch(ONE_LINE);
      }),
      { numRuns: 500 },
    );
  });
});

describe('which transactions are exits', () => {
  const order: ExpectedOrder = {
    marketIndex: 0,
    direction: 'short',
    baseAssetAmount: 1_000_000_000n,
    price: 99_000_000n,
    reduceOnly: false,
    postOnly: false,
    maxTs: null,
  };

  it('a cancel, and an order marked reduce-only', () => {
    expect(isExit({ kind: 'cancel', orderId: 7 })).toBe(true);
    expect(isExit({ kind: 'place', order: { ...order, reduceOnly: true } })).toBe(true);
    expect(isExit({ kind: 'place', order: { ...order, reduceOnly: true, direction: 'long' } })).toBe(true);
  });

  it('nothing else: an order that can open or add, and any change to a resting order', () => {
    expect(isExit({ kind: 'place', order })).toBe(false);
    expect(isExit({ kind: 'place', order: { ...order, postOnly: true } })).toBe(false);
    expect(isExit({ kind: 'modify', orderId: 7, changes: {} })).toBe(false);
    // a change can also raise the size or the price: it is not read as an exit, whatever else it sets
    expect(isExit({ kind: 'modify', orderId: 7, changes: { ...NO_CHANGES, reduceOnly: true } })).toBe(false);
  });

  it('for an order it is the reduce-only mark and nothing else (property)', () => {
    fc.assert(
      fc.property(
        fc.record({
          marketIndex: fc.nat(65_535),
          direction: fc.constantFrom('long' as const, 'short' as const),
          baseAssetAmount: fc.bigInt({ min: 1n, max: 2n ** 63n }),
          price: fc.bigInt({ min: 1n, max: 2n ** 63n }),
          reduceOnly: fc.boolean(),
          postOnly: fc.boolean(),
          maxTs: fc.option(fc.bigInt({ min: 0n, max: 2n ** 62n }), { nil: null }),
        }),
        (placed) => {
          expect(isExit({ kind: 'place', order: placed })).toBe(placed.reduceOnly);
        },
      ),
      { numRuns: 200 },
    );
  });
});

describe('the line for the terminal', () => {
  const verdict = /Allowed: within your limits|Blocked by your rule|Needs your OK/;

  it('says that the node ran the bytes, with the unit count when there is one', () => {
    const line = simulationLine(checkSimulation(ran(CLEAN_RUN)));
    expect(line).toContain('without an error');
    expect(line).toContain('41234 compute units');
    expect(line).toContain('nothing is signed yet');
    const bare = simulationLine(checkSimulation(ran({ logs: [] })));
    expect(bare).toContain('without an error');
    expect(bare).not.toContain('compute units');
  });

  it('names the code and what the node said when the check blocks, and that nothing was signed', () => {
    const failed = simulationLine(checkSimulation(ran(FAILED_RUN)));
    expect(failed.startsWith('TX_SIMULATION_FAILED: ')).toBe(true);
    expect(failed).toContain('{"InstructionError":[0,{"Custom":6010}]}');
    expect(failed).toContain('nothing was signed');
    const down = simulationLine(checkSimulation(notRun('simulateTransaction: HTTP 503')));
    expect(down.startsWith('TX_NOT_SIMULATED: ')).toBe(true);
    expect(down).toContain('HTTP 503');
    expect(down).toContain('nothing was signed');
  });

  it('for an exit that goes on it says so: not held back, and nothing signed yet', () => {
    const failed = simulationLine(checkSimulation(ran(FAILED_RUN), true));
    expect(failed.startsWith('TX_SIMULATION_FAILED: ')).toBe(true);
    expect(failed).toContain('{"InstructionError":[0,{"Custom":6010}]}');
    expect(failed).toContain('not held back');
    expect(failed).toContain('nothing is signed yet');
    expect(failed).not.toContain('nothing was signed');
    const down = simulationLine(checkSimulation(notRun('simulateTransaction: HTTP 503'), true));
    expect(down.startsWith('TX_NOT_SIMULATED: ')).toBe(true);
    expect(down).toContain('HTTP 503');
    expect(down).toContain('not held back');
    // and the line of a block does not say it goes on
    expect(simulationLine(checkSimulation(ran(FAILED_RUN)))).not.toContain('not held back');
  });

  it('is a note, not a verdict: none of the three wordings is in it', () => {
    for (const outcome of [ran(CLEAN_RUN), ran(FAILED_RUN), notRun('timeout')]) {
      expect(simulationLine(checkSimulation(outcome))).not.toMatch(verdict);
      expect(simulationLine(checkSimulation(outcome, true))).not.toMatch(verdict);
    }
  });
});

describe('text from a node', () => {
  it('is kept to one printable line and cut short', () => {
    expect(outsideText('one\ntwo\r\n\tthree')).toBe('one two three');
    expect(outsideText('  padded   out  ')).toBe('padded out');
    // terminal control sequences and anything outside printable ASCII do not get through
    expect(outsideText('red \u001b[31malert\u0007 é中')).toBe('red [31malert');
    expect(outsideText('')).toBe('');
    const long = outsideText('x'.repeat(5000));
    expect(long.length).toBeLessThan(200);
    expect(long.endsWith('...')).toBe(true);
    expect(outsideText('x'.repeat(50), 10)).toBe(`${'x'.repeat(10)}...`);
  });
});

describe('the bytes that are simulated', () => {
  it('are the message behind one all-zero signature', () => {
    const message = key('a message');
    const wire = unsignedWire(message);
    expect(wire).toHaveLength(1 + 64 + message.length);
    expect(wire[0]).toBe(1);
    expect([...wire.subarray(1, 65)]).toEqual(Array.from({ length: 64 }, () => 0));
    expect(Buffer.from(wire.subarray(65)).equals(Buffer.from(message))).toBe(true);
    // the same layout a signed transaction has, with the signature left empty
    expect(wire).toEqual(encodeTransaction(new Uint8Array(64), message));
  });

  it('carry every message byte unchanged, and leave the message as it was (property)', () => {
    fc.assert(
      fc.property(fc.uint8Array({ minLength: 0, maxLength: 400 }), (message) => {
        const before = Uint8Array.from(message);
        const wire = unsignedWire(message);
        expect(Buffer.from(wire.subarray(65)).equals(Buffer.from(before))).toBe(true);
        expect(wire.subarray(1, 65).every((b) => b === 0)).toBe(true);
        expect(Buffer.from(message).equals(Buffer.from(before))).toBe(true);
      }),
      { numRuns: 200 },
    );
  });
});

describe('asking for a simulation never throws', () => {
  const message = key('a message');

  it('hands the node the unsigned wire bytes and returns what it said', async () => {
    const seen: Uint8Array[] = [];
    const outcome = await simulateMessage(
      {
        simulateTransaction: (wire) => {
          seen.push(wire);
          return Promise.resolve(CLEAN_RUN);
        },
      },
      message,
    );
    expect(outcome).toEqual({ ran: true, result: CLEAN_RUN });
    expect(seen).toEqual([unsignedWire(message)]);
  });

  it('a call that fails, or a node object that throws, is an outcome with the reason', async () => {
    const rejecting = await simulateMessage(
      { simulateTransaction: () => Promise.reject(new Error('simulateTransaction: HTTP 429')) },
      message,
    );
    expect(rejecting).toEqual({ ran: false, error: 'simulateTransaction: HTTP 429' });
    const throwing = await simulateMessage(
      {
        simulateTransaction: () => {
          throw new Error('not connected');
        },
      },
      message,
    );
    expect(throwing).toEqual({ ran: false, error: 'not connected' });
    // a rejection that is not an Error
    const justText = 'just text' as unknown as Error;
    const odd = await simulateMessage({ simulateTransaction: () => Promise.reject(justText) }, message);
    expect(odd).toEqual({ ran: false, error: 'just text' });
  });
});
