# Fixture Format (`fixtures/`)

Fixtures are deterministic JSON scenarios replayed via:

```bash
npm run replay -- <fixture.json> [--out <dir>] [--ui]
```

## Schema

```json
{
  "name": "session",
  "description": "Human-readable description",
  "startMs": 1796032200000,
  "initialMode": "LIVE",
  "seed": {
    "openingCashCents": 50000,
    "openingEquityCents": 50000,
    "cashCents": 50000,
    "filledBuysToday": 0
  },
  "script": {
    "KXNBA-LAL-YES-B-1": {
      "fills": [{ "qty": 4, "priceCents": 80 }],
      "outcome": "TERMINAL"
    }
  },
  "events": []
}
```

- `name` (`string`): Fixture identifier; default output directory is `out/<name>/`.
- `description` (`string`): Summary written into `trace.json`.
- `startMs` (`number`): Initial `ManualClock` epoch ms.
- `initialMode` (`"LIVE" | "EXIT_ONLY" | "OFF" | "DEMO" | "STOPPING"`, optional): Defaults to `"LIVE"`.
- `seed` (optional): Initial ledger/state overrides (`openingCashCents`, `openingEquityCents`, `cashCents`, `externalFlowsCents`, `netLiquidationCents`, `filledBuysToday`, `grossBuySpendTodayCents`, `riskHalted`, `recoveryHold`, `orders`, `positions`, `processedFillIds`).
- `script` (`Record<orderId, { fills: Array<{ qty, priceCents }>, outcome: "TERMINAL" | "UNKNOWN" | null, reject?: boolean }>`): Deterministic exchange responses keyed by `orderId`.
- `events` (`Array<EngineEvent | { type: "SAVE_AND_RELOAD", receivedAtMs?: number }>`): Sorted non-decreasingly by `receivedAtMs`.
  - Standard `EngineEvent` types: `TRADE`, `BOOK`, `FILL`, `ORDER_OUTCOME`, `OPERATOR`, `VALUATION`, `ALLOCATION`.
  - `BOOK` events include a strictly increasing per-ticker integer `seq` (as well as `id`, `ticker`, `gameId`, `executedAtMs`, `receivedAtMs`, `yesBids`, `noBids`) per `R-ORDER-3`; level prices must be integers in `1..99` and quantities non-negative integers.
  - Pseudo-event `{ "type": "SAVE_AND_RELOAD" }` round-trips state through `saveState`/`loadState` (setting `recoveryHold: true` and auditing `STATE_LOADED`) and reconstructs `Engine`.

## Outputs

- `<out>/snapshot.json`: Final `Snapshot` (UI input schema).
- `<out>/trace.json`: `{ fixture, commands, audit }`.
- `<out>/state.json`: Full persisted `EngineState`.
- With `--ui`, `ui/public/snapshot.json` is also updated.
