# Session rules

Bot-side rules for the live session runner (`pnpm cli session`). They sit on top of the guard and can only
make a session **stricter**: pause quoting, skip a quote, end a session early, retry a close-out longer. They
never change the guard policy (`SESSION_POLICY`), the on-chain limits, the receipts contract or the kill switch,
and they never send an order the guard did not see. Testnet only, like the rest of the runner. Rule 5 can turn
the local stop on; no rule can turn a stop off.

Rules are set in one JSON file, `session --rules <file.json>`. Every section and field is optional; anything
left out keeps the default below. Unknown keys are refused, so a typo cannot silently fall back to a default.
Example: [`docs/session-rules.example.json`](session-rules.example.json).

## 1. RPC health gate (`rpcGate`)

Why: on 2 Nov both testnet sessions ended early on one timed-out RPC read (`getPosition` 14:40 CET,
`getAccountState` 15:16 CET). PR #21 made one read retry across two RPCs; this rule decides what the session
does when reads stay slow or failing.

- A cycle read (gas, kill-switch check, snapshot) that fails with an infra error (timeout, socket, HTTP 5xx /
  429, "rpc") or takes longer than `slowReadSec` **pauses** quoting. Nothing new is asked for while the
  session cannot see the account, and resting quotes are pulled once (best effort cancels; a cancel only
  removes risk).
- While paused it re-reads with backoff: `backoffBaseSec`, doubling, capped at `backoffMaxSec`.
- It resumes after `healthyProbes` fast reads in a row.
- It ends the session (normal close-out, `session_aborted`, never an on-chain stop) when one outage lasts
  `maxOutageSec`, or all outages in the session add up to `maxTotalOutageSec`.
- Any other error (a bug, a bad answer) still ends the session at once, as before.
- At the start, a failing first read is retried the same way for up to `maxOutageSec`; after that the session
  refuses to start (`RPC not healthy at start ... not starting`).

| Field | Default | Meaning |
| --- | --- | --- |
| `enabled` | `true` | `false` = old behaviour: the first failed read ends the session |
| `slowReadSec` | `20` | a read slower than this counts as unhealthy |
| `backoffBaseSec` | `5` | first wait before a re-read |
| `backoffMaxSec` | `60` | longest wait between re-reads |
| `maxOutageSec` | `600` | end the session after one outage this long |
| `maxTotalOutageSec` | `1200` | end the session when outages add up to this |
| `healthyProbes` | `2` | fast reads in a row needed to resume quoting |
| `cancelOnPause` | `true` | pull resting quotes when a pause starts |

The session result and status file report `rpc: { pauses, outageSec, longestOutageSec, paused }`; the status
file shows `paused: RPC` while paused.

## 4. Close-out retry budget (`flatten`)

Why: on 2 Nov (run 2) the first close-out pass took 120 s and the 180 s close-out budget was used up, so no
retry ran and the run ended NOT flat; the make-up run timed out after 81 s with 2 positions open.

- The first close-out (`--closeout`, default 180 s, 3 attempts) is unchanged.
- If it ends NOT flat, a separate retry phase starts with its own, longer budget (`retryBudgetSec`). Each retry
  waits (`backoffBaseSec`, doubling, capped at `backoffMaxSec`), re-reads the account, and when it is not flat
  runs one more cancel-all + reduce-only pass bounded by `passTimeoutSec` (never beyond the budget left).
- It stops as soon as a read confirms flat, after `maxRetries`, or when the budget is spent; then the normal
  final check and report run (exit 2 and `pnpm cli kill` advice when still NOT flat).
- It also stops without the retry phase when every remaining position has no reduce-only order the pool can
  accept without exceeding that position (below `minQuantity`, on-lot size still below the minimum, or a zero
  quote value, `ZeroQuoteFillsAllowed`). Another pass would send nothing. The size is not rounded up:
  dreamDEX regular orders have no reduce-only clamp, so a larger order would flip the position and increase
  exposure. The close-out reports that reason and stays NOT flat. A missing mark is retried; a failed read
  is not treated as flat.
- The retry path keeps the same kind as the first pass: `session_aborted` after an infra / time stop (never an
  on-chain stop), the kill switch only after a real guard trip.
- The CLI hard backstop includes `retryBudgetSec + passTimeoutSec`, so the process is not killed mid-retry.

| Field | Default | Meaning |
| --- | --- | --- |
| `enabled` | `true` | `false` = old behaviour: NOT flat after the first budget is final |
| `retryBudgetSec` | `600` | total time for the retry phase |
| `backoffBaseSec` | `5` | first wait before a retry |
| `backoffMaxSec` | `60` | longest wait between retries |
| `passTimeoutSec` | `180` | bound for one retry pass (longer than the 120 s pass seen on 2 Nov) |
| `maxRetries` | `10` | retries in the retry phase |

The session result reports `closeOut.retries`.

## 5. Venue stop reconcile (`venueStops`)

**Off by default.** With no `--rules` file, or without `"enabled": true` in it, a session never lists the
venue's stop orders and runs exactly as before.

Why: Claw Guard places no stop order on the venue, but the account can carry stop-losses the owner placed in
the venue's own app. As the C-001 case was described to us, the venue can delete such a stop while the position
stays open (a wall of minimum-size bids uses up the stop's prepaid gas). #59 added the check
(`Engine.reconcileVenueStops`) without a caller; this rule lets the live session call it.

With `"enabled": true`:

- At the start the session lists the venue's stop-losses for the account once, as the baseline. It refuses to
  start when the venue cannot list them (the simulated venue cannot) or when that first listing fails.
- Every cycle, after the drawdown check, it lists them again and then re-reads the account. A stop that was
  listed before, is not listed now, and whose position is still open on the side it protected counts as missing.
  A stop that is gone together with its position did its job and does not count.
- When a stop has been missing on `confirmations` cycles in a row, the local stop goes on: the kill switch in the
  process, the stop in `runs/guard-state.json`, and one `kill_switch` receipt (`source: venue-stop-reconcile`)
  that names the stop and the open position. The reconcile itself sends nothing and puts no stop back on the
  venue.
- The session then ends like every kill-switch trip: reason `kill switch: venue stop missing: ...`, close-out
  through the kill switch (cancel every order, close every position reduce-only), no opening order after the
  trip. The stop in the guard file stays on for the next start. Look at the account, then clear it with the
  existing `rearm` command (`docs/GUARD_STATE.md`).
- A listing that fails is a failed read like any other. A network-shaped error goes to the RPC health gate
  (rule 1: pause, re-read, bounded outage); any other error ends the session with the normal close-out. Neither
  turns the stop on.

| Field | Default | Meaning |
| --- | --- | --- |
| `enabled` | `false` | `true` = reconcile the venue's stop-losses at the start and every cycle |
| `confirmations` | `2` | cycles in a row a stop must be missing, 1 to 10. `1` acts on the first listing without it |

What is watched: stop-losses only. On dreamDEX that is a pending stop order that can only reduce and that sells
at or below its trigger (protects a long) or buys at or above it (protects a short), in a market of the session
policy. Take-profits, stop-entries and rows the SDK cannot classify are not watched.

Know this before turning it on:

- It cannot tell a stop you cancelled yourself from one the venue deleted. Cancel a venue stop while its
  position is open, and a session with this rule on ends and closes that position.
- A stop that fires and closes only part of its position counts as well: the stop is gone and a position is open.
- The list comes from the venue's indexer; the stop registry has no on-chain listing. It can lag, and a wrong or
  cut answer looks like deleted stops. `confirmations` covers one bad answer, not a longer indexer fault. A full
  page (200 rows) is refused as possibly cut.
- Detection is one to `confirmations` cycles late. In between, only the rules that already run act on the
  position (drawdown kill switch, session loss stop).
- A session starts flat and the bot places no venue stop. There is something to watch only when the owner places
  a stop in the venue's app while a session runs.
- The live read (`DreamdexVenue.stops`) has not run against the venue yet. The row mapping is tested offline; the
  call itself is what step 2 below checks.
- Cost per cycle: one indexer read and one more account read.

`FAILURE_LOOP` is not behind this flag. Since #59 a verified reduce-only close passes it in every session, so the
close-out above keeps trying while the venue rejects.

### Rollout

1. Merge with the rule off. Nothing changes for a session that does not set it.
2. Testnet, read-only: put a stop-loss on a small position in the venue's app, then run `pnpm cli doctor`. It
   prints `venue stops (...)` and one line per stop-loss. Check market, side and trigger against the app. No
   lines, an error, or a wrong line: stop here and leave the rule off.
3. Testnet session with `"venueStops": { "enabled": true }` in the rules file and no stop on the account.
   Expect the line `[venue stops] reconcile is on` and a session that runs and ends as before.
4. Testnet session with the rule on. While it runs, hold a small position with a stop-loss placed in the app,
   wait two cycles, then cancel that stop in the app. Expect within `confirmations` cycles: reason
   `kill switch: venue stop missing`, a flat close-out, and the stop listed by `pnpm cli guard-state status`.
   Clear it with `rearm`.
5. Only after steps 2 to 4 decide whether testnet sessions keep it on. Mainnet is not part of this: nothing
   here adds a mainnet setting.

To turn it off again, remove the section or set `"enabled": false`. It applies from the next session start.

## Threat-model notes

| Risk | Handling |
| --- | --- |
| Blind while paused: resting quotes fill, or the price moves, while the account cannot be read | quotes are pulled at the pause; the blind time is bounded by `maxOutageSec` / `maxTotalOutageSec`, then the normal close-out runs. The guard drawdown kill switch is unchanged and acts again on the first good read |
| A misclassified bug keeps a broken session alive | only network-shaped errors pause (timeouts, sockets, HTTP 5xx / 429, "rpc"); every pause still has the outage bound, so the worst case is a session that idles and then ends |
| A slow but working RPC serves stale data | a read over `slowReadSec` counts as unhealthy, so no quote is built on it; the guard's `MARK_STALE` check stays in force |
| Retrying the close-out sends more orders | only cancels and reduce-only orders, each through the guard as before; it stops on the first flat read, and is bounded by `maxRetries` and `retryBudgetSec` |
| A run lives longer than planned | worst case is `seconds + maxOutageSec (start) + grace + closeout + retryBudgetSec + passTimeoutSec`; the hard backstop uses exactly that |
| A rules file loosens a limit | it cannot: no field maps to a guard limit; the schema is strict and bounded |
| The venue deletes a stop-loss while its position is open (C-001) | rule 5, when on: the local stop goes on and the session closes out. When off, the session does not see it; the drawdown kill switch and the session loss stop still act on equity |
| The stop list is wrong for a moment and a session ends for nothing | the stop must be missing on `confirmations` cycles in a row (default 2), and a failed listing never counts as missing. A false alarm costs an early, flat end and a `rearm` |
| Rule 5 sends orders | the reconcile sends nothing. What follows is the existing kill-switch close-out: cancels and reduce-only orders, each through the guard |
