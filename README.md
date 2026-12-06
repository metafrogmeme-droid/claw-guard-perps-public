# Claw Guard Perps

A pre-trade firewall between a perps trading agent (AI or rule-based) and its dreamDEX bot key on Somnia Tokyo
testnet (chain 50383). The agent proposes orders; Claw Guard checks every order against the owner's rules before
the key signs anything, writes a signed, hash-chained receipt for each decision, and anchors the receipts on
Somnia so anyone can check what the agent was allowed to do.

Every order gets exactly one of three answers:

- `Allowed: within your limits`
- `Blocked by your rule: <codes>`
- `Needs your OK: <codes>`

## Who it is for

- People who let a bot or an AI agent trade dreamDEX perps with a linked bot key and want hard limits it cannot talk
  its way around.
- Bot builders who want a ready-made risk layer: caps, grid checks and a kill switch, with receipts they can show.

## What it checks

| Group | Rules |
| --- | --- |
| Scope | market allowlist, pinned base decimals per market, decimals changed since pinning |
| Grid | price on tick, quantity on lot, quantity at least the venue minimum, zero price/quantity |
| Price | mark known, mark not stale, venue can price the market, limit price within N bps of mark |
| Size | per-order notional, daily notional, position notional, leverage, equity present, venue max size |
| Flow | open-orders cap, orders per minute, failure loop (N venue rejects in a row), reduce-only really reduces |
| Owner OK | above a notional threshold, first order in a market, taker orders |
| Kill switch | drawdown from peak equity trips it: cancel resting orders, reduce positions, block until re-armed |

Rule codes are in `src/gate/codes.ts`; the demo policy is in `src/gate/policy.ts`.

## Receipts

Each decision, execution, kill and re-arm is a receipt: EIP-191 signed by the gate key, chained by `prevHash`,
stored as JSONL. `ClawGuardReceipts.sol` accepts a journal only in order (no gaps, forks, replays or reorders),
checks every signature, emits `Anchored`, and exposes `isStopped(signer)` while a kill switch is active, so a keeper
or another contract can read the stop on-chain.

## Run it

Requirements: Node 22.13+, pnpm 10, Foundry (for the contract).

```sh
pnpm install
pnpm test                          # unit, fuzz and cross-language tests, no network
```

Solana (Velocity, simulated) first. This in-memory run walks a scripted agent through the liquidation
guard, the transaction guard, the keeper and the kill switch, then writes receipts and an HTML trace.
The Solana path is simulated; the live Velocity send has not been signed or run. Details:
[docs/SOLANA.md](docs/SOLANA.md).

```sh
CGP_SOLANA=1 pnpm cli demo --sim --venue solana-sim
```

dreamDEX on Somnia Tokyo testnet is the second venue:

```sh
pnpm cli demo --sim                # simulated venue: scripted agent + band maker, receipts + HTML trace
cp .env.example ~/.config/claw-guard-perps/env && chmod 600 ~/.config/claw-guard-perps/env  # fill PRIVATE_KEY
pnpm cli doctor                    # network, gas, margin, marks, link status, venue stops, funding plan
pnpm cli fund                      # gas / margin / voucher check; simulates the voucher claim first
pnpm cli demo --live               # same demo against dreamDEX on Tokyo testnet
pnpm cli fill --live --yes         # one minimal taker order (Needs your OK, approved by --yes), then a reduce-only close
pnpm cli verify runs/<run>.jsonl   # check the hash chain and signatures
pnpm cli trace runs/<run>.jsonl    # HTML trace with explorer links
(cd contracts && forge build) && pnpm cli deploy-receipts
pnpm cli anchor runs/<run>.jsonl --address 0x<ClawGuardReceipts>
pnpm cli kill --reason manual      # trip the kill switch now
pnpm cli watch --react             # Somnia Reactivity: react to on-chain stops and position changes at once
pnpm cli stop --reason r           # remote stop: anchor a kill-switch receipt; every watcher flattens
pnpm cli rearm runs/<stop>.jsonl   # anchor the matching re-arm
pnpm cli rest --live               # one resting post-only bid (Allowed), something for a stop to cancel
pnpm cli oneshot --sim --side long --offset-bps 25
                                   # ETH-only one post-only order; asks before sending; no --yes (docs/ONESHOT.md)
```

Linked-wallet mode: in the dreamDEX app, Link a Bot with the key's address, then set `OWNER_ADDRESS` to the app
wallet. The key pays gas and places orders for the owner; it cannot withdraw.

Vault account (draft, link model unconfirmed): `--vault <file>` on `doctor`, `rest`, `fill`, `kill` and `session`
trades for a dreamDEX vault account through the linked key, under that vault's own order, position and daily caps.
See [docs/VAULT_ACCOUNT.md](docs/VAULT_ACCOUNT.md).

The dreamDEX path is testnet only: the network module refuses mainnet chain ids.

## Solana (Velocity devnet, admin-only, off by default)

A liquidation guard and keeper, plus a thin adapter for a Velocity account on Solana **devnet**. The bot key is a
delegate: it can place and cancel orders and cannot withdraw. Before anything is signed, a transaction guard checks the
exact message bytes against the order the gate let through, and a live run first simulates those same bytes on the
node. Nothing Solana-related runs unless `CGP_SOLANA` is exactly `1` or `true`, and only the devnet genesis hash is
accepted; mainnet is refused. The scripted run (`demo --sim --venue solana-sim`) works end to end in memory. The
live Velocity devnet path is built and tested against fixtures, but has not been run with a signature. Details,
limits and open items: [docs/SOLANA.md](docs/SOLANA.md).

## Somnia Reactivity

`watch --react` holds two `somnia_watch` subscriptions on Tokyo testnet. The first is ClawGuardReceipts
`Anchored`/`Stopped`/`Rearmed` for the receipt signer, with `isStopped(signer)` evaluated in the same block. The
second is dreamDEX MarginBank `PositionUpdated` for the traded account. An on-chain stop, or a position the rules do
not allow, trips the kill switch without waiting for a poll. Design, live run and tx hashes:
[docs/REACTIVITY.md](docs/REACTIVITY.md).

## Evidence

See [docs/PROOF.md](docs/PROOF.md) for contract address and transaction hashes.

## Docs

- [docs/THREAT_MODEL.md](docs/THREAT_MODEL.md)
- [docs/DECISIONS.md](docs/DECISIONS.md)
- [docs/REACTIVITY.md](docs/REACTIVITY.md)
- [docs/SOLANA.md](docs/SOLANA.md)
- [feedback/](feedback/): reproducible reports on the perps SDK, contracts and docs

## X posts

Live on [@RUNECLAW_AI](https://x.com/RUNECLAW_AI) (5 Nov 2026):

1. [Blank check](https://x.com/RUNECLAW_AI/status/2118411003675176991) — rule gate between a bot and dreamDEX perps
2. [Proof](https://x.com/RUNECLAW_AI/status/2118411011556336020) — signed, hash-chained receipts anchored on Somnia
3. [Kill switch](https://x.com/RUNECLAW_AI/status/2118411025544286651) — Somnia Reactivity stop cancels resting orders

[![Claw Guard Perps pitch video (2:46, simulated Solana demo)](docs/media/claw-guard-perps-solana-pitch-thumb.png)](https://cdn.jsdelivr.net/gh/metafrogmeme-droid/claw-guard-perps-public@8b76f42ab87dda9fcd62d47f61f4d4e5eae28e32/docs/media/claw-guard-perps-solana-pitch.mp4)

**Pitch video (2:46, simulated Solana demo):** [watch in browser](https://cdn.jsdelivr.net/gh/metafrogmeme-droid/claw-guard-perps-public@8b76f42ab87dda9fcd62d47f61f4d4e5eae28e32/docs/media/claw-guard-perps-solana-pitch.mp4) · [file in repo](https://github.com/metafrogmeme-droid/claw-guard-perps-public/blob/main/docs/media/claw-guard-perps-solana-pitch.mp4)

## Licence

MIT, Copyright (c) 2026 Patrick Baur (RUNECLAW).
