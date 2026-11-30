import { describe, expect, it } from 'vitest';
import { Engine } from '../../src/engine.js';
import { reserveBuy } from '../../src/ledger.js';
import {
  BASE_TIME_MS,
  createHarness,
  deferred,
  makeBaseState,
  makeBook,
  makeFill,
  makeOutcome,
  makeTrade,
} from '../helpers.js';

describe('T4 quota, exposure and concurrent requests', () => {
  it('at 99 filled only one of two concurrent crossings gets through, and counts once', async () => {
    const submitStarted = deferred<void>();
    const releaseSubmit = deferred<void>();
    const submittedOrderIds: string[] = [];

    const state = makeBaseState();
    state.production.ledger.filledBuysToday = 99;

    const h = createHarness({
      state,
      adapter: {
        async submit(cmd) {
          submittedOrderIds.push(cmd.orderId);
          submitStarted.resolve();
          await releaseSubmit.promise;
        },
      },
    });

    await h.dispatch(makeBook({ ticker: 'TA', gameId: 'GA', yesBids: [[79, 10]], noBids: [[20, 10]], executedAtMs: BASE_TIME_MS }));
    await h.dispatch(makeBook({ ticker: 'TB', gameId: 'GB', yesBids: [[79, 10]], noBids: [[20, 10]], executedAtMs: BASE_TIME_MS }));
    await h.dispatch(makeTrade({ ticker: 'TA', gameId: 'GA', seq: 1, priceCents: 79, executedAtMs: BASE_TIME_MS }));
    await h.dispatch(makeTrade({ ticker: 'TB', gameId: 'GB', seq: 1, priceCents: 79, executedAtMs: BASE_TIME_MS }));

    h.clock.set(BASE_TIME_MS + 100);
    const p1 = h.engine.handle(makeTrade({ ticker: 'TA', gameId: 'GA', seq: 2, priceCents: 80, executedAtMs: BASE_TIME_MS + 100 }));
    const p2 = h.engine.handle(makeTrade({ ticker: 'TB', gameId: 'GB', seq: 2, priceCents: 80, executedAtMs: BASE_TIME_MS + 100 }));

    await submitStarted.promise;
    // p1 is parked inside adapter.submit, so p2 is still queued
    expect(submittedOrderIds).toEqual(['TA-B-1']);
    expect(h.engine.state().production.ledger.orders['TA-B-1']?.reservationCents).toBe(486);
    expect(h.engine.state().production.ledger.orders['TB-B-1']).toBeUndefined();

    releaseSubmit.resolve();
    const [r1, r2] = await Promise.all([p1, p2]);

    expect(r1.commands).toHaveLength(1);
    expect(r1.commands[0]).toMatchObject({ type: 'PLACE_ORDER', orderId: 'TA-B-1', side: 'BUY', qty: 6 });
    expect(r2.commands).toEqual([]);
    expect(r2.audit.some((a) => a.kind === 'ENTRY_SKIPPED' && a.reason === 'QUOTA_EXHAUSTED')).toBe(true);
    expect(submittedOrderIds).toEqual(['TA-B-1']);
    expect(Object.keys(h.engine.state().production.ledger.orders)).toEqual(['TA-B-1']);

    await h.dispatch(makeFill({ fillId: 'ta-f1', orderId: 'TA-B-1', side: 'BUY', qty: 2, priceCents: 80, executedAtMs: BASE_TIME_MS + 200 }));
    expect(h.engine.state().production.ledger.filledBuysToday).toBe(100);
    expect(h.engine.snapshot().quota).toEqual({ filledBuysToday: 100, pendingEntrySlots: 0, max: 100 });

    await h.dispatch(makeFill({ fillId: 'ta-f2', orderId: 'TA-B-1', side: 'BUY', qty: 4, priceCents: 80, executedAtMs: BASE_TIME_MS + 300 }));
    await h.dispatch(makeOutcome('TA-B-1', 'TERMINAL', BASE_TIME_MS + 400));
    expect(h.engine.state().production.ledger.filledBuysToday).toBe(100);
  });

  it('a zero-fill terminal frees the slot and exits still work at 100 buys', async () => {
    const state = makeBaseState();
    state.production.ledger.filledBuysToday = 99;

    const h = createHarness({
      state,
      script: {
        'TA-B-1': { fills: [], outcome: 'TERMINAL' },
        'TB-B-1': { fills: [{ qty: 6, priceCents: 80 }], outcome: 'TERMINAL' },
        'TB-S-1': { fills: [{ qty: 6, priceCents: 76 }], outcome: 'TERMINAL' },
      },
    });

    await h.dispatch(makeBook({ ticker: 'TA', gameId: 'GA', yesBids: [[79, 10]], noBids: [[20, 10]], executedAtMs: BASE_TIME_MS }));
    await h.dispatch(makeTrade({ ticker: 'TA', gameId: 'GA', seq: 1, priceCents: 79, executedAtMs: BASE_TIME_MS }));
    await h.dispatch(makeTrade({ ticker: 'TA', gameId: 'GA', seq: 2, priceCents: 80, executedAtMs: BASE_TIME_MS + 100 }));

    expect(h.engine.state().production.ledger.filledBuysToday).toBe(99);
    expect(h.engine.snapshot().quota.pendingEntrySlots).toBe(0);

    await h.dispatch(makeBook({ ticker: 'TB', gameId: 'GB', yesBids: [[79, 10]], noBids: [[20, 10]], executedAtMs: BASE_TIME_MS + 200 }));
    await h.dispatch(makeTrade({ ticker: 'TB', gameId: 'GB', seq: 1, priceCents: 79, executedAtMs: BASE_TIME_MS + 200 }));
    const tbEntry = await h.dispatch(makeTrade({ ticker: 'TB', gameId: 'GB', seq: 2, priceCents: 80, executedAtMs: BASE_TIME_MS + 300 }));
    expect(tbEntry.commands).toHaveLength(1);
    expect(tbEntry.commands[0]).toMatchObject({ type: 'PLACE_ORDER', orderId: 'TB-B-1', side: 'BUY', qty: 6 });
    expect(h.engine.state().production.ledger.filledBuysToday).toBe(100);

    const exitRes = await h.dispatch(
      makeBook({ ticker: 'TB', gameId: 'GB', seq: 2, yesBids: [[78, 10]], noBids: [[20, 10]], executedAtMs: BASE_TIME_MS + 400 }),
    );
    expect(exitRes.commands).toHaveLength(1);
    expect(exitRes.commands[0]).toMatchObject({ type: 'PLACE_ORDER', orderId: 'TB-S-1', side: 'SELL', qty: 6, limitPriceCents: 76 });
    expect(h.engine.state().production.ledger.positions['TB']).toBeUndefined();
  });

  it('total and per-game caps pass at equality and fail 1c above', async () => {
    // 9514c (10000 - 486) already reserved, so qty 6 lands exactly on the cap
    const totalEqState = makeBaseState();
    totalEqState.production.ledger = reserveBuy(totalEqState.production.ledger, {
      orderId: 'SEED-TOT-1',
      ticker: 'SEED-TOT',
      gameId: 'G-OTHER',
      qty: 118,
      limitPriceCents: 80,
      reservationCents: 10_000 - 486,
      entryBook: { id: 'b-seed', executedAtMs: BASE_TIME_MS, yesBids: [[79, 10]], noBids: [[20, 10]] },
      nowMs: BASE_TIME_MS,
    });
    const hTotEq = createHarness({ state: totalEqState });
    await hTotEq.dispatch(makeBook({ ticker: 'T_TOT', gameId: 'G_TOT', yesBids: [[79, 10]], noBids: [[20, 10]], executedAtMs: BASE_TIME_MS }));
    await hTotEq.dispatch(makeTrade({ ticker: 'T_TOT', gameId: 'G_TOT', seq: 1, priceCents: 79, executedAtMs: BASE_TIME_MS }));
    const totAdmit = await hTotEq.dispatch(makeTrade({ ticker: 'T_TOT', gameId: 'G_TOT', seq: 2, priceCents: 80, executedAtMs: BASE_TIME_MS + 100 }));
    expect(totAdmit.commands).toHaveLength(1);
    expect(totAdmit.commands[0]).toMatchObject({ qty: 6 });
    expect(hTotEq.engine.snapshot().exposure.totalCents).toBe(10_000);

    // 9919 + 81 = 10000 passes; 9920 + 81 = 10001 fails
    const tot1State = makeBaseState();
    tot1State.production.ledger = reserveBuy(tot1State.production.ledger, {
      orderId: 'SEED-TOT-1',
      ticker: 'SEED-TOT',
      gameId: 'G-OTHER',
      qty: 123,
      limitPriceCents: 80,
      reservationCents: 10_000 - 81,
      entryBook: { id: 'b-seed', executedAtMs: BASE_TIME_MS, yesBids: [[79, 10]], noBids: [[20, 10]] },
      nowMs: BASE_TIME_MS,
    });
    const hTot1 = createHarness({ state: tot1State });
    await hTot1.dispatch(makeBook({ ticker: 'T_TOT1', gameId: 'G_TOT1', yesBids: [[79, 10]], noBids: [[20, 10]], executedAtMs: BASE_TIME_MS }));
    await hTot1.dispatch(makeTrade({ ticker: 'T_TOT1', gameId: 'G_TOT1', seq: 1, priceCents: 79, executedAtMs: BASE_TIME_MS }));
    const tot1Admit = await hTot1.dispatch(makeTrade({ ticker: 'T_TOT1', gameId: 'G_TOT1', seq: 2, priceCents: 80, executedAtMs: BASE_TIME_MS + 100 }));
    expect(tot1Admit.commands).toHaveLength(1);
    expect(tot1Admit.commands[0]).toMatchObject({ qty: 1 });
    expect(hTot1.engine.snapshot().exposure.totalCents).toBe(10_000);

    const totOverState = makeBaseState();
    totOverState.production.ledger = reserveBuy(totOverState.production.ledger, {
      orderId: 'SEED-TOT-1',
      ticker: 'SEED-TOT',
      gameId: 'G-OTHER',
      qty: 123,
      limitPriceCents: 80,
      reservationCents: 10_000 - 80,
      entryBook: { id: 'b-seed', executedAtMs: BASE_TIME_MS, yesBids: [[79, 10]], noBids: [[20, 10]] },
      nowMs: BASE_TIME_MS,
    });
    const hTotOver = createHarness({ state: totOverState });
    await hTotOver.dispatch(makeBook({ ticker: 'T_TOVER', gameId: 'G_TOVER', yesBids: [[79, 10]], noBids: [[20, 10]], executedAtMs: BASE_TIME_MS }));
    await hTotOver.dispatch(makeTrade({ ticker: 'T_TOVER', gameId: 'G_TOVER', seq: 1, priceCents: 79, executedAtMs: BASE_TIME_MS }));
    const totOverRes = await hTotOver.dispatch(makeTrade({ ticker: 'T_TOVER', gameId: 'G_TOVER', seq: 2, priceCents: 80, executedAtMs: BASE_TIME_MS + 100 }));
    expect(totOverRes.commands).toEqual([]);
    expect(totOverRes.audit.some((a) => a.kind === 'ENTRY_SKIPPED' && a.reason === 'INSUFFICIENT_CAPITAL')).toBe(true);

    // 514c (1000 - 486) reserved on the other ticker of the same game
    const gameEqState = makeBaseState();
    gameEqState.production.ledger = reserveBuy(gameEqState.production.ledger, {
      orderId: 'G-SHARED-A-B-1',
      ticker: 'G-SHARED-A',
      gameId: 'G-SHARED',
      qty: 7,
      limitPriceCents: 80,
      reservationCents: 1_000 - 486,
      entryBook: { id: 'b-g', executedAtMs: BASE_TIME_MS, yesBids: [[79, 10]], noBids: [[20, 10]] },
      nowMs: BASE_TIME_MS,
    });
    const hGameEq = createHarness({ state: gameEqState });
    await hGameEq.dispatch(makeBook({ ticker: 'G-SHARED-B', gameId: 'G-SHARED', yesBids: [[79, 10]], noBids: [[20, 10]], executedAtMs: BASE_TIME_MS }));
    await hGameEq.dispatch(makeTrade({ ticker: 'G-SHARED-B', gameId: 'G-SHARED', seq: 1, priceCents: 79, executedAtMs: BASE_TIME_MS }));
    const gameEqRes = await hGameEq.dispatch(makeTrade({ ticker: 'G-SHARED-B', gameId: 'G-SHARED', seq: 2, priceCents: 80, executedAtMs: BASE_TIME_MS + 100 }));
    expect(gameEqRes.commands).toHaveLength(1);
    expect(gameEqRes.commands[0]).toMatchObject({ qty: 6 });

    await hGameEq.dispatch(makeBook({ ticker: 'G-SHARED-C', gameId: 'G-SHARED', yesBids: [[79, 10]], noBids: [[20, 10]], executedAtMs: BASE_TIME_MS + 200 }));
    await hGameEq.dispatch(makeTrade({ ticker: 'G-SHARED-C', gameId: 'G-SHARED', seq: 1, priceCents: 79, executedAtMs: BASE_TIME_MS + 200 }));
    const gameFullRes = await hGameEq.dispatch(makeTrade({ ticker: 'G-SHARED-C', gameId: 'G-SHARED', seq: 2, priceCents: 80, executedAtMs: BASE_TIME_MS + 300 }));
    expect(gameFullRes.commands).toEqual([]);
    expect(gameFullRes.audit.some((a) => a.kind === 'ENTRY_SKIPPED' && a.reason === 'INSUFFICIENT_CAPITAL')).toBe(true);

    // 919 + 81 = 1000 passes; 920 + 81 = 1001 fails
    const game1State = makeBaseState();
    game1State.production.ledger = reserveBuy(game1State.production.ledger, {
      orderId: 'G1-A-B-1',
      ticker: 'G1-A',
      gameId: 'G1',
      qty: 12,
      limitPriceCents: 80,
      reservationCents: 1_000 - 81,
      entryBook: { id: 'b-g1', executedAtMs: BASE_TIME_MS, yesBids: [[79, 10]], noBids: [[20, 10]] },
      nowMs: BASE_TIME_MS,
    });
    const hGame1 = createHarness({ state: game1State });
    await hGame1.dispatch(makeBook({ ticker: 'G1-B', gameId: 'G1', yesBids: [[79, 10]], noBids: [[20, 10]], executedAtMs: BASE_TIME_MS }));
    await hGame1.dispatch(makeTrade({ ticker: 'G1-B', gameId: 'G1', seq: 1, priceCents: 79, executedAtMs: BASE_TIME_MS }));
    const g1Res = await hGame1.dispatch(makeTrade({ ticker: 'G1-B', gameId: 'G1', seq: 2, priceCents: 80, executedAtMs: BASE_TIME_MS + 100 }));
    expect(g1Res.commands).toHaveLength(1);
    expect(g1Res.commands[0]).toMatchObject({ qty: 1 });

    const gameOverState = makeBaseState();
    gameOverState.production.ledger = reserveBuy(gameOverState.production.ledger, {
      orderId: 'G2-A-B-1',
      ticker: 'G2-A',
      gameId: 'G2',
      qty: 12,
      limitPriceCents: 80,
      reservationCents: 1_000 - 80,
      entryBook: { id: 'b-g2', executedAtMs: BASE_TIME_MS, yesBids: [[79, 10]], noBids: [[20, 10]] },
      nowMs: BASE_TIME_MS,
    });
    const hGameOver = createHarness({ state: gameOverState });
    await hGameOver.dispatch(makeBook({ ticker: 'G2-B', gameId: 'G2', yesBids: [[79, 10]], noBids: [[20, 10]], executedAtMs: BASE_TIME_MS }));
    await hGameOver.dispatch(makeTrade({ ticker: 'G2-B', gameId: 'G2', seq: 1, priceCents: 79, executedAtMs: BASE_TIME_MS }));
    const gOverRes = await hGameOver.dispatch(makeTrade({ ticker: 'G2-B', gameId: 'G2', seq: 2, priceCents: 80, executedAtMs: BASE_TIME_MS + 100 }));
    expect(gOverRes.commands).toEqual([]);
    expect(gOverRes.audit.some((a) => a.kind === 'ENTRY_SKIPPED' && a.reason === 'INSUFFICIENT_CAPITAL')).toBe(true);
  });
});
