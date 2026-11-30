import { describe, expect, it } from 'vitest';
import { BASE_TIME_MS, createHarness, makeBook, makeTrade } from '../helpers.js';

describe('T1 signal lifecycle and consumed skips', () => {
  it('79c then 80c buys once', async () => {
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

  it('no buy on an already-high start, an expired arm, a duplicate or a stale trade', async () => {
    const h = createHarness();
    await h.dispatch(makeBook({ yesBids: [[79, 10]], noBids: [[20, 10]], executedAtMs: BASE_TIME_MS }));

    await h.dispatch(makeTrade({ id: 'tr-high', seq: 1, priceCents: 80, executedAtMs: BASE_TIME_MS }));
    expect(h.adapter.submitted).toEqual([]);

    await h.dispatch(makeTrade({ id: 'tr-arm1', seq: 2, priceCents: 79, executedAtMs: BASE_TIME_MS + 100 }));
    await h.dispatch(makeBook({ id: 'bk-2', seq: 2, yesBids: [[79, 10]], noBids: [[20, 10]], executedAtMs: BASE_TIME_MS + 60_101 }));
    await h.dispatch(makeTrade({ id: 'tr-exp', seq: 3, priceCents: 80, executedAtMs: BASE_TIME_MS + 60_101 }));
    expect(h.adapter.submitted).toEqual([]);

    await h.dispatch(makeTrade({ id: 'tr-arm2', seq: 4, priceCents: 79, executedAtMs: BASE_TIME_MS + 61_000 }));
    const dupRes = await h.dispatch(makeTrade({ id: 'tr-arm2', seq: 5, priceCents: 80, executedAtMs: BASE_TIME_MS + 61_500 }));
    expect(dupRes.audit.some((a) => a.kind === 'EVENT_REJECTED' && a.reason === 'DUPLICATE')).toBe(true);
    // executed 2001 ms before it is received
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

  it('an 81c ask skips the crossing and a later 80c ask does not revive it', async () => {
    const h = createHarness();
    await h.dispatch(makeBook({ id: 'bk-1', yesBids: [[79, 10]], noBids: [[19, 10]], executedAtMs: BASE_TIME_MS }));
    await h.dispatch(makeTrade({ seq: 1, priceCents: 79, executedAtMs: BASE_TIME_MS }));

    const cross = await h.dispatch(makeTrade({ seq: 2, priceCents: 80, executedAtMs: BASE_TIME_MS + 500 }));
    expect(cross.commands).toEqual([]);
    expect(cross.audit.some((a) => a.kind === 'ENTRY_SKIPPED' && a.reason === 'ASK_ABOVE_CAP')).toBe(true);
    expect(h.engine.snapshot().entryBlocks).toContainEqual(
      expect.objectContaining({ ticker: 'T1', reason: 'ASK_ABOVE_CAP' }),
    );

    const bookImprove = await h.dispatch(
      makeBook({ id: 'bk-2', seq: 2, yesBids: [[79, 10]], noBids: [[20, 10]], executedAtMs: BASE_TIME_MS + 1_000 }),
    );
    expect(bookImprove.commands).toEqual([]);
    const trade80 = await h.dispatch(makeTrade({ seq: 3, priceCents: 80, executedAtMs: BASE_TIME_MS + 1_500 }));
    expect(trade80.commands).toEqual([]);
    expect(h.adapter.submitted).toEqual([]);
  });

  it('a new low and crossing after cooldown buy again, a low during cooldown does not', async () => {
    const h = createHarness({
      script: {
        'T1-B-1': { fills: [{ qty: 6, priceCents: 80 }], outcome: 'TERMINAL' },
      },
    });

    await h.dispatch(makeBook({ id: 'bk-1', yesBids: [[79, 10]], noBids: [[19, 10]], executedAtMs: BASE_TIME_MS }));
    await h.dispatch(makeTrade({ seq: 1, priceCents: 79, executedAtMs: BASE_TIME_MS }));
    await h.dispatch(makeTrade({ seq: 2, priceCents: 80, executedAtMs: BASE_TIME_MS + 500 }));

    // 1 ms before cooldown ends, so this low must not arm
    await h.dispatch(makeBook({ id: 'bk-2', seq: 2, yesBids: [[79, 10]], noBids: [[20, 10]], executedAtMs: BASE_TIME_MS + 60_499 }));
    await h.dispatch(makeTrade({ seq: 3, priceCents: 78, executedAtMs: BASE_TIME_MS + 60_499 }));
    await h.dispatch(makeTrade({ seq: 4, priceCents: 80, executedAtMs: BASE_TIME_MS + 60_500 }));
    expect(h.adapter.submitted).toEqual([]);

    await h.dispatch(makeBook({ id: 'bk-3', seq: 3, yesBids: [[79, 10]], noBids: [[20, 10]], executedAtMs: BASE_TIME_MS + 61_000 }));
    await h.dispatch(makeTrade({ seq: 5, priceCents: 79, executedAtMs: BASE_TIME_MS + 61_000 }));
    const buyRes = await h.dispatch(makeTrade({ seq: 6, priceCents: 80, executedAtMs: BASE_TIME_MS + 61_500 }));
    expect(buyRes.commands).toHaveLength(1);
    expect(buyRes.commands[0]).toMatchObject({ type: 'PLACE_ORDER', side: 'BUY', qty: 6, limitPriceCents: 80 });
  });

  it('a crossing exactly at arm expiry still buys', async () => {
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
