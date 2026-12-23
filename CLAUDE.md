# Lookout

Watchtower for MPP payment channels on Stellar. If a payee's server is offline when a payer closes
a channel, Lookout submits the payee's latest signed commitment before the payer can take the
money back, without holding the payee's key.

Entry for Stellar Hacks: Full Orbit. **Submit by the evening of 29 Dec 2026 IST** (hard cutoff
30 Dec 01:30 IST). Read `docs/SPEC.md` before writing code and `docs/PLAN.md` for what is next.

## Commands

- `cargo test -p payee-vault`: contract tests, against the real channel source in `vendor/`
- `cargo clippy --no-deps --all-targets -p payee-vault -- -D warnings`
- `stellar contract build`: wasm, into `target/wasm32v1-none/release/`

Add the TypeScript and demo commands here as they land.

## Rules

- Work on one milestone at a time. It is done when its check in `docs/PLAN.md` passes.
- Never edit `vendor/one-way-channel/src`. The tests are only evidence if that code is upstream's.
- Never commit secrets. Testnet keys go in `.env` or the Stellar CLI key store.
- Amounts are `bigint` in TypeScript, never `number`. Send them as strings in JSON.
- Do not claim anything in the README that has not run. Judges treat unverifiable claims as not done.
- Record every testnet contract ID and transaction hash in `docs/PROOF.md` as it happens.
- If SDK behaviour differs from `docs/SPEC.md`, trust the installed package and fix the spec.
- Commit after each working step. Only work done during the event is scored, and history shows it.
