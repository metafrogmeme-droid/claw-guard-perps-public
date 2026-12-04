# Mainnet readiness (the extra $200): plan only, no mainnet action

The MVP track pays $200 more if the MVP **places orders on perps mainnet within 30 days of the perps mainnet launch**. We have not touched mainnet; this lists what it would take. Nothing below has been done. The repo has no mainnet network profile, no mainnet RPC and no mainnet flag.

## Which chain is perps mainnet: unconfirmed

Perps mainnet has not launched, and its chain id is not confirmed. Two candidates are known today:

| Chain id | Name | What we know |
| --- | --- | --- |
| 5031 | Somnia mainnet (Global L1) | `@somnia-chain/markets-sdk` 0.32.1 ships `SOMNIA_MAINNET_ADDRESSES` for this chain, with no perps MarginBank or pools. Native gas token SOMI. |
| 50321 | Somnia Tokyo mainnet | SDK 0.32.1 has no entry for it. Tokyo testnet 50383 is where dreamDEX perps run today. |

Both ids are on the refuse list (`REFUSED_CHAIN_IDS` in `src/venue/network.ts`), so the tool will not start on either. Being on that list says nothing about which one perps will use.

**USDso is a different token on each chain.** Tokyo mainnet USDso is `0xcEa80aEb6ed4Ed526d71f34EfED047904C0e387a` ([dreamDEX contract addresses](https://app.dreamdex.io/docs/developers/contracts/contract-addresses)). USDso on 5031 is a different contract. Margin funded on one chain is not margin on the other, and an address copied from one chain is wrong on the other.

Until the launch names the chain, every step below says "the perps mainnet chain". The chain id, RPC, USDso address, gas token and contract addresses come from the launch announcement, the SDK release and the dreamDEX contract-address page at that time, not from this doc.

## What exists today

- The gate, the venue adapter, receipts, the kill switch and the Reactivity watcher run on Tokyo testnet (chain 50383) with a linked bot key (`placeOrderFor` / `cancelOrderFor`).
- `assertTestnetChainId` refuses to start on any chain other than Tokyo testnet 50383, on purpose. It names 5031 and 50321 as refused mainnet chain ids; any other id gets the plain "expected Tokyo testnet" refusal.
- `@somnia-chain/markets-sdk` 0.32.1 has mainnet addresses only for 5031, and none for perps. Perps mainnet has not launched.

## Needed on launch day (owner actions in bold)

| # | Step | Who | Notes |
| --- | --- | --- | --- |
| 0 | Confirm the perps mainnet chain id from the launch announcement, the SDK release and the dreamDEX contract-address page; record the id and the sources | dev, **owner OK** | 5031, 50321 or another id. Nothing below starts before this |
| 1 | Update the SDK to the release that has the perps mainnet addresses | dev | pin the version; read the changelog for renamed methods; check which chain id the perps addresses are for and that it matches step 0 |
| 2 | Add a `mainnet` network profile for the confirmed chain id only, behind an explicit `--network mainnet --i-understand-real-funds` flag | dev | a separate env file and a separate journal dir; inside that profile only, lift the refusal for the confirmed id; the other candidate stays refused; the testnet default stays |
| 3 | Rerun `doctor` on the perps mainnet chain: chain id equals the id from step 0, USDso address equals that chain's USDso, markets, decimals, tick and lot, link status | dev | read-only |
| 4 | **Fund the owner wallet with real USDso of the perps mainnet chain and a little of that chain's gas token for the bot key** | **owner** | the smallest amount that covers one order's margin and fees; Tokyo USDso and 5031 USDso are different tokens; do not assume the gas token, take it from step 0 |
| 5 | **Link a fresh bot key to the owner wallet in the dreamDEX app on the perps mainnet chain (place and cancel only)** | **owner** | never reuse the testnet key |
| 6 | Deploy ClawGuardReceipts on the perps mainnet chain, or anchor only, from the bot key | dev, **owner OK** | the contract is small; or skip anchoring for the first order and keep the signed journal |
| 7 | Mainnet policy: one market, $10 per order, $10 per position, $20 per day, 1x, Needs your OK on every order, 100 bps drawdown stop | dev, **owner sets** | tighter than testnet |
| 8 | Place one post-only order far from the mark, cancel it, and record both tx hashes | dev, **owner OK each time** | "places orders" is satisfied by a real placement; no fill needed |
| 9 | Optional: one owner-approved minimal taker fill and a reduce-only close, as on testnet | **owner** | only if they want fill proof |
| 10 | Add `docs/PROOF_MAINNET.md` with the chain id, the hashes and the sources from step 0, and update the README and the DoraHacks entry | dev | within the 30 days |

## Risks and guards

- **Wrong chain:** funding, linking or deploying on the candidate that perps did not launch on. Step 0 comes first, and `doctor` checks the chain id and the USDso address before any owner action.
- **Real funds:** the bot key can only place and cancel for the owner. It cannot withdraw. The gate caps are the second line.
- **Host guards:** the local stop, the append-only daily counter and the host pause flag are checked before every opening order ([GUARD_STATE.md](GUARD_STATE.md)).
- **New contracts at launch:** wait for the first day's incidents to settle, then place the order within days 2 to 7.
- **Gas token:** confirm the native gas token of the perps mainnet chain (SOMI on 5031). Keep the session gas floor check (`minGas`) with a value for that chain.
- **Secrets:** a new key in a new env file, never committed; gitleaks runs in CI on the full history.

## Effort

About half a day of dev work, plus the owner's funding and linking. Most of it is config and proof, not new code.
