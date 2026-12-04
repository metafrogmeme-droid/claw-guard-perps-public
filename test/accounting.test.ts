import { describe, expect, it } from 'vitest';

import { CLOSE_OUT_AGENT, tallyJournal, type CountableReceipt } from '../src/cli/accounting.js';

const decision = (hash: string, agent: string, verdict: string, codes: string[] = []): CountableReceipt => ({
  hash,
  kind: 'decision',
  data: { intent: { agent }, verdict, codes, ownerOk: false },
});

const place = (parent: string, ok: boolean, filled: string): CountableReceipt => ({
  hash: `e-${parent}`,
  kind: 'execution',
  data: { action: 'place', decision: parent, ok, filled },
});

describe('journal tally', () => {
  it('counts a skew block the in-loop counter missed, and keeps close-out apart', () => {
    // 6 Nov shape: summary had blocked 0; the journal had one skew MARK_STALE plus a close-out reduce
    const books = tallyJournal([
      decision('q1', 'skew-maker', 'allowed'),
      place('q1', true, '0'),
      decision('q2', 'skew-maker', 'blocked', ['MARK_STALE', 'VENUE_UNPRICEABLE']),
      decision('c1', CLOSE_OUT_AGENT, 'allowed'),
      place('c1', true, '4700000000000000'),
    ]);
    expect(books.session).toMatchObject({
      allowed: 1,
      blocked: 1,
      sent: 1,
      accepted: 1,
      withFill: 0,
    });
    expect(books.session.blockedCodes).toEqual({ MARK_STALE: 1, VENUE_UNPRICEABLE: 1 });
    expect(books.closeOut).toMatchObject({ allowed: 1, blocked: 0, accepted: 1, withFill: 1 });
  });

  it('counts five journal blocks when three are probes and two are skew', () => {
    const rows: CountableReceipt[] = [
      decision('p1', 'scripted-agent', 'blocked', ['MARKET_NOT_ALLOWED']),
      decision('p2', 'scripted-agent', 'blocked', ['QTY_BELOW_MIN']),
      decision('p3', 'scripted-agent', 'blocked', ['PRICE_FAR_FROM_MARK']),
      decision('s1', 'skew-maker', 'blocked', ['MARK_STALE']),
      decision('s2', 'skew-maker', 'blocked', ['MARK_STALE']),
      decision('ok', 'skew-maker', 'allowed'),
      place('ok', true, '0'),
    ];
    const books = tallyJournal(rows);
    expect(books.session.blocked).toBe(5);
    expect(books.session.blockedCodes['MARK_STALE']).toBe(2);
    expect(books.session.accepted).toBe(1);
    expect(books.session.withFill).toBe(0);
  });

  it('does not treat a zero fill as a fill, and does not count a cancel as a place', () => {
    const books = tallyJournal([
      decision('a', 'band-maker', 'allowed'),
      place('a', true, '0'),
      { hash: 'x', kind: 'execution', data: { action: 'cancel', ok: true, filled: '1' } },
      decision('n', 'band-maker', 'needs_ok'),
    ]);
    expect(books.session).toMatchObject({ allowed: 1, needsOk: 1, sent: 1, accepted: 1, withFill: 0 });
  });

  it('reads a numeric fill and ignores a non-numeric one', () => {
    const books = tallyJournal([
      decision('a', 'skew-maker', 'needs_ok'),
      {
        ...decision('b', 'skew-maker', 'allowed'),
        data: { intent: { agent: 'skew-maker' }, verdict: 'allowed', codes: [], ownerOk: true },
      },
      { hash: 'eb', kind: 'execution', data: { action: 'place', decision: 'b', ok: true, filled: 4 } },
      {
        hash: 'ea',
        kind: 'execution',
        data: { action: 'place', decision: 'missing', ok: true, filled: 'nope' },
      },
    ]);
    expect(books.session.withFill).toBe(1);
    expect(books.session.ownerYes).toBe(0);
    expect(books.session.accepted).toBe(2);
  });
});
