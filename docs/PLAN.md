# Plan

Each milestone ends with a check. Do not start the next until it passes.

## M1: one real rescue on testnet (24 Dec)

`scripts/testnet-rescue.ts` (or shell), runnable from a clean clone:

1. Create and fund payer, owner and keeper test accounts.
2. Build and deploy the vault, then approve the keeper.
3. Deploy the channel with `to` set to the vault and a waiting period of about 60 ledgers.
   For its wasm, build upstream at commit 25dea1b. `vendor/` is a test library, not a deployable.
4. Sign a commitment offline, then have the payer call `close_start`.
5. The keeper calls `rescue`. The payer waits, then calls `refund`.

**Check:** the owner holds the earned amount minus the fee, the payer got only the rest, the owner
signed nothing after setup, and every hash is in `docs/PROOF.md`.

This is the go/no-go. If the vault's internal auth fails on testnet, fix that before anything else.

## M2: tower (25 Dec)

**Check:** kill the tower, start a close, restart the tower, and it still rescues. Forged, lower and
wrong-channel commitments are rejected, with tests.

## M3: plugin and a real MPP session (26 Dec)

A small paid API using `@stellar/mpp`, with the vault as recipient, and a client that pays it.

**Check:** after 5 paid requests the tower covers the full amount and `exposure()` is 0. With the
tower down, the API still answers and exposure rises.

## M4: demo (27 Dec)

One command, no secrets needed: `pnpm demo`. Two runs side by side: an ordinary recipient loses the
money, a vault recipient keeps it. In both, the server is killed and then the payer closes.
Print explorer links. Then a small live page showing covered amount, countdown and outcome.

**Check:** works from a fresh clone on a machine that has never run it.

## M5: polish and submit (28-29 Dec)

- CI: Rust tests, clippy, TypeScript tests
- README: problem, who it is for, how to run, contract IDs, limits, what is unfinished
- Compare honestly with the official SDK, which can detect a close but needs the payee's server up
- Ask one or two people running paid agent APIs for feedback, and quote only what they agree to
- Optional video, then submit on DoraHacks by the evening of 29 Dec

## Cut order if late

Web page, then video, then multiple towers. Never cut M1, M2 or the one-command demo.
