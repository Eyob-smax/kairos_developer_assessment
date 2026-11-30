# Rules as implemented

How I read the brief, written down so the code and tests have one reference. Where the
brief left something open, the choice is listed under "Interpretations" in the README.

Everything runs on local fixtures. Money is integer cents, quantities are whole contracts,
prices are 1-99c. Time comes from an injected clock; the engine never calls `Date.now()`.
A "day" is a UTC calendar day.

## Profile

D (opening cash) and E0 (opening equity) are both 50000c and frozen for the day. Limits are
derived with integer math in `src/config.ts`:

| setting | value |
|---|---|
| max buy debit (fee included) | 1% of D = 500c |
| loss halt | 5% of E0 = 2500c, triggers at equality |
| total exposure cap | 20% of E0 = 10000c |
| per-game exposure cap | 2% of E0 = 1000c, summed across a game's tickers |
| contract slots | 20 |
| filled buy orders per day | 100 |
| arm window / cooldown | 60 s each |
| max trade / book age | 2 s |
| fee | 1c per contract, each side |
| daily gross buy spend | D (my assumption, the brief gives no number) |

## Event hygiene

- Any event executed after `now` is rejected as future.
- Trades and books are fresh when `now - executedAtMs <= 2000`.
- Trades per ticker need a new id and a strictly increasing `seq`, and must not go back in
  time. Prices outside 1-99 are rejected.
- Books follow the same stream rules (id, `seq`, time) and are rejected if any level has a
  bad price or a negative/fractional quantity. A rejected book never replaces the stored
  one. A stale book can be stored, but it is never used to enter, stop or price an exit.
- Fills executed in the future are rejected. ALLOCATION and VALUATION are idempotent by id.
- Every rejection is written to the audit trail with its reason and changes no state.

## Entry signal

- A fresh trade at 79c or lower arms the ticker until its execution time + 60 s. A newer
  low renews the window.
- A ticker only arms when it has no open order or position and the trade executed after
  any cooldown ended.
- The first trade at 80c or higher, coming from a trade below 80c, inside the window (the
  expiry instant counts) is a crossing. It consumes the arm, whatever happens next.
- An already-high first quote, an expired arm or a high trade with no arm does nothing.
- After a skip, a zero fill, a rejected order or a closed position, a 60 s cooldown starts.
  Re-entry then needs a new low after the cooldown and a new crossing.

## Sizing and admission

On a crossing the guards run in this order, and the first failure becomes the skip reason:

1. mode is not LIVE (or DEMO for the demo ledger), risk halt, recovery hold
2. contract already active
3. book missing, stale or future
4. no NO bids, or best YES ask (100 - best NO bid) above 80c
5. capital: `floor(budget / 81)` where budget is the smallest of the max buy debit, free
   cash, remaining daily spend and remaining total/game exposure; zero means skip
6. quantity = min(capital quantity, YES ask depth at or below 80c)
7. YES bid depth at or above `max(1, best bid - 2)` must cover the full quantity; the
   quantity is never shrunk to pass
8. inside the serial queue, against the current ledger: filled + pending + 1 <= 100,
   active contracts + 1 <= 20, cash, daily spend, total and game exposure (equality
   passes, one cent over fails)

Then one IOC buy at 80c is reserved at `qty * 81` and sent. With D = $500 that is 6
contracts and a 486c reservation. The fresh book is saved with the order as the entry
reference.

The whole `Engine.handle` call, including the adapter submit, runs inside one FIFO queue,
so two crossings fired concurrently cannot both pass the quota check.

## Ledger

- Cash is real cash. Reservations reduce free cash but are not debited.
- A buy fill of k at p with fee f debits `k*p + f`, releases `k * 81` of the reservation and
  adds to the position and the day's gross spend.
- The first positive fill counts the order once toward the 100. Pending slots are buy
  orders still open with nothing filled.
- A terminal outcome releases what is left of the reservation, once. A zero-fill terminal
  frees the slot. UNKNOWN keeps the reservation, the slot and the contract busy, and blocks
  any further sell on that ticker until it is reconciled.
- Fills are rejected without changing anything when the fill id was seen, the order is
  unknown, the side is wrong, it would overfill, the order is already terminal, the price is
  through the limit, or the fee is not exactly `qty * 1c`. A late fill on a terminal order
  is treated as a reconciliation problem, not something to book silently.
- A sell fill credits `k*p - f` and removes entry cost and fees proportionally (floored,
  all of it on the last contract). Sales never refund the buy count or gross spend.
- Exposure is remaining entry cost + fees plus open buy reservations, not market value.
- A position closes when nothing is owned and nothing is open, which frees the slot and
  starts the cooldown.
- An allocation adds to cash and to external flows. It never changes D, E0 or the
  per-buy limit.

## Exits

- B(q) is the gross proceeds of selling q into the current fresh YES bids, divided by q.
  Depth that cannot be filled counts as zero. A stale or missing book is not evaluated.
- The stop fires when B(q) < B_entry(q), with B_entry taken from the saved entry book.
  Both sides divide by the same q, so the code compares integer totals and avoids rounding.
  Equality holds the position. Fees are not part of the comparison.
- Once fired, the exit stays latched through rebounds, partial sales and restarts.
- Each sell is an IOC for the owned quantity at `max(1, best fresh bid - 2)`.
- No bids or a stale book blocks the sell (the position stays latched). An UNKNOWN sell
  blocks further sells until reconciled.
- After a terminal partial sell, the next attempt waits at least 2 s.

## Modes

| mode | new buys | exit sells | cancels |
|---|---|---|---|
| LIVE | yes, guarded | yes | yes |
| EXIT_ONLY | no | yes | cancels open buys on entry |
| OFF | no | no | no writes at all |
| DEMO | demo ledger only | demo only | demo only |
| STOPPING | no | no | existing orders only |

- Commands are tagged PRODUCTION or DEMO. A forbidden command is suppressed and audited,
  and a final check before sending throws if one ever gets through.
- DEMO has its own ledger and signal state and cannot move into production management.
- PAUSE: LIVE goes to EXIT_ONLY. EXIT_ONLY stays put without re-sending cancels. OFF, DEMO
  and STOPPING are unchanged.
- STOP: LIVE or EXIT_ONLY goes to STOPPING and cancels every open production order.
- RESUME clears the recovery hold and moves EXIT_ONLY back to LIVE unless halted.
- SET_MODE exists for fixtures and tests. DEMO can only leave to OFF, and while halted OFF
  is the only allowed target.
- A failed cancel is audited and the remaining cancels still go out.

## Loss halt

`loss = max(0, E0 + F - C - L)`, where F is external flows, C is cash and L is the last
conservative net liquidation value from a VALUATION event. Without an L the loss is not
evaluated (it is never assumed to be 0). It is checked after every VALUATION, ALLOCATION
and fill.

At 5% of E0 or more the halt is persisted: LIVE drops to EXIT_ONLY, other modes keep their
mode and gain nothing, buys are blocked, latched exits continue where allowed, and
untriggered positions are left alone. Restart, RESUME, price recovery and deposits do not
clear it.

Example: E0 $500, F $0, C $400. L $75 gives a $25 loss and halts; L $76 gives $24 and does
not. Adding $100 to both F and cash leaves the loss at $25.

## Persistence

`saveState` writes the full state (both ledgers, signals, books, orders including UNKNOWN,
latched exits, counters, halt, mode) as JSON, atomically via a temp file and rename.
`loadState` validates the structure, refuses a malformed file, sets a recovery hold and
never resubmits anything. Order ids are deterministic (`<ticker>-B-<n>`, `<ticker>-S-<n>`,
`DEMO-` prefix) so they survive a restart.

## Events and commands

```
TRADE         {type, id, ticker, gameId, seq, executedAtMs, receivedAtMs, priceCents}
BOOK          {type, id, ticker, gameId, seq, executedAtMs, receivedAtMs, yesBids, noBids}
FILL          {type, fillId, orderId, side, qty, priceCents, feeCents, executedAtMs, receivedAtMs}
ORDER_OUTCOME {type, orderId, status: TERMINAL | UNKNOWN, receivedAtMs}
OPERATOR      {type, action: PAUSE | STOP | RESUME | SET_MODE, mode?, receivedAtMs}
VALUATION     {type, id, netLiquidationCents, receivedAtMs}
ALLOCATION    {type, id, amountCents, receivedAtMs}

PLACE_ORDER   {type, commandId, target, orderId, ticker, gameId, side, tif: IOC, limitPriceCents, qty}
CANCEL_ORDER  {type, commandId, target, orderId, reason}
```

Compared with the brief's suggested contract I added a `type` field, `gameId` on books,
VALUATION and ALLOCATION for the loss rule, and SET_MODE for test setup.

The scripted adapter answers each order from a fixture script: fills (fee = qty, ids
`<orderId>-f<n>`) and then TERMINAL, UNKNOWN or nothing. It is async but uses no timers.
