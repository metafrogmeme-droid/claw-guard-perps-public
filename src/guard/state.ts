// Host guard state: local stop and the daily notional counter.
//
// The counter is on disk, not in process memory. A restart reads it. Two processes take an exclusive lock
// before changing it. The record of the day is an append-only file (src/guard/daylog.ts); the guard file
// keeps a second copy of the count and the stop flag. The counted notional is the larger of the two, so a
// rewrite of either one cannot lower it. A missing, corrupt, or future-dated record blocks a new opening
// order. An uncertain send stays counted. A definitive rejection is released once. The UTC day is the same
// boundary the gate uses (`utcDay`): the calendar date of the unix second in UTC. The store also reads the
// host pause flag (src/guard/pause.ts). A suspended machine is outside all of this.
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { utcDay } from '../gate/gate.js';
import { readJournal } from '../receipts/journal.js';
import { verifyChain, type Receipt } from '../receipts/receipt.js';
import { appendDay, createDay, dayDirOf, dayFile, laterDays, readDay, type DayState } from './daylog.js';
import { GuardStateError } from './errors.js';
import {
  hostPauseExists,
  initHostPause,
  notePauseBlock,
  pauseFileOf,
  pauseLogOf,
  pauseText,
  readHostPause,
  type HostPause,
  type PauseContext,
} from './pause.js';

export { GuardStateError } from './errors.js';

export const HOST_GUARD_DIR = 'runs';
export const HOST_GUARD_FILE = join(HOST_GUARD_DIR, 'guard-state.json');
export const GUARD_STATE_VERSION = 1;

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const AMOUNT_RE = /^\d+$/;

export interface GuardStop {
  readonly on: boolean;
  readonly at?: number;
  readonly reason?: string;
}

export interface GuardFile {
  readonly version: 1;
  readonly day: string;
  readonly used: bigint;
  readonly pending: Readonly<Record<string, bigint>>;
  readonly stop: GuardStop;
}

export interface JournalStopReport {
  readonly tripped: readonly string[];
  readonly unreadable: readonly string[];
}

/** Latest kill_switch action in one journal. session_aborted does not stop. A rearm clears a trip in that file. */
export function stopFromReceipts(receipts: readonly Receipt[]): boolean {
  let on = false;
  for (const r of receipts) {
    if (r.kind !== 'kill_switch') continue;
    const action = r.data['action'];
    if (action === 'rearm') on = false;
    else on = true;
  }
  return on;
}

export async function scanJournalStops(dir: string): Promise<JournalStopReport> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { tripped: [], unreadable: [] };
    throw new GuardStateError('unreadable', `cannot list ${dir}`);
  }
  const tripped: string[] = [];
  const unreadable: string[] = [];
  for (const name of names) {
    if (!name.endsWith('.jsonl')) continue;
    const path = join(dir, name);
    try {
      const receipts = await readJournal(path);
      const check = await verifyChain(receipts);
      if (!check.ok) {
        unreadable.push(path);
        continue;
      }
      if (stopFromReceipts(receipts)) tripped.push(path);
    } catch {
      unreadable.push(path);
    }
  }
  return { tripped, unreadable };
}

function parseAmount(value: unknown, label: string): bigint {
  if (typeof value !== 'string' || !AMOUNT_RE.test(value))
    throw new GuardStateError('corrupt', `${label} is not a decimal amount`);
  return BigInt(value);
}

function parseStop(value: unknown): GuardStop {
  if (value === null || typeof value !== 'object') throw new GuardStateError('corrupt', 'stop is missing');
  const s = value as Record<string, unknown>;
  if (s['on'] === false) return { on: false };
  if (s['on'] !== true) throw new GuardStateError('corrupt', 'stop.on is not a boolean');
  if (typeof s['at'] !== 'number' || !Number.isInteger(s['at']) || s['at'] < 0)
    throw new GuardStateError('corrupt', 'stop.at is not a unix second');
  if (typeof s['reason'] !== 'string' || s['reason'].trim() === '' || s['reason'].length > 200)
    throw new GuardStateError('corrupt', 'stop.reason is missing');
  return { on: true, at: s['at'], reason: s['reason'] };
}

export function parseGuardFile(raw: unknown): GuardFile {
  if (raw === null || typeof raw !== 'object')
    throw new GuardStateError('corrupt', 'guard state is not an object');
  const o = raw as Record<string, unknown>;
  if (o['version'] !== GUARD_STATE_VERSION)
    throw new GuardStateError('corrupt', 'guard state version is not 1');
  if (typeof o['day'] !== 'string' || !DAY_RE.test(o['day']))
    throw new GuardStateError('corrupt', 'guard state day is not YYYY-MM-DD');
  const daySec = Date.parse(`${o['day']}T00:00:00.000Z`);
  if (!Number.isFinite(daySec) || utcDay(Math.floor(daySec / 1000)) !== o['day'])
    throw new GuardStateError('corrupt', 'guard state day is not a real UTC date');
  const used = parseAmount(o['used'], 'used');
  if (o['pending'] === null || typeof o['pending'] !== 'object' || Array.isArray(o['pending']))
    throw new GuardStateError('corrupt', 'pending is not an object');
  const pending: Record<string, bigint> = {};
  for (const [id, amount] of Object.entries(o['pending'] as Record<string, unknown>)) {
    if (!/^0x[0-9a-fA-F]{16,128}$/.test(id)) throw new GuardStateError('corrupt', 'pending id is not hex');
    pending[id] = parseAmount(amount, 'pending amount');
  }
  return { version: 1, day: o['day'], used, pending, stop: parseStop(o['stop']) };
}

function fileBody(s: GuardFile): string {
  const pending: Record<string, string> = {};
  for (const [id, amount] of Object.entries(s.pending)) pending[id] = amount.toString();
  return `${JSON.stringify(
    {
      version: 1,
      day: s.day,
      used: s.used.toString(),
      pending,
      stop: s.stop.on ? { on: true, at: s.stop.at, reason: s.stop.reason } : { on: false },
    },
    null,
    2,
  )}\n`;
}

/** Exclusive lock: a `<file>.lock` directory. Exported for the per-vault counter (src/vault/counter.ts). */
export async function withLock<T>(file: string, timeoutMs: number, body: () => Promise<T>): Promise<T> {
  const lock = `${file}.lock`;
  const start = Date.now();
  for (;;) {
    try {
      await mkdir(lock);
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST')
        throw new GuardStateError('unreadable', 'cannot create the guard state lock');
      if (Date.now() - start >= timeoutMs)
        throw new GuardStateError('locked', 'guard state lock is held; not taking it');
      await new Promise((r) => setTimeout(r, 15));
    }
  }
  try {
    return await body();
  } finally {
    await rm(lock, { recursive: true, force: true });
  }
}

async function readFileState(file: string): Promise<GuardFile> {
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT')
      throw new GuardStateError('missing', `guard state ${file} is missing`);
    throw new GuardStateError('unreadable', `cannot read ${file}`);
  }
  try {
    return parseGuardFile(JSON.parse(text) as unknown);
  } catch (e) {
    if (e instanceof GuardStateError) throw e;
    throw new GuardStateError('corrupt', `guard state ${file} is not JSON`);
  }
}

async function writeFileState(file: string, state: GuardFile): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  const tmp = `${file}.${String(process.pid)}.${String(Date.now())}.tmp`;
  await writeFile(tmp, fileBody(state), 'utf8');
  await rename(tmp, file);
}

export interface LedgerView {
  readonly day: string;
  readonly used: bigint;
  readonly stopped: boolean;
  readonly stopReason?: string;
}

export interface ReserveOk {
  readonly ok: true;
  readonly used: bigint;
}
export interface ReserveNo {
  readonly ok: false;
  readonly reason: string;
}

/** What `guard-state init` created. It never replaces a piece that exists and never lowers a count. */
export interface InitResult {
  readonly createdFile: boolean;
  readonly createdDay: boolean;
  /** The host pause flag was absent and was created not paused. */
  readonly createdPause: boolean;
  /** Today's counted notional after init: what the piece that already existed had counted, or 0. */
  readonly counted: bigint;
}

/**
 * The guard file's copy of today's count. A stored previous UTC day contributes 0 and is not written until a
 * reserve. The day file is the other copy; `GuardStore.view` takes the larger.
 */
export function usedToday(state: GuardFile, now: number): bigint {
  const today = utcDay(now);
  if (state.day > today)
    throw new GuardStateError('future-day', `guard state day ${state.day} is after ${today}`);
  return state.day === today ? state.used : 0n;
}

interface Today {
  readonly today: string;
  /** Undefined on a new UTC day whose file does not exist yet. */
  readonly log: DayState | undefined;
  /** The larger of the day file and the guard file's copy. */
  readonly used: bigint;
}

/**
 * Today's count from the append-only day file and the guard file. Throws when the record cannot be relied on:
 * a day stamp after the clock, a day file that does not parse, or a day file that is gone while the guard
 * file says today was already opened.
 */
async function readToday(days: string, state: GuardFile, now: number): Promise<Today> {
  const today = utcDay(now);
  const mirror = usedToday(state, now);
  const later = await laterDays(days, today);
  if (later[0] !== undefined)
    throw new GuardStateError('future-day', `day file ${later[0]} is after ${today}`);
  const log = await readDay(days, today);
  if (log === undefined && state.day === today)
    throw new GuardStateError(
      'missing',
      `day file ${dayFile(days, today)} is missing and the guard file says ${today} was opened`,
    );
  const counted = log?.total ?? 0n;
  return { today, log, used: counted > mirror ? counted : mirror };
}

export class GuardStore {
  /** Append-only day files for this guard file. */
  readonly days: string;
  /** Host pause flag and its audit trail, next to the guard file. */
  readonly pauseFile: string;
  readonly pauseLog: string;

  constructor(
    readonly file: string,
    readonly journalDir: string,
    private readonly lockMs = 3_000,
  ) {
    this.days = dayDirOf(file);
    this.pauseFile = pauseFileOf(file);
    this.pauseLog = pauseLogOf(file);
  }

  /**
   * Read the host pause flag now. When it is on or cannot be read, one line goes to the audit trail with the
   * command, what was about to happen, the time and the reason. Never throws.
   */
  async pause(ctx: PauseContext): Promise<HostPause> {
    const p = await readHostPause(this.pauseFile);
    if (p.state !== 'off') await notePauseBlock(this.pauseLog, ctx, p);
    return p;
  }

  async journals(): Promise<JournalStopReport> {
    return scanJournalStops(this.journalDir);
  }

  /** Opens are blocked when the file says stop, a journal ends in a trip, or a journal cannot be checked. */
  async view(now: number): Promise<LedgerView> {
    const found = await this.journals();
    if (found.unreadable.length > 0)
      throw new GuardStateError('unreadable', `unreadable kill journal: ${found.unreadable.join(', ')}`);
    const state = await readFileState(this.file);
    const { today, used } = await readToday(this.days, state, now);
    const journalStop = found.tripped.length > 0;
    const stopped = state.stop.on || journalStop;
    const reason = state.stop.on
      ? state.stop.reason
      : journalStop
        ? `kill journal ${found.tripped.join(', ')}`
        : undefined;
    return {
      day: today,
      used,
      stopped,
      ...(reason === undefined ? {} : { stopReason: reason }),
    };
  }

  /**
   * Count `notional` under the lock. An id with an open reserve is not counted twice. A previous UTC day
   * does not carry forward: the first reserve of a day creates that day's file. Over the cap or a stop
   * returns ok: false and writes nothing. The day file is appended and synced before the guard file's copy
   * is written.
   */
  async reserve(id: string, notional: bigint, now: number, cap: bigint): Promise<ReserveOk | ReserveNo> {
    if (!/^0x[0-9a-fA-F]{16,128}$/.test(id))
      throw new GuardStateError('corrupt', 'reservation id is not hex');
    if (notional < 0n) throw new GuardStateError('corrupt', 'notional is negative');
    return withLock(this.file, this.lockMs, async () => {
      const found = await this.journals();
      if (found.unreadable.length > 0)
        throw new GuardStateError('unreadable', `unreadable kill journal: ${found.unreadable.join(', ')}`);
      const state = await readFileState(this.file);
      if (state.stop.on || found.tripped.length > 0) {
        return { ok: false as const, reason: 'local stop is on' };
      }
      // Last read of the pause flag, under the lock. The engine checks it first and writes the audit record.
      const paused = await readHostPause(this.pauseFile);
      if (paused.state !== 'off') return { ok: false as const, reason: pauseText(paused) };
      const { today, log, used } = await readToday(this.days, state, now);
      const sameDay = state.day === today;
      if (log?.open.has(id) === true || (sameDay && state.pending[id] !== undefined))
        return { ok: true as const, used };
      if (used + notional > cap) return { ok: false as const, reason: 'daily notional cap' };
      if (log === undefined) await createDay(this.days, today, now);
      await appendDay(this.days, today, { op: 'reserve', id, amount: notional, at: now });
      const next: GuardFile = {
        version: 1,
        day: today,
        used: used + notional,
        pending: { ...(sameDay ? state.pending : {}), [id]: notional },
        stop: { on: false },
      };
      await writeFileState(this.file, next);
      return { ok: true as const, used: next.used };
    });
  }

  /**
   * Give back one reservation: only an id with an open reserve in the day file the guard file points at.
   * A second call, an unknown id, or an id from a day that has since rolled does not change a total. A
   * cancel never calls this.
   */
  async release(id: string, now: number): Promise<void> {
    await withLock(this.file, this.lockMs, async () => {
      const state = await readFileState(this.file);
      const amount = state.pending[id];
      if (amount !== undefined && amount > state.used)
        throw new GuardStateError('corrupt', 'pending reservation is above the daily total');
      const log = await readDay(this.days, state.day);
      if (log?.open.has(id) === true) await appendDay(this.days, state.day, { op: 'release', id, at: now });
      if (amount === undefined) return;
      const pending: Record<string, bigint> = {};
      for (const [key, value] of Object.entries(state.pending)) if (key !== id) pending[key] = value;
      await writeFileState(this.file, { ...state, used: state.used - amount, pending });
    });
  }

  async trip(reason: string, now: number): Promise<void> {
    const clean = reason.trim().slice(0, 200);
    if (clean === '') throw new GuardStateError('corrupt', 'stop reason is empty');
    await withLock(this.file, this.lockMs, async () => {
      const state = await readFileState(this.file);
      if (state.stop.on) return;
      await writeFileState(this.file, { ...state, stop: { on: true, at: now, reason: clean } });
    });
  }

  /** Clears the file stop only. A journal that still ends in a trip keeps openings blocked. Does not rearm a chain. */
  async clearFileStop(): Promise<void> {
    await withLock(this.file, this.lockMs, async () => {
      const state = await readFileState(this.file);
      if (!state.stop.on) return;
      await writeFileState(this.file, { ...state, stop: { on: false } });
    });
  }

  /** Records a stop when the file already exists. A missing file is left missing; the kill journal remains the record. */
  static async tripIfPresent(file: string, journalDir: string, reason: string, now: number): Promise<void> {
    try {
      await readFile(file, 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw new GuardStateError('unreadable', `cannot read ${file}`);
    }
    await new GuardStore(file, journalDir).trip(reason, now);
  }

  /**
   * Create whichever piece is absent: the guard file, today's day file, the host pause flag (not paused). An
   * existing piece is never replaced and a count is never lowered: a new guard file takes the day file's
   * total, and a new day file for a day the guard file already counted starts with that amount as a carry
   * line. Refuses when all three exist, when a record is unreadable or dated after the clock, and while a
   * kill journal is tripped or unreadable.
   */
  static async init(file: string, journalDir: string, now: number): Promise<InitResult> {
    let state: GuardFile | undefined;
    try {
      state = await readFileState(file);
    } catch (e) {
      if (!(e instanceof GuardStateError) || e.code !== 'missing') throw e;
    }
    const found = await scanJournalStops(journalDir);
    if (found.unreadable.length > 0)
      throw new GuardStateError('unreadable', `unreadable kill journal: ${found.unreadable.join(', ')}`);
    if (found.tripped.length > 0)
      throw new GuardStateError('stop', `kill journal still tripped: ${found.tripped.join(', ')}`);
    const today = utcDay(now);
    const days = dayDirOf(file);
    const mirror = state === undefined ? 0n : usedToday(state, now);
    const later = await laterDays(days, today);
    if (later[0] !== undefined)
      throw new GuardStateError('future-day', `day file ${later[0]} is after ${today}`);
    const log = await readDay(days, today);
    const pauseFile = pauseFileOf(file);
    if (state !== undefined && log !== undefined && (await hostPauseExists(pauseFile)))
      throw new GuardStateError('corrupt', `${file} already exists; it was not replaced`);
    if (log === undefined) await createDay(days, today, now, mirror);
    if (state === undefined)
      await writeFileState(file, {
        version: 1,
        day: today,
        used: log?.total ?? 0n,
        pending: {},
        stop: { on: false },
      });
    return {
      createdFile: state === undefined,
      createdDay: log === undefined,
      createdPause: await initHostPause(pauseFile),
      counted: state === undefined ? (log?.total ?? 0n) : mirror,
    };
  }
}

export interface OpeningLedger {
  view(now: number): Promise<LedgerView>;
  reserve(id: string, notional: bigint, now: number, cap: bigint): Promise<ReserveOk | ReserveNo>;
  release(id: string, now: number): Promise<void>;
  trip(reason: string, now: number): Promise<void>;
  /** Host pause flag, read now. Required: a ledger cannot leave the pause check out. */
  pause(ctx: PauseContext): Promise<HostPause>;
}
