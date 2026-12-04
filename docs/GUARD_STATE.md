# Guard state

Local stop, the daily notional counter, and the host pause flag. The numbers in `SESSION_POLICY` are unchanged. This file does not rearm a chain stop and it does not cancel an order.

`runs/guard-state.days/<YYYY-MM-DD>.ndjson` is the counter: one append-only file per UTC day. `runs/guard-state.json` holds the file stop and a second copy of today's count. `runs/*.jsonl` are the kill journals. `runs/host-pause.json` is the host pause flag. All four are checked before an opening order from `session`, `oneshot`, `fill`, `rest`, `demo`, and `probes`.

```
pnpm cli guard-state status
pnpm cli guard-state init
pnpm cli guard-state pause --reason "why"
pnpm cli guard-state resume
git rev-parse HEAD
```

None of these reads a key or an env file. `status` prints the UTC day, the counted notional, whether a stop is on, and the pause flag. Exit 2 when the guard file or today's day file is missing or unreadable, a stop is on, or the pause flag is on or unreadable.

`init` creates whichever piece is absent: the guard file, today's day file, the pause flag (not paused). It runs only when no journal under `runs/` ends in a kill trip. It does not replace a piece that exists and it does not lower a count:

- Guard file absent, day file present: the new guard file takes the day file's total. Deleting `guard-state.json` and running `init` no longer starts the day at 0.
- Day file absent, guard file counted today: the new day file starts with that amount as a `carry` line. This is also the upgrade step from the version that had no day file.
- Both absent: both are created at 0. All pieces present: `init` refuses.

There is no command that writes a count down. Removing both the day file and the guard file removes the record itself; that is outside what these files can defend, and it is not a way to make room under the 400 USDso cap.

## What is counted

The day is the UTC calendar date of the unix second (`utcDay` in `src/gate/gate.ts`). At 00:00:00 UTC the previous day's total no longer applies: the first opening order of the new day creates that day's file, and the file of the day before is left as it is. A guard file or a day file dated after the process clock is refused.

A day file starts with an `open` line. Each counted order is a `reserve` line with the receipt id and the amount; each give-back is a `release` line. The file is created once and then only appended to and synced. Nothing rewrites or truncates it. The counted notional is the larger of the day file's total and the guard file's copy, so rewriting or truncating one of them does not lower the count.

An opening order is added under an exclusive lock before the venue call: the day file first, then the guard file. An id with an open reserve is not added twice. A cancel does not subtract. Two processes cannot both pass the cap: the lock re-reads both files, and the loser is not sent.

Only a definitive rejection is given back, once: the venue answered, there is no transaction hash, and the result is not marked uncertain. These stay counted: a thrown send; a rejection with a transaction hash; a place that timed out in the time-bounded venue used by `session` and `probes`; a live-venue failure with no named pool error (a failed or timed-out RPC call, or a receipt wait that failed after the broadcast). Those last two were given back before this change. If the give-back itself fails, the amount stays counted and the execution receipt is still written.

A verified reduce is not added.

Openings are blocked, and nothing is created to get past it, when: the day file does not parse line by line, ends in an incomplete line, or is not a file; the day file is missing while the guard file says today was already opened; a day stamp is after the clock. A day file that is refused stays refused until the next UTC day.

A session loads the count from these files before its first cycle and does not start when they cannot be read. Every other command reads them before each order.

## Local stop

A journal stops openings when its last `kill_switch` action is not `rearm`. `session_aborted` does not stop. A journal that is not valid JSON, or whose hash chain does not verify, blocks openings too: the stop cannot be shown to be off. A missing `runs/` directory means there is no journal there, which is not the same as an unreadable file.

The journals and the file are read at CLI start, again before the gate on every submit, and a third time under the counter lock directly before the venue call for an opening order. A journal that trips or becomes unreadable after the command started is seen by the next of those reads, and the order is not sent. `oneshot` also reads them at preflight. It has no option that states the stop is off. The refusal is logged and is in the journal as a blocked decision or as a place that was not sent.

An order that is not a verified reduce is an opening, also when its notional rounds to zero. A cancel and a verified reduce are still sent while the stop is on or cannot be read. That is how `kill` and the close-out get the account flat.

A trip that lands after the locked read, while the order is being simulated or broadcast, does not stop that order. It stops the next one.

The file stop is set when this process trips the kill switch, when `kill` runs, or when `stop` appends a trip. `rearm` clears the file stop after it appends a rearm to the journal. It does not broadcast a transaction by itself beyond the rearm command's existing anchor, and it does not turn the stop off while a journal still ends in a trip. Nothing here clears a stop on its own.

`guard-state status` plus `git rev-parse HEAD` is the check that does not need a key. Compare that HEAD with the reviewed commit before trusting the tree.

## Host pause flag

An operator switch on this host. `guard-state pause` turns it on with a reason and the time; `guard-state resume` turns it off. It is one file, `runs/host-pause.json`. A file that is missing or does not parse reads as blocked, the same stance as the guard file: `init` creates it, and nothing else treats an absent flag as "not paused".

While the flag is on or cannot be read:

- No command starts: `session`, `oneshot`, `fill`, `rest`, `demo` and `probes` refuse at CLI start.
- A running session reads the flag before each cycle. A held cycle still reads the account and still runs the drawdown stop, the 1 USDso session loss stop and the RPC gate. It cancels resting orders that would open or add to a position, and tries again each held cycle. It sends no opening order and no probe. The status file says `paused: host`. When the flag is off again the next cycle quotes.
- Every opening order is checked again in the engine after the gate and the owner's answer, and once more under the counter lock. A refused order is not counted against the day.
- `oneshot` reads the flag before it reads the account, so no order is built. If the flag turns on while the owner is being asked, the order is not sent. If it turns on while the order is resting, the rest ends and the normal close-out runs.

A cancel and a verified reduce are still sent while the flag is on, the same rule as for the local stop: they only remove risk, and the kill switch and the close-out need them. Pausing does not cancel a resting order from another process and does not close a position; `kill` does that.

Every block leaves a record. `runs/host-pause.log` gets one line per blocked start, cycle or order: the time, the command, what was blocked, and the reason. An order that had already passed the gate also gets a signed `execution` receipt with action `host_pause` in that run's journal, with the decision it belongs to. A failed write to the log does not lift the block.

The flag is written by rename and does not take the counter lock, so a stale lock cannot stop an operator from pausing.

This is not the RPC health gate and not the wall-clock watchdog (`docs/SESSION_RULES.md`); both are unchanged. It is also not a remedy for a suspended machine, see the last section.

## Rollout and rollback

1. Check out the commit. `git rev-parse HEAD` must be that commit.
2. `pnpm cli guard-state status`. Expect a missing file on a first install, or a listed kill journal if one is unrearmed.
3. Rearm any listed kill journal with the existing `rearm` command before `init`. Do not delete the journal to hide it.
4. `pnpm cli guard-state init` once. On a first install `status` shows today's used `0`, stop off, and the pause flag off. On an upgrade from the version without day files, `init` keeps `guard-state.json`, creates today's day file, and carries today's count into it; `status` shows the same used as before. On an upgrade from the version without the pause flag, `init` creates the flag, not paused; until then every command refuses to start.

Rollback is checking out the previous commit. The version before the day files reads only `guard-state.json`, which is still written, so the count it sees is the copy and not the larger of the two. The version before `guard-state.json` (`46db27cb4be5a55f693d7926e584a39f684dfc1b`) does not read either file, so the daily total returns to process memory and a restart undercounts again. Leave the files in place.

## What this does not do

A suspended host (the machine or the process frozen, which is not the pause flag above) does not run the cancel, the 1 USDso session stop, or a write to these files, and it reads no flag. The 15-minute order expiry on the one-shot path still only lets the matcher skip the order. It does not flatten and it does not release margin. That gap is unchanged.
