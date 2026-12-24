![Lookout](assets/banner.png)

[![CI](https://github.com/divyansh-v15-06/Watchtower/actions/workflows/ci.yml/badge.svg)](https://github.com/divyansh-v15-06/Watchtower/actions/workflows/ci.yml)

Watchtower for MPP payment channels on Stellar, without handing over your key.

If you only have a minute: `pnpm install && pnpm demo` deploys two fresh channels on testnet,
pays both, takes the payee offline, and prints what each one recovers. No secrets needed. See
[How to run](#how-to-run) for prerequisites.

**[Demo video](https://youtu.be/FmVGo_xaJas)**

## The problem

![The problem](assets/diagram_1_problem.png)

In an MPP session, a payer deposits into a `one-way-channel` contract and pays by signing off-chain
commitments. If the payer calls `close_start` and you do not submit your latest commitment before
the refund, the payer takes back the whole balance, including what you already earned.

Only the recipient can settle, so an ordinary account cannot outsource this without sharing its
secret key.

The official `@stellar/mpp` SDK ships `watchChannel`, which polls for the `close` event and can
resume from a given ledger after a restart. That solves *detecting* a close. It does not solve
*acting* on one: `watchChannel` just calls your `onEvent` callback, and only a process holding the
recipient's key can actually sign and submit `settle` or `close`. If that process is the one that's
down -- the exact moment this matters -- detection changes nothing. Lookout's payee vault moves the
authority to settle onto a contract instead, so a separate, always-on keeper can act in the payee's
place without ever holding its key.

## Who this is for

Anyone who gets paid per request over an MPP channel and doesn't want their payout tied to one
process staying up: a pay-per-call AI agent API, a metered SaaS endpoint, anything billed through
`@stellar/mpp` where a crash, a redeploy or a bad deploy at the wrong moment would otherwise mean
losing whatever was earned since the last time the server itself settled.

This isn't a hypothetical niche. Other projects, several from this same hackathon, are already
building exactly this pattern -- a server metering or gating access per request over Stellar MPP or
x402: [metertab](https://github.com/KODAM27/metertab) (per-chunk metered API streaming billed via
MPP session channels), [orbit-pay](https://github.com/TheHydratedPelicanCoder/orbit-pay) (MPP/x402
AI agent micropayments with its own spending-cap vault), [tollbooth-402](https://github.com/xieyangbaba-lab/tollbooth-402)
(dual-protocol MPP + x402 payment gateway), and [PageSure](https://github.com/Saber1Y/PageSure)
(a machine-payment gateway for APIs with provider policy enforcement). Whether each of their
architectures shares Lookout's specific offline-payee exposure is an open question -- asked
directly in the issues linked from `docs/PROOF.md` -- but the pattern they're all built on is the
same one this project protects.

## The idea

Make the recipient a contract, the **payee vault**. Anyone holding a commitment can submit it
through the vault, and the money can only go to the owner fixed at deployment. Approved keepers
earn a capped fee, only when they settle during a pending close.

## Architecture

![The architecture](assets/diagram_2_architecture.png)

![The rescue, step by step](assets/diagram_3_sequence.png)

## Status

| Part | State |
| --- | --- |
| Payee vault contract | 14 local tests pass, against the real channel source, including multi-keeper cases |
| Testnet deployment | Done. One real rescue, reproducible via `scripts/testnet-rescue.sh`, see `docs/PROOF.md` |
| Tower service | Done. 30 tests; HTTP API, SQLite storage, poll loop |
| MPP server plugin | Done. 7 tests, against real `mppx` credential helpers |
| Real MPP session | Done, live on testnet: 5 paid requests fully covered, tower-down exposure confirmed. See `docs/PROOF.md` |
| Demo | Done, live on testnet: `pnpm demo`. See `docs/PROOF.md` |
| Multi-tower redundancy | Done, live on testnet: `pnpm redundancy` kills one tower, a second independent one rescues anyway. See `docs/PROOF.md` |

Unaudited. The upstream channel contract is also unaudited and experimental.

## How to run

Needs Rust 1.91+ with the `wasm32v1-none` target, the `stellar` CLI (v30+), and Node 22+.

Contract tests, no network needed:

    cargo test
    cargo clippy --no-deps --all-targets -p payee-vault -- -D warnings

`problem_*` tests reproduce the loss. `keeper_rescues_*` shows the fix.

TypeScript (tower, plugin, demo) -- install once, then build and test:

    pnpm install
    pnpm build
    pnpm test

The one-command demo, against real testnet, no secrets needed -- deploys two fresh channels,
pays both the same amount, kills the payee's "server", closes both, and prints the contrast:

    pnpm demo

The redundancy demo -- one channel, two independent keepers/towers, one killed before the payer
closes, the other rescues anyway with no coordination between them:

    pnpm redundancy

To reproduce the original M1 rescue directly, with every contract ID and tx hash appended to
`docs/PROOF.md` as it happens:

    scripts/testnet-rescue.sh

To run the tower by itself, against a channel you already deployed:

    LOOKOUT_KEEPER_SECRET=S... node packages/tower/dist/cli.js

Env vars: `LOOKOUT_KEEPER_SECRET` (required), `LOOKOUT_NETWORK` (default `testnet`),
`LOOKOUT_RPC_URL`, `LOOKOUT_PORT` (default `8787`), `LOOKOUT_DB_PATH`,
`LOOKOUT_POLL_INTERVAL_MS` (default `15000`).

## Contract IDs

Nothing here is a permanent deployment -- `pnpm demo` and `scripts/testnet-rescue.sh` each deploy
fresh contracts on every run. `docs/PROOF.md` records the IDs and transaction hashes for every run
that's happened so far, with explorer links.

## Trust model and limits

- With a vault as recipient, `close()` in `@stellar/mpp` cannot sign for it. Use the vault's owner-only
  `close`, or `sweep` to leave the channel open.
- A tower protects only up to the last commitment it actually received. A plugin that can't reach
  any tower can't be protected by one.
- A keeper (tower) can fail to act -- go down, lag, lose a race. It cannot redirect funds anywhere
  but the owner's address fixed at deployment; the worst it can do is nothing. The vault supports
  more than one approved keeper for exactly this reason -- proven live: `pnpm redundancy` kills
  one tower before the payer ever closes, and a second, independent one rescues anyway. See
  `docs/PROOF.md`.
- A keeper needs a copy of each new commitment. If it holds an old one, only that old amount is safe.
- The tower sees every channel amount it watches.
- The vault reads "close pending" from the error `refund` returns, because the channel has no getter
  for it. If upstream changes that error code, `rescue` stops working and `sweep` still works.
- Nothing here is audited, including the upstream channel contract.

## What's unfinished

- **The one-command demo (`pnpm demo`) itself still runs a single tower.** Multi-tower redundancy
  is real and proven (`pnpm redundancy`, `docs/PROOF.md`, plus the contract-level tests in
  `contracts/payee-vault/src/test.rs`), and the plugin's own API already accepts more than one
  tower (`WrapOptions.towers: Tower[]`) -- but the main demo wasn't rebuilt around it, to keep the
  side-by-side comparison simple.
- **Testnet only.** Never deployed or tested against mainnet.

## License

Apache-2.0. `vendor/one-way-channel` is upstream code, see its `NOTICE.md`.
