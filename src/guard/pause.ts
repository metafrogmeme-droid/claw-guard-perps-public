// Host pause flag: an operator switch on this host. While it is on, or cannot be read, no command starts,
// no session cycle quotes, and no opening order is sent. Cancels and verified reduces still run.
//
// This is not the RPC health gate (src/runtime/rpc-gate.ts) and not the wall-clock watchdog
// (src/runtime/watchdog.ts); both stay as they are. It is also not a remedy for a suspended machine: a
// frozen process reads no flag.
//
// The flag is one small JSON file. A missing or unparsable file reads as blocked, the same stance as the
// guard file. It is written by rename and does not take the guard lock, so a stale lock cannot stop an
// operator from pausing. Every block is appended to an audit file next to it.
import { appendFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

export const HOST_PAUSE_VERSION = 1;

/** The flag and its audit trail live next to the guard file: `runs/host-pause.json`, `runs/host-pause.log`. */
export function pauseFileOf(guardFile: string): string {
  return join(dirname(guardFile), 'host-pause.json');
}
export function pauseLogOf(guardFile: string): string {
  return join(dirname(guardFile), 'host-pause.log');
}

export type HostPause =
  | { readonly state: 'off' }
  | { readonly state: 'on'; readonly at: number; readonly reason: string }
  | { readonly state: 'unreadable'; readonly why: string };

/** What was about to happen when the flag was read. */
export type PauseScope = 'start' | 'cycle' | 'order' | 'rest';

export interface PauseContext {
  /** The CLI command: session, oneshot, fill, rest, demo, probes. */
  readonly command: string;
  readonly scope: PauseScope;
  /** Unix seconds. */
  readonly now: number;
}

/** One sentence for logs, receipts and refusals. */
export function pauseText(p: Exclude<HostPause, { state: 'off' }>): string {
  return p.state === 'on'
    ? `host pause flag is on: ${p.reason}`
    : `host pause flag could not be read: ${p.why}`;
}

export function parseHostPause(raw: unknown): HostPause {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw))
    return { state: 'unreadable', why: 'not an object' };
  const o = raw as Record<string, unknown>;
  if (o['version'] !== HOST_PAUSE_VERSION) return { state: 'unreadable', why: 'version is not 1' };
  if (o['paused'] === false) return { state: 'off' };
  if (o['paused'] !== true) return { state: 'unreadable', why: 'paused is not a boolean' };
  const at = o['at'];
  const reason = o['reason'];
  if (typeof at !== 'number' || !Number.isInteger(at) || at < 0)
    return { state: 'unreadable', why: 'at is not a unix second' };
  if (typeof reason !== 'string' || reason.trim() === '' || reason.length > 200)
    return { state: 'unreadable', why: 'reason is missing' };
  return { state: 'on', at, reason };
}

/** Never throws. Whatever cannot be read or parsed is `unreadable`, and that blocks. */
export async function readHostPause(file: string): Promise<HostPause> {
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (e) {
    return {
      state: 'unreadable',
      why: (e as NodeJS.ErrnoException).code === 'ENOENT' ? `${file} is missing` : `cannot read ${file}`,
    };
  }
  try {
    return parseHostPause(JSON.parse(text) as unknown);
  } catch {
    return { state: 'unreadable', why: `${file} is not JSON` };
  }
}

async function put(file: string, body: Record<string, unknown>): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  const tmp = `${file}.${String(process.pid)}.${String(Date.now())}.tmp`;
  await writeFile(tmp, `${JSON.stringify(body, null, 2)}\n`, 'utf8');
  await rename(tmp, file);
}

/** True when something is at the path, readable or not. Init does not replace it. */
export async function hostPauseExists(file: string): Promise<boolean> {
  try {
    await readFile(file, 'utf8');
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== 'ENOENT';
  }
}

/** Create the flag, not paused, only when nothing is there. Returns true when it created one. */
export async function initHostPause(file: string): Promise<boolean> {
  if (await hostPauseExists(file)) return false;
  await put(file, { version: HOST_PAUSE_VERSION, paused: false });
  return true;
}

/** Operator pause. Works whatever the file held before. */
export async function setHostPause(file: string, reason: string, now: number): Promise<void> {
  const clean = reason.trim().slice(0, 200);
  if (clean === '') throw new Error('pause reason is empty');
  await put(file, { version: HOST_PAUSE_VERSION, paused: true, at: now, reason: clean });
}

/** Operator resume. Only this and init write "not paused". */
export async function clearHostPause(file: string): Promise<void> {
  await put(file, { version: HOST_PAUSE_VERSION, paused: false });
}

/**
 * Append one line to the audit trail: what was blocked, when, for which command, and why. Never throws: a
 * failed audit write does not lift the block.
 */
export async function notePauseBlock(
  log: string,
  ctx: PauseContext,
  p: Exclude<HostPause, { state: 'off' }>,
): Promise<void> {
  const line = {
    v: HOST_PAUSE_VERSION,
    at: ctx.now,
    command: ctx.command,
    scope: ctx.scope,
    state: p.state,
    reason: p.state === 'on' ? p.reason : p.why,
    ...(p.state === 'on' ? { pausedAt: p.at } : {}),
  };
  try {
    await mkdir(dirname(log), { recursive: true });
    await appendFile(log, `${JSON.stringify(line)}\n`, 'utf8');
  } catch {
    // The block stands without the line.
  }
}
