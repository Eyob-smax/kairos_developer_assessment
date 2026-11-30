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

describe('book levels', () => {
  it('normalizeBids sorts, drops empty levels and copies', () => {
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

  it('YES asks come from NO bids', () => {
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

  it('bestYesBid', () => {
    expect(bestYesBid({ yesBids: [[70, 5], [79, 2], [85, 0]] })).toBe(79);
    expect(bestYesBid({ yesBids: [[70, 0], [65, -1]] })).toBeNull();
    expect(bestYesBid({ yesBids: [] })).toBeNull();
    expect(DEFAULT_CONFIG.entryTriggerPriceCents).toBe(80);
  });
});

describe('freshness', () => {
  it('future, fresh up to the limit, stale 1 ms after', () => {
    const now = 10_000;
    const maxAge = 2_000;

    expect(freshness(now + 1, now, maxAge)).toBe('FUTURE');
    expect(freshness(now, now, maxAge)).toBe('FRESH');
    expect(freshness(now - maxAge, now, maxAge)).toBe('FRESH');
    expect(freshness(now - maxAge - 1, now, maxAge)).toBe('STALE');
  });
});

describe('grossProceeds', () => {
  it('walks bids best-first and counts unfillable size as zero', () => {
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

describe('sell depth and sell price', () => {
  it('counts depth at or above best bid - 2', () => {
    expect(qualifyingSellDepth([])).toBe(0);
    expect(qualifyingSellDepth([[79, 0]])).toBe(0);
    // best 79 -> threshold 77: 79(2) + 77(4) = 6; 76 and the zero level are excluded
    expect(
      qualifyingSellDepth([
        [76, 10],
        [77, 4],
        [80, 0],
        [79, 2],
      ]),
    ).toBe(6);
    // best 2 -> threshold max(1, 0) = 1: 2(3) + 1(5) = 8
    expect(
      qualifyingSellDepth([
        [1, 5],
        [2, 3],
      ]),
    ).toBe(8);
  });

  it('sells at best bid - 2, never below 1c', () => {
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

describe('planEntry', () => {
  it('$500 gives 6 contracts, 486c reserved, 474c entry reference', () => {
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

  it('skips with no NO bids', () => {
    expect(planEntry(makeBook([[79, 10]], []), makeMetrics(), DEFAULT_CONFIG)).toMatchObject({
      ok: false,
      reason: 'NO_ASK',
    });
    expect(planEntry(makeBook([[79, 10]], [[20, 0]]), makeMetrics(), DEFAULT_CONFIG)).toMatchObject({
      ok: false,
      reason: 'NO_ASK',
    });
  });

  it('skips when the best ask is above 80c', () => {
    const result = planEntry(makeBook([[79, 10]], [[19, 10]]), makeMetrics(), DEFAULT_CONFIG);
    expect(result).toMatchObject({ ok: false, reason: 'ASK_ABOVE_CAP' });
  });

  it('is capped by the ask depth at or below 80c', () => {
    // NO 20x3 is a YES ask of 80x3; NO 19x10 is 81x10 and not eligible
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

  it('skips with no YES bids', () => {
    expect(planEntry(makeBook([], [[20, 10]]), makeMetrics(), DEFAULT_CONFIG)).toMatchObject({
      ok: false,
      reason: 'NO_YES_BIDS',
    });
    expect(planEntry(makeBook([[79, 0]], [[20, 10]]), makeMetrics(), DEFAULT_CONFIG)).toMatchObject({
      ok: false,
      reason: 'NO_YES_BIDS',
    });
  });

  it('skips on thin sell depth without shrinking the order', () => {
    // threshold 77; depth 3 + 2 = 5 < 6
    const insufficient = planEntry(
      makeBook([[79, 3], [77, 2], [76, 10]], [[20, 10]]),
      makeMetrics(),
      DEFAULT_CONFIG,
    );
    expect(insufficient).toMatchObject({ ok: false, reason: 'INSUFFICIENT_SELL_DEPTH' });

    // depth 3 + 3 = 6, exactly q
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

  it('game exposure boundaries', () => {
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

  it('total exposure, free cash and daily spend boundaries', () => {
    const book = makeBook([[79, 10]], [[20, 10]]);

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

  it('resolves ties in a fixed order and never goes negative', () => {
    const book = makeBook([[79, 10]], [[20, 10]]);

    // tie between max buy debit and free cash at 500
    expect(planEntry(book, makeMetrics({ freeCashCents: 500 }), DEFAULT_CONFIG)).toMatchObject({
      ok: true,
      plan: { bindingLimit: 'MAX_BUY_DEBIT' },
    });

    // tie between free cash and game exposure at 486
    expect(
      planEntry(
        book,
        makeMetrics({ freeCashCents: 486, gameExposureCents: 1000 - 486 }),
        DEFAULT_CONFIG,
      ),
    ).toMatchObject({ ok: true, plan: { bindingLimit: 'FREE_CASH' } });

    const overExposed = planEntry(
      book,
      makeMetrics({ totalExposureCents: 10_500 }),
      DEFAULT_CONFIG,
    );
    expect(overExposed).toMatchObject({ ok: false, reason: 'INSUFFICIENT_CAPITAL' });
    if (!overExposed.ok) expect(overExposed.detail).toContain('TOTAL_EXPOSURE');
  });
});

describe('checkAdmission', () => {
  it('checks the contract first, then the quota', () => {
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

    // 99 + 0 + 1 <= 100
    expect(
      checkAdmission(
        makeMetrics({ filledBuysToday: 99, pendingEntrySlots: 0 }),
        486,
        DEFAULT_CONFIG,
      ),
    ).toEqual({ ok: true });

    // 99 + 1 pending + 1 > 100
    expect(
      checkAdmission(
        makeMetrics({ filledBuysToday: 99, pendingEntrySlots: 1, activeContracts: 20 }),
        486,
        DEFAULT_CONFIG,
      ),
    ).toMatchObject({ ok: false, reason: 'QUOTA_EXHAUSTED' });

    expect(
      checkAdmission(
        makeMetrics({ filledBuysToday: 100, pendingEntrySlots: 0 }),
        486,
        DEFAULT_CONFIG,
      ),
    ).toMatchObject({ ok: false, reason: 'QUOTA_EXHAUSTED' });
  });

  it('checks slots before cash', () => {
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

  it('cash, spend and exposure pass at equality and fail 1c above', () => {
    const r = 486;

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

describe('stopTriggered', () => {
  it('fires only when the current proceeds are lower', () => {
    const entry: Level[] = [[79, 6]];

    // equal
    expect(stopTriggered([[79, 6]], entry, 6)).toBe(false);
    // 468 < 474
    expect(stopTriggered([[78, 6]], entry, 6)).toBe(true);
    // 510 > 474
    expect(stopTriggered([[85, 6]], entry, 6)).toBe(false);
    // unfillable part counts as 0: 237 < 474
    expect(stopTriggered([[79, 3]], entry, 6)).toBe(true);
    // 0 < 474
    expect(stopTriggered([], entry, 6)).toBe(true);
    // nothing owned: 0 < 0 is false
    expect(stopTriggered([], entry, 0)).toBe(false);
  });

  it('compares multi-level books', () => {
    // entry: 2@80 + 4@79 = 476
    const entry: Level[] = [
      [79, 4],
      [80, 2],
    ];

    // 2@82 + 4@78 = 476, equal across different levels
    expect(stopTriggered([[78, 4], [82, 2]], entry, 6)).toBe(false);
    // 1@80 + 5@79 = 475
    expect(stopTriggered([[80, 1], [79, 5]], entry, 6)).toBe(true);
    // 2@81 + 4@78 = 474
    expect(stopTriggered([[81, 2], [78, 4]], entry, 6)).toBe(true);
    // 2@81 + 4@79 = 478
    expect(stopTriggered([[81, 2], [79, 4]], entry, 6)).toBe(false);
  });
});

describe('dailyLoss', () => {
  it('computes E0 + F - C - L and halts at 2500c', () => {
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

    expect(isLossHalt(2_499, DEFAULT_CONFIG)).toBe(false);
    expect(isLossHalt(2_500, DEFAULT_CONFIG)).toBe(true);

    const flowLoss = dailyLoss({
      openingEquityCents: 50_000,
      externalFlowsCents: 10_000,
      cashCents: 50_000,
      netLiquidationCents: 7_500,
    });
    expect(flowLoss).toBe(2_500);
    expect(isLossHalt(flowLoss, DEFAULT_CONFIG)).toBe(true);

    const unknownLoss = dailyLoss({
      openingEquityCents: 50_000,
      externalFlowsCents: 0,
      cashCents: 0,
      netLiquidationCents: null,
    });
    expect(unknownLoss).toBeNull();
    expect(isLossHalt(unknownLoss, DEFAULT_CONFIG)).toBe(false);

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
