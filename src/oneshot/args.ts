// Flags for `oneshot`. No default side, no constant approval.

export interface OneshotArgInput {
  readonly yes?: boolean | undefined;
  readonly sim?: boolean | undefined;
  readonly live?: boolean | undefined;
  readonly side?: string | undefined;
  readonly offsetBps?: string | undefined;
}

export type OneshotArgs =
  | { readonly ok: true; readonly sim: boolean; readonly side: 'long' | 'short'; readonly offsetBps: number }
  | { readonly ok: false; readonly error: string };

export function parseOneshotArgs(v: OneshotArgInput): OneshotArgs {
  if (v.yes === true) return { ok: false, error: 'oneshot does not accept --yes' };
  if (v.sim === v.live) return { ok: false, error: 'pick one: oneshot --sim or oneshot --live' };
  if (v.side !== 'long' && v.side !== 'short')
    return { ok: false, error: 'oneshot requires --side long or --side short' };
  if (v.offsetBps === undefined || !/^[1-9]\d*$/.test(v.offsetBps))
    return { ok: false, error: 'oneshot requires --offset-bps as a positive whole number' };
  const offsetBps = Number(v.offsetBps);
  if (!Number.isInteger(offsetBps) || offsetBps < 1 || offsetBps > 300)
    return { ok: false, error: 'oneshot --offset-bps must be from 1 to 300' };
  return { ok: true, sim: v.sim === true, side: v.side, offsetBps };
}
