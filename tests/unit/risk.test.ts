import { describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG } from '../../src/config.js';
import {
  bestYesBid,
  checkAdmission,
  dailyLoss,
  freshness,
  grossProceeds,
  isLossHalt,
  normalizeBids,
  planEntry,
  qualifyingSellDepth,
  sellLimitPrice,
  stopTriggered,
  yesAskLevels,
} from '../../src/risk.js';
import type { BookSnapshot, LedgerMetrics, Level } from '../../src/types.js';

function makeBook(yesBids: Level[], noBids: Level[]): BookSnapshot {
  return {
    id: 'book-1',
    executedAtMs: 1_000,
    yesBids,
    noBids,
  };
}

function makeMetrics(overrides: Partial<LedgerMetrics> = {}): LedgerMetrics {
  return {
    cashCents: 50_000,
    reservedCents: 0,
    freeCashCents: 50_000,
    grossBuySpendTodayCents: 0,
    pendingBuyReservationCents: 0,
    totalExposureCents: 0,
    gameExposureCents: 0,
    filledBuysToday: 0,
    pendingEntrySlots: 0,
    activeContracts: 0,
    contractActive: false,
    ...overrides,
  };
}

describe('book normalization and YES ask derivation (R-BOOK-1)', () => {
  it('R-BOOK-1: normalizeBids copies, drops qty <= 0, and sorts descending without mutating input', () => {
    const input: Level[] = [
      [75, 4],
      [79, 0],
      [81, -2],
      [78, 10],
      [79, 6],
    ];
    const snapshot = input.map((lvl) => [...lvl]);

    const normalized = normalizeBids(input);

    expect(normalized).toEqual([
      [79, 6],
      [78, 10],
      [75, 4],
    ]);
    expect(input).toEqual(snapshot);
  });

  it('R-BOOK-1: yesAskLevels derives 100 - noBidPrice ascending and drops qty <= 0', () => {
    const asks = yesAskLevels({
      noBids: [
        [18, 5],
        [20, 10],
        [25, 0],
        [19, 3],
      ],
    });

    expect(asks).toEqual([
      [80, 10],
      [81, 3],
      [82, 5],
    ]);
  });

  it('R-BOOK-1: bestYesBid returns highest valid bid or null when empty', () => {
    expect(bestYesBid({ yesBids: [[70, 5], [79, 2], [85, 0]] })).toBe(79);
    expect(bestYesBid({ yesBids: [[70, 0], [65, -1]] })).toBeNull();
    expect(bestYesBid({ yesBids: [] })).toBeNull();
    expect(DEFAULT_CONFIG.entryTriggerPriceCents).toBe(80);
  });
});

describe('freshness (R-FRESH-1, R-FRESH-2, R-FRESH-3)', () => {
  it('R-FRESH-1..3: returns FUTURE when ahead of clock, FRESH at <= maxAgeMs, STALE at maxAgeMs + 1', () => {
    const now = 10_000;
    const maxAge = 2_000;

    expect(freshness(now + 1, now, maxAge)).toBe('FUTURE');
    expect(freshness(now, now, maxAge)).toBe('FRESH');
    expect(freshness(now - maxAge, now, maxAge)).toBe('FRESH');
    expect(freshness(now - maxAge - 1, now, maxAge)).toBe('STALE');
  });
});

describe('grossProceeds (R-EXIT-1, R-ENTRY-3)', () => {
  it('R-EXIT-1, R-ENTRY-3: walks bids best-first, ignores qty <= 0, unfillable remainder is 0', () => {
    const bids: Level[] = [
      [75, 4],
      [79, 2],
      [80, 0],
      [78, 3],
    ];

    expect(grossProceeds(bids, 4)).toBe(314);
    expect(grossProceeds(bids, 10)).toBe(692);
    expect(grossProceeds(bids, 0)).toBe(0);
    expect(grossProceeds(bids, -3)).toBe(0);
    expect(grossProceeds([], 5)).toBe(0);
  });
});

describe('qualifyingSellDepth and sellLimitPrice (R-ENTRY-1, R-EXIT-4, R-EXIT-5)', () => {
  it('R-ENTRY-1: qualifyingSellDepth sums qty at >= max(1, best - 2) and handles unsorted/empty bids', () => {
    expect(qualifyingSellDepth([])).toBe(0);
    expect(qualifyingSellDepth([[79, 0]])).toBe(0);
    // best=79 -> threshold=77: includes 79(2) + 77(4) = 6, excludes 76(10) and 80(0)
    expect(
      qualifyingSellDepth([
        [76, 10],
        [77, 4],
        [80, 0],
        [79, 2],
      ]),
    ).toBe(6);
    // best=2 -> threshold=max(1, 0)=1: includes 2(3) + 1(5) = 8
    expect(
      qualifyingSellDepth([
        [1, 5],
        [2, 3],
      ]),
    ).toBe(8);
  });

  it('R-EXIT-4, R-EXIT-5: sellLimitPrice returns max(1, best - 2) or null when empty; handles unsorted input', () => {
    expect(sellLimitPrice([[78, 1]])).toBe(76);
    expect(sellLimitPrice([[85, 1]])).toBe(83);
    expect(sellLimitPrice([[75, 1]])).toBe(73);
    expect(sellLimitPrice([[2, 1]])).toBe(1);
    expect(sellLimitPrice([[1, 1]])).toBe(1);
    expect(sellLimitPrice([])).toBeNull();
    expect(sellLimitPrice([[78, 0]])).toBeNull();
    expect(
      sellLimitPrice([
        [70, 5],
        [78, 1],
        [85, 0],
      ]),
    ).toBe(76);
  });
});

describe('planEntry (R-ENTRY-1, R-ENTRY-2, R-ENTRY-3, R-BOOK-1)', () => {
  it('R-ENTRY-1..3: brief T2 happy path — D=$500 gives q=6, reservation=486, bEntry=474, binding MAX_BUY_DEBIT', () => {
    const result = planEntry(makeBook([[79, 10]], [[20, 10]]), makeMetrics(), DEFAULT_CONFIG);

    expect(result).toEqual({
      ok: true,
      plan: {
        qty: 6,
        limitPriceCents: 80,
        reservationCents: 486,
        bEntryCents: 474,
        capitalQty: 6,
        eligibleAskDepth: 10,
        bindingLimit: 'MAX_BUY_DEBIT',
      },
    });
  });

  it('R-ENTRY-1: returns NO_ASK when no valid NO bids exist', () => {
    expect(planEntry(makeBook([[79, 10]], []), makeMetrics(), DEFAULT_CONFIG)).toMatchObject({
      ok: false,
      reason: 'NO_ASK',
    });
    expect(planEntry(makeBook([[79, 10]], [[20, 0]]), makeMetrics(), DEFAULT_CONFIG)).toMatchObject({
      ok: false,
      reason: 'NO_ASK',
    });
  });

  it('R-ENTRY-1, R-BOOK-1: returns ASK_ABOVE_CAP when best YES ask > 80 (NO bid 19 => ask 81)', () => {
    const result = planEntry(makeBook([[79, 10]], [[19, 10]]), makeMetrics(), DEFAULT_CONFIG);
    expect(result).toMatchObject({ ok: false, reason: 'ASK_ABOVE_CAP' });
  });

  it('R-ENTRY-1: caps qty at eligibleAskDepth (asks <= 80) when depth < capitalQty', () => {
    // NO bid 20x3 => YES ask 80x3; NO bid 19x10 => YES ask 81x10 (ineligible)
    const result = planEntry(
      makeBook([[79, 10]], [[20, 3], [19, 10]]),
      makeMetrics(),
      DEFAULT_CONFIG,
    );

    expect(result).toEqual({
      ok: true,
      plan: {
        qty: 3,
        limitPriceCents: 80,
        reservationCents: 243,
        bEntryCents: 237,
        capitalQty: 6,
        eligibleAskDepth: 3,
        bindingLimit: 'MAX_BUY_DEBIT',
      },
    });
  });

  it('R-ENTRY-1: returns NO_YES_BIDS when there are no valid YES bids', () => {
    expect(planEntry(makeBook([], [[20, 10]]), makeMetrics(), DEFAULT_CONFIG)).toMatchObject({
      ok: false,
      reason: 'NO_YES_BIDS',
    });
    expect(planEntry(makeBook([[79, 0]], [[20, 10]]), makeMetrics(), DEFAULT_CONFIG)).toMatchObject({
      ok: false,
      reason: 'NO_YES_BIDS',
    });
  });

  it('R-ENTRY-1: returns INSUFFICIENT_SELL_DEPTH without shrinking q; passes at exact equality', () => {
    // q = 6, best YES bid = 79 -> threshold 77; depth at >=77 is 3+2 = 5 < 6 (76x10 excluded)
    const insufficient = planEntry(
      makeBook([[79, 3], [77, 2], [76, 10]], [[20, 10]]),
      makeMetrics(),
      DEFAULT_CONFIG,
    );
    expect(insufficient).toMatchObject({ ok: false, reason: 'INSUFFICIENT_SELL_DEPTH' });

    // Depth at >=77 is 3+3 = 6 === q -> passes with q=6
    const exact = planEntry(
      makeBook([[79, 3], [77, 3], [76, 10]], [[20, 10]]),
      makeMetrics(),
      DEFAULT_CONFIG,
    );
    expect(exact).toMatchObject({
      ok: true,
      plan: { qty: 6, bEntryCents: 468 },
    });
  });

  it('R-ENTRY-1: enforces GAME_EXPOSURE boundaries (486->6, 485->5, 81->1, 80->INSUFFICIENT_CAPITAL)', () => {
    const book = makeBook([[79, 10]], [[20, 10]]);

    expect(
      planEntry(book, makeMetrics({ gameExposureCents: 1000 - 486 }), DEFAULT_CONFIG),
    ).toMatchObject({ ok: true, plan: { qty: 6, bindingLimit: 'GAME_EXPOSURE' } });

    expect(
      planEntry(book, makeMetrics({ gameExposureCents: 1000 - 485 }), DEFAULT_CONFIG),
    ).toMatchObject({ ok: true, plan: { qty: 5, bindingLimit: 'GAME_EXPOSURE' } });

    expect(
      planEntry(book, makeMetrics({ gameExposureCents: 1000 - 81 }), DEFAULT_CONFIG),
    ).toMatchObject({ ok: true, plan: { qty: 1, bindingLimit: 'GAME_EXPOSURE' } });

    const blocked = planEntry(
      book,
      makeMetrics({ gameExposureCents: 1000 - 80 }),
      DEFAULT_CONFIG,
    );
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) {
      expect(blocked.reason).toBe('INSUFFICIENT_CAPITAL');
      expect(blocked.detail).toContain('GAME_EXPOSURE');
      expect(blocked.detail).toContain('80');
    }
  });

  it('R-ENTRY-1: enforces TOTAL_EXPOSURE, FREE_CASH, and DAILY_SPEND boundaries (486/485, 81/80)', () => {
    const book = makeBook([[79, 10]], [[20, 10]]);

    // TOTAL_EXPOSURE (cap 10000)
    expect(
      planEntry(book, makeMetrics({ totalExposureCents: 10_000 - 486 }), DEFAULT_CONFIG),
    ).toMatchObject({ ok: true, plan: { qty: 6, bindingLimit: 'TOTAL_EXPOSURE' } });
    expect(
      planEntry(book, makeMetrics({ totalExposureCents: 10_000 - 485 }), DEFAULT_CONFIG),
    ).toMatchObject({ ok: true, plan: { qty: 5, bindingLimit: 'TOTAL_EXPOSURE' } });
    expect(
      planEntry(book, makeMetrics({ totalExposureCents: 10_000 - 81 }), DEFAULT_CONFIG),
    ).toMatchObject({ ok: true, plan: { qty: 1, bindingLimit: 'TOTAL_EXPOSURE' } });
    const totalFail = planEntry(
      book,
      makeMetrics({ totalExposureCents: 10_000 - 80 }),
      DEFAULT_CONFIG,
    );
    expect(totalFail).toMatchObject({ ok: false, reason: 'INSUFFICIENT_CAPITAL' });
    if (!totalFail.ok) expect(totalFail.detail).toContain('TOTAL_EXPOSURE');

    // FREE_CASH
    expect(planEntry(book, makeMetrics({ freeCashCents: 486 }), DEFAULT_CONFIG)).toMatchObject({
      ok: true,
      plan: { qty: 6, bindingLimit: 'FREE_CASH' },
    });
    expect(planEntry(book, makeMetrics({ freeCashCents: 485 }), DEFAULT_CONFIG)).toMatchObject({
      ok: true,
      plan: { qty: 5, bindingLimit: 'FREE_CASH' },
    });
    expect(planEntry(book, makeMetrics({ freeCashCents: 81 }), DEFAULT_CONFIG)).toMatchObject({
      ok: true,
      plan: { qty: 1, bindingLimit: 'FREE_CASH' },
    });
    const cashFail = planEntry(book, makeMetrics({ freeCashCents: 80 }), DEFAULT_CONFIG);
    expect(cashFail).toMatchObject({ ok: false, reason: 'INSUFFICIENT_CAPITAL' });
    if (!cashFail.ok) expect(cashFail.detail).toContain('FREE_CASH');

    // DAILY_SPEND (cap 50000 - grossBuySpendTodayCents - pendingBuyReservationCents)
    expect(
      planEntry(
        book,
        makeMetrics({ grossBuySpendTodayCents: 49_000, pendingBuyReservationCents: 514 }),
        DEFAULT_CONFIG,
      ),
    ).toMatchObject({ ok: true, plan: { qty: 6, bindingLimit: 'DAILY_SPEND' } });
    expect(
      planEntry(
        book,
        makeMetrics({ grossBuySpendTodayCents: 49_000, pendingBuyReservationCents: 515 }),
        DEFAULT_CONFIG,
      ),
    ).toMatchObject({ ok: true, plan: { qty: 5, bindingLimit: 'DAILY_SPEND' } });
    expect(
      planEntry(book, makeMetrics({ grossBuySpendTodayCents: 50_000 - 81 }), DEFAULT_CONFIG),
    ).toMatchObject({ ok: true, plan: { qty: 1, bindingLimit: 'DAILY_SPEND' } });
    const dailyFail = planEntry(
      book,
      makeMetrics({ grossBuySpendTodayCents: 50_000 - 80 }),
      DEFAULT_CONFIG,
    );
    expect(dailyFail).toMatchObject({ ok: false, reason: 'INSUFFICIENT_CAPITAL' });
    if (!dailyFail.ok) expect(dailyFail.detail).toContain('DAILY_SPEND');
  });

  it('R-ENTRY-1: breaks tied minimum budgets in precedence order and clamps negative budget to 0', () => {
    const book = makeBook([[79, 10]], [[20, 10]]);

    // MAX_BUY_DEBIT (500) tied with FREE_CASH (500) -> MAX_BUY_DEBIT wins
    expect(planEntry(book, makeMetrics({ freeCashCents: 500 }), DEFAULT_CONFIG)).toMatchObject({
      ok: true,
      plan: { bindingLimit: 'MAX_BUY_DEBIT' },
    });

    // FREE_CASH (486) tied with GAME_EXPOSURE remaining (486) -> FREE_CASH wins
    expect(
      planEntry(
        book,
        makeMetrics({ freeCashCents: 486, gameExposureCents: 1000 - 486 }),
        DEFAULT_CONFIG,
      ),
    ).toMatchObject({ ok: true, plan: { bindingLimit: 'FREE_CASH' } });

    // Negative remaining exposure -> INSUFFICIENT_CAPITAL (not negative qty)
    const overExposed = planEntry(
      book,
      makeMetrics({ totalExposureCents: 10_500 }),
      DEFAULT_CONFIG,
    );
    expect(overExposed).toMatchObject({ ok: false, reason: 'INSUFFICIENT_CAPITAL' });
    if (!overExposed.ok) expect(overExposed.detail).toContain('TOTAL_EXPOSURE');
  });
});

describe('checkAdmission (R-ADMIT-1, R-ENTRY-1)', () => {
  it('R-ADMIT-1: checks CONTRACT_ACTIVE first, then QUOTA_EXHAUSTED (99+0 passes, 99+1 & 100 fail)', () => {
    // CONTRACT_ACTIVE beats every other failure
    expect(
      checkAdmission(
        makeMetrics({
          contractActive: true,
          filledBuysToday: 100,
          activeContracts: 20,
          freeCashCents: 0,
        }),
        486,
        DEFAULT_CONFIG,
      ),
    ).toMatchObject({ ok: false, reason: 'CONTRACT_ACTIVE' });

    // Quota equality (99 + 0 + 1 <= 100) passes
    expect(
      checkAdmission(
        makeMetrics({ filledBuysToday: 99, pendingEntrySlots: 0 }),
        486,
        DEFAULT_CONFIG,
      ),
    ).toEqual({ ok: true });

    // 99 filled + 1 pending fails before SLOTS_EXHAUSTED
    expect(
      checkAdmission(
        makeMetrics({ filledBuysToday: 99, pendingEntrySlots: 1, activeContracts: 20 }),
        486,
        DEFAULT_CONFIG,
      ),
    ).toMatchObject({ ok: false, reason: 'QUOTA_EXHAUSTED' });

    // 100 filled + 0 pending fails
    expect(
      checkAdmission(
        makeMetrics({ filledBuysToday: 100, pendingEntrySlots: 0 }),
        486,
        DEFAULT_CONFIG,
      ),
    ).toMatchObject({ ok: false, reason: 'QUOTA_EXHAUSTED' });
  });

  it('R-ADMIT-1: enforces SLOTS_EXHAUSTED (19 passes, 20 fails) before CASH', () => {
    expect(
      checkAdmission(makeMetrics({ activeContracts: 19 }), 486, DEFAULT_CONFIG),
    ).toEqual({ ok: true });

    expect(
      checkAdmission(
        makeMetrics({ activeContracts: 20, freeCashCents: 0 }),
        486,
        DEFAULT_CONFIG,
      ),
    ).toMatchObject({ ok: false, reason: 'SLOTS_EXHAUSTED' });
  });

  it('R-ADMIT-1: enforces CASH, DAILY_SPEND, TOTAL_EXPOSURE, GAME_EXPOSURE at equality and +1c in order', () => {
    const r = 486;

    // CASH: equality passes, +1 fails (beats DAILY_SPEND)
    expect(
      checkAdmission(makeMetrics({ freeCashCents: r }), r, DEFAULT_CONFIG),
    ).toEqual({ ok: true });
    expect(
      checkAdmission(
        makeMetrics({ freeCashCents: r - 1, grossBuySpendTodayCents: 50_000 }),
        r,
        DEFAULT_CONFIG,
      ),
    ).toMatchObject({ ok: false, reason: 'CASH' });

    // DAILY_SPEND: equality passes, +1 fails (beats TOTAL_EXPOSURE)
    expect(
      checkAdmission(
        makeMetrics({ grossBuySpendTodayCents: 49_000, pendingBuyReservationCents: 514 }),
        r,
        DEFAULT_CONFIG,
      ),
    ).toEqual({ ok: true });
    expect(
      checkAdmission(
        makeMetrics({
          grossBuySpendTodayCents: 49_000,
          pendingBuyReservationCents: 515,
          totalExposureCents: 10_000,
        }),
        r,
        DEFAULT_CONFIG,
      ),
    ).toMatchObject({ ok: false, reason: 'DAILY_SPEND' });

    // TOTAL_EXPOSURE: equality passes, +1 fails (beats GAME_EXPOSURE)
    expect(
      checkAdmission(
        makeMetrics({ totalExposureCents: 10_000 - r }),
        r,
        DEFAULT_CONFIG,
      ),
    ).toEqual({ ok: true });
    expect(
      checkAdmission(
        makeMetrics({ totalExposureCents: 10_000 - r + 1, gameExposureCents: 1_000 }),
        r,
        DEFAULT_CONFIG,
      ),
    ).toMatchObject({ ok: false, reason: 'TOTAL_EXPOSURE' });

    // GAME_EXPOSURE: equality passes, +1 fails
    expect(
      checkAdmission(
        makeMetrics({ gameExposureCents: 1_000 - r }),
        r,
        DEFAULT_CONFIG,
      ),
    ).toEqual({ ok: true });
    expect(
      checkAdmission(
        makeMetrics({ gameExposureCents: 1_000 - r + 1 }),
        r,
        DEFAULT_CONFIG,
      ),
    ).toMatchObject({ ok: false, reason: 'GAME_EXPOSURE' });
  });
});

describe('stopTriggered (R-EXIT-1, R-EXIT-2)', () => {
  it('R-EXIT-1, R-EXIT-2: triggers strictly when B(q) < B_entry(q), never on equality or thin depth >= q', () => {
    const entry: Level[] = [[79, 6]];

    // Equality -> false
    expect(stopTriggered([[79, 6]], entry, 6)).toBe(false);
    // Drop -> true (468 < 474)
    expect(stopTriggered([[78, 6]], entry, 6)).toBe(true);
    // Higher -> false (510 < 474 is false)
    expect(stopTriggered([[85, 6]], entry, 6)).toBe(false);
    // Thin book: unfillable remainder is 0 -> true (237 < 474)
    expect(stopTriggered([[79, 3]], entry, 6)).toBe(true);
    // Empty current book -> true (0 < 474)
    expect(stopTriggered([], entry, 6)).toBe(true);
    // Zero owned qty -> false (0 < 0 is false)
    expect(stopTriggered([], entry, 0)).toBe(false);
  });

  it('R-EXIT-1, R-EXIT-2: compares multi-level unsorted books accurately', () => {
    // entry: 2@80 + 4@79 = 476
    const entry: Level[] = [
      [79, 4],
      [80, 2],
    ];

    // 2@82 + 4@78 = 164 + 312 = 476 (equality across different levels -> false)
    expect(stopTriggered([[78, 4], [82, 2]], entry, 6)).toBe(false);
    // 1@80 + 5@79 = 80 + 395 = 475 < 476 -> true
    expect(stopTriggered([[80, 1], [79, 5]], entry, 6)).toBe(true);
    // 2@81 + 4@78 = 162 + 312 = 474 < 476 -> true
    expect(stopTriggered([[81, 2], [78, 4]], entry, 6)).toBe(true);
    // 2@81 + 4@79 = 162 + 316 = 478 >= 476 -> false
    expect(stopTriggered([[81, 2], [79, 4]], entry, 6)).toBe(false);
  });
});

describe('dailyLoss and isLossHalt (R-LOSS-1, R-LOSS-2)', () => {
  it('R-LOSS-1, R-LOSS-2: evaluates E0 + F - C - L, handles null L, clamps negative to 0, halts at >= 2500', () => {
    const haltLoss = dailyLoss({
      openingEquityCents: 50_000,
      externalFlowsCents: 0,
      cashCents: 40_000,
      netLiquidationCents: 7_500,
    });
    expect(haltLoss).toBe(2_500);
    expect(isLossHalt(haltLoss, DEFAULT_CONFIG)).toBe(true);

    const safeLoss = dailyLoss({
      openingEquityCents: 50_000,
      externalFlowsCents: 0,
      cashCents: 40_000,
      netLiquidationCents: 7_600,
    });
    expect(safeLoss).toBe(2_400);
    expect(isLossHalt(safeLoss, DEFAULT_CONFIG)).toBe(false);

    // One-cent below halt boundary
    expect(isLossHalt(2_499, DEFAULT_CONFIG)).toBe(false);
    expect(isLossHalt(2_500, DEFAULT_CONFIG)).toBe(true);

    // Allocation flow F does not hide loss
    const flowLoss = dailyLoss({
      openingEquityCents: 50_000,
      externalFlowsCents: 10_000,
      cashCents: 50_000,
      netLiquidationCents: 7_500,
    });
    expect(flowLoss).toBe(2_500);
    expect(isLossHalt(flowLoss, DEFAULT_CONFIG)).toBe(true);

    // L = null -> null, never halts
    const unknownLoss = dailyLoss({
      openingEquityCents: 50_000,
      externalFlowsCents: 0,
      cashCents: 0,
      netLiquidationCents: null,
    });
    expect(unknownLoss).toBeNull();
    expect(isLossHalt(unknownLoss, DEFAULT_CONFIG)).toBe(false);

    // Negative result clamps to 0
    const profitLoss = dailyLoss({
      openingEquityCents: 50_000,
      externalFlowsCents: 0,
      cashCents: 45_000,
      netLiquidationCents: 10_000,
    });
    expect(profitLoss).toBe(0);
    expect(isLossHalt(profitLoss, DEFAULT_CONFIG)).toBe(false);
  });
});
