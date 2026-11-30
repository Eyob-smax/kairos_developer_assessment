# Design Notes — Kairos Scenario 1 Simulation

<!-- NOTE-A: needs source PDF -->
## Note A: Requirement Review & Owner Questions

**Source PDF availability:** the brief (`Kairos_Developer_Assessment_Candidate.pdf`) refers to an "attached Scenario 1 PDF" as background. That attachment was not part of the package this prototype was built from, so no numerical contradiction from it is quoted or invented here; this section is limited to ambiguities in the brief itself. Per the brief, this repository implements page 2's authoritative profile (`D = E0 = 50000¢`, `1% maxBuyDebit = 500¢`, `5% lossHalt = 2500¢`, `20% totalExposureCap = 10000¢`, `2% perGameExposureCap = 1000¢`, `20` contract slots, `100` filled buys/day; `SPEC.md` §1, `src/config.ts`).

**Brief / spec ambiguities recorded as `[ASSUMPTION]` or design choices in `SPEC.md`:**

1. **Daily gross buy spend cap (`SPEC.md` §1, `R-ENTRY-1`, `R-ADMIT-1`):** The brief references "remaining gross daily spending" without specifying a numeric limit. `SPEC.md` sets `dailyGrossBuySpendCapCents = D` (`50000¢`), capping cumulative buy debits (`cost + fees`) plus open buy reservations at `D` (`src/config.ts`).
2. **`RESUME` semantics (`SPEC.md` §7, `R-MODE-5`):** `RESUME` clears `recoveryHold`; if mode is `EXIT_ONLY` and `!riskHalted`, it transitions `EXIT_ONLY → LIVE`. It never clears `riskHalted`, and leaves `OFF`, `DEMO`, and `STOPPING` unchanged.
3. **`SET_MODE` semantics (`SPEC.md` §7, `R-MODE-6`):** Treated as a simulation-setup action only: any mode → `OFF` is allowed; `DEMO` → anything except `OFF` is rejected (`DEMO_ISOLATION`); any mode → `LIVE` while `riskHalted` is rejected (`RISK_HALTED`).
4. **`DEMO` isolation (`SPEC.md` §7, `R-MODE-2`, `R-MODE-6`):** `DEMO` maintains an entirely separate ledger and signal state; nothing in `DEMO` reads or writes production state, and `DEMO` cannot transition directly to `LIVE`/`EXIT_ONLY`/`STOPPING`.
5. **Freshness measured on `executedAtMs` vs. the injected clock (`SPEC.md` §2, `R-FRESH-1..3`, §11):** `TradeEvent` and `BookEvent` carry both `executedAtMs` and `receivedAtMs`, while freshness checks evaluate `now - executedAtMs <= maxAgeMs` and reject `executedAtMs > now` as `FUTURE` (where `now = Clock.nowMs()`, set to each event's `receivedAtMs` during replay). This folds local queueing delay and venue-to-engine clock skew into event age rather than isolating transport lag (`receivedAtMs - executedAtMs`), and contrasts with `R-SIG-1`/`R-SIG-8`, where arm expiry uses `trade.executedAtMs + armWindowMs` while cooldown uses `now`.

**Concrete questions for the owner before production implementation:**

- **Daily spend cap:** Should gross daily buy spend (`cost + fees`) be capped at `D`, a multiple of `D` (if intra-day exits free cash), or left unbounded beyond `freeCash` and exposure caps?
- **`RESUME` vs. manual `PAUSE`:** Should `RESUME` restore `EXIT_ONLY → LIVE` directly (when `!riskHalted`), or only clear `recoveryHold` and require an explicit confirmation to re-enable entries after a manual `PAUSE`?
- **`SET_MODE` and `DEMO` separation:** Should `SET_MODE` be removed in production (leaving only `PAUSE`/`STOP`/`RESUME`), and should switching between `DEMO` and production require a separate process/config rather than an in-process mode transition?
- **Freshness & clock skew:** Should `maxTradeAgeMs` / `maxBookAgeMs` measure `now - executedAtMs` (including local queue lag) or `receivedAtMs - executedAtMs`, and should `executedAtMs > now` tolerate small NTP/venue skew before rejecting `FUTURE`?
- **Source PDF reconciliation & `D₂` rollover:** Once the source PDF's page-level contradictions are reviewed, confirm page 2's profile remains authoritative and confirm the midnight `D₂` definition below.

---

## Note B: Midnight Rollover Trace & Production Readiness

**Accounting & attribution rules (`SPEC.md` §5):** Reservations encumber `freeCash` (`freeCash = cash - reserved`, `R-LED-1`) without debiting `cash`. Fills debit `cash` by `cost + fee` and reduce the order's remaining reservation by `min(remaining, k * (limit + fee))` (`R-LED-2`). The **first positive fill** increments `filledBuysToday` once (`R-LED-3`); subsequent fills on the same order do not recount it, and sales never refund counts or gross spend (`R-LED-8`). Remaining reservation is released only on a confirmed `TERMINAL` outcome (`R-LED-5`). **Day attribution:** buy debits (`cash` and `grossBuySpendToday`) belong to the UTC day of `executedAtMs`; the order's single quota count belongs to the UTC day of its **first positive fill's** `executedAtMs`.

**Scenario setup:** Opening Day 1 (`2026-11-30`) baseline `D₁ = E0₁ = 50000¢` (`$500.00`), `cash = 50000¢`. Just before midnight, an IOC BUY order `ord-1` is submitted with a `$5.00` (`500¢`) original maximum reservation (e.g., `5` contracts at `99¢` limit + `1¢` fee = `100¢`/contract; note that `SPEC.md` §1's `80¢`+`1¢` entry profile gives `q = 6` / `486¢`, while `5 × 100¢` illustrates the brief's exact `$5 / $2 / $3` numbers under `R-LED-2`). Its fills/outcome arrive around `00:00Z` in transit — the IOC does **not** rest overnight.

### Day 1 Trace — `2026-11-30` (UTC) — `D₁ = 50000¢`, 1% limit = `floor(50000 × 1 / 100) = 500¢`

| Time (UTC) | Event / Action | Cash (C) | Reserved | Free Cash | Day 1 Debit | Day 1 Count | Pending Slots | Check (`C - Res = Free`; `C + Spend = D₁`) |
|---|---|---|---|---|---|---|---|---|
| `23:59:58.000Z` | Opening state | `50000¢` | `0¢` | `50000¢` | `0¢` | `0` | `0` | `50000 - 0 = 50000`; `50000 + 0 = 50000` |
| `23:59:59.000Z` | Submit IOC BUY `ord-1` (max `500¢`) | `50000¢` | `500¢` | `49500¢` | `0¢` | `0` | `1` | `50000 - 500 = 49500`; `50000 + 0 = 50000` |
| `23:59:59.500Z` | Fill 1 (`exec 23:59:59.400Z`, `2` cts, `200¢` incl. fee) | `49800¢` | `300¢` | `49500¢` | `200¢` | `1` | `0` | `49800 - 300 = 49500`; `49800 + 200 = 50000` |

### Day 2 Midnight Baseline & Trace — `2026-12-01` (UTC)

**Midnight baseline (`D₂`) formula:**
- **Recommended:** `D₂ = cash at 00:00:00.000Z = 49800¢` (`$498.00`), while the `300¢` (`$3.00`) carried reservation remains an open obligation that encumbers `freeCash` (`49800 - 300 = 49500¢`). **1% limit:** `floor(49800 × 1 / 100) = 498¢` (`$4.98`).
- **Conservative alternative:** `D₂ = freeCash at 00:00:00.000Z = 49800 - 300 = 49500¢` (`$495.00`), yielding **1% limit:** `floor(49500 × 1 / 100) = 495¢` (`$4.95`). **Why ask the owner:** If the `300¢` remainder cancels after midnight, `D₂ = 49500¢` permanently understates Day 2's frozen capital by `$3.00`; using `D₂ = cash (49800¢)` avoids that penalty while `freeCash` still blocks double-spending the `$3.00`. Both approaches are safe on Day 2 (`freeCash` starts at `49500¢` either way), so the choice is policy.

| Branch & Time (UTC) | Event / Action | Cash (C) | Reserved | Free Cash | Day 2 Debit | Day 2 Count | Check (`C - Res = Free`; `D₂ - Day2 = C`) |
|---|---|---|---|---|---|---|---|
| **Baseline** `00:00:00.000Z` | Day 2 rollover (`D₂ = 49800¢`, limit `498¢`) | `49800¢` | `300¢` | `49500¢` | `0¢` | `0` | `49800 - 300 = 49500`; `49800 - 0 = 49800` |
| **Main** `00:00:03.000Z` | Fill 2 (`exec 00:00:00.300Z`, `3` cts, `300¢` incl. fee) + `TERMINAL` | `49500¢` | `0¢` | `49500¢` | `300¢` | `0` | `49500 - 0 = 49500`; `49800 - 300 = 49500` |
| **Alternate** `00:00:03.000Z` | `ORDER_OUTCOME(TERMINAL)` cancelling `3`-ct remainder | `49800¢` | `0¢` | `49800¢` | `0¢` | `0` | `49800 - 0 = 49800`; `49800 - 0 = 49800` |

*Reservation lifecycle:* `500¢ → 300¢ → 0¢` (`$5 → $3 → $0`) in both branches. Day 2 count is `0` in both branches because `ord-1` was already counted on Day 1 by Fill 1 (`R-LED-3`).

**Unknown first-fill attribution:** If a fill arrives around midnight with a missing or ambiguous `executedAtMs` such that its UTC day cannot be verified, attribute it conservatively to **both** Day 1 and Day 2 quotas and gross-spend accumulators until reconciled, keep the order's remaining reservation intact (`R-LED-5`), and block any new entry that would require the disputed headroom (or any sell/re-entry on that `UNKNOWN` ticker).

**Missing midnight baseline:** If no reconciled `(D, E0)` snapshot exists at `00:00:00.000Z` UTC (engine offline across midnight, an `UNKNOWN` order straddling midnight, or unreconciled fills/valuations), `maxBuyDebit`, `dailyGrossBuySpendCap`, `lossHalt`, and exposure caps are undefined. The engine must **block all new entries** (while still permitting exits/cancels allowed by the active mode) until reconciliation establishes `(D, E0)`. Guessing from stale cash, yesterday's `D`, or assumed outcomes on `UNKNOWN` orders is unsafe because it can double-spend reserved funds, breach exposure limits, or allow new buys after a `5%` loss halt (`R-LOSS-2`) has already occurred.

### What the Mock Does Not Prove (and Pre-LIVE Verification)

The browser UI remains strictly **read-only**, consumes only exported snapshot state, **never holds credentials**, and **never sends orders or venue writes**; all execution, signing, and risk enforcement reside in the server-side engine.

- **Production orderbook precision:** Coarse integer-cent fixture books omit L2 sequence gaps, iceberg/hidden liquidity, and fill-race dynamics. *Pre-LIVE:* replay recorded production L2 captures and run read-only feed-parity checks against venue snapshots.
- **Fees:** Flat `1¢/contract` ignores maker/taker tiers, rebates, and exchange rounding. *Pre-LIVE:* validate fee tables against venue schedules and historical/sandbox fill statements to the cent.
- **API budgets & backoff:** Instant in-memory `ScriptedExchangeAdapter` proves nothing about HTTP 429/5xx bursts, token buckets, or WS reconnect storms. *Pre-LIVE:* run rate-limit soak and fault-injection tests against a throttled sandbox/proxy.
- **Authentication:** No API keys, request signing, secret rotation, or clock-skew handling exist locally. *Pre-LIVE:* store credentials solely in a server-side secret manager/signer (never in browser code) and test auth/rotation/skew failures in sandbox.
- **Ownership / manual interference:** Mock assumes sole account control and ignores out-of-band UI/mobile orders or cancels. *Pre-LIVE:* run startup + periodic venue position/order reconciliation that halts entries (`EXIT_ONLY` + alert) on unexplained drift.
- **Full depth-based loss valuation:** `R-LOSS-1` trusts an external scalar `L` (`VALUATION`) rather than live multi-position liquidation math. *Pre-LIVE:* implement and backtest an automated depth-walking valuer (`B(q)` across full L2 books with stale-book haircuts).
- **Fenced worker takeover:** Atomic local JSON (`R-PERS-1/2`) does not stop split-brain or zombie workers after failover. *Pre-LIVE:* enforce distributed leases with monotonic fencing/epoch tokens checked by the order gateway, verified via kill-and-takeover chaos tests.
- **Observability:** Post-hoc `snapshot.json`/`trace.json` files do not replace live alerting. *Pre-LIVE:* emit structured logs and metrics (halt state, `UNKNOWN` orders, feed age, reconciliation drift) wired to alerts and an operator runbook.
