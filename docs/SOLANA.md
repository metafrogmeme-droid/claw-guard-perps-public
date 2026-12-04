# Solana: liquidation guard and Velocity devnet adapter

Admin-only, devnet-only, and off by default. Nothing here runs unless `CGP_SOLANA` is exactly `1` or `true`.
Unset, `yes`, `on`, `TRUE` and everything else mean off: every Solana path then refuses with
`Solana support is off. It is admin-only and devnet-only; set CGP_SOLANA=1 to turn it on.` and the usage text
does not mention Solana. dreamDEX behaviour is unchanged either way.

Two parts:

1. A **liquidation guard** and a **keeper**. Chain-agnostic and pure. They work for any venue that reports
   account health, and are off unless the policy sets `minHealth`.
2. A thin **Velocity (Solana devnet) adapter**: the bot key is a _delegate_ of the owner's Velocity account.
   A delegate can place and cancel orders. It cannot withdraw. Before anything is signed, a **transaction
   guard** checks the exact bytes against the order the gate let through, and on a live run the node is asked
   to run those bytes first (the **pre-send simulation**).

## Liquidation guard

Health is a whole number 0-100: the share of collateral that the maintenance margin requirement leaves free,
rounded down. 100 means no requirement; 0 means at or past the line where the venue liquidates.
Distance to liquidation is the uniform adverse move, in bps of gross exposure, that would use up that buffer.
Both are computed now and projected after an intent (`src/risk/liquidation.ts`).

Policy fields (all optional, whole numbers 0-100, part of the policy hash when set):

| Field            | Effect                                                                                            |
| ---------------- | ------------------------------------------------------------------------------------------------- |
| `minHealth`      | an opening that would leave health below it is blocked: `LIQ_BUFFER_LOW`                          |
| `okHealth`       | an opening that would leave health below it (and at or above `minHealth`) needs the owner's OK: `LIQ_BUFFER_THIN` |
| `reduceAtHealth` | below it the keeper sends a reduce-only order sized to bring health back to `minHealth`           |

`okHealth >= minHealth`, `reduceAtHealth <= minHealth`, and the other two need `minHealth`. A policy without
them hashes exactly as before and the guard and keeper are off.

Codes (`src/gate/codes.ts`, their own lists next to the gate's):

| Code                       | Verdict       | Fires when                                                              |
| -------------------------- | ------------- | ----------------------------------------------------------------------- |
| `HEALTH_UNKNOWN`           | Blocked       | the venue reports no health, or the projection cannot be made           |
| `ACCOUNT_BEING_LIQUIDATED` | Blocked       | the venue flags the account as being liquidated or bankrupt, with or without a health figure |
| `LIQ_BUFFER_LOW`           | Blocked       | health after the order would be below `minHealth`                       |
| `LIQ_BUFFER_THIN`          | Needs your OK | health after the order would be below `okHealth`                        |

A verified reduce fires none of them: it is how the account gets out, and in the model it cannot lower health.
The verdict text is one of the same three wordings as everywhere else.

Limits of the projection: it assumes a fill in full at the mark, no fee, and unchanged collateral, and it moves
only the maintenance requirement of the order's own market. A real fill away from the mark, a fee, or a
size-dependent margin ratio can move health further.

### Keeper

`src/risk/keeper.ts` decides, `Engine.keep()` acts, and the session calls it once per cycle when the policy
sets `reduceAtHealth`:

- the venue flags the account, or health is 0: the kill switch trips (cancel, reduce to flat, openings
  blocked). The flag is checked first, so it trips the kill switch also when health is unknown;
- health at or above `reduceAtHealth`, or unknown: nothing;
- health below it: one reduce-only order, through the gate like any other order. The rate limit applies to it
  too, so a keeper reduce can be blocked as `RATE_LIMIT` right after a burst of orders.

It has no code path that builds an opening order. Each reduce is journaled: one `execution` receipt with
`action: keeper`, then the usual decision and execution receipts.

Where it runs in v1: in `session` (once per cycle) and in the scripted Solana demo (`demo --sim --venue
solana-sim`). `session` is not wired for Velocity and the live `demo` has no keeper tick, so **on a live
Velocity run the keeper does not run**: nothing reduces there on falling health. The liquidation codes above
still apply to every order of that run (for a policy that sets `minHealth`), and its kill switch trips on
drawdown only.

## Velocity devnet adapter

### What was checked, and what was not

Velocity is a rebuild of Drift v2. Its program source is not public yet, so the facts below come from the
published npm SDK's IDL (`velocity` v2.169.0) and from reading devnet.

- Program id `vELoC1audYbSYVRXn1vPaV8Axoa9oU6BYmNGZZBDZ1P`, **the same on devnet and mainnet**. The program
  id therefore proves nothing about the cluster. Only the genesis hash does.
- Checked on 2 Dec 2026 against devnet with read-only RPC calls and no key: the account layouts decode the
  three perp markets (SOL-PERP 0, BTC-PERP 1, ETH-PERP 2), both spot markets, the oracle accounts and user
  accounts to their on-chain names, grid and plausible values. Those market and oracle bytes are the fixture
  in `test/fixtures/solana/devnet-accounts.ts`. `doctor --venue velocity-devnet` was run read-only against
  devnet and answered.
- **Not verified** (it needs a signed transaction, which needs Patrick's own yes):
  - that the program accepts the order transaction this adapter builds, in particular the list of read-only
    accounts after state, user and authority (oracles, then spot markets, then perp markets). On a live run
    the node now answers this before anything is signed (see "Pre-send simulation");
  - how an immediate-or-cancel order must be sent. Drift v2 refuses the IOC flag on `place_perp_order`, so an
    `ioc` intent goes out as a limit order with a 30 s expiry and reports no fill at send; the fill is read
    back from the account. Kill-switch and keeper reduces are `ioc` intents, so this matters;
  - the layout of the liquidation event (no liquidation of a known account was at hand);
  - the meaning of single bits in `UserStats.delegate_permissions` (any bit set is reported as opted in);
  - how the devnet node words a send it refuses. The tests use made-up node errors; the code does not depend
    on the wording (see "When a send fails");
  - whether the venue takes a reduce-only order from an account it is already liquidating;
  - that the program keeps an order marked reduce-only from opening or adding to a position, as Drift v2
    does. The pre-send simulation offers a reduce-only order for signature without a clean run on that
    expectation (see "Pre-send simulation").
- **Not run either**: the simulation call. It needs no signature, but no live command has been run since it
  was added. Its request and answer were written from the validator's source (anza-xyz/agave:
  `rpc-client-types` and `rpc/src/rpc.rs`, read on 3 Dec 2026). The RPC documentation page could not be
  fetched that day. Taken from the source: the option names; that `sigVerify` and `replaceRecentBlockhash` are
  off unless set and cannot both be on; that a failed run is a normal answer with `err` set and its log
  lines; that `err` is written in every answer; and that bytes the node cannot decode are a JSON-RPC error.
  Not confirmed there: the defaults for `encoding` and `commitment`, so both are always sent. The failed run
  in the tests is made up, like the node errors above; the check reads only whether the node reports an error.
- On 2 Dec the three devnet oracle feeds were about 28 days old. With `maxMarkAgeSec` 120 every opening on
  devnet is blocked as `MARK_STALE` until the feeds are updated. Doctor says so.
- No Velocity SDK dependency. `@velocity-exchange/sdk` is Apache-2.0, but its dependency tree contains
  `bigint-buffer` (GHSA-3gc7-fjrx-p6mg, high, no fixed version), which would fail the audit job, and
  `tweetnacl` (Unlicense). Everything here is written on `node:crypto` and `fetch`. No code is copied from
  the SDK or any other repository; only layout facts from the IDL are used.

### Devnet only

`src/chain/solana/network.ts` accepts one genesis hash, `EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG`.
Mainnet (`5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d`), testnet and anything unknown are refused. The hash is
read from the node at start, again before every order is built, and once more by the signing function. The RPC
URL is never used as evidence.

### Transaction guard

`src/chain/solana/txguard.ts` is pure and imports no SDK. It takes the message bytes (what the signature
covers) and the order the gate let through, and passes only when the bytes are that order and nothing else:

- a legacy or v0 message with no address lookup table;
- one signer, the delegate, who also pays the fee;
- instructions only for the Velocity program and ComputeBudget (at most one unit limit and one unit price,
  under a fee cap);
- exactly one order instruction, `place_perp_order`, `modify_order` or `cancel_order`, of the kind expected;
- every decoded field equal to the intent: market, side, size, price, reduce-only, post-only, expiry; order
  type limit; no trigger, oracle offset, auction, user order id, other flag bits, builder index or builder fee;
  a cancel or modify names the exact order id;
- the instruction's accounts exactly state, user, delegate and the expected read-only accounts; only the
  delegate and the user account writable; no account key unused; the expected recent blockhash.

| Code                     | Blocks                                                                                      |
| ------------------------ | ------------------------------------------------------------------------------------------- |
| `TX_UNDECODABLE`         | bytes the decoder cannot account for one by one; an off-chain signed message                |
| `TX_LOOKUP_TABLE`        | any address lookup table (accounts the guard cannot see)                                    |
| `TX_PROGRAM_NOT_ALLOWED` | an SPL Token Transfer, Approve or SetAuthority, a durable nonce, a look-alike program       |
| `TX_IX_NOT_ALLOWED`      | withdraw, `transferDepositByDelegate`, `updateUserDelegate`, signed-message orders, bulk orders and cancels, an unknown instruction, compute-budget abuse |
| `TX_SIGNER_MISMATCH`     | a fee payer or authority that is not the delegate; a second signer                          |
| `TX_INTENT_MISMATCH`     | no or more than one order instruction, another kind than expected, or any field, account or the blockhash differing from the gated intent |

A block is `Blocked by your rule: <codes>`. The adapter returns it as a failed venue result, so it is in the
journal like any other venue answer, and nothing is signed. `modify_order` is on the allowlist, but the
adapter builds only place and cancel in v1. Signed-message (off-chain) orders are refused in v1: the only
function that signs takes a message and its expectation and runs the guard first.

What the guard cannot see: instructions a program calls internally, and a program upgrade. The allowlisted
order instructions move no tokens as far as the IDL shows, but the program is upgradeable by its owner.

### Pre-send simulation

The transaction guard reads the bytes. It cannot tell whether the program will take them. A node can:
`simulateTransaction` runs a transaction against the node's own state and sends nothing. It is a read and
needs no valid signature, so it is asked before the owner is. The node does the same on its own when a
transaction is sent (preflight), but by then the signature exists: a refusal there leaves a signed
transaction, an `uncertain` receipt and a daily limit that still counts the order.

On a live run the sender works in this order (`src/chain/solana/sender.ts`):

1. the transaction guard, on the exact bytes;
2. the delegate key, then the cluster (genesis hash);
3. **the node runs the bytes** (`src/chain/solana/simulation.ts`);
4. the owner is asked at the terminal;
5. the signature, on that same buffer, and the send.

What is run is the message that would be signed, byte for byte, behind one all-zero signature. The node is
told not to check the signature (`sigVerify: false`), to keep the blockhash as written
(`replaceRecentBlockhash: false`), and to use the `confirmed` level the blockhash was read at.

| Code                   | When                                                                                          |
| ---------------------- | --------------------------------------------------------------------------------------------- |
| `TX_NOT_SIMULATED`     | the simulation could not be run or read: the node did not answer, refused the request, or answered without a result |
| `TX_SIMULATION_FAILED` | the node ran the bytes and the run ended in an error                                          |

A clean run is `Allowed: within your limits`. Without a clean run, what the code does depends on what the
transaction is:

| The transaction | Without a clean run | What happens |
| --- | --- | --- |
| an order that can open or add to a position, or a change to a resting order | `Blocked by your rule: <code>` | nobody is asked, nothing is signed, nothing is sent |
| an **exit**: a cancel, or an order marked reduce-only | `Needs your OK: <code>` | it is not held back: the owner is asked as for every signature, with that wording at the head of the prompt, and it is signed only on the typed yes |

**A block.** The adapter returns it as a failed venue result with the code as `errorName` and the wording as
`error`, so it is in the journal like a guard block. An opening gets its daily notional back, and the block
counts as a venue failure.

**An exit** (the owner's call of 3 Dec 2026, decision 32 in [DECISIONS.md](DECISIONS.md)). An exit takes
risk off: a cancel removes a resting order, and a reduce-only order is one the program is expected to keep
from opening or adding. If exits were held back as well, a node that answers reads but cannot simulate (a
rate limit, a call it does not offer) would stop every cancel and every reduce, a kill switch's included,
and what remains could only be closed in the venue's own interface. So an exit goes on to the owner:

- What an exit is, is read from the bytes. The sender takes it from the expectation the transaction guard
  has just checked against them, and the guard pins the kind of instruction and the reduce-only mark. A
  caller cannot name an opening an exit: bytes that do not match are stopped as `TX_INTENT_MISMATCH` before
  the node or the owner is asked.
- It is every cancel and every reduce-only order, whoever asked: a requote cancel of the demo, the kill
  switch's cancels and reduces, a reduce-only order an agent sends, and the keeper's reduce once a live run
  has a keeper tick (v1 has none). The sender cannot tell who asked. Keeping it to the kill switch alone
  would need a mark passed through the venue interface.
- A change to a resting order is not an exit, whatever it sets: it can raise the size or the price. The
  adapter builds none.
- The owner still decides. The `[simulation]` line names the code and what the node said, the prompt starts
  with `Needs your OK: <code>` on a line of its own, and without the typed yes nothing is signed.
- The result carries the note, whatever came of it: sent, not confirmed by the owner, not signed, or not
  seen confirmed. The venue result has it as `simulation` (the wording with the code), the execution receipt
  of that cancel or order has the same field, and the HTML trace shows it on that row. A receipt without the
  note is what it was before.

At the terminal, for a cancel the node could not be asked about:

```text
[simulation] TX_NOT_SIMULATED: the simulation could not be run: <the cause>; a cancel or a reduce-only order is not held back, so you are asked next; nothing is signed yet
Needs your OK: TX_NOT_SIMULATED
Sign and send on Solana devnet: cancel order 7 on SOL-PERP? Type yes to sign:
```

What this costs, and what it does not cover:

- An exit can be signed without the node having run it. When the node says it would fail and the owner
  signs it all the same, the node will most likely refuse it again at the send (preflight). That is a failed
  send: a signature, the node's refusal, and the wait through the status reads (30 reads one second apart on
  a live run) before the result says it was not seen confirmed. The note is next to it. See "When a send
  fails".
- That the devnet program keeps a reduce-only order from opening or adding has not been verified (Drift v2
  does). Two checks in this tool do not depend on it: the gate passes a reduce-only intent only when it
  shrinks the position it read and does not cross zero (`NOT_REDUCING` otherwise), and the transaction guard
  pins that size. What they cannot see is a position that changed after the gate read it.
- A node that does not answer at all is not helped by this. The reads that come first fail (the cluster
  check, the account, the blockhash), and nothing is signed, as before.
- An opening is never offered this way. With a node that cannot simulate nothing is opened or added to.

What the node said (its error, and the program's last log line) is printed on the `[simulation]` line, made
printable and cut short. It is not in the receipt. The receipt has the code and the wording only, so text
from a node never becomes part of a verdict.

What a clean run shows: at that moment, on that node's state, the program ran these bytes to the end. On a
live run that answers the first open point of "What was checked, and what was not" before anything is
signed. It is reached only by a transaction the gate and the guard let through: with the devnet prices as
old as on 2 Dec every opening is blocked as `MARK_STALE` first, and the node is not asked at all. What a
clean run does not show:

- that the transaction still passes when it lands. The account and the prices move on, and the blockhash
  ages while the owner is asked. The node's own preflight at the send stays on, and a refusal there is
  handled as before (see "When a send fails");
- that the order rests or fills;
- that the node tells the truth. A node that answers "clean" to everything brings back the state before
  this check, with the guard and the owner's yes still in front of the signature. A node that answers
  "would fail" to everything stops every order that can open or add. It does not stop a cancel or a
  reduce-only order: the owner is asked about those, with the code in the prompt;
- anything about the signature. It does not exist yet.

The node sees the unsigned order before the owner has said yes. It is the node the signed transaction would
go to a moment later.

Where it runs: in `demo --venue velocity-devnet`, always. The live sender is built by `liveVelocitySender`
(`src/cli/solana.ts`), which takes only a node that can simulate, and there is no option to send without
asking it.
Not in `demo --sim --venue solana-sim`, which has no node, and not in `doctor`, which builds no transaction.

### Linked bot key

- The owner creates a Velocity user account and sets the bot's public key as its delegate
  (`updateUserDelegate`, signed by the owner, outside this tool).
- A delegate can trade. `withdraw` always needs the owner's signature.
- `transferDepositByDelegate` (moving deposits between the owner's sub-accounts) works only if the owner
  opted in with `updateUserAllowDelegateTransfer`. It is off by default. **Doctor warns when it is on.** The
  guard blocks that instruction either way.
- The adapter refuses to start unless the loaded key is the account's delegate and is not its owner.

Health on Velocity is this tool's own estimate: collateral is the quote deposit plus unrealized PnL at the
oracle price; the maintenance requirement is each position's notional times its market's maintenance ratio.
It is not the venue's own figure (no size premium, no resting orders, no unsettled funding). An account that
holds anything the estimate does not model (another spot balance, a borrow, an isolated position, spot
orders, a closed position whose PnL the venue has not settled yet) has no health, and a policy with health
limits then blocks its openings as `HEALTH_UNKNOWN`.

Two things follow from that last case. After a position is closed, health is unknown until its PnL is
settled on the venue, and every opening is blocked until then. This tool sends no settle instruction: only
place, modify and cancel are on the allowlist. And the venue's liquidation flag does not depend on the
estimate: it is read from the account's status bits and reported whether health is known or not, so
`ACCOUNT_BEING_LIQUIDATED` and the keeper's kill switch still fire for such an account.

### When a send fails

`place` and `cancel` answer with a result and do not end with an error, so a failure is in the journal like
any other venue answer, and a kill switch goes on to its next cancel and to its reduces. (One exception, as
before: an intent with a side or order type the adapter does not know. The gate blocks those first.)

| Where it fails | What the execution receipt shows | Daily notional of an opening |
| --- | --- | --- |
| before anything is signed: the account read, the blockhash, building the message | `ok: false`, `errorName: NotSent`, the cause, "nothing was signed", no `txHash` | given back |
| the transaction guard blocks, or the sender does not sign (the owner says no, the node is not on devnet, the key cannot sign) | as before: the `TX_` code, or `NotConfirmed` with the reason; no `txHash` | given back |
| live run, an order that can open or add: the node says the bytes would fail, or the simulation cannot be run | `ok: false`, `errorName: TX_SIMULATION_FAILED` or `TX_NOT_SIMULATED`, the wording as `error`, no `txHash`; nobody was asked | given back |
| live run, a cancel or a reduce-only order: the same answer from the node | not a failure by itself: the owner is asked. The receipt is the row that fits what came after (the owner said no, it was sent, or it was signed and not seen confirmed) and carries `simulation: "Needs your OK: <code>"` next to it | none was counted: it opens nothing |
| signed, and then the node refuses the send, the call fails, or the status never shows it | `ok: false`, `txHash` (the signature), `uncertain: true`, both error texts | stays counted: it may still land |
| signed, and it failed on chain | `ok: false`, `txHash`, `uncertain: true`, "failed on chain" | stays counted |
| the sender itself ends with an error (`GuardedSender` does not; another implementation of the port could) | `ok: false`, `uncertain: true`, no `txHash`: it is not known whether anything was signed | stays counted |

- The signature in `txHash` is computed from the bytes this tool signed. It is not the node's answer, so a
  node cannot name another transaction. When the node answers with another signature, this tool's own
  signature is still the one that is polled, and the node's answer is in the error text if the order is not
  seen confirmed.
- A status read that fails counts as a read that saw nothing. After three in a row the wait ends with "it
  may still land" (a node that does not answer would otherwise cost a request timeout per read).
- A failed send counts as a venue failure, and so does a blocked simulation: `maxConsecutiveFailures` of
  them in a row block openings as `FAILURE_LOOP`. A verified reduce still passes that rule.
- A cancel has no `uncertain` field: a failed cancel with a `txHash` is the same case.
- Reading the account for a snapshot can still fail with an error, as on dreamDEX, and is not tried again. A
  kill switch that cannot read the account at all stops there.

## Commands

```bash
CGP_SOLANA=1 pnpm cli doctor --venue velocity-devnet
```

Read-only. Needs `VELOCITY_USER_ACCOUNT` and `SOLANA_DELEGATE_ADDRESS` (the delegate's public address) in the
environment or the env file. It loads no key. It prints the cluster, the account, owner and delegate, health
and distance to liquidation, the markets with price age and margin ratios, and the policy, and it warns about
the delegate-transfer opt-in, stale prices, and unknown or low health.

```bash
CGP_SOLANA=1 pnpm cli demo --sim --venue solana-sim
```

In memory, no network, no key. A scripted account with 100 USD: an allowed order, `LIQ_BUFFER_THIN` held for
the owner, `LIQ_BUFFER_LOW` blocked, a transaction with an extra token transfer refused by the guard, the
keeper reducing after a 5% fall, and the kill switch when the venue flags the account. Every order is built
and guarded as a real Velocity message before the in-memory fill. The journal and trace go to
`runs/solana-sim/`, which the host guard does not read.

```bash
CGP_SOLANA=1 pnpm cli demo --venue velocity-devnet
```

Live on Solana devnet. It loads the delegate keypair from the file named by `SOLANA_DELEGATE_KEYPAIR`, kept
outside the repo. **Every signature is asked for at the terminal** (orders, cancels and kill-switch reduces);
`--yes` is not read there, and without a terminal nothing is signed. Before each prompt the node is asked to
run the transaction, and its answer is printed on a `[simulation]` line. An order that can open or add and
that would fail, or could not be simulated, is not offered for signature. A cancel or a reduce-only order is
still offered, and the prompt then starts with `Needs your OK:` and the code. It uses the host guard files
like a live dreamDEX run. This command has been built and unit-tested but **never run**: that needs
Patrick's own yes.

Every other command (`session`, `fill`, `rest`, `kill`, `oneshot`, `probes`, `watch`) refuses a Solana
`--venue` in v1, and so does `--vault`.

That leaves **no stop command for a live Velocity run**: `kill --venue velocity-devnet` is refused, and the
live demo does not cancel the quotes of its last cycle when it ends. Orders and positions that remain are
closed by the owner in the venue's own interface.

Where the flag is read from: with `--venue`, from the process environment and from the env file (`--env`,
default `~/.config/claw-guard-perps/env`); a value in the process environment wins. The usage text looks at
the process environment only.

| Setting                   | Meaning                                                                       |
| ------------------------- | ----------------------------------------------------------------------------- |
| `CGP_SOLANA`              | `1` or `true` turns the Solana paths on                                       |
| `VELOCITY_USER_ACCOUNT`   | the Velocity user account the delegate trades for (base58)                    |
| `SOLANA_DELEGATE_ADDRESS` | the delegate's public address, for doctor                                     |
| `SOLANA_DELEGATE_KEYPAIR` | path to the delegate keypair file, outside the repo; live demo only           |
| `SOLANA_RPC_URL`          | optional, default `https://api.devnet.solana.com`; never trusted for the cluster |

## Where things are

| Path                                   | What                                                               |
| -------------------------------------- | ------------------------------------------------------------------ |
| `src/risk/liquidation.ts`              | health, distance to liquidation, projection                        |
| `src/risk/keeper.ts`                   | the keeper's decision                                              |
| `src/gate/liquidation-gate.ts`         | the four codes, merged into the gate's decision                    |
| `src/chain/solana/txguard.ts`          | the transaction guard                                              |
| `src/chain/solana/message.ts`          | message decoder (legacy and v0) and legacy encoder                 |
| `src/chain/solana/velocity-ix.ts`      | order instruction data                                             |
| `src/chain/solana/network.ts`          | genesis-hash check                                                 |
| `src/chain/solana/sender.ts`           | the one function that signs                                        |
| `src/chain/solana/simulation.ts`       | the pre-send simulation check, its two codes, what an exit is      |
| `src/chain/solana/rpc.ts`              | the JSON-RPC client: the reads, the simulation, the one send       |
| `src/chain/solana/velocity-reader.ts`  | account decoding over JSON-RPC                                     |
| `src/venue/velocity.ts`                | the venue adapter                                                  |
| `src/venue/solana-sim.ts`              | the sim                                                            |
| `src/cli/solana.ts`                    | doctor, the scripted demo, the sender of the live demo             |
| `scripts/record-velocity.ts`           | records the devnet account fixture (read-only)                     |

## Built during the hackathon (2-8 Dec 2026)

The plan was written on 1 Dec 2026, with read-only research and no code. Everything in this feature was
written and committed from 2 Dec 2026 00:21 UTC on. Commit dates are as git recorded them; none was altered.

On main the feature is one squash commit, `450c89c` (PR #65, merged 2 Dec 2026). The table below is the
history of the branch it was squashed from: `f4d804a..035f588` on `feat/solana-liquidation-guard`
(`f4d804a` was main then and is not part of it), plus `1940b71`, the commit that updated this table. Those
commits are on that branch, not on main.

| Commit    | What                                                                                   |
| --------- | -------------------------------------------------------------------------------------- |
| `33490df` | failing tests for the liquidation guard, the keeper and the Solana adapter             |
| `2b57590` | liquidation guard and keeper                                                           |
| `8987ffd` | Solana core: transaction guard, decoder, genesis check, RPC client, sender, reader     |
| `c7bf2b4` | Velocity devnet venue, Solana sim, venue addresses widened to string                   |
| `a72dccd` | CLI: `--venue velocity-devnet` and `solana-sim`, hidden while the flag is off          |
| `5711e91` | gitleaks rules for Solana keypairs, `.gitignore`, `.env.example`                       |
| `34031f1` | lockfile: cross-spawn 7.0.6 to 7.1.2 (a critical advisory in a dev dependency; not part of the feature) |
| `10dd703` | docs: this document, threat model rows, decisions 26-28                                 |
| `035f588` | `pnpm.overrides`: ws 8.23.1 (a high advisory published on 1 Dec; not part of the feature, and it touches the WebSocket library under the dreamDEX path) |

### Follow-up (3 Dec 2026)

An audit of `450c89c` against the brief found two defects in the live Velocity path and four tests that
passed for a weaker reason than their name said. On main the follow-up is one squash commit, `888a8a7`
(PR #66, merged 3 Dec 2026). The table is the history of the branch it was squashed from: `450c89c..f9308c7`
on `humanoid-traders/tender-rubin-5dz0kv`. Those commits are on that branch, not on main.

| Commit    | What                                                                                              |
| --------- | ------------------------------------------------------------------------------------------------- |
| `97a28f7` | failing tests for a failed send and for the liquidation flag without health; stronger tests for the refused instructions, the off-chain path, the CLI with the flag off, and "the keeper never opens" |
| `95f103c` | a failed send is a result, and a signature that exists is never dropped (sender, adapter)         |
| `d80658c` | the venue's liquidation flag reaches the keeper and the gate also when health is unknown          |
| `f9308c7` | docs: a failed send in the journal, the flag without health, where the keeper runs, this section  |

### Pre-send simulation (3 Dec 2026)

Built on the same branch after PR #66 was merged. `a3cc3b7` merges main (`888a8a7`) into the branch and
changes no file. Commit range: `a3cc3b7..3385d91`, plus the commit that updates this document for the exit
rule. PR #66 was closed by its merge before these were written, so they are on the branch and not on main.
They are put to main as one draft pull request of their own. If that is squash-merged, main gets one more
commit and these stay on the branch.

| Commit    | What                                                                                              |
| --------- | ------------------------------------------------------------------------------------------------- |
| `50e388c` | failing tests for the pre-send simulation: the check, the RPC read, the order of the sender's steps, the adapter and engine results, the live wiring |
| `a92027e` | the simulation read, the check and its two codes, the sender step before the owner is asked, the adapter mapping, the live wiring |
| `85fdb62` | docs: the pre-send simulation here and in the threat model, decisions 30 and 31                   |
| `f772053` | failing tests for the exit rule: a cancel or a reduce-only order is not held back by the simulation and its result carries the note; an order that can open or add, and a change to a resting order, stay blocked |
| `3385d91` | the exit rule: three verdicts for the check, the exit read from the expectation the guard checked, the note in the result, the receipt, the trace and the prompt |
