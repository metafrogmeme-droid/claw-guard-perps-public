// Session figures taken from the journal, which is the record that was actually written.
//
// The in-loop counter only moves when submit() returns. A call that already appended a decision and was then
// cut off (timeout, stall abort) left that receipt out of the summary. Close-out decisions use agent
// "kill-switch" and stay in their own bucket so a flatten is not mixed into the quoting counts.
// An accepted order (execution ok) is not a fill: post-only quotes often rest with filled 0.

export const CLOSE_OUT_AGENT = 'kill-switch';

export interface VerdictCounts {
  readonly allowed: number;
  readonly blocked: number;
  readonly needsOk: number;
  readonly ownerYes: number;
  /** Place executions linked to these decisions. */
  readonly sent: number;
  /** Place executions the venue accepted (ok). Not the same as a fill. */
  readonly accepted: number;
  /** Place executions with filled quantity above zero. */
  readonly withFill: number;
  readonly blockedCodes: Readonly<Record<string, number>>;
}

export interface JournalBooks {
  readonly session: VerdictCounts;
  readonly closeOut: VerdictCounts;
}

interface MutableCounts {
  allowed: number;
  blocked: number;
  needsOk: number;
  ownerYes: number;
  sent: number;
  accepted: number;
  withFill: number;
  blockedCodes: Record<string, number>;
}

const empty = (): MutableCounts => ({
  allowed: 0,
  blocked: 0,
  needsOk: 0,
  ownerYes: 0,
  sent: 0,
  accepted: 0,
  withFill: 0,
  blockedCodes: {},
});

const asRec = (v: unknown): Record<string, unknown> | undefined =>
  typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;

function agentOf(data: Record<string, unknown>): string {
  const intent = asRec(data['intent']);
  const agent = intent?.['agent'];
  return typeof agent === 'string' ? agent : '';
}

function filledOf(data: Record<string, unknown>): bigint {
  const v = data['filled'];
  if (typeof v === 'bigint') return v;
  if (typeof v === 'string' && /^-?\d+$/.test(v)) return BigInt(v);
  if (typeof v === 'number' && Number.isFinite(v)) return BigInt(Math.trunc(v));
  return 0n;
}

export interface CountableReceipt {
  readonly hash?: string;
  readonly kind: string;
  readonly data: Readonly<Record<string, unknown>>;
}

/** Split decision and place receipts into quoting-session counts and close-out counts. */
export function tallyJournal(receipts: readonly CountableReceipt[]): JournalBooks {
  const session = empty();
  const closeOut = empty();
  const bucketOf = new Map<string, MutableCounts>();
  for (const r of receipts) {
    if (r.kind !== 'decision') continue;
    const bucket = agentOf(r.data) === CLOSE_OUT_AGENT ? closeOut : session;
    const verdict = r.data['verdict'];
    if (verdict === 'allowed') bucket.allowed += 1;
    else if (verdict === 'blocked') {
      bucket.blocked += 1;
      const codes = r.data['codes'];
      if (Array.isArray(codes)) {
        for (const c of codes)
          if (typeof c === 'string') bucket.blockedCodes[c] = (bucket.blockedCodes[c] ?? 0) + 1;
      }
    } else if (verdict === 'needs_ok') {
      bucket.needsOk += 1;
      if (r.data['ownerOk'] === true) bucket.ownerYes += 1;
    }
    if (r.hash !== undefined) bucketOf.set(r.hash, bucket);
  }
  for (const r of receipts) {
    if (r.kind !== 'execution' || r.data['action'] !== 'place') continue;
    const parent = r.data['decision'];
    const bucket = typeof parent === 'string' && bucketOf.has(parent) ? bucketOf.get(parent) : session;
    if (bucket === undefined) continue;
    bucket.sent += 1;
    if (r.data['ok'] === true) {
      bucket.accepted += 1;
      if (filledOf(r.data) > 0n) bucket.withFill += 1;
    }
  }
  return { session, closeOut };
}
