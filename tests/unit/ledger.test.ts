import { describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG } from '../../src/config.js';
import {
  activeContracts,
  applyAllocation,
  applyFill,
  applyOutcome,
  exposureCents,
  freeCashCents,
  initialLedger,
  isContractActive,
  latchExit,
  markCancelRequested,
  metrics,
  openOrders,
  pendingEntrySlots,
  recordSell,
  reserveBuy,
  reservedCents,
  setExitState,
  setNetLiquidation,
} from '../../src/ledger.js';
import type { BookSnapshot, LedgerState } from '../../src/types.js';

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    Object.freeze(value);
    for (const key of Object.keys(value as Record<string, unknown>)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
  }
  return value;
}

const sampleBook = (id = 'book-1', executedAtMs = 1_000): BookSnapshot =>
  deepFreeze({
    id,
    executedAtMs,
    yesBids: [
      [79, 10],
      [78, 10],
    ],
    noBids: [[20, 10]],
  });

describe('ledger: reservations', () => {
  it('starts with opening cash and nothing else', () => {
    const ledger = initialLedger(DEFAULT_CONFIG, '2026-11-30');
    expect(ledger.dayUtc).toBe('2026-11-30');
    expect(ledger.openingCashCents).toBe(50_000);
    expect(ledger.openingEquityCents).toBe(50_000);
    expect(ledger.cashCents).toBe(50_000);
    expect(ledger.externalFlowsCents).toBe(0);
    expect(ledger.netLiquidationCents).toBeNull();
    expect(ledger.filledBuysToday).toBe(0);
    expect(ledger.grossBuySpendTodayCents).toBe(0);
    expect(ledger.orders).toEqual({});
    expect(ledger.positions).toEqual({});
    expect(ledger.processedFillIds).toEqual([]);
    expect(ledger.processedEventIds).toEqual([]);
    expect(reservedCents(ledger)).toBe(0);
    expect(freeCashCents(ledger)).toBe(50_000);
    expect(pendingEntrySlots(ledger)).toBe(0);
    expect(activeContracts(ledger)).toBe(0);
    expect(exposureCents(ledger)).toBe(0);
    expect(openOrders(ledger)).toEqual([]);
  });

  it('reserving encumbers cash without debiting it', () => {
    const l0 = deepFreeze(initialLedger(DEFAULT_CONFIG, '2026-11-30'));
    const book = sampleBook();
    const input = deepFreeze({
      orderId: 'T1-B-1',
      ticker: 'T1',
      gameId: 'G1',
      qty: 6,
      limitPriceCents: 80,
      reservationCents: 486,
      entryBook: book,
      nowMs: 1_500,
    });

    const l1 = reserveBuy(l0, input);

    expect(l1.cashCents).toBe(50_000);
    expect(reservedCents(l1)).toBe(486);
    expect(freeCashCents(l1)).toBe(49_514);
    expect(pendingEntrySlots(l1)).toBe(1);
    expect(exposureCents(l1)).toBe(486);
    expect(exposureCents(l1, 'G1')).toBe(486);
    expect(exposureCents(l1, 'G2')).toBe(0);
    expect(activeContracts(l1)).toBe(1);
    expect(isContractActive(l1, 'T1')).toBe(true);
    expect(isContractActive(l1, 'T2')).toBe(false);

    expect(metrics(l1, 'T1', 'G1')).toEqual({
      cashCents: 50_000,
      reservedCents: 486,
      freeCashCents: 49_514,
      grossBuySpendTodayCents: 0,
      pendingBuyReservationCents: 486,
      totalExposureCents: 486,
      gameExposureCents: 486,
      filledBuysToday: 0,
      pendingEntrySlots: 1,
      activeContracts: 1,
      contractActive: true,
    });

    const order = l1.orders['T1-B-1'];
    expect(order).toBeDefined();
    expect(order?.status).toBe('PENDING');
    expect(order?.filledQty).toBe(0);
    expect(order?.countedTowardQuota).toBe(false);
    expect(order?.cancelRequested).toBe(false);
    expect(order?.terminalAtMs).toBeNull();
    expect(order?.entryBook).toEqual(book);
    expect(order?.entryBook).not.toBe(book);

    expect(() => reserveBuy(deepFreeze(l1), input)).toThrow();
  });

  it('lists open orders in submission order', () => {
    let l: LedgerState = initialLedger(DEFAULT_CONFIG, '2026-11-30');
    l = reserveBuy(l, {
      orderId: 'T2-B-1',
      ticker: 'T2',
      gameId: 'G1',
      qty: 1,
      limitPriceCents: 80,
      reservationCents: 81,
      entryBook: sampleBook(),
      nowMs: 2_000,
    });
    l = reserveBuy(l, {
      orderId: 'T1-B-2',
      ticker: 'T1',
      gameId: 'G1',
      qty: 1,
      limitPriceCents: 80,
      reservationCents: 81,
      entryBook: sampleBook(),
      nowMs: 1_000,
    });
    l = reserveBuy(l, {
      orderId: 'T1-B-1',
      ticker: 'T1',
      gameId: 'G1',
      qty: 1,
      limitPriceCents: 80,
      reservationCents: 81,
      entryBook: sampleBook(),
      nowMs: 1_000,
    });

    const frozen = deepFreeze(l);
    expect(openOrders(frozen).map((o) => o.orderId)).toEqual(['T1-B-1', 'T1-B-2', 'T2-B-1']);
    expect(openOrders(frozen, 'T1').map((o) => o.orderId)).toEqual(['T1-B-1', 'T1-B-2']);
    expect(openOrders(frozen, 'T3')).toEqual([]);
  });
});

describe('ledger: buy fills', () => {
  it('books partial buy fills and counts the order once', () => {
    const book = sampleBook('book-entry', 1_000);
    let l = reserveBuy(initialLedger(DEFAULT_CONFIG, '2026-11-30'), {
      orderId: 'T1-B-1',
      ticker: 'T1',
      gameId: 'G1',
      qty: 6,
      limitPriceCents: 80,
      reservationCents: 486,
      entryBook: book,
      nowMs: 1_500,
    });

    const out1 = applyFill(
      deepFreeze(l),
      deepFreeze({
        type: 'FILL',
        fillId: 'f1',
        orderId: 'T1-B-1',
        side: 'BUY',
        qty: 2,
        priceCents: 79,
        feeCents: 2,
        executedAtMs: 1_600,
        receivedAtMs: 1_610,
      }),
      DEFAULT_CONFIG,
    );

    expect(out1.result).toBe('APPLIED');
    expect(out1.quotaCounted).toBe(true);
    expect(out1.positionClosed).toBe(false);

    l = out1.ledger;
    expect(l.cashCents).toBe(49_840);
    expect(reservedCents(l)).toBe(324); // 486 - 2 * (80 + 1) = 324
    expect(freeCashCents(l)).toBe(49_516);
    expect(l.grossBuySpendTodayCents).toBe(160); // 2*79 + 2
    expect(l.filledBuysToday).toBe(1);
    expect(pendingEntrySlots(l)).toBe(0);
    expect(exposureCents(l)).toBe(484); // 160 + 324

    const pos1 = l.positions['T1'];
    expect(pos1).toBeDefined();
    expect(pos1?.ownedQty).toBe(2);
    expect(pos1?.entryCostCents).toBe(158);
    expect(pos1?.entryFeesCents).toBe(2);
    expect(pos1?.entryOrderId).toBe('T1-B-1');
    expect(pos1?.entryBook).toEqual(book);
    expect(pos1?.exitLatched).toBe(false);
    expect(pos1?.exitState).toBe('NONE');
    expect(pos1?.nextSellNotBeforeMs).toBeNull();
    expect(l.orders['T1-B-1']?.countedTowardQuota).toBe(true);
    expect(l.orders['T1-B-1']?.filledQty).toBe(2);

    const out2 = applyFill(
      deepFreeze(l),
      deepFreeze({
        type: 'FILL',
        fillId: 'f2',
        orderId: 'T1-B-1',
        side: 'BUY',
        qty: 4,
        priceCents: 80,
        feeCents: 4,
        executedAtMs: 1_700,
        receivedAtMs: 1_710,
      }),
      DEFAULT_CONFIG,
    );

    expect(out2.result).toBe('APPLIED');
    expect(out2.quotaCounted).toBe(false);
    expect(out2.positionClosed).toBe(false);
    expect(out2.ledger.filledBuysToday).toBe(1);
    expect(out2.ledger.cashCents).toBe(49_516);
    expect(reservedCents(out2.ledger)).toBe(0);
    expect(out2.ledger.grossBuySpendTodayCents).toBe(484);
    expect(out2.ledger.positions['T1']?.ownedQty).toBe(6);
    expect(out2.ledger.positions['T1']?.entryCostCents).toBe(478);
    expect(out2.ledger.positions['T1']?.entryFeesCents).toBe(6);
    expect(exposureCents(out2.ledger)).toBe(484);
  });

  it('never releases more than the remaining reservation', () => {
    const l0 = reserveBuy(initialLedger(DEFAULT_CONFIG, '2026-11-30'), {
      orderId: 'T1-B-1',
      ticker: 'T1',
      gameId: 'G1',
      qty: 2,
      limitPriceCents: 80,
      reservationCents: 100, // intentionally smaller than 2 * 81 = 162
      entryBook: sampleBook(),
      nowMs: 1_000,
    });
    const out = applyFill(
      deepFreeze(l0),
      deepFreeze({
        type: 'FILL',
        fillId: 'f1',
        orderId: 'T1-B-1',
        side: 'BUY',
        qty: 2,
        priceCents: 50,
        feeCents: 2,
        executedAtMs: 1_100,
        receivedAtMs: 1_100,
      }),
      DEFAULT_CONFIG,
    );
    expect(out.result).toBe('APPLIED');
    expect(reservedCents(out.ledger)).toBe(0);
    expect(out.ledger.orders['T1-B-1']?.reservationCents).toBe(0);
  });
});

describe('ledger: fill validation', () => {
  it('rejects malformed fills', () => {
    const l0 = deepFreeze(
      reserveBuy(initialLedger(DEFAULT_CONFIG, '2026-11-30'), {
        orderId: 'T1-B-1',
        ticker: 'T1',
        gameId: 'G1',
        qty: 6,
        limitPriceCents: 80,
        reservationCents: 486,
        entryBook: sampleBook(),
        nowMs: 1_000,
      }),
    );

    const invalidCases = [
      { qty: 0, priceCents: 80, feeCents: 0 },
      { qty: -1, priceCents: 80, feeCents: 1 },
      { qty: 1.5, priceCents: 80, feeCents: 1 },
      { qty: 1, priceCents: 0, feeCents: 1 },
      { qty: 1, priceCents: 100, feeCents: 1 },
      { qty: 1, priceCents: 79.5, feeCents: 1 },
      { qty: 1, priceCents: 80, feeCents: -1 },
      { qty: 1, priceCents: 80, feeCents: 0.5 },
    ];

    for (const [i, c] of invalidCases.entries()) {
      const out = applyFill(
        l0,
        deepFreeze({
          type: 'FILL',
          fillId: `bad-${i}`,
          orderId: 'T1-B-1',
          side: 'BUY',
          qty: c.qty,
          priceCents: c.priceCents,
          feeCents: c.feeCents,
          executedAtMs: 1_100,
          receivedAtMs: 1_100,
        }),
        DEFAULT_CONFIG,
      );
      expect(out.result).toBe('INVALID_FILL');
      expect(out.quotaCounted).toBe(false);
      expect(out.positionClosed).toBe(false);
      expect(out.ledger).toEqual(l0);
    }

    const outMin = applyFill(
      l0,
      deepFreeze({
        type: 'FILL',
        fillId: 'ok-min',
        orderId: 'T1-B-1',
        side: 'BUY',
        qty: 1,
        priceCents: 1,
        feeCents: 1,
        executedAtMs: 1_100,
        receivedAtMs: 1_100,
      }),
      DEFAULT_CONFIG,
    );
    expect(outMin.result).toBe('APPLIED');

    const outMax = applyFill(
      deepFreeze(outMin.ledger),
      deepFreeze({
        type: 'FILL',
        fillId: 'ok-max',
        orderId: 'T1-B-1',
        side: 'BUY',
        qty: 1,
        priceCents: 80,
        feeCents: 1,
        executedAtMs: 1_110,
        receivedAtMs: 1_110,
      }),
      DEFAULT_CONFIG,
    );
    expect(outMax.result).toBe('APPLIED');
  });

  it('ignores a duplicate fill id', () => {
    const l0 = reserveBuy(initialLedger(DEFAULT_CONFIG, '2026-11-30'), {
      orderId: 'T1-B-1',
      ticker: 'T1',
      gameId: 'G1',
      qty: 6,
      limitPriceCents: 80,
      reservationCents: 486,
      entryBook: sampleBook(),
      nowMs: 1_000,
    });
    const fill = deepFreeze({
      type: 'FILL' as const,
      fillId: 'f1',
      orderId: 'T1-B-1',
      side: 'BUY' as const,
      qty: 2,
      priceCents: 80,
      feeCents: 2,
      executedAtMs: 1_100,
      receivedAtMs: 1_100,
    });
    const out1 = applyFill(deepFreeze(l0), fill, DEFAULT_CONFIG);
    const snapshot = deepFreeze(structuredClone(out1.ledger));
    const out2 = applyFill(deepFreeze(out1.ledger), fill, DEFAULT_CONFIG);
    expect(out2.result).toBe('DUPLICATE_FILL');
    expect(out2.quotaCounted).toBe(false);
    expect(out2.positionClosed).toBe(false);
    expect(out2.ledger).toEqual(snapshot);
  });

  it('rejects unknown orders, wrong side and overfills', () => {
    const l0 = reserveBuy(initialLedger(DEFAULT_CONFIG, '2026-11-30'), {
      orderId: 'T1-B-1',
      ticker: 'T1',
      gameId: 'G1',
      qty: 6,
      limitPriceCents: 80,
      reservationCents: 486,
      entryBook: sampleBook(),
      nowMs: 1_000,
    });
    const l1 = applyFill(
      deepFreeze(l0),
      deepFreeze({
        type: 'FILL',
        fillId: 'f1',
        orderId: 'T1-B-1',
        side: 'BUY',
        qty: 4,
        priceCents: 80,
        feeCents: 4,
        executedAtMs: 1_100,
        receivedAtMs: 1_100,
      }),
      DEFAULT_CONFIG,
    ).ledger;
    const frozen = deepFreeze(l1);

    const unknown = applyFill(
      frozen,
      deepFreeze({
        type: 'FILL',
        fillId: 'f-unknown',
        orderId: 'NOPE',
        side: 'BUY',
        qty: 1,
        priceCents: 80,
        feeCents: 1,
        executedAtMs: 1_200,
        receivedAtMs: 1_200,
      }),
      DEFAULT_CONFIG,
    );
    expect(unknown.result).toBe('UNKNOWN_ORDER');
    expect(unknown.ledger).toEqual(frozen);

    const sideMismatch = applyFill(
      frozen,
      deepFreeze({
        type: 'FILL',
        fillId: 'f-side',
        orderId: 'T1-B-1',
        side: 'SELL',
        qty: 1,
        priceCents: 80,
        feeCents: 1,
        executedAtMs: 1_200,
        receivedAtMs: 1_200,
      }),
      DEFAULT_CONFIG,
    );
    expect(sideMismatch.result).toBe('SIDE_MISMATCH');
    expect(sideMismatch.ledger).toEqual(frozen);

    // 4 + 3 = 7 > 6
    const overfill = applyFill(
      frozen,
      deepFreeze({
        type: 'FILL',
        fillId: 'f-over',
        orderId: 'T1-B-1',
        side: 'BUY',
        qty: 3,
        priceCents: 80,
        feeCents: 3,
        executedAtMs: 1_200,
        receivedAtMs: 1_200,
      }),
      DEFAULT_CONFIG,
    );
    expect(overfill.result).toBe('OVERFILL');
    expect(overfill.ledger).toEqual(frozen);

    // 4 + 2 = 6
    const exact = applyFill(
      frozen,
      deepFreeze({
        type: 'FILL',
        fillId: 'f-exact',
        orderId: 'T1-B-1',
        side: 'BUY',
        qty: 2,
        priceCents: 80,
        feeCents: 2,
        executedAtMs: 1_200,
        receivedAtMs: 1_200,
      }),
      DEFAULT_CONFIG,
    );
    expect(exact.result).toBe('APPLIED');
    expect(exact.ledger.orders['T1-B-1']?.filledQty).toBe(6);
  });

  it('rejects fills through the limit or with the wrong fee', () => {
    const lBuy = deepFreeze(
      reserveBuy(initialLedger(DEFAULT_CONFIG, '2026-11-30'), {
        orderId: 'T1-B-1',
        ticker: 'T1',
        gameId: 'G1',
        qty: 6,
        limitPriceCents: 80,
        reservationCents: 486,
        entryBook: sampleBook(),
        nowMs: 1_000,
      }),
    );

    // 81 is 1c above the 80 limit
    const buyAbove = applyFill(
      lBuy,
      deepFreeze({ type: 'FILL', fillId: 'b-hi', orderId: 'T1-B-1', side: 'BUY', qty: 1, priceCents: 81, feeCents: 1, executedAtMs: 1_100, receivedAtMs: 1_100 }),
      DEFAULT_CONFIG,
    );
    expect(buyAbove.result).toBe('PRICE_OUTSIDE_LIMIT');
    expect(buyAbove.ledger).toEqual(lBuy);

    const buyBadFee = applyFill(
      lBuy,
      deepFreeze({ type: 'FILL', fillId: 'b-fee', orderId: 'T1-B-1', side: 'BUY', qty: 2, priceCents: 80, feeCents: 3, executedAtMs: 1_100, receivedAtMs: 1_100 }),
      DEFAULT_CONFIG,
    );
    expect(buyBadFee.result).toBe('FEE_MISMATCH');
    expect(buyBadFee.ledger).toEqual(lBuy);

    const overAndBadPrice = applyFill(
      lBuy,
      deepFreeze({ type: 'FILL', fillId: 'b-ord1', orderId: 'T1-B-1', side: 'BUY', qty: 7, priceCents: 85, feeCents: 0, executedAtMs: 1_100, receivedAtMs: 1_100 }),
      DEFAULT_CONFIG,
    );
    expect(overAndBadPrice.result).toBe('OVERFILL');

    const badPriceAndBadFee = applyFill(
      lBuy,
      deepFreeze({ type: 'FILL', fillId: 'b-ord2', orderId: 'T1-B-1', side: 'BUY', qty: 2, priceCents: 81, feeCents: 0, executedAtMs: 1_100, receivedAtMs: 1_100 }),
      DEFAULT_CONFIG,
    );
    expect(badPriceAndBadFee.result).toBe('PRICE_OUTSIDE_LIMIT');

    const lSell = deepFreeze(
      recordSell(seedPosition(4, 79, 4), {
        orderId: 'T1-S-1',
        ticker: 'T1',
        qty: 4,
        limitPriceCents: 70,
        nowMs: 2_000,
      }),
    );

    // 69 is 1c below the 70 limit
    const sellBelow = applyFill(
      lSell,
      deepFreeze({ type: 'FILL', fillId: 's-lo', orderId: 'T1-S-1', side: 'SELL', qty: 1, priceCents: 69, feeCents: 1, executedAtMs: 2_100, receivedAtMs: 2_100 }),
      DEFAULT_CONFIG,
    );
    expect(sellBelow.result).toBe('PRICE_OUTSIDE_LIMIT');
    expect(sellBelow.ledger).toEqual(lSell);

    const sellExact = applyFill(
      lSell,
      deepFreeze({ type: 'FILL', fillId: 's-eq', orderId: 'T1-S-1', side: 'SELL', qty: 1, priceCents: 70, feeCents: 1, executedAtMs: 2_100, receivedAtMs: 2_100 }),
      DEFAULT_CONFIG,
    );
    expect(sellExact.result).toBe('APPLIED');
    const sellHigh = applyFill(
      deepFreeze(sellExact.ledger),
      deepFreeze({ type: 'FILL', fillId: 's-hi', orderId: 'T1-S-1', side: 'SELL', qty: 1, priceCents: 99, feeCents: 1, executedAtMs: 2_110, receivedAtMs: 2_110 }),
      DEFAULT_CONFIG,
    );
    expect(sellHigh.result).toBe('APPLIED');
  });
});

describe('ledger: order outcomes', () => {
  it('a terminal outcome releases the reservation once', () => {
    const l0 = reserveBuy(initialLedger(DEFAULT_CONFIG, '2026-11-30'), {
      orderId: 'T1-B-1',
      ticker: 'T1',
      gameId: 'G1',
      qty: 6,
      limitPriceCents: 80,
      reservationCents: 486,
      entryBook: sampleBook(),
      nowMs: 1_000,
    });
    const l1 = applyFill(
      deepFreeze(l0),
      deepFreeze({
        type: 'FILL',
        fillId: 'f1',
        orderId: 'T1-B-1',
        side: 'BUY',
        qty: 2,
        priceCents: 79,
        feeCents: 2,
        executedAtMs: 1_100,
        receivedAtMs: 1_100,
      }),
      DEFAULT_CONFIG,
    ).ledger;

    const term1 = applyOutcome(
      deepFreeze(l1),
      deepFreeze({ type: 'ORDER_OUTCOME', orderId: 'T1-B-1', status: 'TERMINAL', receivedAtMs: 1_200 }),
      1_200,
      DEFAULT_CONFIG,
    );
    expect(term1.result).toBe('APPLIED');
    expect(term1.releasedCents).toBe(324);
    expect(term1.zeroFillBuy).toBe(false);
    expect(term1.positionClosed).toBe(false);
    expect(reservedCents(term1.ledger)).toBe(0);
    expect(freeCashCents(term1.ledger)).toBe(49_840);
    expect(term1.ledger.orders['T1-B-1']?.status).toBe('TERMINAL');
    expect(term1.ledger.orders['T1-B-1']?.terminalAtMs).toBe(1_200);
    expect(openOrders(term1.ledger)).toEqual([]);

    const term2 = applyOutcome(
      deepFreeze(term1.ledger),
      deepFreeze({ type: 'ORDER_OUTCOME', orderId: 'T1-B-1', status: 'TERMINAL', receivedAtMs: 1_300 }),
      1_300,
      DEFAULT_CONFIG,
    );
    expect(term2.result).toBe('ALREADY_TERMINAL');
    expect(term2.releasedCents).toBe(0);
    expect(term2.zeroFillBuy).toBe(false);
    expect(term2.positionClosed).toBe(false);
    expect(term2.ledger).toEqual(term1.ledger);
  });

  it('a zero-fill terminal frees the slot and the contract', () => {
    const l0 = reserveBuy(initialLedger(DEFAULT_CONFIG, '2026-11-30'), {
      orderId: 'T1-B-1',
      ticker: 'T1',
      gameId: 'G1',
      qty: 6,
      limitPriceCents: 80,
      reservationCents: 486,
      entryBook: sampleBook(),
      nowMs: 1_000,
    });

    const term = applyOutcome(
      deepFreeze(l0),
      deepFreeze({ type: 'ORDER_OUTCOME', orderId: 'T1-B-1', status: 'TERMINAL', receivedAtMs: 1_200 }),
      1_200,
      DEFAULT_CONFIG,
    );
    expect(term.result).toBe('APPLIED');
    expect(term.releasedCents).toBe(486);
    expect(term.zeroFillBuy).toBe(true);
    expect(term.positionClosed).toBe(false);
    expect(reservedCents(term.ledger)).toBe(0);
    expect(pendingEntrySlots(term.ledger)).toBe(0);
    expect(activeContracts(term.ledger)).toBe(0);
    expect(isContractActive(term.ledger, 'T1')).toBe(false);
    expect(term.ledger.filledBuysToday).toBe(0);
  });

  it('UNKNOWN keeps the reservation, slot and contract busy', () => {
    const l0 = reserveBuy(initialLedger(DEFAULT_CONFIG, '2026-11-30'), {
      orderId: 'T1-B-1',
      ticker: 'T1',
      gameId: 'G1',
      qty: 6,
      limitPriceCents: 80,
      reservationCents: 486,
      entryBook: sampleBook(),
      nowMs: 1_000,
    });

    const unk1 = applyOutcome(
      deepFreeze(l0),
      deepFreeze({ type: 'ORDER_OUTCOME', orderId: 'T1-B-1', status: 'UNKNOWN', receivedAtMs: 1_200 }),
      1_200,
      DEFAULT_CONFIG,
    );
    expect(unk1.result).toBe('APPLIED');
    expect(unk1.releasedCents).toBe(0);
    expect(unk1.zeroFillBuy).toBe(false);
    expect(unk1.ledger.orders['T1-B-1']?.status).toBe('UNKNOWN');
    expect(reservedCents(unk1.ledger)).toBe(486);
    expect(pendingEntrySlots(unk1.ledger)).toBe(1);
    expect(isContractActive(unk1.ledger, 'T1')).toBe(true);

    const unk2 = applyOutcome(
      deepFreeze(unk1.ledger),
      deepFreeze({ type: 'ORDER_OUTCOME', orderId: 'T1-B-1', status: 'UNKNOWN', receivedAtMs: 1_300 }),
      1_300,
      DEFAULT_CONFIG,
    );
    expect(unk2.result).toBe('APPLIED');
    expect(unk2.ledger).toEqual(unk1.ledger);

    const unknownOrder = applyOutcome(
      deepFreeze(unk1.ledger),
      deepFreeze({ type: 'ORDER_OUTCOME', orderId: 'MISSING', status: 'TERMINAL', receivedAtMs: 1_400 }),
      1_400,
      DEFAULT_CONFIG,
    );
    expect(unknownOrder.result).toBe('UNKNOWN_ORDER');
    expect(unknownOrder.releasedCents).toBe(0);
    expect(unknownOrder.ledger).toEqual(unk1.ledger);
  });

  it('rejects a fill after a terminal buy', () => {
    const l0 = reserveBuy(initialLedger(DEFAULT_CONFIG, '2026-11-30'), {
      orderId: 'T1-B-1',
      ticker: 'T1',
      gameId: 'G1',
      qty: 6,
      limitPriceCents: 80,
      reservationCents: 486,
      entryBook: sampleBook(),
      nowMs: 1_000,
    });
    const lTerm = applyOutcome(
      deepFreeze(l0),
      deepFreeze({ type: 'ORDER_OUTCOME', orderId: 'T1-B-1', status: 'TERMINAL', receivedAtMs: 1_100 }),
      1_100,
      DEFAULT_CONFIG,
    ).ledger;

    const frozenTerm = deepFreeze(structuredClone(lTerm));
    const lateFill = applyFill(
      frozenTerm,
      deepFreeze({
        type: 'FILL',
        fillId: 'late-1',
        orderId: 'T1-B-1',
        side: 'BUY',
        qty: 3,
        priceCents: 78,
        feeCents: 3,
        executedAtMs: 1_050,
        receivedAtMs: 1_200,
      }),
      DEFAULT_CONFIG,
    );
    expect(lateFill.result).toBe('TERMINAL_ORDER');
    expect(lateFill.quotaCounted).toBe(false);
    expect(lateFill.positionClosed).toBe(false);
    expect(lateFill.ledger).toEqual(frozenTerm);
    expect(lateFill.ledger.cashCents).toBe(50_000);
    expect(reservedCents(lateFill.ledger)).toBe(0);
    expect(lateFill.ledger.filledBuysToday).toBe(0);
    expect(lateFill.ledger.grossBuySpendTodayCents).toBe(0);
    expect(lateFill.ledger.positions['T1']).toBeUndefined();
    expect(isContractActive(lateFill.ledger, 'T1')).toBe(false);
  });

  it('a late fill cannot push the quota past 100 or cash below zero', () => {
    const base = initialLedger(DEFAULT_CONFIG, '2026-11-30');
    let l: LedgerState = {
      ...base,
      cashCents: 500,
      filledBuysToday: 99,
    };
    l = reserveBuy(l, {
      orderId: 'TA-B-1',
      ticker: 'TA',
      gameId: 'GA',
      qty: 6,
      limitPriceCents: 80,
      reservationCents: 486,
      entryBook: sampleBook(),
      nowMs: 1_000,
    });
    l = applyOutcome(l, { type: 'ORDER_OUTCOME', orderId: 'TA-B-1', status: 'TERMINAL', receivedAtMs: 1_100 }, 1_100, DEFAULT_CONFIG).ledger;
    l = reserveBuy(l, {
      orderId: 'TB-B-1',
      ticker: 'TB',
      gameId: 'GB',
      qty: 6,
      limitPriceCents: 80,
      reservationCents: 486,
      entryBook: sampleBook(),
      nowMs: 1_200,
    });
    l = applyFill(
      l,
      { type: 'FILL', fillId: 'tb-f1', orderId: 'TB-B-1', side: 'BUY', qty: 6, priceCents: 80, feeCents: 6, executedAtMs: 1_250, receivedAtMs: 1_250 },
      DEFAULT_CONFIG,
    ).ledger;
    l = applyOutcome(l, { type: 'ORDER_OUTCOME', orderId: 'TB-B-1', status: 'TERMINAL', receivedAtMs: 1_260 }, 1_260, DEFAULT_CONFIG).ledger;

    const frozen = deepFreeze(structuredClone(l));
    const lateOnA = applyFill(
      frozen,
      deepFreeze({ type: 'FILL', fillId: 'ta-late', orderId: 'TA-B-1', side: 'BUY', qty: 6, priceCents: 80, feeCents: 6, executedAtMs: 1_050, receivedAtMs: 1_300 }),
      DEFAULT_CONFIG,
    );

    expect(lateOnA.result).toBe('TERMINAL_ORDER');
    expect(lateOnA.quotaCounted).toBe(false);
    expect(lateOnA.positionClosed).toBe(false);
    expect(lateOnA.ledger).toEqual(frozen);
    expect(lateOnA.ledger.cashCents).toBe(14);
    expect(lateOnA.ledger.filledBuysToday).toBe(100);
  });
});

function seedPosition(ownedQty: number, priceCents: number, feeCents: number): LedgerState {
  let l = reserveBuy(initialLedger(DEFAULT_CONFIG, '2026-11-30'), {
    orderId: 'T1-B-1',
    ticker: 'T1',
    gameId: 'G1',
    qty: ownedQty,
    limitPriceCents: 80,
    reservationCents: ownedQty * 81,
    entryBook: sampleBook(),
    nowMs: 1_000,
  });
  l = applyFill(
    l,
    {
      type: 'FILL',
      fillId: 'seed-f1',
      orderId: 'T1-B-1',
      side: 'BUY',
      qty: ownedQty,
      priceCents,
      feeCents,
      executedAtMs: 1_050,
      receivedAtMs: 1_050,
    },
    DEFAULT_CONFIG,
  ).ledger;
  l = applyOutcome(
    l,
    { type: 'ORDER_OUTCOME', orderId: 'T1-B-1', status: 'TERMINAL', receivedAtMs: 1_060 },
    1_060,
    DEFAULT_CONFIG,
  ).ledger;
  return l;
}

describe('ledger: sells and closing', () => {
  it('records a sell only when it is safe to', () => {
    const l0 = deepFreeze(seedPosition(6, 79, 6));

    expect(() =>
      recordSell(l0, { orderId: 'T1-S-1', ticker: 'T1', qty: 0, limitPriceCents: 75, nowMs: 2_000 }),
    ).toThrow();
    expect(() =>
      recordSell(l0, { orderId: 'T1-S-1', ticker: 'T1', qty: 7, limitPriceCents: 75, nowMs: 2_000 }),
    ).toThrow();
    expect(() =>
      recordSell(l0, { orderId: 'T2-S-1', ticker: 'T2', qty: 1, limitPriceCents: 75, nowMs: 2_000 }),
    ).toThrow();
    expect(() =>
      recordSell(l0, { orderId: 'T1-B-1', ticker: 'T1', qty: 1, limitPriceCents: 75, nowMs: 2_000 }),
    ).toThrow();

    const l1 = recordSell(l0, { orderId: 'T1-S-1', ticker: 'T1', qty: 6, limitPriceCents: 75, nowMs: 2_000 });
    expect(l1.orders['T1-S-1']?.side).toBe('SELL');
    expect(l1.orders['T1-S-1']?.status).toBe('PENDING');
    expect(l1.orders['T1-S-1']?.reservationCents).toBe(0);
    expect(l1.positions['T1']?.exitState).toBe('SELL_PENDING');
    expect(reservedCents(l1)).toBe(0);

    expect(() =>
      recordSell(deepFreeze(l1), { orderId: 'T1-S-2', ticker: 'T1', qty: 1, limitPriceCents: 75, nowMs: 2_100 }),
    ).toThrow();

    let lUnkBuy = reserveBuy(initialLedger(DEFAULT_CONFIG, '2026-11-30'), {
      orderId: 'T9-B-1',
      ticker: 'T9',
      gameId: 'G9',
      qty: 4,
      limitPriceCents: 80,
      reservationCents: 324,
      entryBook: sampleBook(),
      nowMs: 1_000,
    });
    lUnkBuy = applyFill(
      lUnkBuy,
      {
        type: 'FILL',
        fillId: 'f-unk',
        orderId: 'T9-B-1',
        side: 'BUY',
        qty: 2,
        priceCents: 79,
        feeCents: 2,
        executedAtMs: 1_050,
        receivedAtMs: 1_050,
      },
      DEFAULT_CONFIG,
    ).ledger;
    lUnkBuy = applyOutcome(
      lUnkBuy,
      { type: 'ORDER_OUTCOME', orderId: 'T9-B-1', status: 'UNKNOWN', receivedAtMs: 1_100 },
      1_100,
      DEFAULT_CONFIG,
    ).ledger;
    expect(() =>
      recordSell(deepFreeze(lUnkBuy), { orderId: 'T9-S-1', ticker: 'T9', qty: 2, limitPriceCents: 75, nowMs: 2_000 }),
    ).toThrow();
  });

  it('partial sells reduce cost proportionally and the last one closes the position', () => {
    const l0 = seedPosition(6, 79, 6); // cash 50000 - (474+6) = 49520, cost 474, fees 6, filledBuysToday 1, gross 480
    const l1 = recordSell(l0, { orderId: 'T1-S-1', ticker: 'T1', qty: 6, limitPriceCents: 70, nowMs: 2_000 });

    const sell1 = applyFill(
      deepFreeze(l1),
      deepFreeze({
        type: 'FILL',
        fillId: 'sf-1',
        orderId: 'T1-S-1',
        side: 'SELL',
        qty: 3,
        priceCents: 72,
        feeCents: 3,
        executedAtMs: 2_050,
        receivedAtMs: 2_050,
      }),
      DEFAULT_CONFIG,
    );

    expect(sell1.result).toBe('APPLIED');
    expect(sell1.quotaCounted).toBe(false);
    expect(sell1.positionClosed).toBe(false);
    expect(sell1.ledger.cashCents).toBe(49_520 + (3 * 72 - 3)); // 49733
    expect(sell1.ledger.filledBuysToday).toBe(1);
    expect(sell1.ledger.grossBuySpendTodayCents).toBe(480);
    expect(sell1.ledger.positions['T1']?.ownedQty).toBe(3);
    expect(sell1.ledger.positions['T1']?.entryCostCents).toBe(237); // 474 - floor(474*3/6)
    expect(sell1.ledger.positions['T1']?.entryFeesCents).toBe(3); // 6 - floor(6*3/6)
    expect(sell1.ledger.positions['T1']?.realizedSellProceedsCents).toBe(216);
    expect(sell1.ledger.positions['T1']?.sellFeesCents).toBe(3);
    expect(exposureCents(sell1.ledger)).toBe(240);

    const out1 = applyOutcome(
      deepFreeze(sell1.ledger),
      deepFreeze({ type: 'ORDER_OUTCOME', orderId: 'T1-S-1', status: 'TERMINAL', receivedAtMs: 2_100 }),
      2_100,
      DEFAULT_CONFIG,
    );
    expect(out1.result).toBe('APPLIED');
    expect(out1.positionClosed).toBe(false);
    expect(out1.ledger.positions['T1']?.nextSellNotBeforeMs).toBe(4_100);
    expect(out1.ledger.positions['T1']?.exitState).toBe('WAITING_RETRY');

    const l2 = recordSell(out1.ledger, { orderId: 'T1-S-2', ticker: 'T1', qty: 3, limitPriceCents: 70, nowMs: 4_100 });
    const sell2 = applyFill(
      deepFreeze(l2),
      deepFreeze({
        type: 'FILL',
        fillId: 'sf-2',
        orderId: 'T1-S-2',
        side: 'SELL',
        qty: 3,
        priceCents: 71,
        feeCents: 3,
        executedAtMs: 4_110,
        receivedAtMs: 4_110,
      }),
      DEFAULT_CONFIG,
    );
    expect(sell2.positionClosed).toBe(false);
    expect(sell2.ledger.positions['T1']?.ownedQty).toBe(0);
    expect(sell2.ledger.positions['T1']?.entryCostCents).toBe(0);
    expect(sell2.ledger.positions['T1']?.entryFeesCents).toBe(0);
    expect(sell2.ledger.cashCents).toBe(49_733 + (3 * 71 - 3)); // 49943
    expect(sell2.ledger.filledBuysToday).toBe(1);
    expect(sell2.ledger.grossBuySpendTodayCents).toBe(480);

    const out2 = applyOutcome(
      deepFreeze(sell2.ledger),
      deepFreeze({ type: 'ORDER_OUTCOME', orderId: 'T1-S-2', status: 'TERMINAL', receivedAtMs: 4_120 }),
      4_120,
      DEFAULT_CONFIG,
    );
    expect(out2.result).toBe('APPLIED');
    expect(out2.positionClosed).toBe(true);
    expect(out2.ledger.positions['T1']).toBeUndefined();
    expect(isContractActive(out2.ledger, 'T1')).toBe(false);
    expect(activeContracts(out2.ledger)).toBe(0);
    expect(exposureCents(out2.ledger)).toBe(0);
  });

  it('floors partial cost removal and handles UNKNOWN sells', () => {
    let l = reserveBuy(initialLedger(DEFAULT_CONFIG, '2026-11-30'), {
      orderId: 'T1-B-1',
      ticker: 'T1',
      gameId: 'G1',
      qty: 3,
      limitPriceCents: 80,
      reservationCents: 243,
      entryBook: sampleBook(),
      nowMs: 1_000,
    });
    l = applyFill(
      l,
      { type: 'FILL', fillId: 'bf1', orderId: 'T1-B-1', side: 'BUY', qty: 2, priceCents: 33, feeCents: 2, executedAtMs: 1_010, receivedAtMs: 1_010 },
      DEFAULT_CONFIG,
    ).ledger;
    l = applyFill(
      l,
      { type: 'FILL', fillId: 'bf2', orderId: 'T1-B-1', side: 'BUY', qty: 1, priceCents: 34, feeCents: 1, executedAtMs: 1_020, receivedAtMs: 1_020 },
      DEFAULT_CONFIG,
    ).ledger;
    // owned 3, cost 100, fees 3
    l = applyOutcome(l, { type: 'ORDER_OUTCOME', orderId: 'T1-B-1', status: 'TERMINAL', receivedAtMs: 1_030 }, 1_030, DEFAULT_CONFIG).ledger;

    l = recordSell(l, { orderId: 'T1-S-1', ticker: 'T1', qty: 3, limitPriceCents: 30, nowMs: 2_000 });
    const partial = applyFill(
      deepFreeze(l),
      deepFreeze({ type: 'FILL', fillId: 'sf1', orderId: 'T1-S-1', side: 'SELL', qty: 1, priceCents: 32, feeCents: 1, executedAtMs: 2_010, receivedAtMs: 2_010 }),
      DEFAULT_CONFIG,
    );
    expect(partial.ledger.positions['T1']?.entryCostCents).toBe(67); // 100 - floor(100*1/3) = 100 - 33
    expect(partial.ledger.positions['T1']?.entryFeesCents).toBe(2); // 3 - floor(3*1/3) = 3 - 1

    const unk = applyOutcome(
      deepFreeze(partial.ledger),
      deepFreeze({ type: 'ORDER_OUTCOME', orderId: 'T1-S-1', status: 'UNKNOWN', receivedAtMs: 2_020 }),
      2_020,
      DEFAULT_CONFIG,
    );
    expect(unk.ledger.positions['T1']?.exitState).toBe('BLOCKED_UNKNOWN_ORDER');

    const fillWhileUnk = applyFill(
      deepFreeze(unk.ledger),
      deepFreeze({ type: 'FILL', fillId: 'sf2', orderId: 'T1-S-1', side: 'SELL', qty: 2, priceCents: 32, feeCents: 2, executedAtMs: 2_025, receivedAtMs: 2_025 }),
      DEFAULT_CONFIG,
    );
    expect(fillWhileUnk.result).toBe('APPLIED');
    expect(fillWhileUnk.positionClosed).toBe(false);

    const term = applyOutcome(
      deepFreeze(fillWhileUnk.ledger),
      deepFreeze({ type: 'ORDER_OUTCOME', orderId: 'T1-S-1', status: 'TERMINAL', receivedAtMs: 2_030 }),
      2_030,
      DEFAULT_CONFIG,
    );
    expect(term.positionClosed).toBe(true);
    expect(term.ledger.positions['T1']).toBeUndefined();

    let lClosed = seedPosition(4, 79, 4);
    lClosed = recordSell(lClosed, { orderId: 'T1-S-1', ticker: 'T1', qty: 4, limitPriceCents: 70, nowMs: 2_000 });
    lClosed = applyFill(
      lClosed,
      { type: 'FILL', fillId: 'sf-part', orderId: 'T1-S-1', side: 'SELL', qty: 2, priceCents: 75, feeCents: 2, executedAtMs: 2_010, receivedAtMs: 2_010 },
      DEFAULT_CONFIG,
    ).ledger;
    lClosed = applyOutcome(lClosed, { type: 'ORDER_OUTCOME', orderId: 'T1-S-1', status: 'TERMINAL', receivedAtMs: 2_020 }, 2_020, DEFAULT_CONFIG).ledger;
    lClosed = recordSell(lClosed, { orderId: 'T1-S-2', ticker: 'T1', qty: 2, limitPriceCents: 70, nowMs: 4_100 });
    lClosed = applyFill(
      lClosed,
      { type: 'FILL', fillId: 'sf-rest', orderId: 'T1-S-2', side: 'SELL', qty: 2, priceCents: 75, feeCents: 2, executedAtMs: 4_110, receivedAtMs: 4_110 },
      DEFAULT_CONFIG,
    ).ledger;
    lClosed = applyOutcome(lClosed, { type: 'ORDER_OUTCOME', orderId: 'T1-S-2', status: 'TERMINAL', receivedAtMs: 4_120 }, 4_120, DEFAULT_CONFIG).ledger;
    expect(lClosed.positions['T1']).toBeUndefined();

    const frozenClosed = deepFreeze(lClosed);
    const lateSellOnClosed = applyFill(
      frozenClosed,
      deepFreeze({ type: 'FILL', fillId: 'sf-late', orderId: 'T1-S-1', side: 'SELL', qty: 2, priceCents: 75, feeCents: 2, executedAtMs: 2_015, receivedAtMs: 4_200 }),
      DEFAULT_CONFIG,
    );
    expect(lateSellOnClosed.result).toBe('TERMINAL_ORDER');
    expect(lateSellOnClosed.ledger).toEqual(frozenClosed);
  });
});

describe('ledger: exposure and other updates', () => {
  it('game exposure sums tickers of the same game only', () => {
    let l = initialLedger(DEFAULT_CONFIG, '2026-11-30');
    // G1 A: cost 158 + fee 2 = 160, reservation released
    l = reserveBuy(l, {
      orderId: 'GA-B-1',
      ticker: 'GA',
      gameId: 'G1',
      qty: 2,
      limitPriceCents: 80,
      reservationCents: 162,
      entryBook: sampleBook(),
      nowMs: 1_000,
    });
    l = applyFill(
      l,
      { type: 'FILL', fillId: 'gaf1', orderId: 'GA-B-1', side: 'BUY', qty: 2, priceCents: 79, feeCents: 2, executedAtMs: 1_010, receivedAtMs: 1_010 },
      DEFAULT_CONFIG,
    ).ledger;
    l = applyOutcome(l, { type: 'ORDER_OUTCOME', orderId: 'GA-B-1', status: 'TERMINAL', receivedAtMs: 1_020 }, 1_020, DEFAULT_CONFIG).ledger;

    // G1 B: 243 reserved
    l = reserveBuy(l, {
      orderId: 'GB-B-1',
      ticker: 'GB',
      gameId: 'G1',
      qty: 3,
      limitPriceCents: 80,
      reservationCents: 243,
      entryBook: sampleBook(),
      nowMs: 1_030,
    });

    // G2 C: 486 reserved, not part of G1
    l = reserveBuy(l, {
      orderId: 'GC-B-1',
      ticker: 'GC',
      gameId: 'G2',
      qty: 6,
      limitPriceCents: 80,
      reservationCents: 486,
      entryBook: sampleBook(),
      nowMs: 1_040,
    });

    const frozen = deepFreeze(l);
    expect(exposureCents(frozen, 'G1')).toBe(403); // 160 + 243
    expect(exposureCents(frozen, 'G2')).toBe(486);
    expect(exposureCents(frozen, 'G3')).toBe(0);
    expect(exposureCents(frozen)).toBe(889); // 403 + 486
    expect(activeContracts(frozen)).toBe(3);
  });

  it('marks a cancel once', () => {
    const l0 = reserveBuy(initialLedger(DEFAULT_CONFIG, '2026-11-30'), {
      orderId: 'T1-B-1',
      ticker: 'T1',
      gameId: 'G1',
      qty: 1,
      limitPriceCents: 80,
      reservationCents: 81,
      entryBook: sampleBook(),
      nowMs: 1_000,
    });

    const l1 = markCancelRequested(deepFreeze(l0), 'T1-B-1');
    expect(l1.orders['T1-B-1']?.cancelRequested).toBe(true);
    const l2 = markCancelRequested(deepFreeze(l1), 'T1-B-1');
    expect(l2.orders['T1-B-1']?.cancelRequested).toBe(true);
    expect(() => markCancelRequested(deepFreeze(l1), 'NOPE')).toThrow();
  });

  it('latching is idempotent', () => {
    const l0 = deepFreeze(seedPosition(4, 79, 4));
    expect(() => latchExit(l0, 'NOPE', 2_000)).toThrow();
    expect(() => setExitState(l0, 'NOPE', 'BLOCKED_NO_BIDS')).toThrow();

    const l1 = latchExit(l0, 'T1', 2_000);
    expect(l1.positions['T1']?.exitLatched).toBe(true);
    expect(l1.positions['T1']?.exitLatchedAtMs).toBe(2_000);
    expect(l1.positions['T1']?.exitState).toBe('LATCHED');

    const l2 = setExitState(deepFreeze(l1), 'T1', 'BLOCKED_NO_BIDS');
    expect(l2.positions['T1']?.exitState).toBe('BLOCKED_NO_BIDS');

    const l3 = latchExit(deepFreeze(l2), 'T1', 9_999);
    expect(l3.positions['T1']?.exitLatched).toBe(true);
    expect(l3.positions['T1']?.exitLatchedAtMs).toBe(2_000);
    expect(l3.positions['T1']?.exitState).toBe('BLOCKED_NO_BIDS');
  });

  it('an allocation adds cash and flows but leaves D and E0 alone', () => {
    const l0 = deepFreeze(initialLedger(DEFAULT_CONFIG, '2026-11-30'));
    const l1 = applyAllocation(l0, deepFreeze({ type: 'ALLOCATION', id: 'alloc-1', amountCents: 10_000, receivedAtMs: 1_000 }));
    expect(l1.cashCents).toBe(60_000);
    expect(l1.externalFlowsCents).toBe(10_000);
    expect(l1.openingCashCents).toBe(50_000);
    expect(l1.openingEquityCents).toBe(50_000);

    const l2 = setNetLiquidation(deepFreeze(l1), 7_500);
    expect(l2.netLiquidationCents).toBe(7_500);
  });
});
