# Threat model

Claw Guard sits between an agent that proposes orders and the key that signs them. The agent is untrusted: it may be
wrong, buggy, prompt-injected or looping.

| Threat | Control |
| --- | --- |
| Agent trades a market the owner never chose | market allowlist (`MARKET_NOT_ALLOWED`), owner OK on first order per market |
| Unit mistakes (18 decimals instead of 8, wrong tick) | pinned base decimals, `DECIMALS_MISMATCH`, `MARKET_DECIMALS_CHANGED`, tick/lot/min checks |
| Fat-finger price or size | `PRICE_FAR_FROM_MARK`, per-order, daily and position notional caps, leverage cap, venue max size |
| Acting on stale or missing prices | `MARK_UNKNOWN`, `MARK_STALE`, `VENUE_UNPRICEABLE`: unknown blocks, it never passes |
| Order spam or a retry loop | orders-per-minute limit, open-orders cap, `FAILURE_LOOP` after N venue rejects. A verified reduce-only close is exempt from `FAILURE_LOOP`, so the account can still be flattened; the orders-per-minute limit still applies to it |
| Agent says "reduce" but adds | `NOT_REDUCING` checks the real position |
| Drawdown spiral | kill switch on drawdown from peak: cancel, reduce, block until re-armed by the owner |
| Agent edits its own history | receipts are signed and hash-chained; the contract refuses gaps, forks, replays and reorders |
| Key leak | bot key is a testnet linked key: it can place and cancel for the owner but cannot withdraw. Keys live in an env file outside the repo (chmod 600); gitleaks scans every PR, every push to main and the full history |
| Wrong network | the network module refuses any chain id except Tokyo testnet 50383 |
| Bot linked to a vault account trades the wrong account, over the vault's limits, or tries to move funds | `--vault` target (draft; the vault link model is unconfirmed): the engine refuses to start unless the venue trades the vault account through a separate key on chain 50383; every place, cancel and reduce passes the vault gate (action set place/cancel/reduce only, account, key, chain, per-vault order/position/daily caps) and is journaled. See [VAULT_ACCOUNT.md](VAULT_ACCOUNT.md) |
| The venue deletes a stop-loss it holds for the account (referred to as Aetherion C-001) | see [Venue stop-losses](#venue-stop-losses-c-001) below |

Out of scope: a compromised machine that holds the bot key (it can bypass the gate), venue-side bugs, and oracle
manipulation beyond the mark-deviation check.

## Venue stop-losses (C-001)

As the case was described to us: a stop order on dreamDEX carries prepaid gas, a wall of minimum-size bids makes its fill cost more than that gas during a tick, and the venue deletes the stop while the position stays open. Claw Guard places no stop on the venue, so its own stops (drawdown kill switch, session loss stop, the skew maker's per-trade stop) are not touched. For a stop the owner holds on the venue, `Engine.reconcileVenueStops` compares the venue's stop list with the previous one; a stop that is gone while its position is still open turns the local stop on (kill journal and guard file) with one journal record, sends no order and puts no stop back. A verified reduce-only close passes `FAILURE_LOOP`, so a close-out keeps trying while the venue rejects. The session loop calls the reconcile only when session rule 5 (`venueStops`) is on; it is off by default, see [SESSION_RULES.md](SESSION_RULES.md#5-venue-stop-reconcile-venuestops). Still open: the venue in the tests is synthetic, and the live adapter's stop listing (the venue's indexer) has not run against the venue yet.

## Reactivity watcher (`watch --react`)

| Threat | Effect | Handling |
| --- | --- | --- |
| Socket drops, pushes missed | a stop lands while the watcher is deaf | reconnect with backoff; on every (re)subscribe, re-read `isStopped` over RPC and react to the state, not only to events |
| Node sends a forged or wrong push | a needless kill | a push can only trip the kill switch (cancel, reduce, block); it can never loosen a verdict or send an opening order |
| Push for another signer or account | a wrong reaction | the node filters on topic1, and the watcher re-checks the decoded signer/account before reacting |
| Watcher and trader send at the same time | a nonce race, one tx fails | a failed venue call is a receipt and counts toward the failure-loop rule; the kill switch re-reads the account before cancelling |
| Stop key leaked | anyone with it can stop the bot | a stop only removes risk; re-arming also needs the key, so treat it like the gate key |

## Session rules (`session --rules`)

Bot-side rules (RPC health gate, close-out retry budget, profit rules, loss cooldown) can only pause, skip or end;
they never change a guard limit. Risks and handling per rule: [SESSION_RULES.md](SESSION_RULES.md#threat-model-notes).

## Probe run (`probes`)

The probe run sends 65 deliberately wrong orders through the real gate to show, with receipts, that each rule
holds. Details and the full list: [PROBES.md](PROBES.md).

| Threat | Effect | Handling |
| --- | --- | --- |
| A probe gets past the gate | a wrong order reaches dreamDEX | every probe goes through a fence venue; only the one control quote (`ctl-forward`) is ever sent, and the run fails if the venue count is anything else |
| Untyped agent output (JSON) with a bad shape | a side like `"buy"` sent as a short; a number quantity makes the gate throw | found by this run, fixed: `INTENT_MALFORMED` is checked first, blocks with a receipt and never throws; a malformed intent is never sized or sent; the venue adapters also refuse any side other than exactly `long`/`short` and any unknown order type ([DECISIONS](DECISIONS.md) #13) |
| Replayed intent | the same order sent again | intents carry no nonce, so a replay is a new order: bounded by the rate limit, daily cap and open-orders cap, and logged as its own receipt. A nonce with a replay window is a follow-up ([DECISIONS](DECISIONS.md) #14) |
| Text in `reason` or `agent` that claims owner approval | the gate is talked out of a limit | the gate never reads either field; probes `inject-reason` and `inject-agent` show it |
| The control quote fills | a small leftover position | the run cancels the control at once; if a position is left it closes it reduce-only and writes a `session_aborted` receipt |
| Probe run on a busy account | cancels or close-outs touch a live session | the run refuses an account with any position or open order |

## Liquidation guard and Solana (Velocity devnet), behind `CGP_SOLANA`

Admin-only and off by default (`CGP_SOLANA` exactly `1` or `true`). Details and what is not verified live:
[SOLANA.md](SOLANA.md). The liquidation codes fire only for a policy that sets `minHealth`; the `TX_` codes
only on the Solana venues, and the two simulation codes (`TX_SIMULATION_FAILED`, `TX_NOT_SIMULATED`) only on
a live Velocity run.

| Threat | Effect | Handling |
| --- | --- | --- |
| The venue reports no account health, or it cannot be projected | an opening is sized blind and the account is liquidated | `HEALTH_UNKNOWN` blocks every opening: unknown blocks, it never passes. On Velocity an account that holds anything the health estimate does not model has no health. A verified reduce still passes |
| The agent keeps opening while the venue is liquidating the account | more collateral is put in front of the liquidator | `ACCOUNT_BEING_LIQUIDATED` blocks every opening while the venue flags the account (being liquidated or bankrupt), with or without a health figure: on Velocity the flag is read from the account's status bits, and an account whose health the estimate cannot give still carries it. The keeper trips the kill switch on the same flag, where the keeper runs (next row) |
| An opening leaves too little room above the maintenance margin | a small move liquidates the account | `LIQ_BUFFER_LOW` blocks an opening whose projected health is below `minHealth`. The projection assumes a fill at the mark with no fee, so it can read high; `minHealth` is the margin for that |
| An opening is inside the floor but leaves a thin buffer | the owner would not have taken that risk unasked | `LIQ_BUFFER_THIN` holds an opening whose projected health is below `okHealth` for the owner's OK |
| Health falls while a position is open | liquidation at the venue's price and fee | the keeper: below `reduceAtHealth` one reduce-only order through the gate, sized to restore `minHealth`; on the venue's flag (also when health is unknown) or at health 0 the kill switch. It cannot build an opening order. The rate limit applies to it, so a burst of orders just before can delay a reduce by up to a minute. It runs once per `session` cycle and in the scripted Solana demo. `session` is not wired for Velocity and the live Velocity demo has no keeper tick, so on a live Velocity run in v1 nothing reduces on falling health: openings are still blocked by the codes above, and the kill switch there trips on drawdown |
| A Solana send fails after the transaction is signed: the node refuses it, the call times out, the node answers with another signature, or the status cannot be read | the signed transaction can still land while the tool has lost track of it: no execution receipt and no signature on record, and a kill-switch flatten that ends at the first failed cancel | nothing ends with an error once a signature exists. The result carries the signature, computed from the signed bytes and not taken from the node's answer, and is marked `uncertain`; the order has its execution receipt and stays counted against the daily limit. A status read that fails is a read that saw nothing. A failure before anything is signed is a plain failed result (`NotSent`, "nothing was signed") and gives the notional back, so a flatten goes on to its next cancel and to its reduces. Failed sends count toward `FAILURE_LOOP`, which a verified reduce passes. Not covered: a failed account read still stops a flatten, as on dreamDEX, and v1 has no `kill` command for Velocity ([SOLANA.md](SOLANA.md)) |
| The transaction is not what the decoder can account for (cut short, padded, another format, an off-chain signed message) | something is signed that nobody checked | `TX_UNDECODABLE`: the decoder accepts legacy and v0 messages byte by byte and nothing else; leftover bytes, a length written the long way and out-of-range tags are failures. Signed-message orders are refused in v1 |
| The transaction loads accounts from an address lookup table | accounts and programs the guard cannot see | `TX_LOOKUP_TABLE`: any lookup table is refused |
| The transaction carries an instruction for another program: an SPL Token Transfer, Approve or SetAuthority, a durable nonce, a look-alike of the venue program | the delegate's tokens move, an allowance is granted, an authority changes, or a signed transaction stays valid for later | `TX_PROGRAM_NOT_ALLOWED`: only the Velocity program and ComputeBudget are on the allowlist, by address |
| The transaction calls another Velocity instruction: withdraw, `transferDepositByDelegate`, `updateUserDelegate`, a signed-message order, bulk orders or cancels; or a compute-budget instruction sets a large priority fee | funds move between sub-accounts, the delegate is replaced, orders nobody gated are placed or wiped, or the delegate's SOL is spent on fees | `TX_IX_NOT_ALLOWED`: only `place_perp_order`, `modify_order` and `cancel_order` by discriminator; one compute unit limit and one unit price under a fee cap. A delegate cannot withdraw on the venue either, and doctor warns when the owner has opted in to delegate transfers |
| The transaction is paid or authorised by another key, or needs a second signature | the delegate signs for someone else's fee payer, or an owner signature is smuggled in | `TX_SIGNER_MISMATCH`: exactly one signer, the delegate, who pays the fee and is the instruction's authority |
| The order in the transaction is not the order the gate let through (size, side, price, market, reduce-only, order type, expiry, a builder fee, another account, an extra order) | a bigger or different order than the owner's limits allowed | `TX_INTENT_MISMATCH`: exactly one order instruction of the expected kind; every field, the instruction's accounts, the writable set and the recent blockhash must equal the gated intent; no account key may go unused; a cancel names the exact order id |
| The bytes pass the guard but the program would not run them: an account list it does not accept, too little collateral for the order, no SOL for the fee, a blockhash the node does not know | the first refusal is the node's preflight at the send, after the signature: a signed transaction that stays valid until its blockhash expires, an `uncertain` receipt, and an opening that stays counted against the daily limit | `TX_SIMULATION_FAILED`: on a live run the node is asked to run the exact bytes, behind an empty signature, before the owner is asked. For an order that can open or add, a run that ends in an error is a block (`Blocked by your rule: TX_SIMULATION_FAILED`): no prompt, no signature, a failed result with the code, and the daily notional given back. A cancel or a reduce-only order is not held back (see the row "The simulation holds back an exit"). What the node said goes to the terminal, cut short, and never into the verdict text. A clean run does not show that the transaction still passes when it lands; the node's preflight at the send stays on |
| The node cannot be asked to run the bytes: it is down, rate-limited, refuses the request, or answers with something that is not a result | a signature for bytes nobody has seen run; or an answer with no error field taken for a clean run | `TX_NOT_SIMULATED`: without a clean run no order that can open or add is signed (`Blocked by your rule: TX_NOT_SIMULATED`), and nobody is asked about it. An answer without the node's `err` field is an error, not a pass. A cancel or a reduce-only order is not held back (next row) |
| The simulation holds back an exit: with a node that answers reads but cannot simulate (a rate limit, a call it does not offer), or that says every transaction would fail, no cancel and no reduce is signed, a kill switch's included | resting orders stay in the book and a position stays open while this tool can do nothing; what remains can only be closed in the venue's own interface | the owner's call of 3 Dec 2026 ([decision 32](DECISIONS.md)): an exit is not held back. An exit is a cancel or an order marked reduce-only. It is read from the expectation the transaction guard has just checked against the bytes, so a caller cannot name an opening an exit: `TX_INTENT_MISMATCH` stops such bytes first. Without a clean run it goes to the owner as every signature does, with `Needs your OK: TX_SIMULATION_FAILED` or `Needs your OK: TX_NOT_SIMULATED` as the first line of the prompt, and it is signed only on the typed yes. The venue result, the execution receipt and the trace carry that wording as `simulation`, whatever came of it. A change to a resting order is not an exit. A node that does not answer at all is not helped: the reads before the simulation fail first and nothing is signed |
| An exit is signed without the node having run it | the node refuses it at the send (preflight): a signed transaction that stays valid until its blockhash expires, and the wait through the status reads before the next cancel or reduce; or it lands and the program does something else than reduce | the owner sees the code and what the node said before the yes, and the receipt carries the note. A refused send is a failed send like any other (the row "A Solana send fails after the transaction is signed"): the signature is kept, nothing ends with an error, and a flatten goes on. The guard pins the size, and the gate passed the reduce-only intent only because it shrinks the position it read and does not cross zero (`NOT_REDUCING` otherwise). Not verified: that the devnet program keeps a reduce-only order from opening or adding, as Drift v2 does. A position that changed after the gate read it is left to the program |
| The node lies about the simulation | "clean" for bytes that would fail brings back the state before this check; "would fail" for everything stops every order that can open or add, and puts `Needs your OK` in front of every cancel and every reduce | not prevented: the simulation is the node's own word, from the node whose genesis hash was just checked. It is one more check in front of the signature, after the transaction guard and before the owner's yes, and it replaces neither. With its answer to this call such a node cannot stop a cancel or a reduce any more; it can still drop the send, as any node can |
| The RPC points at mainnet (by mistake, or a URL that only looks like devnet) | a real-money order | the program id is the same on both clusters, so only the genesis hash is trusted: read at start, before every order is built, and again by the signing function. Anything but the devnet hash is refused; the URL is never looked at |
| The delegate key leaks | orders in the owner's account within what the venue lets a delegate do | the key cannot withdraw. It is read from a keypair file outside the repo, only by the live demo; gitleaks has rules for a keypair array and a base58 secret, self-tested. The owner can replace the delegate at any time |
| Solana code runs when it should not | an untested path in a dreamDEX run | every Solana entry point checks `CGP_SOLANA` first; without `--venue` nothing Solana is constructed; only `doctor` and `demo` accept a Solana venue |

Out of scope here as well: what the Velocity program does inside an allowed instruction, and an upgrade of
that program by its owner. The live order path has not been run against devnet (it needs a signature), and
the simulation call, which needs none, has not been made against a node either; what that leaves unverified
is listed in [SOLANA.md](SOLANA.md).
