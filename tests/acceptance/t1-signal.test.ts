import { describe, expect, it } from 'vitest';
import { BASE_TIME_MS, createHarness, makeBook, makeTrade } from '../helpers.js';

describe('T1: signal arming, crossing, expiry, rejection, and one-shot cooldown', () => {
  it('R-SIG-1, R-SIG-4, R-ENTRY-1, R-ENTRY-2: 79 -> 80 produces exactly one buy when guards pass', async () => {
    const h = createHarness({
      script: {
        'T1-B-1': { fills: [{ qty: 6, priceCents: 80 }], outcome: 'TERMINAL' },
      },
    });

    await h.dispatch(makeBook({ yesBids: [[79, 10]], noBids: [[20, 10]], executedAtMs: BASE_TIME_MS }));
    const armRes = await h.dispatch(makeTrade({ seq: 1, priceCents: 79, executedAtMs: BASE_TIME_MS }));
    expect(armRes.commands).toEqual([]);

    const crossRes = await h.dispatch(makeTrade({ seq: 2, priceCents: 80, executedAtMs: BASE_TIME_MS + 500 }));
    expect(crossRes.commands).toEqual([
      {
        type: 'PLACE_ORDER',
        commandId: 'cmd-1',
        target: 'PRODUCTION',
        orderId: 'T1-B-1',
        ticker: 'T1',
        gameId: 'G1',
        side: 'BUY',
        tif: 'IOC',
        limitPriceCents: 80,
        qty: 6,
      },
    ]);
    expect(h.adapter.submitted).toHaveLength(1);
    expect(h.engine.state().production.ledger.positions['T1']?.ownedQty).toBe(6);
  });

  it('R-SIG-6, R-SIG-5, R-ORDER-1, R-ORDER-2, R-FRESH-2: already-high startup, arm expiry, duplicate trades, and stale events produce no buy', async () => {
    const h = createHarness();
    await h.dispatch(makeBook({ yesBids: [[79, 10]], noBids: [[20, 10]], executedAtMs: BASE_TIME_MS }));

    // Already-high startup (80)
    await h.dispatch(makeTrade({ id: 'tr-high', seq: 1, priceCents: 80, executedAtMs: BASE_TIME_MS }));
    expect(h.adapter.submitted).toEqual([]);

    // Arm at 79, then let arm expire by 1 ms (low + 60001)
    await h.dispatch(makeTrade({ id: 'tr-arm1', seq: 2, priceCents: 79, executedAtMs: BASE_TIME_MS + 100 }));
    await h.dispatch(makeBook({ id: 'bk-2', seq: 2, yesBids: [[79, 10]], noBids: [[20, 10]], executedAtMs: BASE_TIME_MS + 60_101 }));
    await h.dispatch(makeTrade({ id: 'tr-exp', seq: 3, priceCents: 80, executedAtMs: BASE_TIME_MS + 60_101 }));
    expect(h.adapter.submitted).toEqual([]);

    // Re-arm at 79, then duplicate trade and stale trade (age = 2001 ms) produce no buy
    await h.dispatch(makeTrade({ id: 'tr-arm2', seq: 4, priceCents: 79, executedAtMs: BASE_TIME_MS + 61_000 }));
    // Duplicate id
    const dupRes = await h.dispatch(makeTrade({ id: 'tr-arm2', seq: 5, priceCents: 80, executedAtMs: BASE_TIME_MS + 61_500 }));
    expect(dupRes.audit.some((a) => a.kind === 'EVENT_REJECTED' && a.reason === 'DUPLICATE')).toBe(true);
    // Stale trade (executed 2001 ms before received)
    const staleRes = await h.dispatch(
      makeTrade({
        id: 'tr-stale',
        seq: 5,
        priceCents: 80,
        executedAtMs: BASE_TIME_MS + 61_500,
        receivedAtMs: BASE_TIME_MS + 63_501,
      }),
    );
    expect(staleRes.audit.some((a) => a.kind === 'EVENT_REJECTED' && a.reason === 'STALE')).toBe(true);
    expect(h.adapter.submitted).toEqual([]);
  });

  it('R-ENTRY-1, R-BOOK-1, R-SIG-7: 81c ask (NO bid 19) skips with ASK_ABOVE_CAP; changing ask to 80c afterwards does not revive it', async () => {
    const h = createHarness();
    await h.dispatch(makeBook({ id: 'bk-1', yesBids: [[79, 10]], noBids: [[19, 10]], executedAtMs: BASE_TIME_MS }));
    await h.dispatch(makeTrade({ seq: 1, priceCents: 79, executedAtMs: BASE_TIME_MS }));

    const cross = await h.dispatch(makeTrade({ seq: 2, priceCents: 80, executedAtMs: BASE_TIME_MS + 500 }));
    expect(cross.commands).toEqual([]);
    expect(cross.audit.some((a) => a.kind === 'ENTRY_SKIPPED' && a.reason === 'ASK_ABOVE_CAP')).toBe(true);
    expect(h.engine.snapshot().entryBlocks).toContainEqual(
      expect.objectContaining({ ticker: 'T1', reason: 'ASK_ABOVE_CAP' }),
    );

    // Ask improves to 80c on next book, and another trade arrives at 80 -> must NOT revive
    const bookImprove = await h.dispatch(
      makeBook({ id: 'bk-2', seq: 2, yesBids: [[79, 10]], noBids: [[20, 10]], executedAtMs: BASE_TIME_MS + 1_000 }),
    );
    expect(bookImprove.commands).toEqual([]);
    const trade80 = await h.dispatch(makeTrade({ seq: 3, priceCents: 80, executedAtMs: BASE_TIME_MS + 1_500 }));
    expect(trade80.commands).toEqual([]);
    expect(h.adapter.submitted).toEqual([]);
  });

  it('R-SIG-2, R-SIG-7, R-SIG-8: after cooldown, a new <=79 observation and crossing qualifies (low during cooldown does not)', async () => {
    const h = createHarness({
      script: {
        'T1-B-1': { fills: [{ qty: 6, priceCents: 80 }], outcome: 'TERMINAL' },
      },
    });

    // Skip at t + 500 due to ASK_ABOVE_CAP -> cooldown until t + 60500
    await h.dispatch(makeBook({ id: 'bk-1', yesBids: [[79, 10]], noBids: [[19, 10]], executedAtMs: BASE_TIME_MS }));
    await h.dispatch(makeTrade({ seq: 1, priceCents: 79, executedAtMs: BASE_TIME_MS }));
    await h.dispatch(makeTrade({ seq: 2, priceCents: 80, executedAtMs: BASE_TIME_MS + 500 }));

    // Book improves, low 78 arrives 1 ms before cooldown ends -> ineligible
    await h.dispatch(makeBook({ id: 'bk-2', seq: 2, yesBids: [[79, 10]], noBids: [[20, 10]], executedAtMs: BASE_TIME_MS + 60_499 }));
    await h.dispatch(makeTrade({ seq: 3, priceCents: 78, executedAtMs: BASE_TIME_MS + 60_499 }));
    await h.dispatch(makeTrade({ seq: 4, priceCents: 80, executedAtMs: BASE_TIME_MS + 60_500 }));
    expect(h.adapter.submitted).toEqual([]);

    // Fresh <=79 observation after cooldown ends, then crossing at 80 -> buys
    await h.dispatch(makeBook({ id: 'bk-3', seq: 3, yesBids: [[79, 10]], noBids: [[20, 10]], executedAtMs: BASE_TIME_MS + 61_000 }));
    await h.dispatch(makeTrade({ seq: 5, priceCents: 79, executedAtMs: BASE_TIME_MS + 61_000 }));
    const buyRes = await h.dispatch(makeTrade({ seq: 6, priceCents: 80, executedAtMs: BASE_TIME_MS + 61_500 }));
    expect(buyRes.commands).toHaveLength(1);
    expect(buyRes.commands[0]).toMatchObject({ type: 'PLACE_ORDER', side: 'BUY', qty: 6, limitPriceCents: 80 });
  });

  it('R-SIG-4: valid crossing exactly at arm expiry (executedAtMs = low + 60000) qualifies', async () => {
    const h = createHarness({
      script: {
        'T1-B-1': { fills: [{ qty: 6, priceCents: 80 }], outcome: 'TERMINAL' },
      },
    });

    await h.dispatch(makeTrade({ seq: 1, priceCents: 79, executedAtMs: BASE_TIME_MS }));
    await h.dispatch(makeBook({ id: 'bk-1', yesBids: [[79, 10]], noBids: [[20, 10]], executedAtMs: BASE_TIME_MS + 60_000 }));
    const cross = await h.dispatch(makeTrade({ seq: 2, priceCents: 80, executedAtMs: BASE_TIME_MS + 60_000 }));

    expect(cross.commands).toHaveLength(1);
    expect(cross.commands[0]).toMatchObject({ type: 'PLACE_ORDER', orderId: 'T1-B-1', qty: 6, limitPriceCents: 80 });
  });
});
