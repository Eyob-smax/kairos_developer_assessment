import { describe, expect, it } from 'vitest';
import { BASE_TIME_MS, createHarness, makeAllocation, makeBook, makeTrade } from '../helpers.js';

describe('T2: sizing, entryBook capture, depth guards, and frozen D/maxBuyDebit invariance', () => {
  it('R-ENTRY-1..3, R-LED-2: D=$500 with YES 79x10 & NO 20x10 buys qty 6 @ 80, reservation 486, stores entryBook, snapshot B_entry(6)=474', async () => {
    const entryBookEvent = makeBook({
      id: 'bk-entry',
      yesBids: [[79, 10]],
      noBids: [[20, 10]],
      executedAtMs: BASE_TIME_MS,
    });
    const h = createHarness({
      script: {
        'T1-B-1': { fills: [{ qty: 6, priceCents: 80 }], outcome: 'TERMINAL' },
      },
    });

    await h.dispatch(entryBookEvent);
    await h.dispatch(makeTrade({ seq: 1, priceCents: 79, executedAtMs: BASE_TIME_MS }));
    const res = await h.dispatch(makeTrade({ seq: 2, priceCents: 80, executedAtMs: BASE_TIME_MS + 100 }));

    expect(res.commands).toHaveLength(1);
    expect(res.commands[0]).toMatchObject({
      type: 'PLACE_ORDER',
      side: 'BUY',
      tif: 'IOC',
      qty: 6,
      limitPriceCents: 80,
      target: 'PRODUCTION',
    });

    const state = h.engine.state();
    const order = state.production.ledger.orders['T1-B-1'];
    expect(order?.qty).toBe(6);
    expect(order?.limitPriceCents).toBe(80);
    expect(order?.entryBook).toEqual({
      id: 'bk-entry',
      executedAtMs: BASE_TIME_MS,
      yesBids: [[79, 10]],
      noBids: [[20, 10]],
    });
    expect(order?.status).toBe('TERMINAL');
    expect(order?.reservationCents).toBe(0);

    const snap = h.engine.snapshot();
    expect(snap.cash).toEqual({
      cashCents: 50_000 - (6 * 80 + 6),
      reservedCents: 0,
      freeCashCents: 49_514,
    });
    expect(snap.positions).toEqual([
      {
        ticker: 'T1',
        gameId: 'G1',
        ownedQty: 6,
        entryCostCents: 480,
        entryFeesCents: 6,
        stopReferenceTotalCents: 474,
        stopReferencePerContractCents: 79,
        exitLatched: false,
        exitState: 'NONE',
      },
    ]);
  });

  it('R-ENTRY-1: eligible ask with absent YES bids skips NO_YES_BIDS; insufficient qualifying YES depth skips INSUFFICIENT_SELL_DEPTH without shrinking q', async () => {
    const hNoBids = createHarness();
    await hNoBids.dispatch(makeBook({ ticker: 'T1', yesBids: [], noBids: [[20, 10]], executedAtMs: BASE_TIME_MS }));
    await hNoBids.dispatch(makeTrade({ ticker: 'T1', seq: 1, priceCents: 79, executedAtMs: BASE_TIME_MS }));
    const resNoBids = await hNoBids.dispatch(makeTrade({ ticker: 'T1', seq: 2, priceCents: 80, executedAtMs: BASE_TIME_MS + 100 }));
    expect(resNoBids.commands).toEqual([]);
    expect(resNoBids.audit.some((a) => a.kind === 'ENTRY_SKIPPED' && a.reason === 'NO_YES_BIDS')).toBe(true);

    // Best YES bid 79 -> threshold 77. Qualifying depth = 3 + 2 = 5 < q=6 (76x10 excluded). Never shrinks to 5.
    const hThin = createHarness();
    await hThin.dispatch(
      makeBook({
        ticker: 'T2',
        gameId: 'G2',
        yesBids: [
          [79, 3],
          [77, 2],
          [76, 10],
        ],
        noBids: [[20, 10]],
        executedAtMs: BASE_TIME_MS,
      }),
    );
    await hThin.dispatch(makeTrade({ ticker: 'T2', gameId: 'G2', seq: 1, priceCents: 79, executedAtMs: BASE_TIME_MS }));
    const resThin = await hThin.dispatch(
      makeTrade({ ticker: 'T2', gameId: 'G2', seq: 2, priceCents: 80, executedAtMs: BASE_TIME_MS + 100 }),
    );
    expect(resThin.commands).toEqual([]);
    expect(resThin.audit.some((a) => a.kind === 'ENTRY_SKIPPED' && a.reason === 'INSUFFICIENT_SELL_DEPTH')).toBe(true);
    expect(hThin.adapter.submitted).toEqual([]);
  });

  it('R-LED-12, R-ENTRY-1, R-LED-8: ALLOCATION deposit, profitable sale, and fee reconciliation never increase D or maxBuyDebit; next entry still sized from $500 (qty 6)', async () => {
    const h = createHarness({
      script: {
        'T1-B-1': { fills: [{ qty: 6, priceCents: 75 }], outcome: 'TERMINAL' },
        'T1-S-1': { fills: [{ qty: 6, priceCents: 90 }], outcome: 'TERMINAL' },
        'T2-B-1': { fills: [{ qty: 6, priceCents: 80 }], outcome: 'TERMINAL' },
      },
    });

    // Entry 1 on T1 at 75c (cost 450 + 6 fee = 456; reservation 486 -> 30c released on TERMINAL)
    await h.dispatch(makeBook({ ticker: 'T1', gameId: 'G1', yesBids: [[79, 10]], noBids: [[20, 10]], executedAtMs: BASE_TIME_MS }));
    await h.dispatch(makeTrade({ ticker: 'T1', gameId: 'G1', seq: 1, priceCents: 79, executedAtMs: BASE_TIME_MS }));
    await h.dispatch(makeTrade({ ticker: 'T1', gameId: 'G1', seq: 2, priceCents: 80, executedAtMs: BASE_TIME_MS + 100 }));

    // Trigger exit on T1 via lower YES bid, then sell fills at 90c (fee 6 -> proceeds 540 - 6 = 534)
    await h.dispatch(makeBook({ ticker: 'T1', gameId: 'G1', seq: 2, yesBids: [[78, 10]], noBids: [[20, 10]], executedAtMs: BASE_TIME_MS + 500 }));

    // Large external allocation deposit (+$5000 = +500_000c)
    await h.dispatch(makeAllocation(500_000, BASE_TIME_MS + 1_000));

    const stateMid = h.engine.state();
    expect(stateMid.production.ledger.openingCashCents).toBe(50_000);
    expect(stateMid.production.ledger.openingEquityCents).toBe(50_000);
    expect(stateMid.production.ledger.cashCents).toBe(50_000 - 456 + 534 + 500_000);
    expect(h.config.maxBuyDebitCents).toBe(500);

    // Next entry on T2 with deep ask liquidity (20 contracts) must STILL be sized at qty 6 (from frozen $500 -> 500c cap)
    await h.dispatch(makeBook({ ticker: 'T2', gameId: 'G2', yesBids: [[79, 20]], noBids: [[20, 20]], executedAtMs: BASE_TIME_MS + 2_000 }));
    await h.dispatch(makeTrade({ ticker: 'T2', gameId: 'G2', seq: 1, priceCents: 79, executedAtMs: BASE_TIME_MS + 2_000 }));
    const entry2 = await h.dispatch(makeTrade({ ticker: 'T2', gameId: 'G2', seq: 2, priceCents: 80, executedAtMs: BASE_TIME_MS + 2_100 }));

    expect(entry2.commands).toHaveLength(1);
    expect(entry2.commands[0]).toMatchObject({
      type: 'PLACE_ORDER',
      orderId: 'T2-B-1',
      qty: 6,
      limitPriceCents: 80,
    });
    expect(h.engine.state().production.ledger.openingCashCents).toBe(50_000);
  });
});
