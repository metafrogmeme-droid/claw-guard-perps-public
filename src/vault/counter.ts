// Per-vault daily notional counter. One append-only day file per vault account and UTC day:
// runs/vaults/<account>/<day>.ndjson, the same record format as the host counter (src/guard/daylog.ts).
//
// It sits next to the host counter, not in place of it: an opening order for a vault account is counted
// here against the vault's daily cap and in runs/guard-state.json against the policy's daily cap. A restart
// reads the file. Two processes take a lock before changing it. A day file dated after the clock, or one
// that does not parse, throws, and the engine then blocks openings for the vault (a reduce or a cancel still
// goes out). Unlike the host counter there is no second copy: deleting the day file lowers the vault count,
// and the host counter still bounds the total.
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';

import { utcDay } from '../gate/gate.js';
import { appendDay, createDay, laterDays, readDay, type DayState } from '../guard/daylog.js';
import { GuardStateError } from '../guard/errors.js';
import { withLock, type ReserveNo, type ReserveOk } from '../guard/state.js';

/** What the engine needs from a vault counter. Tests pass an in-memory one. */
export interface VaultCounter {
  /** Counted opening notional for the vault account today, raw USDso. Throws when it cannot be read. */
  view(now: number): Promise<bigint>;
  /** Count `notional` under the vault's cap. An id is counted once. Over the cap: ok false, nothing written. */
  reserve(id: string, notional: bigint, now: number, cap: bigint): Promise<ReserveOk | ReserveNo>;
  /** Give back one open reservation (a definitive venue rejection). Unknown ids change nothing. */
  release(id: string, now: number): Promise<void>;
}

export const VAULT_COUNTER_ROOT = join('runs', 'vaults');

const ACCOUNT_RE = /^0x[0-9a-fA-F]{40}$/;
const ID_RE = /^0x[0-9a-fA-F]{16,128}$/;
const DAY_SEC = 86_400;

/** Directory of one vault account's day files. The account is checked, so it cannot name another path. */
export function vaultDirOf(root: string, account: string): string {
  if (!ACCOUNT_RE.test(account)) throw new GuardStateError('corrupt', 'vault account is not an address');
  return join(root, account.toLowerCase());
}

export class VaultDayStore implements VaultCounter {
  readonly dir: string;
  private readonly lock: string;

  constructor(
    root: string,
    readonly account: `0x${string}`,
    private readonly lockMs = 3_000,
  ) {
    this.dir = vaultDirOf(root, account);
    this.lock = join(this.dir, 'counter');
  }

  private async read(day: string): Promise<DayState | undefined> {
    return readDay(this.dir, day);
  }

  private async today(now: number): Promise<{ today: string; log: DayState | undefined }> {
    const today = utcDay(now);
    const later = await laterDays(this.dir, today);
    if (later[0] !== undefined)
      throw new GuardStateError('future-day', `vault day file ${later[0]} is after ${today}`);
    return { today, log: await this.read(today) };
  }

  private async locked<T>(body: () => Promise<T>): Promise<T> {
    try {
      await mkdir(this.dir, { recursive: true });
    } catch {
      throw new GuardStateError('unreadable', `cannot create ${this.dir}`);
    }
    return withLock(this.lock, this.lockMs, body);
  }

  async view(now: number): Promise<bigint> {
    const { log } = await this.today(now);
    return log?.total ?? 0n;
  }

  async reserve(id: string, notional: bigint, now: number, cap: bigint): Promise<ReserveOk | ReserveNo> {
    if (!ID_RE.test(id)) throw new GuardStateError('corrupt', 'reservation id is not hex');
    if (notional < 0n) throw new GuardStateError('corrupt', 'notional is negative');
    return this.locked(async () => {
      const { today, log } = await this.today(now);
      const used = log?.total ?? 0n;
      if (log?.open.has(id) === true) return { ok: true as const, used };
      if (used + notional > cap) return { ok: false as const, reason: 'vault daily notional cap' };
      if (log === undefined) await createDay(this.dir, today, now);
      await appendDay(this.dir, today, { op: 'reserve', id, amount: notional, at: now });
      return { ok: true as const, used: used + notional };
    });
  }

  /** Looks in today's file, then yesterday's: a send that crossed midnight is still given back once. */
  async release(id: string, now: number): Promise<void> {
    await this.locked(async () => {
      for (const day of [utcDay(now), utcDay(now - DAY_SEC)]) {
        const log = await this.read(day);
        if (log?.open.has(id) === true) {
          await appendDay(this.dir, day, { op: 'release', id, at: now });
          return;
        }
      }
    });
  }
}
