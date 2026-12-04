// Who closed a position that went flat.
//
// A MarginBank PositionUpdated with newSize 0, or a snapshot where a market is flat again, is either our own
// close or something the venue did to the account. Our closes leave signed receipts: a place with a fill in
// that market, under a close-out or kill-switch header when a flatten sent it. The venue's closes leave rows in
// its indexer (SDK `listLiquidations`): a liquidation on the book, a backstop takeover, or an auto-deleveraging
// (ADL) leg. A somnia_watch push carries no tx hash, so a close is matched by market and time window.
//
// Order of evidence (classifyFlat):
//   1. Our own fill in that market inside the window: own_reduce, own_fill, close_out or kill_switch. It wins
//      over any venue row, so our own reduce or flatten is never labelled a liquidation or ADL.
//   2. A venue liquidation row for that pool inside the window: backstop_takeover, liquidation or adl.
//   3. One of our resting orders on the closing side disappeared without our cancel (the session knows this):
//      own_fill. Checked after the venue rows, because a liquidation also cancels the account's resting orders.
//   4. Nothing: external_flat. A failed or missing liquidation read also ends here. It never guesses ADL.
//
// Labels only: nothing here sends, cancels or trips anything.
import type { Receipt } from '../receipts/receipt.js';
import { sleep } from '../runtime/timeout.js';
import type { VenueLiquidation } from '../venue/types.js';

export const OWN_CLOSE_REASONS = ['own_reduce', 'own_fill', 'close_out', 'kill_switch'] as const;
export const EXTERNAL_CLOSE_REASONS = ['liquidation', 'backstop_takeover', 'adl', 'external_flat'] as const;
export type OwnCloseReason = (typeof OWN_CLOSE_REASONS)[number];
export type ExternalCloseReason = (typeof EXTERNAL_CLOSE_REASONS)[number];
export type CloseReason = OwnCloseReason | ExternalCloseReason;

/** The indexer stages that can close one of the account's positions. Passed as `kinds` to listLiquidations. */
export const LIQUIDATION_KINDS = [
  'AccountLiquidated',
  'PositionLiquidated',
  'PositionTakenOver',
  'PositionTransferred',
  'AutoDeleveraged',
] as const;

const LABELS: Readonly<Record<CloseReason, string>> = {
  own_reduce: 'closed by our reduce order',
  own_fill: 'closed by a fill of our own order',
  close_out: 'closed at close-out',
  kill_switch: 'closed by the kill switch',
  liquidation: 'liquidated by the venue',
  backstop_takeover: 'taken over by the venue backstop (liquidation)',
  adl: 'auto-deleveraged by the venue (ADL)',
  external_flat: 'closed outside our orders (no own fill and no venue liquidation row found)',
};

export function closeLabel(reason: CloseReason): string {
  return LABELS[reason];
}

/** The side an order needs to close a signed position: a short closes a long. */
export function closingSide(position: bigint): 'long' | 'short' {
  return position > 0n ? 'short' : 'long';
}

/** One of our own fills, read from a journal. */
export interface OwnClose {
  readonly market: string;
  readonly side: 'long' | 'short';
  /** Unix seconds of the execution receipt. */
  readonly at: number;
  readonly reason: OwnCloseReason;
  readonly filled: bigint;
  readonly txHash?: string;
}

const rec = (v: unknown): Readonly<Record<string, unknown>> =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

const amount = (v: unknown): bigint => {
  if (typeof v === 'string' && /^\d+$/.test(v)) return BigInt(v);
  if (typeof v === 'bigint') return v;
  return 0n;
};

/** The reduces a flatten header planned: market -> the agent its reduce order carries. */
function headerReduces(r: Receipt): Map<string, unknown> {
  const reduces = r.data['reduces'];
  const out = new Map<string, unknown>();
  if (!Array.isArray(reduces)) return out;
  for (const x of reduces as unknown[]) {
    const m = rec(x)['market'];
    if (typeof m === 'string') out.set(m, rec(x)['agent']);
  }
  return out;
}

/**
 * Our fills in one journal whose execution receipt falls in [from, to]: a `place` that the venue accepted with
 * a fill above zero, linked to its decision for the market and side. A reduce that a flatten planned (its market
 * and agent are in the header's `reduces`) is labelled close_out (under a session_aborted header) or kill_switch
 * (under a kill_switch trip). Any other reduce-only order is own_reduce; one that was not reduce-only is own_fill.
 *
 * Pass the receipts of one journal in order: the flatten header is tracked along the chain.
 */
export function ownClosesFromReceipts(receipts: readonly Receipt[], from: number, to: number): OwnClose[] {
  const decisions = new Map<
    string,
    { intent: Readonly<Record<string, unknown>>; flatten?: OwnCloseReason }
  >();
  let header: { reason: OwnCloseReason; reduces: Map<string, unknown> } | undefined;
  const out: OwnClose[] = [];
  for (const r of receipts) {
    const action = r.data['action'];
    if (r.kind === 'kill_switch' && action === 'rearm') {
      header = undefined;
    } else if (r.kind === 'kill_switch' || r.kind === 'session_aborted') {
      header = { reason: r.kind === 'kill_switch' ? 'kill_switch' : 'close_out', reduces: headerReduces(r) };
    } else if (r.kind === 'decision') {
      const intent = rec(r.data['intent']);
      const market = intent['market'];
      // a reduce the flatten planned: same market and the flatten's own agent, so a later strategy order in
      // that market is not credited to an earlier close-out
      const fromFlatten =
        header !== undefined &&
        typeof market === 'string' &&
        header.reduces.has(market) &&
        intent['reduceOnly'] === true &&
        intent['agent'] === header.reduces.get(market)
          ? header.reason
          : undefined;
      decisions.set(r.hash, { intent, ...(fromFlatten === undefined ? {} : { flatten: fromFlatten }) });
    } else if (action === 'place' && r.data['ok'] === true) {
      // execution: the only kind left
      if (r.ts < from || r.ts > to) continue;
      const filled = amount(r.data['filled']);
      const link = r.data['decision'];
      const d = typeof link === 'string' ? decisions.get(link) : undefined;
      if (filled === 0n || d === undefined) continue;
      const market = d.intent['market'];
      const side = d.intent['side'];
      if (typeof market !== 'string' || (side !== 'long' && side !== 'short')) continue;
      const reason: OwnCloseReason =
        d.flatten ?? (d.intent['reduceOnly'] === true ? 'own_reduce' : 'own_fill');
      const tx = r.data['txHash'];
      out.push({
        market,
        side,
        at: r.ts,
        reason,
        filled,
        ...(typeof tx === 'string' ? { txHash: tx } : {}),
      });
    }
  }
  return out;
}

/** What a venue row set says about one flat, or undefined when no row matches it. */
export function venueReason(
  rows: readonly VenueLiquidation[],
  account: string,
  pool: string,
  from: number,
  to: number,
): { readonly reason: ExternalCloseReason; readonly rows: readonly VenueLiquidation[] } | undefined {
  const me = account.toLowerCase();
  const p = pool.toLowerCase();
  const kinds: readonly string[] = LIQUIDATION_KINDS;
  const hit = rows.filter(
    (r) =>
      kinds.includes(r.kind) &&
      r.timestamp >= from &&
      r.timestamp <= to &&
      (r.pool?.toLowerCase() === p || (r.pool === null && r.kind === 'AccountLiquidated')),
  );
  // We are the liquidated account: our position went to the book, to a backstop bidder, or through ADL.
  const mine = hit.filter((r) => r.account.toLowerCase() === me);
  if (mine.some((r) => r.kind === 'PositionTakenOver' || r.kind === 'PositionTransferred'))
    return { reason: 'backstop_takeover', rows: mine };
  if (mine.length > 0) return { reason: 'liquidation', rows: mine };
  // We are the profitable side an ADL leg was assigned to.
  const adl = hit.filter((r) => r.kind === 'AutoDeleveraged' && r.counterparty?.toLowerCase() === me);
  if (adl.length > 0) return { reason: 'adl', rows: adl };
  return undefined;
}

export interface FlatQuery {
  /** The account whose position went flat. */
  readonly account: string;
  readonly market: string;
  readonly pool: string;
  /** The window the close happened in, unix seconds. */
  readonly from: number;
  readonly to: number;
  /** The side an order needed to close it. Unknown: an own fill on either side counts. */
  readonly closingSide?: 'long' | 'short';
}

export interface FlatSources {
  /** Our own fills in [from, to], read again on every attempt (another process may still be writing them). */
  readonly own: (from: number, to: number) => readonly OwnClose[] | Promise<readonly OwnClose[]>;
  /** True when one of our resting orders in that market on the closing side is gone and we did not cancel it. */
  readonly weakOwn?: boolean;
  /** The venue's liquidation rows for the account. Omitted: the venue cannot list them. */
  readonly liquidations?: () => Promise<readonly VenueLiquidation[]>;
}

export interface ClassifyOptions {
  /** Venue reads before giving up on a lagging indexer, when there is no own evidence at all. Default 1. */
  readonly attempts?: number;
  /** Wait between those reads, ms. Default 0. */
  readonly waitMs?: number;
  /** Added on both sides of the window: receipt, push and block clocks differ. Default 30 s. */
  readonly slackSec?: number;
  readonly sleep?: (ms: number) => Promise<void>;
}

export type CloseEvidence = Readonly<Record<string, string | number | readonly string[]>>;

interface FlatBase {
  readonly market: string;
  readonly pool: string;
  readonly label: string;
  readonly from: number;
  readonly to: number;
  readonly evidence: CloseEvidence;
}

export interface OwnFlat extends FlatBase {
  readonly external: false;
  readonly reason: OwnCloseReason;
}

export interface ExternalFlat extends FlatBase {
  readonly external: true;
  readonly reason: ExternalCloseReason;
}

export type FlatClassification = OwnFlat | ExternalFlat;

const msg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** Close-out and kill switch first: they name the flatten that sent the fill. */
const OWN_RANK: Readonly<Record<OwnCloseReason, number>> = {
  kill_switch: 0,
  close_out: 1,
  own_reduce: 2,
  own_fill: 3,
};

function pickOwn(q: FlatQuery, own: readonly OwnClose[]): OwnClose | undefined {
  const mine = own.filter(
    (o) => o.market === q.market && (q.closingSide === undefined || o.side === q.closingSide),
  );
  return mine.sort((a, b) => OWN_RANK[a.reason] - OWN_RANK[b.reason] || b.at - a.at)[0];
}

/** Classify one flat. Never throws: a failed read is evidence of nothing and ends in external_flat. */
export async function classifyFlat(
  q: FlatQuery,
  src: FlatSources,
  o: ClassifyOptions = {},
): Promise<FlatClassification> {
  const slack = o.slackSec ?? 30;
  const attempts = Math.max(1, o.attempts ?? 1);
  const from = q.from - slack;
  const to = q.to + slack;
  const base = { market: q.market, pool: q.pool, from: q.from, to: q.to };
  let ownReadError: string | undefined;
  let readError: string | undefined;
  const readOwn = async (): Promise<OwnFlat | undefined> => {
    let own: readonly OwnClose[];
    try {
      own = await src.own(from, to);
    } catch (e) {
      ownReadError = msg(e);
      return undefined;
    }
    const hit = pickOwn(q, own);
    if (hit === undefined) return undefined;
    return {
      ...base,
      external: false,
      reason: hit.reason,
      label: closeLabel(hit.reason),
      evidence: {
        ownAt: hit.at,
        filled: hit.filled.toString(),
        ...(hit.txHash === undefined ? {} : { ownTxHash: hit.txHash }),
      },
    };
  };
  let reads = 0;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const own = await readOwn();
    if (own !== undefined) return own;
    if (src.liquidations !== undefined) {
      try {
        const rows = await src.liquidations();
        reads += 1;
        const v = venueReason(rows, q.account, q.pool, from, to);
        if (v !== undefined) {
          const first = v.rows[0];
          // the other side: on an ADL leg assigned to us that is the bankrupt account, else the bidder or peer
          const cp =
            v.reason === 'adl'
              ? first?.account
              : v.rows.map((r) => r.counterparty).find((c): c is string => c !== null);
          return {
            ...base,
            external: true,
            reason: v.reason,
            label: closeLabel(v.reason),
            evidence: {
              kinds: [...new Set(v.rows.map((r) => r.kind))],
              rows: v.rows.length,
              ...(first === undefined ? {} : { venueTxHash: first.txHash, venueAt: first.timestamp }),
              ...(cp === undefined ? {} : { counterparty: cp }),
            },
          };
        }
        readError = undefined;
      } catch (e) {
        readError = msg(e);
      }
    }
    // a lagging indexer is only worth waiting for when nothing else explains the flat
    if (src.weakOwn === true || src.liquidations === undefined || attempt === attempts) break;
    await (o.sleep ?? sleep)(o.waitMs ?? 0);
  }
  const notes = {
    reads,
    ...(readError === undefined ? {} : { readError }),
    ...(ownReadError === undefined ? {} : { ownReadError }),
  };
  if (src.weakOwn === true) {
    return {
      ...base,
      external: false,
      reason: 'own_fill',
      label: closeLabel('own_fill'),
      evidence: {
        note: 'one of our resting orders on the closing side is gone without our cancel',
        ...notes,
      },
    };
  }
  return {
    ...base,
    external: true,
    reason: 'external_flat',
    label: closeLabel('external_flat'),
    evidence: {
      note:
        src.liquidations === undefined
          ? 'no own fill in the window; the venue cannot list liquidations'
          : 'no own fill and no venue liquidation row in the window',
      ...notes,
    },
  };
}

/** One sentence of evidence for a log line. Never prints keys or journal contents, only ids and kinds. */
export function evidenceText(c: FlatClassification): string {
  const e = c.evidence;
  const parts: string[] = [];
  const kinds = e['kinds'];
  if (Array.isArray(kinds)) parts.push((kinds as readonly string[]).join('+'));
  for (const k of ['venueTxHash', 'counterparty', 'ownTxHash', 'note', 'readError', 'ownReadError']) {
    const v = e[k];
    if (typeof v === 'string') parts.push(k === 'note' ? v : `${k} ${v}`);
  }
  return parts.length === 0 ? '' : ` (${parts.join(', ')})`;
}

/** A market that went flat between two observations. */
export interface FlatTransition {
  readonly market: string;
  /** The signed position before it went flat. */
  readonly previous: bigint;
  readonly from: number;
  readonly to: number;
}

/** Remembers the last positions it saw and reports the markets that went from non-zero to zero. */
export class FlatWatch {
  private last: Map<string, bigint>;
  private at: number;

  constructor(positions: Readonly<Record<string, bigint>>, at: number) {
    this.last = FlatWatch.open(positions);
    this.at = at;
  }

  private static open(positions: Readonly<Record<string, bigint>>): Map<string, bigint> {
    return new Map(Object.entries(positions).filter(([, v]) => v !== 0n));
  }

  observe(positions: Readonly<Record<string, bigint>>, now: number): FlatTransition[] {
    const out: FlatTransition[] = [];
    for (const [market, previous] of this.last) {
      if ((positions[market] ?? 0n) === 0n) out.push({ market, previous, from: this.at, to: now });
    }
    this.last = FlatWatch.open(positions);
    this.at = now;
    return out;
  }
}

/** One external close, as the session result and its report carry it. Strings and numbers only. */
export interface ExternalCloseRecord {
  readonly market: string;
  readonly reason: ExternalCloseReason;
  readonly label: string;
  /** Unix seconds the flat was seen. */
  readonly at: number;
  readonly evidence: CloseEvidence;
}

export function externalRecord(c: ExternalFlat): ExternalCloseRecord {
  return { market: c.market, reason: c.reason, label: c.label, at: c.to, evidence: c.evidence };
}
