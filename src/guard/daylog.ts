// The daily notional counter as an append-only file, one per UTC day.
//
// The day is `utcDay`: the calendar date of the unix second in UTC, the same boundary the gate uses. A day
// file is created once, exclusively, with an `open` line. After that it is only appended to and synced.
// Nothing in this module rewrites, truncates, or deletes a day file. A file that does not parse line by
// line is refused as a whole: the count cannot be shown, so a new opening order is blocked.
//
// Lines (JSON, one per line, each ends in a newline):
//   {"v":1,"day":"2026-11-19","op":"open","at":<unix s>}                      first line, once
//   {"v":1,"day":"2026-11-19","op":"carry","amount":"<raw>","at":<unix s>}    second line only (guard-state init)
//   {"v":1,"day":"2026-11-19","op":"reserve","id":"0x..","amount":"<raw>","at":<unix s>}
//   {"v":1,"day":"2026-11-19","op":"release","id":"0x..","at":<unix s>}
// Total = carry + reserves - reserves that were released. An id has at most one open reserve at a time. A
// release closes it. The same id can be reserved again after that (two journals can sign the same first
// receipt), and it is counted again.
import { constants } from 'node:fs';
import { mkdir, open, readdir, readFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

import { utcDay } from '../gate/gate.js';
import { GuardStateError } from './errors.js';

export const DAY_FILE_VERSION = 1;

const DAY_NAME_RE = /^(\d{4}-\d{2}-\d{2})\.ndjson$/;
const ID_RE = /^0x[0-9a-fA-F]{16,128}$/;
const AMOUNT_RE = /^\d+$/;

/** Directory of day files that belongs to one guard file: `runs/guard-state.json` -> `runs/guard-state.days`. */
export function dayDirOf(guardFile: string): string {
  return join(dirname(guardFile), `${basename(guardFile, '.json')}.days`);
}

export function dayFile(dir: string, day: string): string {
  return join(dir, `${day}.ndjson`);
}

export interface DayState {
  readonly day: string;
  /** Counted notional for the day: carry plus reserves, minus released reserves. */
  readonly total: bigint;
  /** Ids with a reserve that has not been released, with the amount. */
  readonly open: ReadonlyMap<string, bigint>;
}

export type DayRecord =
  | { readonly op: 'open'; readonly at: number }
  | { readonly op: 'carry'; readonly amount: bigint; readonly at: number }
  | { readonly op: 'reserve'; readonly id: string; readonly amount: bigint; readonly at: number }
  | { readonly op: 'release'; readonly id: string; readonly at: number };

function line(day: string, r: DayRecord): string {
  const body: Record<string, unknown> = { v: DAY_FILE_VERSION, day, op: r.op };
  if (r.op === 'reserve' || r.op === 'release') body['id'] = r.id;
  if (r.op === 'reserve' || r.op === 'carry') body['amount'] = r.amount.toString();
  body['at'] = r.at;
  return `${JSON.stringify(body)}\n`;
}

const bad = (day: string, n: number, why: string): GuardStateError =>
  new GuardStateError('corrupt', `day file ${day} line ${String(n)}: ${why}`);

/** Parse a whole day file. Any line that is not exactly one of the four records refuses the file. */
export function parseDay(text: string, day: string): DayState {
  if (text === '' || !text.endsWith('\n')) throw bad(day, 0, 'does not end in a complete line');
  const lines = text.slice(0, -1).split('\n');
  let total = 0n;
  const open = new Map<string, bigint>();
  for (const [i, raw] of lines.entries()) {
    const n = i + 1;
    let o: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('shape');
      o = parsed as Record<string, unknown>;
    } catch {
      throw bad(day, n, 'is not a JSON object');
    }
    if (o['v'] !== DAY_FILE_VERSION) throw bad(day, n, 'version is not 1');
    if (o['day'] !== day) throw bad(day, n, 'is for another day');
    const at = o['at'];
    if (typeof at !== 'number' || !Number.isInteger(at) || at < 0)
      throw bad(day, n, 'at is not a unix second');
    const op = o['op'];
    if ((n === 1) !== (op === 'open')) throw bad(day, n, 'open must be the first line and only the first');
    // A release can be written just after midnight for a reserve made just before it.
    if (op !== 'release' && utcDay(at) !== day) throw bad(day, n, 'at is not inside the day');
    if (op === 'open') continue;
    const amount = o['amount'];
    const id = o['id'];
    if (op === 'carry') {
      if (n !== 2) throw bad(day, n, 'carry is only allowed as the second line');
      if (typeof amount !== 'string' || !AMOUNT_RE.test(amount)) throw bad(day, n, 'amount is not decimal');
      total += BigInt(amount);
    } else if (op === 'reserve') {
      if (typeof id !== 'string' || !ID_RE.test(id)) throw bad(day, n, 'id is not hex');
      if (typeof amount !== 'string' || !AMOUNT_RE.test(amount)) throw bad(day, n, 'amount is not decimal');
      if (open.has(id)) throw bad(day, n, 'id is reserved twice');
      open.set(id, BigInt(amount));
      total += BigInt(amount);
    } else if (op === 'release') {
      if (typeof id !== 'string' || !ID_RE.test(id)) throw bad(day, n, 'id is not hex');
      const was = open.get(id);
      if (was === undefined) throw bad(day, n, 'release without an open reserve');
      open.delete(id);
      total -= was;
    } else {
      throw bad(day, n, 'unknown op');
    }
  }
  return { day, total, open };
}

/** Undefined when the file does not exist. Any other read problem, or a bad line, throws. */
export async function readDay(dir: string, day: string): Promise<DayState | undefined> {
  const path = dayFile(dir, day);
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new GuardStateError('unreadable', `cannot read ${path}`);
  }
  return parseDay(text, day);
}

/** Exclusive create, or append to a file that must already exist. Neither truncates. */
const CREATE = 'ax';
const APPEND = constants.O_WRONLY | constants.O_APPEND;

async function write(path: string, flag: typeof CREATE | typeof APPEND, text: string): Promise<void> {
  const fh = await open(path, flag);
  try {
    await fh.appendFile(text, 'utf8');
    await fh.sync();
  } finally {
    await fh.close();
  }
}

/** Create the day's file. Fails when it already exists: a day file is never replaced. */
export async function createDay(dir: string, day: string, now: number, carry = 0n): Promise<void> {
  try {
    await mkdir(dir, { recursive: true });
  } catch {
    throw new GuardStateError('unreadable', `cannot create ${dir}`);
  }
  const head = line(day, { op: 'open', at: now });
  const first = carry > 0n ? line(day, { op: 'carry', amount: carry, at: now }) : '';
  try {
    await write(dayFile(dir, day), CREATE, head + first);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST')
      throw new GuardStateError('corrupt', `${dayFile(dir, day)} already exists; it was not replaced`);
    throw new GuardStateError('unreadable', `cannot create ${dayFile(dir, day)}`);
  }
}

/** Append one record and sync it to disk before returning. */
export async function appendDay(
  dir: string,
  day: string,
  record: Exclude<DayRecord, { op: 'open' } | { op: 'carry' }>,
): Promise<void> {
  try {
    await write(dayFile(dir, day), APPEND, line(day, record));
  } catch {
    throw new GuardStateError('unreadable', `cannot append to ${dayFile(dir, day)}`);
  }
}

/** Day files dated after `today`. A missing directory has none. */
export async function laterDays(dir: string, today: string): Promise<string[]> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw new GuardStateError('unreadable', `cannot list ${dir}`);
  }
  const out: string[] = [];
  for (const name of names) {
    const m = DAY_NAME_RE.exec(name);
    if (m?.[1] !== undefined && m[1] > today) out.push(m[1]);
  }
  return out.sort();
}
