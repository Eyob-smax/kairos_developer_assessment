# Kairos scenario 1: safe trading simulation

A local prototype of the entry/exit strategy from the brief: an event-driven engine, a
scripted mock exchange, JSON state that survives a restart, a console replay runner and a
small read-only React panel.

It is a simulation only. There are no network calls, credentials, accounts, real or demo
exchange orders, or HTTP server. "LIVE" is just the name of a simulated mode.

## Running it

Needs Node 22 or newer (built on Node 24, npm 11).

```bash
npm ci
npm test                                      # unit + acceptance tests
npm run typecheck

npm run replay -- fixtures/session.json       # writes out/session/{snapshot,trace,state}.json
npm run replay -- fixtures/session.json --ui  # also refreshes ui/public/snapshot.json

npm --prefix ui ci
npm --prefix ui test
npm --prefix ui run dev                       # open the printed URL
npm --prefix ui run build
```

The panel loads `ui/public/snapshot.json` on start, and its file picker confirms via
SweetAlert2 before replacing the view with any other exported snapshot (including the
scenarios in `fixtures/snapshots/`). It stays strictly read-only with no trading control
buttons.

`docs/example-run/` holds the snapshot and trace from replaying `fixtures/session.json`,
and `fixtures/snapshots/` holds exported snapshots for `session`, `risk-halt`,
`unknown-recovery`, and `exit-blocked-and-quota`.

## Where things are

- `src/signal.ts`: arming, renewal, expiry and the one-shot crossing, plus trade checks
- `src/risk.ts`: sizing, depth, admission limits, the stop comparison, sell price, loss
- `src/ledger.ts`: cash, reservations, orders, positions, daily counters
- `src/engine.ts`: ties it together; modes, operator actions, loss halt, audit, snapshot
- `src/serialQueue.ts`: the lock that serializes admission
- `src/adapter.ts`: scripted mock exchange
- `src/persistence.ts`: save/load with an atomic write
- `src/replay.ts`: replay runner
- `tests/acceptance/`: the six brief groups, one file each (`t1` to `t6`)
- `tests/unit/`: per-module tests
- `ui/`: the panel
- `docs/design-notes.md`: notes A and B

Libraries: TypeScript, Vitest for tests and tsx to run the replay script without a build
step. The panel adds React, Vite, SweetAlert2 (confirmation modal before replacing the
loaded snapshot JSON), jsdom and Testing Library. The engine itself has no runtime
dependencies.

The event shapes follow the brief's suggested contract, plus a `type` field, `gameId` on
books, VALUATION (supplies L) and ALLOCATION (external flow) events for the loss rule, and
a SET_MODE action used only to put tests into a given mode.

## Interpretations

Places where the brief left room and I picked something:

- The daily gross spend limit is D ($500); the brief mentions it without a number.
- Freshness is `now - executedAtMs <= 2 s` on the injected clock; anything executed after
  `now` is rejected.
- Cooldown is judged on the trade's execution time.
- B(q) is per contract, as the brief defines it. The stop compares integer totals instead,
  which gives the same answer without rounding. The panel shows both (474c total, 79c each
  for the T2 position).
- RESUME clears the recovery hold and returns EXIT_ONLY to LIVE unless halted. It never
  clears a halt.
- SET_MODE is for test setup. DEMO can only leave to OFF, and a halted engine can only go to
  OFF.
- DEMO has its own ledger and signal state. A risk halt also blocks DEMO buys.
- A fill that arrives after its order was reported terminal is rejected and audited, not
  booked; in production that ticker would need reconciling against the venue.
- The mock fee is exactly 1c per contract per side; any other fee on a fill is rejected.
- Entry arming resets on `PAUSE`, `STOP`, `OFF`, `RISK_HALTED`, and `loadState` restart while
  preserving active cooldowns, orders, and positions.
- Trades missing `gameId` or mismatched with the stored book skip entry
  (`MISSING_GAME_ID` / `BOOK_IDENTITY_MISMATCH`), and mismatched books for active
  positions/orders are rejected (`IDENTITY_MISMATCH`).
- Switching to `DEMO` is rejected (`ACTIVE_PRODUCTION_STATE`) while production positions
  or open orders remain; `STOPPING` transitions to `OFF` (`RECONCILED`) once all open
  production orders reach `TERMINAL`.

## Brief test groups

| group | case | status | where |
|---|---|---|---|
| T1 | 79c then 80c buys once when guards pass | done | t1 |
| T1 | already-high start, expiry, duplicates, stale events: no buy | done | t1 |
| T1 | 81c ask skips; moving it to 80c does not revive | done | t1 |
| T1 | new low and crossing after cooldown qualify | done | t1 |
| T1 | crossing exactly at arm expiry qualifies | done | t1 |
| T2 | $500, YES 79x10 / NO 20x10: 6 contracts, 486c reserved, entry book kept | done | t2 |
| T2 | missing or thin YES depth skips without shrinking | done | t2 |
| T2 | deposit, sale and fee reconciliation never raise D or the buy limit | done | t2 |
| T3 | equality at 79c holds, 78c exits at 76c | done | t3 |
| T3 | partial sale, 85c rebound stays latched, retry after 2 s at 83c | done | t3 |
| T3 | 75c bid, no bids, stale book, no overselling | done | t3 |
| T3 | reference survives save/load | done | t3 |
| T4 | 99 filled + two concurrent crossings: one order | done | t4 |
| T4 | partial first fill makes 100, later fills don't add | done | t4 |
| T4 | zero-fill terminal frees the slot; exits still work at 100 | done | t4 |
| T4 | total and per-game caps at equality and +1c, same-game tickers | done | t4 |
| T5 | UNKNOWN order survives restart: obligations kept, nothing resent, no re-entry | done | t5 |
| T5 | partial fill + terminal reconciled once; replayed fill ignored | done | t5 |
| T5 | no silent resume after restart | done | t5 |
| T5 | UNKNOWN exit blocks duplicate sells | done | t5 |
| T6 | PAUSE from all five modes, repeated PAUSE | done | t6 |
| T6 | OFF/DEMO send no production writes; STOPPING only cancels | done | t6 |
| T6 | loss at $75 halts, $76 doesn't; halt behaviour; $100 deposit doesn't hide it | done | t6 |
| notes | note B rollover trace | done | docs/design-notes.md |
| notes | note A contradictions from the Scenario 1 PDF | done | docs/design-notes.md |
| scenario 1 | arm reset on pause/restart/halt; identity mismatch; DEMO guard; STOPPING -> OFF | done | t5, t6, engine, signal |

## Known limitations

- No UTC day rollover: counters and D/E0 stay on the day the ledger was created.
- Loss uses a supplied L rather than valuing positions from the book, and is not evaluated
  until an L arrives.
- One process only. The queue protects concurrent requests in that process; there is no
  distributed lease.
- Persistence is one JSON file with no migrations. Malformed files are refused.
- The audit trail grows without limit inside the saved state.
- The mock exchange answers right after submission. Later fills or outcomes are written as
  explicit fixture events.
- No live/exchange-demo Kalshi integration, API credentials, email notifications, or UI
  control buttons (excluded by the candidate assessment brief).

## Time spent

About 6 hours in total for the initial submission, plus a follow-up pass after receiving
`Kairos_Auto_Trading_Scenario_1_Feature_Request.pdf` to complete Design Note A and align
the engine/test consistency guards. Most of that time was spent studying the domain-specific
trading and risk logic and verifying what each rule means in practice (YES/NO orderbook
inversion, depth-aware stop `B(q)` vs `B_entry(q)`, frozen `D` vs `E0`, cash vs
reservations, `UNKNOWN` order obligations, mode precedence, and catching numerical
contradictions across the specs) rather than writing boilerplate.

## AI use

Roughly **60% my own engineering work and 40% AI assistance**, divided clearly between
domain ownership and template generation:

- **What I did (~60%):**
  - **Domain comprehension (largest time investment):** Worked through the sports-contract
    market rules, stop/sizing formulas, risk limits, and edge cases until every invariant
    made sense before accepting code.
  - **Architecture & scope control:** Chose the minimal, server-free design required by the
    brief — rejecting an AI suggestion to introduce a NestJS server and keeping a CLI replay
    runner paired with a read-only JSON-backed React/Vite panel.
  - **Business tests & debugging:** Specified the unit and business-rule scenarios mapped to
    T1–T6, ran the test suites and replays directly, and debugged edge cases after AI wrote
    initial module and test templates.
- **What the AI agents did (~40%):**
  - Claude Code (Claude Opus) and Antigravity (Gemini) scaffolded boilerplate/module code
    and initial test templates from my specifications, ran secondary reviews, and assisted
    with Design Note A and the Scenario 1 consistency updates once the Scenario 1 PDF was
    added.
- **Checks:** the T1-T6 acceptance tests, unit tests, UI tests, typecheck, build, invariant
  checks under concurrent events, and deterministic replays across `fixtures/*.json`.
- No employer code, production data or secrets were used.
