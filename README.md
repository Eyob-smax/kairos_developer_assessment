# Kairos Scenario 1 — Safe trading simulation (local prototype)

A local, fixture-only prototype of an event-driven entry/exit strategy engine with a
scripted mock exchange, durable JSON state and a read-only React/Vite status panel.

> **Simulation only.** No network calls, no credentials, no account connection, no real or
> exchange-demo trading, no HTTP server. "LIVE" is only the name of a simulated mode.
> Runtime uses local fixtures exclusively.

## Requirements

- Node.js **22 or newer** (developed and tested on Node 24.x, npm 11).
- No other services.

## Commands

```bash
# engine + tests (repo root)
npm ci
npm test                 # all unit + acceptance tests (Vitest)
npm run typecheck        # tsc --noEmit, strict

# replay a fixture: writes out/<name>/{snapshot,trace,state}.json
npm run replay -- fixtures/session.json
npm run replay -- fixtures/session.json --ui     # also writes ui/public/snapshot.json

# status panel (separate package)
npm --prefix ui ci
npm --prefix ui test
npm --prefix ui run dev      # open the printed localhost URL; loads ./snapshot.json
npm --prefix ui run build
```

The panel loads `ui/public/snapshot.json` on start and also accepts any exported
`snapshot.json` through its file picker. It has no control buttons.

A representative exported snapshot and action/audit trace from `fixtures/session.json` are
committed under `docs/example-run/`.

## Layout

| path | purpose |
|---|---|
| `SPEC.md` | the brief's rules restated as numbered requirements (`R-…`); code and tests cite them |
| `src/types.ts` | event, command, state and snapshot types (event contract, see SPEC §9) |
| `src/config.ts` | authoritative mock profile (D = E0 = $500 and derived limits) |
| `src/signal.ts` | per-ticker arm / renew / expiry / one-shot crossing state machine, freshness and ordering |
| `src/risk.ts` | pure sizing, depth, admission, stop (B(q) vs B_entry(q)), sell price and loss math |
| `src/ledger.ts` | cash, reservations, orders, positions, quota counters; idempotent fills |
| `src/engine.ts` | event loop: wires the above, modes/operator actions, loss halt, audit trail, snapshot |
| `src/serialQueue.ts` | in-process FIFO async mutex — the serialized admission boundary |
| `src/adapter.ts` | scripted local exchange adapter (filled, partial, terminal zero-fill, UNKNOWN, reject) |
| `src/persistence.ts` | save/load JSON state (atomic temp-file + rename); load sets a recovery hold |
| `src/replay.ts` | console replay runner and fixture loader |
| `fixtures/` | deterministic fixture streams (format in `fixtures/README.md`) |
| `tests/unit/` | module tests; `tests/acceptance/t1…t6` | the six public test groups |
| `ui/` | read-only React/Vite panel |
| `docs/design-notes.md` | design notes A and B |

Libraries: TypeScript, `tsx` (run TS directly for the replay CLI), Vitest (tests); UI adds
React 18, Vite 5, jsdom and Testing Library (component tests). No runtime dependencies in
the engine.

## Event contract (adapted from the brief)

Shapes follow the brief's suggested contract with these documented changes: a `type`
discriminator on every event; `gameId` on `BOOK` (which keeps the brief's per-ticker `seq`); two extra fixture events, `VALUATION`
(supplies L, the conservative net liquidation value) and `ALLOCATION` (external flow F,
which also changes cash); and a `SET_MODE` operator action used only by fixtures/tests to
reach a mode. See SPEC §9 and `src/types.ts`.

## Assumptions

Each is marked **[ASSUMPTION]** in `SPEC.md`, and design note A lists the questions to put to the owner.

1. **Daily gross spend cap = D.** The brief sizes against "remaining gross daily spending"
   without giving a number; gross daily buy debits (cost + fees) plus open buy reservations
   are capped at D ($500).
2. **Freshness** is `now − executedAtMs ≤ 2000 ms` against the injected clock (in replay the
   clock is each event's `receivedAtMs`); `executedAtMs > now` is rejected as FUTURE.
3. **Cooldown eligibility** uses the trade's `executedAtMs`: a low executed before
   `cooldownUntilMs` does not arm.
4. **B(q) is per contract** (G(q)/q). The stop compares the integer totals G(q), which is
   equivalent because both sides use the same q, and avoids rounding. The panel shows both.
5. **RESUME** clears the recovery hold and moves EXIT_ONLY → LIVE only when not halted. It
   never clears RISK_HALTED.
6. **SET_MODE** is a simulation-setup action used by fixtures and tests to reach a mode.
   DEMO can only leave to OFF, and while halted the only allowed target is OFF.
7. **DEMO** keeps a completely separate ledger and signal state. Commands are tagged
   `target: "DEMO"` and never touch the production ledger. A risk halt also blocks DEMO buys.
8. **Late fills** on an order already reported TERMINAL are rejected and audited as a
   reconciliation anomaly rather than booked. Production would quarantine the ticker and
   reconcile against venue positions.
9. **Mock fee** is exactly 1¢ × qty per side. A fill reporting any other fee is rejected.
10. **Order ids** are deterministic (`<ticker>-B-<n>` / `<ticker>-S-<n>`, `DEMO-` prefix in DEMO)
   and persisted, so they are stable across save/load.

## Checklist against the brief (T1–T6)

Status: ✅ implemented and tested · ◐ partial · ✗ not implemented. Tests live in
`tests/acceptance/t<N>-*.test.ts`. Each test name cites the `R-…` rules it covers.

| group | brief case | status | test |
|---|---|---|---|
| T1 | 79¢ → 80¢ produces one buy when guards pass | ✅ | t1 "79 -> 80 produces exactly one buy" |
| T1 | already-high startup, expiry, duplicates, stale events produce none | ✅ | t1 "already-high startup, arm expiry, duplicate trades, and stale events" |
| T1 | 81¢ ask at crossing skips; changing ask to 80¢ does not revive | ✅ | t1 "81c ask (NO bid 19) skips with ASK_ABOVE_CAP" |
| T1 | after cooldown, a new ≤79¢ observation and crossing qualify | ✅ | t1 "after cooldown, a new <=79 observation and crossing qualifies" |
| T1 | valid crossing exactly at arm expiry | ✅ | t1 "valid crossing exactly at arm expiry" |
| T2 | D=$500, YES 79×10 / NO 20×10, 1¢ fee → qty 6, reservation 486¢, original-book reference (B_entry 474¢ total = 79¢/contract) | ✅ | t2 "D=$500 with YES 79x10 & NO 20x10 buys qty 6" |
| T2 | eligible ask with absent / insufficient qualifying YES depth skips | ✅ | t2 "skips NO_YES_BIDS … INSUFFICIENT_SELL_DEPTH without shrinking q" |
| T2 | deposit / sale / fee reconciliation never increase frozen D or per-buy allocation | ✅ | t2 "ALLOCATION deposit, profitable sale, and fee reconciliation never increase D" |
| T3 | B_entry 79¢: equality at 79¢ holds, fresh 78¢ exits (IOC @ 76¢) | ✅ | t3 "equality at 79 does not exit; 78 latches and sells qty=6 @ 76" |
| T3 | partial sale, then 85¢ rebound stays latched; after terminal + 2 s, next sell priced from fresh bid (83¢) | ✅ | same t3 test |
| T3 | 75¢ best bid, no bids, stale book, no overselling | ✅ | t3 "75 best bid => limit 73; no bids => blocked; stale book => blocked; never oversell" |
| T3 | original reference retained after save/load | ✅ | t3 "original entryBook, exitLatched, and B_entry are retained after save/load" |
| T3 | (extra) stale or missing book never latches an unlatched stop | ✅ | t3 "stale or missing book on an unlatched position never triggers" |
| T4 | 99 filled + two concurrent different-contract crossings → at most one reserves and dispatches | ✅ | t4 "at 99 filled buys, concurrent crossings admit only 1 order" |
| T4 | partial first fill → 100th count; later fills don't add | ✅ | same t4 test |
| T4 | confirmed whole-order zero fill releases its slot | ✅ | t4 "confirmed whole-order zero-fill releases quota slot" |
| T4 | at 100 buys a protective exit still works | ✅ | same t4 test |
| T4 | total / per-game caps at equality and +1¢, incl. pending reservations and two tickers of one game | ✅ | t4 "enforces total and per-game exposure caps at equality and 1c above" |
| T5 | UNKNOWN submission → save → reconstruct: obligations kept, no resend, no re-entry | ✅ | t5 "UNKNOWN buy survives save/load with obligations retained, no resend" |
| T5 | reconcile partial fill + terminal remainder, replay same fill → counted / released exactly once | ✅ | same t5 test |
| T5 | recovery does not silently resume entries | ✅ | same t5 test (`RECOVERY_HOLD` until RESUME) |
| T5 | UNKNOWN exit blocks duplicate sells | ✅ | t5 "UNKNOWN exit blocks duplicate sells across book events and across save/load" |
| T5 | (extra) malformed state files are refused | ✅ | t5 "loadState rejects invalid JSON, bad schemaVersion, and malformed nested fields" |
| T6 | Pause from all five modes; repeated EXIT-ONLY clicks | ✅ | t6 "PAUSE from all five modes and repeated PAUSE in EXIT_ONLY" |
| T6 | write-command trace: OFF/DEMO no production writes; STOPPING only cancels | ✅ | t6 "OFF and DEMO emit zero PRODUCTION commands; STOPPING emits only CANCEL_ORDER" |
| T6 | E0 $500, F $0, C $400: L $75 halts (equality), L $76 does not | ✅ | t6 "L=$75 halts (equality) & L=$76 does not" |
| T6 | halt blocks buys, keeps latched exits, doesn't close untriggered positions, survives save/load; $100 allocation + cash doesn't hide the loss | ✅ | same t6 test |
| T6 | (extra) halt cannot be bypassed via SET_MODE from OFF/STOPPING | ✅ | t6 "while riskHalted, SET_MODE from OFF or STOPPING … is rejected" |
| — | written notes A and B | ◐ | `docs/design-notes.md`: B complete; A has no source-PDF contradictions (attachment unavailable) |
| — | UTC day rollover | ✗ | optional in the brief; the written trace is in note B |

Unit tests for each module are in `tests/unit/`, including a `SerialQueue` mutual-exclusion
test and adversarial ledger and engine cases (late fills on terminal orders, out-of-limit
fills, fee mismatches, future, duplicate or out-of-sequence books, prices outside 1–99¢,
duplicate allocations, failed cancels).

## Known limitations

- **UTC day rollover is not implemented.** The ledger is frozen on the day it was created
  (D, E0, counters). Design note B gives the required written trace, plus the reasons a
  missing midnight baseline must block entries.
- **Note A is limited:** the background "Scenario 1 PDF" the brief refers to was not
  available, so no contradictions from it are quoted. Note A covers the brief's own
  ambiguities and the questions for the owner.
- **Loss valuation** uses a fixture-supplied conservative L (VALUATION events), not
  depth-based valuation of the portfolio. Loss is not evaluated until an L is supplied.
- **Single process only.** The serial queue protects concurrent async requests inside one
  process. There is no distributed lease or fencing.
- **Persistence** is a single JSON file written atomically (temp file + rename). There is
  no schema migration; `loadState` validates the structure and refuses malformed files.
- **The audit trail grows unbounded** inside the persisted state. That's fine for fixtures,
  not for a long-running process.
- **The scripted adapter** delivers scripted fills immediately after submission. Delayed
  fills and outcomes are expressed as explicit fixture events.

## Time spent

**TODO (candidate): fill in your actual time spent** (target 4 h, hard stop 6 h). The brief asks for real time, so it isn't estimated here.

## AI and library disclosure

- **Claude Code (Anthropic, Claude Opus):** read the brief, wrote `SPEC.md`, the shared
  types (`src/types.ts`), `config.ts`, `clock.ts` and the module signatures, split the work,
  briefed and reviewed the implementing agents, re-checked findings, merged the branches and
  wrote this README.
- **Antigravity CLI agents (Google Gemini 4 Hydrogen):** implemented `signal.ts`, `risk.ts`,
  `ledger.ts`, the engine, adapter, queue, persistence and replay, plus the UI and the first
  draft of the design notes, each test-first in its own git worktree. Separate read-only
  agents ran three reviews: coding standards, spec compliance against the brief, and
  adversarial safety experiments. Every finding was checked against the code before being fixed.
- **How the output was validated:** the T1–T6 acceptance tests, unit tests per module,
  invariant checks under concurrent `handle` calls, a deterministic replay (two runs give a
  byte-identical trace), cash arithmetic recomputed by hand from the exported trace, and a
  line-by-line read of the core modules.
- **Libraries:** TypeScript (types), Vitest (tests), tsx (runs the replay CLI without a
  build step), React + Vite (panel), jsdom + Testing Library (panel tests). The engine has no
  runtime dependencies.
- No employer code, production data or secrets were given to any tool.
