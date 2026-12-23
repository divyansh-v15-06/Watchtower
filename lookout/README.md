# Lookout

Watchtower for MPP payment channels on Stellar, without handing over your key.

## The problem

In an MPP session, a payer deposits into a `one-way-channel` contract and pays by signing off-chain
commitments. If the payer calls `close_start` and you do not submit your latest commitment before
the refund, the payer takes back the whole balance, including what you already earned.

Only the recipient can settle, so an ordinary account cannot outsource this without sharing its
secret key.

## The idea

Make the recipient a contract, the **payee vault**. Anyone holding a commitment can submit it
through the vault, and the money can only go to the owner fixed at deployment. Approved keepers
earn a capped fee, only when they settle during a pending close.

## Status

| Part | State |
| --- | --- |
| Payee vault contract | 12 local tests pass, against the real channel source |
| Testnet deployment | Done. One real rescue, reproducible via `scripts/testnet-rescue.sh`, see `docs/PROOF.md` |
| Tower service | Done. 28 tests; HTTP API, SQLite storage, poll loop |
| MPP server plugin | Done. 7 tests, against real `mppx` credential helpers |
| Real MPP session | Done, live on testnet: 5 paid requests fully covered, tower-down exposure confirmed. See `docs/PROOF.md` |
| Demo | Done, live on testnet: `pnpm demo`. See `docs/PROOF.md` |

Unaudited. The upstream channel contract is also unaudited and experimental.

## How to run

Needs Rust 1.91 or newer.

    cargo test

`problem_*` tests reproduce the loss. `keeper_rescues_*` shows the fix.

## Trust model

- With a vault as recipient, `close()` in `@stellar/mpp` cannot sign for it. Use the vault's owner-only
  `close`, or `sweep` to leave the channel open.
- A keeper can fail to act. It cannot redirect funds.
- A keeper needs a copy of each new commitment. If it holds an old one, only the old amount is safe.
- The vault reads "close pending" from the error `refund` returns, because the channel has no getter
  for it. If upstream changes that error code, `rescue` stops working and `sweep` still works.

## License

Apache-2.0. `vendor/one-way-channel` is upstream code, see its `NOTICE.md`.
