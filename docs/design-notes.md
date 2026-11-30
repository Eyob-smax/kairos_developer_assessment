# Design notes

## A. Requirement review

The brief points to an "attached Scenario 1 PDF" as background. I did not have that
attachment, so I can't quote its numbers or correct them here, and I won't guess at them.
Following the brief, the code uses the page 2 profile: D = E0 = $500, 1% buy limit ($5),
5% loss halt ($25), 20% total exposure ($100), 2% per game ($10), 20 slots, 100 filled
buys per day.

What I would still ask the owner before a real implementation, based on gaps in the brief
itself:

1. **Daily spend limit.** Sizing refers to "remaining gross daily spending" but gives no
   number. I capped gross buy debits plus open reservations at D. Is that right, or should
   cash freed by exits during the day be reusable?
2. **Freshness clock.** I measure age as `now - executedAtMs` and reject anything executed
   after `now`. Should local queueing delay count toward the 2 s limit, and how much venue
   clock skew should be tolerated before calling a timestamp "future"?
3. **RESUME after a pause.** I let RESUME take EXIT_ONLY back to LIVE when not halted.
   Should re-enabling entries after a manual pause need a separate, explicit confirmation?
4. **DEMO and mode switching.** DEMO runs on its own ledger and can only switch to OFF.
   Should DEMO be a separate process entirely, with no in-process path to production?
5. **Midnight baseline.** Which cash figure becomes the next day's D when a reservation is
   still open at midnight (see note B)?

## B. Rollover trace

Rules used: reservations reduce free cash but are not debited; fills debit cash; the first
positive fill counts the order once; a reservation is released only on a confirmed terminal
outcome; sales never refund. Debits belong to the UTC day of the fill's `executedAtMs`, and
the order's single count belongs to the day of its first positive fill.

Setup: day 1 is 2026-11-30, opening allocated cash $500, so D1 = $500 and the 1% limit is
$5.00. An IOC buy is sent just before midnight with a $5.00 fee-inclusive maximum. It does
not rest overnight; its fills and outcome are in flight around midnight.

Day 1 (amounts in cents):

| time (UTC) | event | cash | reserved | free | day 1 debit | day 1 count |
|---|---|---|---|---|---|---|
| 23:59:58.000 | open | 50000 | 0 | 50000 | 0 | 0 |
| 23:59:59.000 | submit IOC, reserve 500 | 50000 | 500 | 49500 | 0 | 0 |
| 23:59:59.500 | fill 1 (executed .400), 200 incl. fee | 49800 | 300 | 49500 | 200 | 1 |

Midnight baseline for day 2: I would set D2 to cash at 00:00:00.000, which is $498.00, and
carry the $3.00 reservation as an open obligation (free cash stays $495.00). The 1% limit is
floor(49800 / 100) = 498c. The conservative alternative is D2 = free cash = $495.00 with a
495c limit. That would permanently shave $3 off day 2 if the remainder is later cancelled,
while free cash already prevents spending the $3 twice. Either way is safe, so this is a
policy call for the owner.

Day 2, both branches:

| time (UTC) | event | cash | reserved | free | day 2 debit | day 2 count |
|---|---|---|---|---|---|---|
| 00:00:00.000 | baseline, D2 = 49800, limit 498 | 49800 | 300 | 49500 | 0 | 0 |
| 00:00:03.000 | fill 2 (executed 00:00:00.300), 300 incl. fee, then TERMINAL | 49500 | 0 | 49500 | 300 | 0 |
| 00:00:03.000 | alternate: TERMINAL cancels the remainder | 49800 | 0 | 49800 | 0 | 0 |

The reservation goes 500 -> 300 -> 0 in both branches. Day 2 never counts the order,
because fill 1 already counted it on day 1. Checks: cash - reserved = free on every row,
and D2 - day 2 debit = cash on the day 2 rows.

**Unknown first-fill attribution.** If a fill arrives around midnight and its execution
time is missing or can't be trusted, I can't tell which day's quota and spend it belongs
to. The safe answer is to charge it against both days until it is reconciled, keep the
remaining reservation, and refuse any entry that would need the disputed headroom.

**Missing midnight baseline.** If no reconciled D/E0 snapshot exists at 00:00 UTC (the
engine was down, an UNKNOWN order spans midnight, fills are unreconciled), then the buy
limit, spend cap, exposure caps and loss halt have nothing to be measured against. New
entries must be blocked until a baseline is established; exits and cancels the mode allows
can continue. Guessing from yesterday's D or stale cash could double-spend a reservation,
break an exposure cap or let buys through after the loss limit was already hit.

## What the mock does not prove

The browser panel only reads an exported snapshot. It never holds credentials and never
sends anything; execution, signing and risk checks belong in a server-side process.
Before anything ran LIVE I would verify each of these separately:

- **Order book precision.** Fixture books are coarse. Replay recorded production books and
  compare against venue snapshots in read-only mode.
- **Fees.** 1c per contract is a test rule. Check real fee schedules and rounding against
  sandbox or historical fill statements.
- **API budgets and backoff.** The scripted adapter answers instantly. Run soak and
  fault-injection tests against a throttled sandbox (429s, 5xx, reconnects).
- **Authentication.** There are no keys here. Keep them in a server-side secret store and
  test signing, rotation and clock-skew failures in sandbox.
- **Ownership and manual interference.** The mock assumes it is the only actor. Reconcile
  venue orders and positions at startup and on a schedule, and drop to EXIT_ONLY with an
  alert on any unexplained difference.
- **Depth-based loss valuation.** Loss uses a supplied L. Build and test a valuer that walks
  full books, with a haircut for stale data.
- **Fenced worker takeover.** A local JSON file does not stop two workers from both acting.
  Use a lease with fencing tokens checked at the order gateway, and test kill-and-takeover.
- **Observability.** Exported files are not monitoring. Add structured logs, metrics (halt
  state, UNKNOWN orders, feed age, reconciliation drift), alerts and a runbook.
