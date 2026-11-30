# SPEC — Safe trading simulation (Kairos Scenario 1)

Normative engineering spec derived from `Kairos_Developer_Assessment_Candidate.pdf`
(the "brief"). Every rule has an ID (`R-…`). Code comments and tests cite these IDs.
Where the brief is ambiguous, the chosen interpretation is marked **[ASSUMPTION]** and
must also be listed in the README's assumptions section.

Hard boundaries (brief §1): local fixtures only. No network calls, no credentials, no
real or exchange-demo trading, no HTTP server, no production connector, no real sleeps.
"LIVE" is only a simulated mode name.

All money is **integer cents**. All quantities are **whole contracts**. Prices are on a
1¢ grid, minimum 1¢, maximum 99¢. Time comes from an **injected clock** (`Clock.nowMs()`),
never `Date.now()` inside engine logic. "Day" = UTC calendar day of the clock.

---

## 1. Configuration (brief §2) — `src/config.ts`

| key | value | meaning |
|---|---|---|
| `openingCashCents` (D) | 50000 | frozen daily |
| `openingEquityCents` (E0) | 50000 | frozen daily |
| `maxBuyDebitCents` | 1% of D = 500 | fee-inclusive cap per entry order |
| `lossHaltCents` | 5% of E0 = 2500 | loss **≥** this halts |
| `totalExposureCapCents` | 20% of E0 = 10000 | |
| `perGameExposureCapCents` | 2% of E0 = 1000 | aggregated across tickers of one gameId |
| `maxContractSlots` | 20 | contracts with an active intent or position |
| `maxFilledBuyOrdersPerDay` | 100 | |
| `armWindowMs` | 60000 | |
| `cooldownMs` | 60000 | |
| `maxTradeAgeMs` | 2000 | |
| `maxBookAgeMs` | 2000 | |
| `feePerContractCents` | 1 | each side |
| `entryArmMaxPriceCents` | 79 | trade ≤ this arms |
| `entryTriggerPriceCents` | 80 | crossing threshold and buy limit cap |
| `dailyGrossBuySpendCapCents` | D = 50000 | **[ASSUMPTION]** the brief references "remaining gross daily spending" without a number; we cap gross daily buy debits (cost+fees) at D. |

Derived percentages are computed from D/E0 with integer math (`Math.floor(D * pct / 100)`).

## 2. Freshness and ordering (brief §2 "Entry signal")

- **R-FRESH-1** An event with `executedAtMs > now` is `FUTURE` and rejected.
- **R-FRESH-2** A trade is fresh iff `now - executedAtMs <= maxTradeAgeMs`. Otherwise `STALE`.
- **R-FRESH-3** A book is fresh iff `now - executedAtMs <= maxBookAgeMs`. Otherwise `STALE`.
- **R-ORDER-1** Per ticker, trades must have strictly increasing `seq`. A trade whose `id`
  was already seen is `DUPLICATE`; a trade with `seq <= lastSeq` (new id) or
  `executedAtMs < lastExecutedAtMs` is `OUT_OF_ORDER`.
- **R-ORDER-2** Rejected trades (FUTURE / STALE / DUPLICATE / OUT_OF_ORDER) never arm,
  never cross, and never change signal state. Each produces an audit entry with its reason.
- **R-ORDER-3** Books are a per-ticker stream with `seq` (brief §3 Book shape). In order:
  `executedAtMs > now` ⇒ `FUTURE`; an `id` already seen on that ticker ⇒ `DUPLICATE`;
  `seq <= lastBookSeq` or `executedAtMs < lastBookExecutedAtMs` ⇒ `OUT_OF_ORDER`; any level
  with a price outside integer 1..99 or a qty that is not a non-negative integer ⇒
  `INVALID_BOOK`. Rejected books are audited and never replace the stored book. A stale book
  may be stored (it is newer) but is never used for entries, stops or exit pricing.
- **R-ORDER-4** Trades with a price outside integer 1..99 are rejected `INVALID_PRICE`.
- **R-ORDER-5** FILL events with `executedAtMs > now` are rejected `FUTURE`. ALLOCATION and
  VALUATION events are idempotent by `id`: a repeated id is audited and changes nothing.

## 3. Entry signal (brief §2 "Entry signal and one-shot submission") — `src/signal.ts`

Per-ticker state machine driven by **accepted** trades only.

- **R-SIG-1** An accepted trade with `priceCents <= 79` arms the ticker until
  `trade.executedAtMs + armWindowMs` (inclusive), **if eligible**.
- **R-SIG-2** Eligible = not in cooldown (a trade with `executedAtMs < cooldownUntilMs` is
  inside cooldown) and
  the ticker has no active intent/position (engine passes `contractActive`).
  Lows observed while ineligible do not arm.
- **R-SIG-3** A newer qualifying low while armed and eligible renews the arm from the newer
  trade's `executedAtMs`.
- **R-SIG-4** Crossing = accepted trade with `priceCents >= 80` whose previous accepted trade
  on that ticker had `priceCents < 80`, while armed with `executedAtMs <= armedUntilMs`
  (exactly at expiry qualifies). It returns `CROSSING` and **consumes the arm** (one-shot).
- **R-SIG-5** An armed ticker whose window passed (`executedAtMs > armedUntilMs`) is
  disarmed; a later ≥80 trade is not a crossing.
- **R-SIG-6** Already-high startup: a first-ever trade ≥ 80, or any ≥80 trade with no arm,
  produces nothing.
- **R-SIG-7** After a crossing is consumed (whether it led to a fill, a skip, a zero fill or a
  rejection), nothing revives it: cheaper quotes / changed asks do not retrigger. A new
  entry requires cooldown to end, then a **new** ≤79 low (observed after cooldown end), then
  a **new** crossing.
- **R-SIG-8** Cooldown of `cooldownMs` starts (engine calls `startCooldown(now)`) after:
  a skipped crossing, a confirmed unsuccessful buy (terminal with zero fill, or rejected),
  or a closed position (owned qty reaches 0 with no open orders).

## 4. Sizing, depth, admission (brief §2 "Sizing, depth and atomic admission") — `src/risk.ts`

Book shape: `yesBids: [priceCents, qty][]`, `noBids: [priceCents, qty][]` (any order in input;
normalize by sorting, drop levels with qty ≤ 0).

- **R-BOOK-1** YES buying asks = `100 - noBidPrice`, quantity = that NO level's qty.
  Best YES ask = `100 - bestNoBid`. Selling uses YES bids.
- **R-ENTRY-1** On CROSSING the engine evaluates guards **in this order**; the first failure
  is the skip reason (enum `SkipReason`), the crossing is consumed and cooldown starts:
  1. `MODE_BLOCKS_BUYS` (mode ≠ LIVE), `RISK_HALTED`, `RECOVERY_HOLD`
  2. `CONTRACT_ACTIVE` (defensive; normally prevented by R-SIG-2)
  3. `BOOK_MISSING`, `BOOK_STALE`, `BOOK_FUTURE`
  4. `NO_ASK` (no NO bids), `ASK_ABOVE_CAP` (best YES ask > 80)
  5. `INSUFFICIENT_CAPITAL`: capital qty = `floor(budget / (80 + fee))` where
     `budget = min(maxBuyDebit, freeCash, remainingDailyGrossSpend, remainingTotalExposure,
     remainingGameExposure)`; skip if 0. Detail names the binding limit.
  6. Planned qty `q = min(capitalQty, eligibleAskDepth)` where eligible ask depth = total
     qty of YES ask levels with ask ≤ 80.
  7. `NO_YES_BIDS`, `INSUFFICIENT_SELL_DEPTH`: qualifying YES depth = total qty of YES bids
     with price ≥ `max(1, bestYesBid - 2)`; must be ≥ q. **Never** shrink q to pass this.
  8. Atomic admission (R-ADMIT-*) — `QUOTA_EXHAUSTED`, `SLOTS_EXHAUSTED`, `CASH`,
     `DAILY_SPEND`, `TOTAL_EXPOSURE`, `GAME_EXPOSURE`.
- **R-ENTRY-2** Submit one IOC BUY, limit 80, qty q. Reservation = `q * (80 + fee)`
  (maximum fee-inclusive debit). With D=$500: q=6, reservation 486¢.
- **R-ENTRY-3** Persist the fresh pre-submission book (`entryBook`) on the order and copy it
  to the position. `B_entry(q)` = gross proceeds of selling q into `entryBook.yesBids`
  walking best-first; must be > 0.
- **R-ADMIT-1** Inside one serialized critical section (in-process async mutex/queue that
  actually protects concurrent `async` requests), re-check against **current** ledger:
  `filledBuysToday + pendingEntrySlots + 1 <= 100`; `activeContracts + 1 <= 20`;
  `reservation <= freeCash`; `grossBuySpendToday + pendingBuyReservations + reservation <=
  dailyCap`; `totalExposure + reservation <= totalCap`; `gameExposure + reservation <=
  gameCap`; ticker not active. Then reserve, then dispatch. Equality passes; one cent
  above fails.
- **R-ADMIT-2** One active intent/position per contract (ticker). Exposure aggregates across
  all tickers sharing a gameId.

## 5. Ledger (brief §3 "Orders, reservations and durable state") — `src/ledger.ts`

- **R-LED-1** `cash` C is actual cash. Reservations encumber cash but do not debit it.
  `freeCash = cash - sum(open reservations)`.
- **R-LED-2** Buy fill of k @ p with fee f: `cash -= k*p + f`; order reservation decreases by
  `min(remaining, k * (limit + feePerContract))`; position owned += k, entryCost += k*p,
  entryFees += f; `grossBuySpendToday += k*p + f`.
- **R-LED-3** The first positive fill on a buy order increments `filledBuysToday` once and
  removes that order from `pendingEntrySlots`; later fills on it do not count again.
- **R-LED-4** `pendingEntrySlots` = buy orders with status PENDING or UNKNOWN and filledQty 0.
- **R-LED-5** TERMINAL outcome releases the order's remaining reservation exactly once.
  TERMINAL with zero total fill releases the quota slot (it was never counted).
  UNKNOWN keeps reservation, slot and contract activity; it blocks re-entry and blocks
  any new sell on that ticker until a TERMINAL outcome reconciles it.
- **R-LED-6** Fills are idempotent by `fillId`: a duplicate fillId changes nothing (audit
  `DUPLICATE_FILL`). Also rejected with an audit anomaly, changing nothing: unknown orderId
  (`UNKNOWN_ORDER`), side mismatch, a fill that would push filledQty above the order qty
  (`OVERFILL`), a fill on an order already TERMINAL (`TERMINAL_ORDER` — a terminal outcome
  is final; a late fill is a reconciliation anomaly to investigate, not ownership to book
  silently), a BUY priced above its limit or a SELL priced below its limit
  (`PRICE_OUTSIDE_LIMIT`), and `feeCents !== qty × feePerContractCents` (`FEE_MISMATCH`,
  the mock fee rule is deterministic).
- **R-LED-7** An acknowledgement / order id alone is not a fill. Only Fill events move cash
  or positions.
- **R-LED-8** Sell fill of k @ p fee f: `cash += k*p - f`; owned -= k; remaining entryCost
  and entryFees reduce proportionally: `removed = floor(x * k / ownedBefore)`, or all of it
  when k == ownedBefore. Sales never refund `filledBuysToday` or `grossBuySpendToday`.
- **R-LED-9** Exposure = sum over positions of (remaining entryCost + remaining entryFees)
  + sum of open buy reservations. Not market value.
- **R-LED-10** `activeContracts` = tickers having any non-TERMINAL order, or owned > 0.
- **R-LED-11** Position closes when owned == 0 and no non-TERMINAL order exists for the
  ticker → contract slot freed, engine starts cooldown.
- **R-LED-12** External allocation flow of a cents: `externalFlows += a`, `cash += a`.
  It never changes frozen D or E0, nor `maxBuyDebit`.

## 6. Exits (brief §3 "Fixed stop and local mock execution")

- **R-EXIT-1** Brief: "B(q) is gross proceeds available through current YES depth divided by
  verified owned q" — a per-contract value. `G(q)` = gross proceeds (integer cents) selling q
  into the **current fresh** book's YES bids best-first; unfillable remainder contributes 0;
  `B(q) = G(q) / q`. Stale/missing book ⇒ no evaluation (never treated as a zero mark).
- **R-EXIT-2** Stop triggers iff `B(q) < B_entry(q)` (q = currently owned qty, B_entry from
  the stored entry book). Both sides divide by the same q, so the code compares the integer
  totals `G_current(q) < G_entry(q)` — exact, no rounding. Equality does not trigger. Entry
  fees do not enter the comparison. The snapshot reports the stop reference both ways:
  `stopReferenceTotalCents = G_entry(q)` and `stopReferencePerContractCents = G_entry(q)/q`
  (e.g. 474¢ total for q=6 → 79¢ per contract, the brief's "B_entry = 79¢").
- **R-EXIT-3** Once triggered the exit is **latched** forever (survives rebounds, partial
  sales, save/load).
- **R-EXIT-4** Each permitted sell: IOC SELL, limit = `max(1, freshBestYesBid - 2)`,
  qty = verified owned qty (never more). Not `entry - 2`.
- **R-EXIT-5** No YES bids ⇒ `EXIT_BLOCKED_NO_BIDS` (not sold, stays latched). Stale book ⇒
  `EXIT_BLOCKED_STALE_BOOK`.
- **R-EXIT-6** At most one non-TERMINAL sell per ticker. After a TERMINAL sell outcome with
  owned > 0 remaining, the next sell is allowed only when `now >= terminalAtMs + 2000`.
- **R-EXIT-7** UNKNOWN sell ⇒ no further sell until reconciled (`EXIT_BLOCKED_UNKNOWN_ORDER`).
  Never fabricate closure.
- **R-EXIT-8** Latched exits are evaluated on each accepted Book event for that ticker and
  after any reconciliation of that ticker.

## 7. Modes, operator actions, loss halt (brief §3 "Mode and loss behavior")

Modes: `LIVE | EXIT_ONLY | OFF | DEMO | STOPPING`.

| mode | new buys | sells (latched exits) | cancels |
|---|---|---|---|
| LIVE | yes (guarded) | yes | yes |
| EXIT_ONLY | no | yes | cancels/reconciles pending buys on entry |
| OFF | no | no | **no** — emits no production write commands at all |
| DEMO | demo ledger only | demo only | demo only — never production |
| STOPPING | no | no | cancel/reconcile existing orders only |

- **R-MODE-1** Commands carry `target: 'PRODUCTION' | 'DEMO'`. Only LIVE, EXIT_ONLY and
  STOPPING may emit PRODUCTION commands, within the table above. A command the mode forbids
  is not emitted; an audit entry `COMMAND_SUPPRESSED` records it.
- **R-MODE-2** DEMO uses a completely separate ledger + signal state. Nothing in DEMO reads
  or writes the production ledger. DEMO cannot switch into production management.
- **R-MODE-3** `PAUSE`: LIVE → EXIT_ONLY; EXIT_ONLY → EXIT_ONLY (idempotent, no duplicate
  cancels for already-cancelled orders); OFF, DEMO, STOPPING unchanged.
- **R-MODE-4** `STOP`: LIVE/EXIT_ONLY → STOPPING (emit CANCEL for every non-TERMINAL
  production order); OFF, DEMO, STOPPING unchanged.
- **R-MODE-5** `RESUME`: clears `recoveryHold`; if mode is EXIT_ONLY and not riskHalted →
  LIVE. Never clears `riskHalted`. OFF/DEMO/STOPPING unchanged. **[ASSUMPTION]**
- **R-MODE-6a** While `riskHalted`, `SET_MODE` may only target OFF (or the current mode as a
  no-op); every other target is rejected `RISK_HALTED`, so OFF/DEMO/STOPPING never gain
  write permission through it.
- **R-MODE-8** A failed CANCEL submission is audited (`COMMAND_FAILED`) and does not stop the
  remaining cancels of the same PAUSE/STOP/halt.
- **R-MODE-6** `SET_MODE` (simulation setup only; fixtures/tests use it to reach a mode):
  any → OFF allowed; DEMO → anything other than OFF rejected (`DEMO_ISOLATION`);
  → LIVE rejected while riskHalted (`RISK_HALTED`). **[ASSUMPTION]**
- **R-MODE-7** Entering EXIT_ONLY emits CANCEL for each production BUY order that is
  PENDING or UNKNOWN and has not already been sent a cancel.
- **R-LOSS-1** `dailyLoss = max(0, E0 + externalFlows - cash - L)` where L is the latest
  fixture-supplied conservative net liquidation value. If L was never supplied, loss is not
  evaluated (`LOSS_UNEVALUATED`, never assume 0).
- **R-LOSS-2** `dailyLoss >= lossHaltCents` ⇒ persist `riskHalted = true`; LIVE → EXIT_ONLY;
  other modes keep mode and gain no write permissions. Buys blocked. Latched exits continue
  where the mode permits. Positions without a triggered stop are **not** sold.
- **R-LOSS-3** Nothing clears the halt in this prototype: not restart, RESUME, price
  recovery, nor deposit. Evaluated after every VALUATION, ALLOCATION and FILL event.
- Check: E0=$500, F=0, C=$400: L=$75 ⇒ loss $25 = 5% ⇒ halt; L=$76 ⇒ $24 ⇒ no halt.
  F=$100 with C=$500, L=$75 ⇒ loss still $25 ⇒ halt (allocation does not hide loss).

## 8. Persistence and recovery

- **R-PERS-1** `saveState` serializes the full engine state (both ledgers, signal states,
  orders incl. UNKNOWN, reservations, positions incl. entryBook and exitLatched,
  riskHalted, mode, counters, processed fill ids, id counters, audit seq) to JSON with
  `schemaVersion: 1`. Writes are atomic (temp file + rename).
- **R-PERS-2** `loadState(json, nowMs)` validates the structure (schemaVersion, mode, both
  venues' ledger numbers/orders/positions, signals, books) and throws a clear error on a
  malformed file instead of loading it; then restores exactly, sets `recoveryHold = true`
  and audits `STATE_LOADED` at `nowMs`.
  Restart never resubmits orders. New entries require `RESUME`.
- **R-PERS-3** Order ids are deterministic (`<ticker>-B-<n>` / `<ticker>-S-<n>`, counter
  persisted) so they are stable across save/load.

## 9. Events and commands (brief §3 "Suggested local event contract")

```
TRADE      {type, id, ticker, gameId, seq, executedAtMs, receivedAtMs, priceCents}
BOOK       {type, id, ticker, gameId, seq, executedAtMs, receivedAtMs, yesBids, noBids}
FILL       {type, fillId, orderId, side, qty, priceCents, feeCents, executedAtMs, receivedAtMs}
ORDER_OUTCOME {type, orderId, status: 'TERMINAL'|'UNKNOWN', receivedAtMs}
OPERATOR   {type, action: 'PAUSE'|'STOP'|'RESUME'|'SET_MODE', mode?, receivedAtMs}
VALUATION  {type, id, netLiquidationCents, receivedAtMs}      // supplies L
ALLOCATION {type, id, amountCents, receivedAtMs}               // external flow F
```
Adaptation vs. the brief: a `type` discriminator, `gameId` on BOOK, plus VALUATION/ALLOCATION
events for the loss rule and SET_MODE for simulation setup.

Commands (engine output, inspectable):
```
PLACE_ORDER  {type, commandId, target, orderId, ticker, gameId, side, tif:'IOC', limitPriceCents, qty}
CANCEL_ORDER {type, commandId, target, orderId, reason}
```

## 10. Scripted exchange adapter

`ScriptedExchangeAdapter` receives commands and returns **scripted** results keyed by
orderId: a list of fills (qty, price; fee = qty × 1¢; deterministic fillIds
`<orderId>-f<i>`) and a final outcome (TERMINAL | UNKNOWN | none). It must support
filled, partially filled, terminal zero-fill and UNKNOWN. It is async (returns Promises)
but uses no timers or real sleeps. It never connects anywhere.

## 11. Replay and snapshot

`npm run replay -- <fixture.json> [--out out/]` runs a fixture with a manual clock
(clock = each event's `receivedAtMs`), wires the adapter, and writes:
- `snapshot.json` — the UI input (schema `Snapshot` in `src/types.ts`)
- `trace.json` — ordered audit/action trace with skip/block reasons and all commands.

## 12. Test groups (brief §4) — `tests/acceptance/T1..T6`

Independent fixtures per group, fresh data, otherwise valid state. Assertions on commands,
quantities, state and reservations. Seed ledger state directly for quota tests (no 100
trades). Required cases are enumerated in the brief §4 and must each map to a named test.
