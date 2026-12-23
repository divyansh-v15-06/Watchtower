# Spec

## Parts

    payer --signed commitments--> MPP server --copies--> tower --rescue/sweep--> payee vault --> owner
                                  (plugin)              (service)                (contract)
                                                           |
                                                           +-- polls Stellar RPC for a pending close

| Part | Path | State |
| --- | --- | --- |
| Payee vault | `contracts/payee-vault` | Written, 12 local tests pass |
| Tower service | `packages/tower` | To build |
| Server plugin | `packages/plugin` | To build |
| Demo | `demo` | To build |

TypeScript, ESM, Node 22, pnpm workspace, vitest, SQLite for the tower's storage.

## Channel facts

Read from `vendor/one-way-channel` (upstream commit 25dea1b).

- A commitment is an ed25519 signature over a **cumulative** amount. Only the highest one matters.
- `settle` and `close` need the recipient's auth. `settle` pays the difference and leaves the
  channel open.
- `close` also refunds everything else to the payer. Submitting an old commitment through `close`
  loses newer earnings; through `settle` it does no harm.
- `close_start` (payer) sets the refund ledger to now + `refund_waiting_period`. `refund` works from
  that ledger on and takes the **whole** balance.
- The recipient can still settle after that ledger, until the refund lands.
- Events have one topic: `open`, `close`, `withdraw` or `refund`. Both `close_start` and `close`
  emit `close`; `effective_at_ledger` tells them apart.
- Constructor arguments: `token, from, commitment_key, to, amount, refund_waiting_period`.
  The payer (`from`) must authorize it. **`to` is the vault address.**

## Vault facts

- `sweep(channel, amount, sig)`: anyone, any time, no fee.
- `rescue(keeper, channel, amount, sig)`: approved keeper, only before the refund ledger, takes the fee.
- `close(channel, amount, sig)`: owner only. Normal end of a session.
- `set_keeper(keeper, allowed)`: owner only. Constructor: `owner, fee_bps` (maximum 1000).
- Errors: 1 FeeTooHigh, 2 NotAKeeper, 3 NotInWaitingPeriod, 4 NothingToClaim.
- `rescue` calls the channel's `refund` and expects it to fail, which reveals a pending close.
  After the refund ledger, simulating that call could ask for the payer's auth, so the tower must
  not call `rescue` then. Use `sweep`.

## MPP SDK facts

Read from the published `@stellar/mpp` 0.7.1. The GitHub main branch has more, so do not copy names
from it.

- `@stellar/mpp/channel/server` exports `channel`, `close`, `getChannelState`, `watchChannel`,
  `stellar`, `resolveKeypair`, `Mppx`, `Store`, `Expires`.
- `getLatestCommitment` and `closeWithLatestCommitment` exist only on main, unreleased.
- The published server does **not** store voucher signatures, only the cumulative amount. So the
  plugin takes the signature from the incoming credential, whose payload is
  `{ action: 'voucher', amount, signature }`: a decimal string and 128 hex characters.
  Confirmed in M3: `mppx`'s default `http()` transport carries the credential in the request's
  `Authorization` header (`Payment <base64url>`). `Credential.fromRequest(request)`, exported from
  `mppx` itself, both reads that header and deserializes it in one call — no need to touch
  `mppx/server` internals. The channel address isn't in the voucher payload; it's in
  `credential.challenge.request.channel`, since the channel method's own request schema is
  `{ amount, channel, ... }` and the challenge echoes the original request.
- `getChannelState({ channel, network })` reads close status from contract storage. Use
  `balance`, `refundWaitingPeriod`, `token`, `from`, `to`, `closeEffectiveAtLedger` and
  `currentLedger`; check the installed types, since main has extra fields. `closeEffectiveAtLedger`
  has no getter either; the SDK reads it straight out of the channel's instance-storage ledger
  entry, matching the enum-variant encoding `ScVal::Vec([ScVal::Symbol(variant_name)])`. The tower's
  `readCommitmentKey` reads `CommitmentKey` the same way, since that one has no getter at all.
- Confirmed on the published package: `recipient` in the server's channel options is compared with
  the channel's `to` with plain `!==`, so a `C...` vault address works.
- The SDK's own close signs with a keypair, so it cannot close for a vault. Use the vault's `close`.
- Peer versions: `@stellar/stellar-sdk` ^15.1.0, `mppx` ^0.6.31. Install these, not the latest.
- **Confirmed in M3, against live testnet:** `@stellar/stellar-sdk@15.1.0`'s XDR bindings don't
  recognize a `StellarValueType` variant testnet's current protocol closes ledgers with, so
  `rpc.Server#getLatestLedger()` throws `XDR Read Error: unknown StellarValueType member for value
  3` trying to decode `headerXdr`/`metadataXdr` — fields nothing here reads. This breaks
  `getChannelState` outright (it calls `getLatestLedger` for `currentLedger`), so it isn't a
  cosmetic issue. Bumping `@stellar/stellar-sdk` past 15.x isn't a fix: `@stellar/mpp@0.7.1`'s own
  compiled code (e.g. `shared/scval.js`) calls the old `ScVal.switch()`/`.vec()`/`.sym()` method API
  directly, which 16.x/17.x's rewritten XDR classes (`instanceof ScValVec`, `.value` properties) no
  longer have — confirmed by actually bumping it and watching `@stellar/mpp` itself throw. Worked
  around instead in `packages/tower/src/sdk-compat.ts`: monkey-patch
  `rpc.Server.prototype.getLatestLedger` to return the SDK's own unparsed `_getLatestLedger()`
  result (same method, no XDR decode), since only `.sequence` is ever read from it. Call
  `patchGetLatestLedger()` before anything touches `getChannelState` — the tower does this itself on
  import; the demo does it explicitly, since the channel server method also checks on-chain state by
  default.

## Tower

HTTP API:

- `POST /channels` `{ channel, vault }`: read the channel from the chain, reject it unless `to` is
  the vault.
- `POST /commitments` `{ channel, amount, signature }`: verify, store if higher, return `{ covered }`.
- `GET /channels/:id`: covered amount, close status, last rescue.
- `GET /health`

Before storing a commitment, verify the signature against the channel's commitment key, read from
the chain. Get the message by simulating `prepare_commitment(amount)`. Never trust the sender.

Loop, for each channel:

1. Read `getChannelState`. State is the source of truth and events are only a wake-up, so a restart
   or a missed event cannot lose a rescue.
2. If a close is pending and the stored amount is above what was withdrawn, act.
3. Before the refund ledger, call `rescue`. If that fails, or the ledger has passed, call `sweep`.
4. Retry with a fresh sequence number until the withdrawal is confirmed or the balance is zero.
5. Save each attempt before sending. Repeats are safe: the vault returns NothingToClaim.

Refuse a channel whose waiting period is shorter than several poll intervals.

## Plugin

Wraps a fetch-style MPP handler. After the server **accepts** a voucher (not a 402), it sends the
commitment to one or more towers. It must not slow down or break the paid response. Failed sends
retry, newest amount only. It exposes `exposure()`: latest accepted amount minus the highest amount
a tower acknowledged. That is what the payee could still lose.

## Limits to state in the README

- A tower protects only up to the last commitment it received.
- A tower can fail to act. Use more than one. It cannot redirect funds.
- The tower sees channel amounts.
- Nothing here is audited, including the upstream channel contract.
