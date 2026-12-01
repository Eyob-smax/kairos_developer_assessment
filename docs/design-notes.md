# Design notes

## A. Requirement review

Following the candidate brief, the simulation implements page 2's profile: `D = E0 = $500`
(`50,000c`), 1% buy limit (`$5`), 5% loss halt (`$25`), 20% total exposure (`$100`), 2%
per-game exposure (`$10`), 20 position slots, and 100 filled buys/day.
`Kairos_Auto_Trading_Scenario_1_Feature_Request.pdf` has four numerical contradictions
from mixing `$500` and `$1,000` capital figures:

1. **Development fees and milestones (p. 1, Sec. 5 p. 8-9, Sec. 6 p. 9-11, Sec. 7 p. 11):**
   Page 1 states `"Development fee: $500 total. Maximum two milestones: M1 $450, M2 $170."`
   Sec. 5 heads `"Milestone 1 ...: $450"` but says `"Pay $250"`, Sec. 6 says
   `"Milestone 2 ...: $170"` and `"Total development payment is $620"`, and Sec. 7 requires
   `"within $500 total and two $250 milestones"`. Arithmetic: `$450 + $170 = $620 != $500`,
   `$250 + $170 = $420 != $500` or `$620`, and `2 x $250 = $500 != $620`. (Background only;
   not candidate terms.)

2. **1% buy sizing vs. `$500` capital (Sec. 1 p. 1, Sec. 3 p. 4, Sec. 5 p. 9):**
   Page 1 sets `"Initial trading capital: $500"`; Sec. 3 sets `"at most 0.01 x D,
   including fees"` yet writes `"With D = $500, each newly submitted buy may debit at most
   $10 including entry fees."` Corrected: `0.01 x $500 = $5.00` (`500c`, `6` contracts at
   `81c`), not `$10.00` (`2%` of `$500`, or `1%` of `$1,000`, which Sec. 5's midnight test
   uses: `$10` max -> `$4` fill -> `D = $990` -> `$9.90` max).

3. **Loss halt and exposure caps vs. `E0 = $500` (Sec. 3A p. 5, Sec. 5 p. 9):**
   Sec. 3A states: `"Daily loss trigger: 5% of ... E0; $50 when E0 is $500"`, `"Total
   outstanding exposure: at most 20% of E0; $200 at E0 = $500"`, and `"Per-game exposure:
   at most 2% of E0; $20 at E0 = $500"`. Corrected at `E0 = $500`: `5% = $25.00`
   (`2,500c`), `20% = $100.00` (`10,000c`), `2% = $10.00` (`1,000c`). All Sec. 3A dollar
   examples (and p. 9's `"At a $200 total cap"`) assume `E0 = $1,000`.

4. **Risk arithmetic test formula vs. numbers (Sec. 3A p. 5, Sec. 5 p. 9):**
   Sec. 3A defines `E(t) = C(t) + L(t)`, `Daily P&L(t) = E(t) - E0 - F(t)`, and
   `Daily loss(t) = max(0, -Daily P&L(t))`. Sec. 5 states: `"E0 = $500, C = $800 and net
   L = $151 produce $49 loss ... L = $150 produces $50 and must latch. After a $100
   allocated deposit, C = $900 and L = $150 still produce $50 adjusted loss."` With
   `E0 = $500`, `C + L = $951` gives `+$451` P&L (`$0` loss, not `$49`); `L = $150` gives
   `+$450` (`$0` loss, not `$50`); `F = $100, C = $900, L = $150` gives `+$450` (`$0` loss).
   `$49/$50` only hold at `E0 = $1,000` (`5% = $50`). At `E0 = $500` (`5% = $25`), `C = $400,
   F = $0` gives `$24` at `L = $76`, `$25` at `L = $75`, and `$25` after `F = $100, C = $500`.

**Questions for the owner before real implementation:** (1) Confirm authoritative bankroll
(`$500` vs `$1,000`) and real Kalshi fee schedule (`[3]`). (2) Confirm whether midnight
`D = C - reserved` also counts prior-day order remainder fills against Day 2's spend cap
(charging the `$3` twice in Day 2 headroom). (3) Confirm clock-skew tolerance vs the 2 s
freshness rule, `DEMO` process isolation, whether `RESUME` after `PAUSE` needs two-step
confirmation, and owner sign-off flow for manual-trade quarantine / next-day `RISK_HALTED`.

## B. Rollover trace

Reservations reduce free cash without debiting cash; fills debit cash; the first positive
fill counts the order once on its fill UTC day; debits belong to each fill's execution UTC
day; sales never refund counts/spend; `D` freezes at `00:00 UTC` as `C - active reservations`.

Day 1 (`2026-11-30`) opens at `50,000c` (`D1 = 50,000`, 1% limit `500c`). An IOC buy with a
`500c` max submits just before midnight (not resting overnight):

| time (UTC) | event | cash | reserved | free | day 1 debit | day 1 count |
|---|---|---|---|---|---|---|
| 23:59:58.000 | open | 50000 | 0 | 50000 | 0 | 0 |
| 23:59:59.000 | submit IOC, reserve 500 | 50000 | 500 | 49500 | 0 | 0 |
| 23:59:59.500 | fill 1 (exec .400), 200 incl. fee | 49800 | 300 | 49500 | 200 | 1 |

Day 2 (`2026-12-01`) baseline: `D2 = 49,800 - 300 = 49,500c` (`1% = 495c`). (Freezing
`D2 = 49,800c` instead avoids shrinking Day 2 headroom if Branch B cancels.)

| time (UTC) | event | cash | reserved | free | day 2 debit | day 2 count | D2 / limit |
|---|---|---|---|---|---|---|---|
| 00:00:00.000 | baseline | 49800 | 300 | 49500 | 0 | 0 | 49500 / 495 |
| 00:00:03.000 | Branch A: fill 2 (.300) 300, TERMINAL | 49500 | 0 | 49500 | 300 | 0 | 49500 / 495 |
| 00:00:03.000 | Branch B: TERMINAL cancels rest | 49800 | 0 | 49800 | 0 | 0 | 49500 / 495 |

Reservation goes `500 -> 300 -> 0`; Day 2 adds `0` to the count (fill 1 counted on Day 1);
`cash - reserved = free` holds throughout.

**Unknown first-fill attribution:** Hold one provisional current-day entry slot and full
unfilled cash/exposure reservations until reconciled (prior-day fill removes the
provisional slot and counts yesterday; current-day fill converts to today; zero-fill
terminal releases without counting). **Missing midnight baseline:** Without a reconciled
`00:00 UTC` `D/E0` snapshot, sizing, spend, exposure, and loss caps have no valid anchor;
block new entries (`NO_VALID_BASELINE`) without inventing a baseline while allowing exits
and cancels.

## What the mock does not prove

The UI is snapshot-only (no secrets/commands). Before LIVE, verify server-side: (1) **Order
book precision & fees:** replay recorded Kalshi books (`[2]`) and real fee/tick rounding
(`[3]`); (2) **API budgets & auth:** fault-inject 429/5xx, backoff, key rotation, and
clock skew (`[1]`); (3) **Ownership & interference:** reconcile venue orders/positions and
quarantine unexplained fills into `EXIT_ONLY`; (4) **Depth valuation:** replace supplied `L`
with full-book liquidation less exit fees (`DATA_HALT` on stale books); (5) **Fenced worker
takeover:** enforce a DB lease + fencing token at the order gateway; (6) **Observability:**
structured logs, halt/drift metrics, and deduplicated owner alerts.
