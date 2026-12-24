# Proof

M1: one real rescue on testnet. All transactions below are on Stellar testnet
("Test SDF Network ; September 2015"), explorer links via stellar.expert.

## Wasm

| Contract | Source | Hash |
| --- | --- | --- |
| `channel` | upstream `one-way-channel` at commit `25dea1b` | `adac02404163b26bbe6e324dbeeb6a494c950a67cb4ed72e6148408248ffb2e8` |
| `payee-vault` | this repo, `contracts/payee-vault` | `c7e481ad8d887e42057fba96539456691e769deba734f5104c354d622422cf95` |

## Identities

| Role | Address |
| --- | --- |
| Owner | `GBBVTJXNVWQL5DO4I7DM2PU32MOPQCYRLQVEYSZ2W5JFIN3FF5SIB6E3` |
| Payer (channel `from`) | `GBMEC5V5QMH4B225I5OD3ZXLNCLBEUGEE7VG5XWEXFHIDC7NKGLSSL6R` |
| Keeper | `GCTHSDKQDMUUVXF6MPJ2Q3DBDLYVEHOXO2RLC2INFW3IX2O5N4WWIUDC` |
| Commitment key (raw ed25519, not a funded account) | `GDBATFJ7XSK7ST5JYXRANGGL3YHWELQUO7EDZKLKKDEZH5LJMBE5HA7E` |

## Contracts

| Contract | ID |
| --- | --- |
| Payee vault (`owner` = Owner above, `fee_bps` = 500) | `CCHS5C4YLL7ZEVQMOON7QGVNFE2Y2VUWUD62UOZW7JD3YQEMV2RSGFYC` |
| Channel (`to` = vault, deposit 500000000 stroops = 50 XLM, `refund_waiting_period` = 60 ledgers) | `CARSUBE53H5P3S6BJRUNEISJVTVVEX7UPDNX5TXIBHMQQUWURVMEQC3K` |

## Transactions, in order

1. Deploy vault: upload `16bc0585f5f0454cfff974da137e220304893404e097ae6bca24470950e1a17e`,
   create `e35bbc60f5592f24b2c17f2d0a866ff3c915c9c0cc3657ac37bffd1f91a4a56f`
2. Owner approves the keeper (`set_keeper`): `f842d93532f049b5c6d1b01b4a97bdc9742e8b6fb0dfef5de6429f97434de77c`
3. Deploy channel, `to` = vault, payer deposits 50 XLM: upload `40c6e9304e05ddaa77dac203ebbd3485ec62636115f93c1670008fc3ab314f1e`,
   create `b498050221db7b3102b673ca10651cef57ae62b17e59d6d4a7291e23fc3d966e`
4. Payer signs a commitment for 30 XLM (300000000 stroops) offline, using the
   bytes from `prepare_commitment`, with the commitment key's ed25519
   secret — never submitted on-chain.
5. Payer calls `close_start`: `a18bb1584a5810df39b675942c58add74370dba0085b37013204e3be45e68235`.
   Effective at ledger 6400966 (close_start landed at ledger ~6400906, so the
   60-ledger `refund_waiting_period` matches).
6. Keeper calls the vault's `rescue` with the signed commitment, **before**
   ledger 6400966, no payee/owner signature involved:
   `2553067aa012571ef911ab606d82ab5bf37d6add86a253d267a03f22f4a5f791`.
   Result: channel paid out 300000000 stroops to the vault; vault split it
   15000000 to the keeper (5% = `fee_bps`) and 285000000 to the owner.
7. Payer calls `refund` after the waiting period elapses, to reclaim the
   20 XLM (200000000 stroops) that was never committed:
   `e166b03eb7941aae725ba552fc474892941b063c4f87004b3408688f86a5bac0`.
   Result: channel paid out 200000000 stroops directly to the payer, exactly
   500000000 (deposit) - 300000000 (settled via rescue).

## Check (from `docs/PLAN.md`)

- [x] Owner holds the earned amount minus the fee: 285000000 stroops, confirmed by
  the `Claimed` event in step 6.
- [x] Keeper holds the fee: 15000000 stroops, confirmed by the same event.
- [x] Payer got only the rest: 200000000 stroops, confirmed by the `Refund`
  event in step 7.
- [x] Owner signed nothing after setup: the only owner signature anywhere in
  this run is step 2 (`set_keeper`). Steps 5-7 involve only the payer and the
  keeper.
- [x] Every hash above is real and resolvable at
  `https://stellar.expert/explorer/testnet/tx/<hash>`.

**M1 passed.** A keeper rescued an offline payee's earnings from a pending
close on real testnet infrastructure, without the payee or owner signing
anything beyond the one-time `set_keeper` approval, and the payer's
uncommitted balance came back untouched.

## Reproduction run: rescue-1798032894 (2026-12-23T13:41:34Z)

Via `scripts/testnet-rescue.sh`.

| Field | Value |
| --- | --- |
| Vault | `CA7ALIQS4HVQKJR2KS4EXRVRYMZA7YOLKCI5SOORT6AZOGUBNWAXYVYS` |
| Channel | `CCM4Y7M6ZJX6WEWQPBE7LB5AW5S2CXNDSXFKVWSPN2PDHS245U3WFS4Z` |
| set_keeper tx | `6e2b4ecb0781f66908112a574564a26e56cfda731247ca3b04c05c2a7892cf1a` |
| close_start tx | `f5d3054e5615496acbd9f3d5a5970763a3d8ff8dfe2a1cc861742cbcdc48910a` |
| rescue tx | `17f1ef09cf122cffa148476d1062aa90c7fa4b8e6c4c88230a1462944d1c71af` (to_owner=285000000, keeper_fee=15000000) |
| refund tx | `2cc6cd419a8c3f2cf45d82d5d244ffe7d608f0092aa439b2306096b62908fdb0` (amount=200000000) |

## M3: a real MPP session, live on testnet

Via `demo/src/mpp-session.ts` (`pnpm --filter @lookout/demo session`). Fresh vault
`CAEQSOAXLQE6WOPS45PMQL2P7HQUAI2WGDV6BLNBUCEOM4O654HSAKWG`, channel
`CCWQ4HVFCWMU7XP3ICW4JRRI4CCN5I2X4EEW2YUUH66NC54WDLD4NOLR`. A real tower
(`packages/tower`) and a real `@stellar/mpp` paid API wrapped by `@lookout/plugin`,
paid by a real `mppx` client over 6 requests of 1 XLM (10,000,000 stroops) each.

- 5 paid requests, all `200`.
- Tower caught up to the full 50,000,000 stroops; `exposure()` fell to `0`.
- Tower killed. 6th paid request still got `200` -- the API kept answering with
  no tower running.
- `exposure()` rose to 10,000,000 (the one voucher no tower had acknowledged),
  proving the plugin actually notices the tower is gone.

**M3 passed.** Found and fixed two real bugs doing this: a one-character typo in
`chain.ts`'s simulation account (every tower RPC call was failing) and a
testnet/stellar-sdk XDR incompatibility (see `docs/SPEC.md`) -- neither was
visible until this ran against live infrastructure.

## M4: the one-command demo, live on testnet

Via `pnpm demo` (`demo/src/compare.ts`) from a clean repo clone. Deploys two
channels with identical terms -- deposit 500000000 stroops (50 XLM), payee
earns 300000000 stroops (30 XLM), `refund_waiting_period` 60 ledgers -- then
kills the payee's "server" (simulated: it never writes the commitment
anywhere but the payee vault's tower) and closes both while it's unreachable.

**Channel A — an ordinary recipient (today's common setup)**

| Step | Tx |
| --- | --- |
| Deploy, `to` = plain recipient `GAMLGO6ZAY755G53FDAWCIXH5JYT2OCBMVJTSS3DDMUHVDRLKFLURRRV` | `04d9b7470c966a9c28a97ca2d44c0dd7e330a11d9fc0442a231b7d0d60c2846a` → `CAADJZIEP34JR4BMXZMNXTC2H62N36QIAXEZJJSIOCPDQR7NFTSIUH3P` |
| `close_start` | `1666c0614fc8799d5bbb9604946de324266710cd305af494321c490c7c93e23d` |
| `refund` (nothing was ever settled, so the payer gets everything back) | `47647b53396a070ee01420a2eec69efc3270003334a389ea2a537299caa63abc`, amount 500000000 |

**Channel B — a payee vault, watched by a real tower**

| Step | Tx |
| --- | --- |
| Deploy vault, `fee_bps` = 500 | `fbef403e0b4d1977dab1ea49c414b33e3965992f080231f121627132f17da119` → `CBZYHPGU3XBK7STKZPOOVVB34HCK5PSFV75E3MJSPHYE25QQIVTGRWMK` |
| Owner approves the keeper (`set_keeper`) | `d4cc254de372dada8587a8f7adeb957729e992f440318efaa94ecdb8a9541fba` |
| Deploy channel, `to` = vault | `64fb38223447e6ec962e76c1e0d3c12b793c586544b63aa52c2afd5142dbaba7` → `CAILTKG2LTJ5LCGZTSQNM2LU7P73FL3GV7QC542F5EYZAYUXCMJRIBML` |
| `close_start` | `985dca7466559000257fbee982a976f013b4c7b561b1a43304b25b1e0a0b311a` |
| Tower's `rescue`, automatic, no human involved | `795eb7c987f6e713b55d1751aa13dfa0a0f16c0c56b1bd0c5da9aab33bb42d87` |
| `refund` (the untouched 20 XLM) | `d01ae3b804ed7ad85083405e1918deeb128eb6a48688bbb0d6c070cf00a46bb8`, amount 200000000 |

**Result:**

```
Channel A (ordinary recipient): earned 300000000, received 0. Lost 300000000 stroops, forever.
Channel B (payee vault + tower): earned 300000000, received 285000000 (after a 5% keeper fee).
```

**M4 passed.** Found and fixed two real bugs doing this: the Stellar CLI
writes its event log (where `effective_at_ledger` and refund amounts live) to
stderr, not stdout, so the demo's text-parsing needed both streams merged, not
just stdout; and the tower's shutdown handler had no `try`/`catch` around
`server.close()`/`store.close()`, so a transient write failure there could
throw uncaught and exit non-zero instead of reaching `process.exit(0)` --
neither was visible until this ran end-to-end against live infrastructure.

## Multi-tower redundancy, live on testnet

Via `pnpm redundancy` (`demo/src/redundancy.ts`). One vault, one channel, two
independently-approved keepers, each watched by its own tower process on its
own port. Proves the trust model's "a keeper can fail to act, use more than
one" line, instead of just stating it.

| Step | Tx |
| --- | --- |
| Deploy vault, `fee_bps` = 500 | `1a06c38de6c7ad4e2428d5b433499903c5e0956cac38d22f0f3e02b83e9df5dc` → `CBYRSIAZPBCBPVJGH7AFTLABXEGKGK3CCKEQXZR23B7CDXY3F7CVFIDB` |
| Owner approves keeper A | `3ce56eeb29c2530df8e05b69d2d9caed7d1049e0163003143c8c8df525d6ffa2` |
| Deploy channel, `to` = vault | `6abc4c74543c67dc2bc60bca920d80925f20d5fe7757825c3c231d4e476850ee` → `CC7AYYSBKD6CEO36Y3PNH43GBSJXNRQGWZONN6NR34C6ZZTMTRPUDS7Y` |
| Owner approves keeper B (second, independent keeper) | `15a333be9b6c0cb61468a2c84567f49664f1bcb5869fdcba1ce0d88bd1df69c6` |
| Both towers (ports 8796, 8797) registered and pushed the same commitment | -- |
| **Tower A killed** (`SIGTERM`), before anything else happens | -- |
| `close_start`, with tower A already gone | `bd88ab0bada306c0f477f296c2c08e5b581149c981d88151b408f3527d4c2b1c` |
| Tower B's `rescue`, automatic, tower A never involved | `7d9f2b0c2d0aabc08085e32aa1fabd9f1ced7badafe04fab99dbfd806e5ae245` |
| `refund` (the untouched 20 XLM) | `bbf61b194bce126b82037c5f863c7ff5d6e66fec4d82be0bbdb78a6537b6973e`, amount 200000000 |

**Result:** owner received 285000000 stroops (the full 30 XLM commitment minus
the 5% keeper fee) even though tower A -- the first keeper approved, the one
that received the commitment first -- was dead before the payer ever started
closing the channel. Tower B had no coordination with tower A and no special
knowledge it was gone; it just kept polling and acted when the state said to.

**Redundancy passed.**

## Operator outreach (market fit)

Asked four builders of real, independent 2026 Stellar MPP/x402 payment-gateway projects whether
their own architecture shares the offline-payee exposure Lookout addresses, or avoids it a
different way:

- https://github.com/KODAM27/metertab/issues/1
- https://github.com/TheHydratedPelicanCoder/orbit-pay/issues/17
- https://github.com/xieyangbaba-lab/tollbooth-402/issues/1
- https://github.com/Saber1Y/PageSure/issues/2

Replies, if and when they come, will be quoted here with the author's permission.
