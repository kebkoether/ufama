# Remediation Plan

Open security-relevant items, consolidated from the
[threat model](../THREAT_MODEL.md) (T-xxx IDs) and the tooling scans in
[SCANS.md](./SCANS.md). Ordered by priority. "Gate" says what event each
item must precede.

| # | Item | Source | Priority | Gate | Status |
|---|---|---|---|---|---|
| 1 | Migrate SwapBook oracle to SEP-40 reads (Reflector) — retire the admin-pushed price and its residual key risk | T-ORC-1 | High | Public launch of oracle-priced market orders | **Implemented in repo (v1.1)** — SEP-40 precedence, fail closed; deploys with v1.1 + Reflector feed config |
| 2 | Harden the admin key: hardware signer or multisig for the contract-admin account | T-ADM-1..3 | High | TVL growth / public launch | Planned; key currently lives only in the operator's local `stellar` CLI keystore |
| 3 | `match_and_place` entry point on SwapBook so peer-swap fill+place plans are atomic (today: one tx per step, book can move mid-plan) | T-CH / README gaps | Medium | Public launch | **Implemented in repo (v1.1)** — awaiting deployment; backend gated on SWAPBOOK_V11 |
| 4 | GitHub branch protection on `main`: require PR + passing CI, no force-push | T-FE-1 | Medium | Now | Open — one-time repo setting |
| 5 | Frontend-side independent quote sanity check (cross-check the backend's `min_out` against a second source before signing) | T-BE-1 | Medium | Public launch | Planned |
| 6 | Event indexer + alerting on admin-surface events (`venue register/remove`, `twap fee`, `fees withdraw`, `admin set`) | T-ADM-2 | Medium | Public launch | Planned — schema exists (`backend/src/db/schema.sql`), writer missing |
| 7 | JS supply-chain scanning (Dependabot / `npm audit` triage) for backend + frontend | T-FE-2 | Low | Ongoing | Open |
| 8 | RUSTSEC-2024-0436 (`paste` unmaintained) + yanked `spin 0.9.8` — transitive deps of `soroban-sdk` | cargo audit | Info | — | Tracked; no action available downstream, resolves with future soroban-sdk releases |
| 9 | Migrate `env.events().publish` to `#[contractevent]` types (deprecation in soroban-sdk 27) | clippy | Low | Post-audit | Deferred deliberately — changes the on-chain event encoding, so it ships with the next contract deployment, not as a repo-only edit |
| 10 | `cargo fmt` normalization of the workspace | hygiene | Low | Post-audit | Deferred to a dedicated PR so audit-facing diffs stay reviewable |
| 11 | Events on adapter wiring setters (`set_router`, `set_factory`, `set_pool`) and the TwapBook fee setter | Scout `storage-change-events` | Low | Next deployment | Open — cosmetic; the admin-surface paths the threat model monitors already emit events |
| 12 | soroban-sdk bump (27.0.5 → the release matching the mainnet protocol at redeploy time) | Scout `soroban-version` | Low | Post-audit redeploy | Open — deployed contracts stay on the protocol version mainnet runs; bump with the batched SwapBook/FeeVault redeploy |
| 13 | Replace in-loop `vec.get(i).unwrap()` with `?`/`expect` and make the RfqSettle views' `Result` signatures carry real errors or drop them | Scout `unsafe-unwrap`, `unused-return-enum` | Info | Next deployment | Open — all flagged unwraps are provably unreachable (SCANS.md triage); readability only |

Resolved recently:

- Cross-contract integration test suite covering escrow → execution → fee
  accrual → withdrawal (`contracts/integration-tests`), run in CI.
- Clippy gate in CI (`-D warnings` with three documented allows).
- `cargo audit` in CI: 0 vulnerabilities as of 2026-08-21.
- CoinFabrik Scout scan (2026-11-05): all nine crates analyzed; 61
  Critical, 73 Medium, 3 Minor, 17 Enhancement raw hits, none requiring a
  code change after triage ([SCANS.md](./SCANS.md)). The earlier "0
  findings" result from 2026-08-21 was a run in which the detectors never
  executed.
- Threat model + dataflow diagram (THREAT_MODEL.md), security policy
  (SECURITY.md), Apache-2.0 license, pinned Rust toolchain.

## External review, 2026-12-06

An independent review of `main` at `73bd4e7` reported the findings below
(IDs are the reviewer's). Contract fixes are in the sources on `main` and
are **not deployed**: they ship with the post-audit contract set. Each
tested finding has a regression test named in the last column.

| ID | Finding | Resolution | Test |
|---|---|---|---|
| C1 | `SwapBook.fill_order` charged the full payment for whatever was left of the order | `fill_order` takes `expected_amount_in` and reverts with `FillSizeChanged` if the remainder differs. Backend's legacy path now always uses `partial_fill` | `test_fill_order_reverts_when_order_shrinks_first` |
| C2 | Permissionless slice / timer route can be sandwiched down to the maker's floor | Floor raised to oracle fair value minus a band whenever SwapBook has a fresh price (TwapBook fixed-limit slices; SwapBook timer claims for Fixed orders). **Residual:** on pairs with no oracle price the maker's limit is the only bound (documented; T-CH-3) | `test_fixed_limit_slice_is_oracle_banded_when_price_exists`, `test_timer_claim_floor_uses_oracle_band_for_fixed_orders`, `test_timer_route_is_oracle_banded_for_fixed_orders` |
| C3 | TwapBook (and Router) paid out on the adapter's reported number | Both count a leg's output as their own balance change | `test_lying_venue_cannot_drain_pooled_escrow`, `test_lying_venue_is_not_paid_from_other_legs` |
| C4 | 500 dust orders could close the TwapBook | Per-token minimum order (`set_min_order`), 10 active orders per maker, 90-day maximum schedule. **Operational:** set a minimum for each supported token at deployment | `test_order_limits_stop_book_squatting` |
| C5 | Dust slices restarted the cadence gap and stalled an order | A slice must fill at least half of what the schedule has made due | `test_dust_slice_cannot_stall_order` |
| C6 | Single admin key reaches timer-armed escrow and the oracle; docs said it could not | Docs corrected (SECURITY, ARCHITECTURE, THREAT_MODEL). **Open:** convert the admin account to multisig before launch (item 2 above) | — |
| C7 | Adapters pick a pool on-chain by a different rule than the backend quotes from | **Open.** Not changed in this pass; candidate fix is to carry the pool in the route's venue data (Router v1.3 `data`) and have the adapter verify it | — |
| C8 | RfqSettle cancel record lapsed before a far-dated quote did | Cancels are written to persistent storage and never lapse | `cancelled_nonce_never_becomes_settlable_again` |
| C9 | No or partial storage TTL extension | Router, TwapBook and all adapters extend instance and venue/pin entries on use; TwapBook orders are extended to cover their own schedule | `test_order_ttl_covers_long_schedule` |
| C10 | TwapBook `register_venue` overwrote silently; `remove_venue` emitted nothing | Duplicate registration rejected; removal emits an event and rejects an unknown id | `test_venue_registry_rejects_overwrite_and_missing_remove` |
| C11 | Any `price_mode` other than 1 was treated as Fixed | Values other than 0 and 1 are rejected | `test_unknown_price_mode_rejected` |
| O1 | Maker bot and SDK signed whatever authorization entry the API returned | Entries are decoded and checked against the maker's own quote before signing (separate PR) | see that PR |
| O2, Q1–Q6 | Surplus share undisclosed; quote-panel figures understated or mislabeled | Disclosed and corrected (separate PR) | see that PR |
| O3 | `/api/health` degraded on protocol-30 ledger headers | Fixed (latest-ledger lookup no longer decodes the header) | — |
| O4 | Oracle pusher prices SolvBTC pairs off CoinGecko `bitcoin` | **Open — confirm before launch** whether these pushes are live and replace the source | — |
| D1–D7 | Docs contradicting the code | Corrected in this pass | — |
| D8 | Audit tag no longer matches `main` | **Open:** cut a new tag once these changes merge; `audit-2026-11-05` is superseded ([SCOPE.md](./SCOPE.md)) | — |

Test and build gaps the review listed that remain open: no fuzz or
property tests; adapters are tested only against mocks; all but one
contract test uses `mock_all_auths`; full wasm hashes and a reproducible
build are not yet published for every contract.
