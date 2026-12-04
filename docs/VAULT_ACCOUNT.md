# Vault account target (draft)

> **The Vault link model is unconfirmed.** There has been no logged-in probe of how a strategy vault account is
> linked to a bot key. Public docs for Link a Bot
> (<https://app.dreamdex.io/docs/trading/common/link-a-bot.md>) say a linked key can place, cancel and reduce
> orders for a wallet and cannot withdraw or transfer funds. The new Vault System is a different product from the
> old per-pool funding vault: the testnet app page is <https://app.testnet.dreamdex.io/vaults> (strategy vaults,
> deposit USDso, 24h lockup). Developer docs for that product are not published yet. This design follows the
> public Link a Bot rules, and the uncertainty stays here until a probe settles it.

Testnet only: Somnia Tokyo testnet, chain 50383. Every other chain id is refused (5031, 50321 and any other).

## What it is

Claw Guard can trade FOR a vault account: the account the bot key is linked to. The vault account is set apart
from the bot key (the sender), and it gets its own caps. Claw Guard stays the rule the bot cannot skip: every
place, cancel and reduce for the vault account goes through the gate and the vault gate, and each one is journaled.

How it maps onto what already exists:

- **Venue writes** reuse the linked-bot-key path in `src/venue/dreamdex.ts`: `placeOrderFor` and `cancelOrderFor`
  with `owner` set to the vault account, simulated before they are sent. The venue mode is still `linked-bot-key`.
  This only works if a strategy vault account links a key the same way a wallet does. That is open question 1.
- **"Reduce"** means a reduce-only close: a `placeOrderFor` that the gate verifies shrinks the position and never
  passes zero. The pool's `reduceOrderFor` (shrinking a resting order) is not wired.
- **The vault gate** (`src/vault/rules.ts`) runs next to the pre-trade gate. Its codes are merged into the same
  decision with the same three wordings, for example `Blocked by your rule: VAULT_DAILY_CAP`. The gate's own rule
  list (`src/gate/codes.ts`) is not changed.

## Config

One JSON file, passed with `--vault <file>`. Example (placeholder address, no live account):
[vault-account.example.json](vault-account.example.json).

```json
{
  "version": 1,
  "chainId": 50383,
  "vaultAccount": "0x00000000000000000000000000000000000000aa",
  "botKey": "0x…optional: the linked key address; any other sender is refused",
  "caps": { "maxOrderNotionalUsd": "12", "maxPositionNotionalUsd": "30", "maxDailyNotionalUsd": "60" }
}
```

- `chainId` must be `50383`. A file naming any other chain does not parse.
- `vaultAccount` is the account whose margin backs the orders. It must not be the zero address and must not equal
  `botKey`.
- `OWNER_ADDRESS` in the env file must be empty or equal to `vaultAccount`. A different address is refused: the run
  would have two targets.
- The bot key itself still comes from the env file outside the repo, as before. Nothing in the vault config is a
  key.

Commands that accept `--vault`: `doctor`, `rest`, `fill`, `kill`, `session` (with `--sim` the sim account is the
vault account and the sender is `botKey`, or a placeholder when none is set). Every other command refuses it.

```sh
pnpm cli doctor --vault my-vault.json            # read-only: vault account, sender, link place/cancel, caps, counter
pnpm cli rest --sim --vault docs/vault-account.example.json
```

## Rules

| Code | Applies to | Fires when |
| --- | --- | --- |
| `VAULT_ACTION_NOT_ALLOWED` | any action | the action is not `place`, `cancel` or `reduce` (withdraw, transfer, deposit, voucher claim, anything else) |
| `VAULT_CHAIN_REFUSED` | any action | the chain is not 50383 (the existing `assertTestnetChainId`) |
| `VAULT_ACCOUNT_MISMATCH` | any action | the venue trades an account other than `vaultAccount` |
| `VAULT_KEY_MISMATCH` | any action | the sender is the vault account itself, the venue is in own-account mode, or the sender is not `botKey` |
| `VAULT_COUNTER_UNREADABLE` | opening | the vault's daily counter cannot be read |
| `VAULT_ORDER_CAP` | opening | order notional above `maxOrderNotionalUsd` |
| `VAULT_POSITION_CAP` | opening | the vault's position notional after the order (at the mark) above `maxPositionNotionalUsd` |
| `VAULT_DAILY_CAP` | opening | the vault's opening notional today plus this order above `maxDailyNotionalUsd` |

An opening is any order that is not a verified reduce. A verified reduce and a cancel are never capped: they only
remove risk, and the gate treats a verified reduce the same way. A claimed reduce that does not shrink the
position is capped like an opening. The vault caps apply on top of the policy caps, never in place of them.

The engine refuses to start (`Engine` constructor) when the venue does not trade the vault account through a
separate key, or the chain is not 50383. A cancel the vault gate refuses is not sent; its execution receipt says
why.

## Daily counter

`runs/vaults/<account>/<day>.ndjson`: one append-only file per vault account and UTC day, the same record format
as the host counter (`docs/GUARD_STATE.md`). An opening for the vault is counted there against the vault cap first
and then in `runs/guard-state.json` against the policy cap, so the host reserve is still the last read before the
venue call. If the host counter refuses, the vault reservation is given back. A definitive venue rejection gives
both back. An uncertain send (a timeout, a failure with no named pool error) stays counted in both.

What it does not cover: it has no second copy, so deleting a vault day file lowers the vault count (the host counter
still bounds the total). A day file dated after the clock, or one that does not parse, blocks openings for the
vault until it is fixed; reduces and cancels still go out.

## Receipts

The decision receipt for a vault order carries a `vault` record (account, chain id, action, vault codes, caps,
counted notional today). A cancel's execution receipt carries the same record with action `cancel`. No new
receipt kind, so the contract and the anchoring are unchanged. With no `--vault`, receipts are exactly as before.

## Withdraw

The bot key has no withdraw path here. `VAULT_ACTIONS` is `place`, `cancel`, `reduce`. The `Venue` interface has
no withdraw or transfer method. The linked-key ABI the adapter signs with holds `placeOrderFor`, `cancelOrderFor`
and `isOperatorAuthorized` only, and a test fails if a withdraw or transfer function is added to it. The voucher
claim already refuses a linked key. Per the public Link a Bot rules the pool would also refuse a withdraw from a
linked key; that is the venue's rule, not one this repo can check.

## Open questions

1. Can a strategy vault account (Vault System) link a bot key at all, and is it the same per-pool operator grant
   (`placeOrderFor` / `cancelOrderFor` / `reduceOrderFor`) a wallet gives?
2. Does `isOperatorAuthorized(vault, key, selector)` answer for a vault account? `doctor --vault` prints it.
3. Are a vault's margin and positions read from the same MarginBank and pool calls as a wallet's?
4. Does the 24h lockup, or the vault manager role, change what a linked key may do (cancels during the lockup,
   reduces, the kill switch's flatten)?
5. Who can unlink the key from a vault, and does an unlink cancel resting orders?

Until a logged-in probe answers these, treat a live `--vault` run as unverified. Nothing in this change has run
against the venue.
