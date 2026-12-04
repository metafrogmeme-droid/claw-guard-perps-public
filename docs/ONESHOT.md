# ETH one-shot (preparation)

Opt-in command. It does not change `SESSION_POLICY`, the session quote of 10.5 USDso, or the four-quote skew loop.

```
pnpm cli oneshot --sim|--live --side long|short --offset-bps N
```

`--side` and `--offset-bps` are required. There is no default side and no default price. `--yes` is rejected. A non-interactive run answers no and sends nothing.

The command prints the exact side, limit, quantity, limit notional, mark, and mark notional, then asks `[y/N]`. Only that answer sends the order. A later fresh check can still block it; the size is not changed after the question.

## Caps

| | One-shot | Session default (unchanged) |
| --- | --- | --- |
| Markets | ETH-PERP only | BTC-PERP and ETH-PERP |
| Order notional | 100 | 15 |
| Position notional | 100, this market, valued at the mark | 40 |
| Open orders | 1 | 6 |
| Needs your OK above | 12 | 12 |
| Daily | 400, this UTC day on this host | 400, this UTC day on this host |
| Leverage | 2 | 2 |
| Drawdown | 200 bps, flatten | 200 bps, flatten |
| Session loss | 1 USDso | 1 USDso |
| Cooldown | 2 losses, 600 s (session default, not retuned) | 2 losses, 600 s |

The size is the largest lot whose notional at the limit and at the mark are both at most 100, and at least the venue minimum. If no such lot exists, nothing is sent. The size is not rounded up to reach 100.

A notional above 12 still returns Needs your OK. The OK line is not moved. One opening is reserved in the day file under `runs/guard-state.days/` and in `runs/guard-state.json` before it is sent. See `docs/GUARD_STATE.md`. A restart does not return that counter to zero.

The cooldown is unchanged. This path places one opening, so it does not add a second order after a loss.

## What it does

One post-only order. No requote. It rests at most 15 minutes, polling the account. Then it cancels any remainder and, if a position is open, sends a reduce-only close through the existing close-out. A partial fill does not place a second opening. A place call that does not return does not get a retry. A following read with no position is not reported as a confirmed flat account. Flat is reported only when no order was sent, when the venue rejected the order and a read is flat, or when close-out's own read is flat.

The order carries a 15-minute `expireTimestampNs` (`placeOrder` / `placePerpOrder` / `placeOrderFor`). The SDK documents that the matcher walks past an expired maker and does not evict it. Locked margin stays until a cancel. If the host pauses, the 1 USDso check and the cancel do not run until the process resumes. A fill that happened before the pause is still a position. Expiry is not a flatten and it is not a guarantee that the loss stays inside 1 USDso.

The host pause flag is read first: while it is on or unreadable no order is built (`docs/GUARD_STATE.md`). Preflight refuses a chain other than Tokyo 50383, a missing or stale snapshot, a missing ETH mark, any position, any open order, an anchored stop, an unreadable anchored stop, a kill journal that ends in a trip, an unreadable journal, and a missing or corrupt guard state file. The CLI checks that file and `runs/*.jsonl` before it asks for approval. They are read again after the answer: before the gate, and under the counter lock directly before the order. A journal that trips or becomes unreadable in between means the order is not sent. The run then prints `blocked sent=false` with the reason and exits 2.

This file is the preparation. It does not place a live order. The owner has not chosen a side or an offset, and has not approved an order.
