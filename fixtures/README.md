# Fixtures

A fixture is a JSON scenario for the replay runner:

```bash
npm run replay -- fixtures/session.json [--out <dir>] [--ui]
```

```json
{
  "name": "session",
  "description": "what the scenario shows",
  "startMs": 1796032200000,
  "initialMode": "LIVE",
  "seed": { "cashCents": 50000, "filledBuysToday": 0 },
  "script": {
    "KXNBA-LAL-YES-B-1": { "fills": [{ "qty": 4, "priceCents": 80 }], "outcome": "TERMINAL" }
  },
  "events": []
}
```

- `name` sets the output folder (`out/<name>/` by default).
- `startMs` is the starting time of the manual clock. Before each event the clock is set to
  that event's `receivedAtMs`, so events must be sorted by it.
- `initialMode` defaults to LIVE.
- `seed` overrides starting ledger state: `openingCashCents`, `openingEquityCents`,
  `cashCents`, `externalFlowsCents`, `netLiquidationCents`, `filledBuysToday`,
  `grossBuySpendTodayCents`, `riskHalted`, `recoveryHold`, `orders`, `positions`,
  `processedFillIds`. This is how a test reaches 99 filled buys without 99 trades.
- `script` tells the mock exchange how to answer each order id: a list of fills (the fee is
  always 1c per contract) and then `TERMINAL`, `UNKNOWN` or `null` (no answer yet), plus
  `reject: true` to make the submit fail. Order ids are predictable: `<ticker>-B-<n>` for
  buys and `<ticker>-S-<n>` for sells.
- `events` are TRADE, BOOK, FILL, ORDER_OUTCOME, OPERATOR, VALUATION and ALLOCATION (shapes
  in `docs/rules.md`). Books need a per-ticker `seq` that goes up by at least one each time.
  The extra event `{ "type": "SAVE_AND_RELOAD" }` saves the state, loads it back into a new
  engine (which puts it in recovery hold) and carries on.

Output in the folder: `snapshot.json` (what the panel reads), `trace.json` (every command
and audit entry) and `state.json` (the saved engine state). `--ui` also copies the snapshot
to `ui/public/snapshot.json`.
