import { describe, expect, it } from 'vitest';
import { reserveBuy } from '../../src/ledger.js';
import { loadState, saveState } from '../../src/persistence.js';
import type { Mode } from '../../src/types.js';
import {
  BASE_TIME_MS,
  createHarness,
  makeAllocation,
  makeBaseState,
  makeBook,
  makeFill,
  makeOperator,
  makeOutcome,
  makeTrade,
  makeValuation,
} from '../helpers.js';

describe('T6 modes and loss halt', () => {
  it('PAUSE from every mode, and repeated PAUSE does not resend cancels', async () => {
    const modes: Mode[] = ['LIVE', 'EXIT_ONLY', 'OFF', 'DEMO', 'STOPPING'];

    for (const startMode of modes) {
      const state = makeBaseState(undefined, BASE_TIME_MS, { mode: startMode });
      state.production.ledger = reserveBuy(state.production.ledger, {
        orderId: 'T1-B-1',
        ticker: 'T1',
        gameId: 'G1',
        qty: 6,
        limitPriceCents: 80,
        reservationCents: 486,
        entryBook: { id: 'b1', executedAtMs: BASE_TIME_MS, yesBids: [[79, 10]], noBids: [[20, 10]] },
        nowMs: BASE_TIME_MS,
      });

      const h = createHarness({ state });
      const res1 = await h.dispatch(makeOperator('PAUSE', BASE_TIME_MS + 100));

      if (startMode === 'LIVE') {
        expect(h.engine.state().mode).toBe('EXIT_ONLY');
        expect(res1.commands).toEqual([
          { type: 'CANCEL_ORDER', commandId: 'cmd-1', target: 'PRODUCTION', orderId: 'T1-B-1', reason: 'PAUSE' },
        ]);
        const res2 = await h.dispatch(makeOperator('PAUSE', BASE_TIME_MS + 200));
        expect(h.engine.state().mode).toBe('EXIT_ONLY');
        expect(res2.commands).toEqual([]);
      } else if (startMode === 'EXIT_ONLY') {
        expect(h.engine.state().mode).toBe('EXIT_ONLY');
        expect(res1.commands).toHaveLength(1);
        expect(res1.commands[0]?.type).toBe('CANCEL_ORDER');
        const res2 = await h.dispatch(makeOperator('PAUSE', BASE_TIME_MS + 200));
        expect(res2.commands).toEqual([]);
      } else {
        expect(h.engine.state().mode).toBe(startMode);
        expect(res1.commands).toEqual([]);
      }
    }
  });

  it('OFF and DEMO never write to production; STOPPING only cancels', async () => {
    const offState = makeBaseState(undefined, BASE_TIME_MS, { mode: 'LIVE' });
    const hOff = createHarness({
      state: offState,
      script: { 'T1-B-1': { fills: [{ qty: 6, priceCents: 80 }], outcome: 'TERMINAL' } },
    });
    await hOff.dispatch(makeBook({ yesBids: [[79, 10]], noBids: [[20, 10]], executedAtMs: BASE_TIME_MS }));
    await hOff.dispatch(makeTrade({ seq: 1, priceCents: 79, executedAtMs: BASE_TIME_MS }));
    await hOff.dispatch(makeTrade({ seq: 2, priceCents: 80, executedAtMs: BASE_TIME_MS + 100 }));
    await hOff.dispatch(makeOperator('SET_MODE', BASE_TIME_MS + 200, 'OFF'));
    const offCmdsBefore = hOff.engine.commandLog().length;

    const offStopBook = await hOff.dispatch(makeBook({ id: 'bk-stop', seq: 2, yesBids: [[77, 10]], noBids: [[20, 10]], executedAtMs: BASE_TIME_MS + 300 }));
    expect(offStopBook.commands).toEqual([]);
    expect(offStopBook.audit.some((a) => a.kind === 'COMMAND_SUPPRESSED')).toBe(true);
    await hOff.dispatch(makeOperator('PAUSE', BASE_TIME_MS + 400));
    await hOff.dispatch(makeOperator('STOP', BASE_TIME_MS + 500));
    expect(hOff.engine.commandLog()).toHaveLength(offCmdsBefore);

    const hDemo = createHarness({
      script: {
        'DEMO-T1-B-1': { fills: [{ qty: 6, priceCents: 80 }], outcome: 'TERMINAL' },
        'DEMO-T1-S-1': { fills: [{ qty: 6, priceCents: 76 }], outcome: 'TERMINAL' },
      },
    });
    await hDemo.dispatch(makeOperator('SET_MODE', BASE_TIME_MS, 'DEMO'));
    const demoReject = await hDemo.dispatch(makeOperator('SET_MODE', BASE_TIME_MS + 50, 'LIVE'));
    expect(demoReject.audit.some((a) => a.kind === 'OPERATOR_REJECTED' && a.reason === 'DEMO_ISOLATION')).toBe(true);
    expect(hDemo.engine.state().mode).toBe('DEMO');

    await hDemo.dispatch(makeBook({ yesBids: [[79, 10]], noBids: [[20, 10]], executedAtMs: BASE_TIME_MS + 100 }));
    await hDemo.dispatch(makeTrade({ seq: 1, priceCents: 79, executedAtMs: BASE_TIME_MS + 100 }));
    const demoBuy = await hDemo.dispatch(makeTrade({ seq: 2, priceCents: 80, executedAtMs: BASE_TIME_MS + 200 }));
    expect(demoBuy.commands).toEqual([
      {
        type: 'PLACE_ORDER',
        commandId: 'cmd-1',
        target: 'DEMO',
        orderId: 'DEMO-T1-B-1',
        ticker: 'T1',
        gameId: 'G1',
        side: 'BUY',
        tif: 'IOC',
        limitPriceCents: 80,
        qty: 6,
      },
    ]);
    const demoSell = await hDemo.dispatch(makeBook({ id: 'bk-demo-stop', seq: 2, yesBids: [[78, 10]], noBids: [[20, 10]], executedAtMs: BASE_TIME_MS + 300 }));
    expect(demoSell.commands).toEqual([
      {
        type: 'PLACE_ORDER',
        commandId: 'cmd-2',
        target: 'DEMO',
        orderId: 'DEMO-T1-S-1',
        ticker: 'T1',
        gameId: 'G1',
        side: 'SELL',
        tif: 'IOC',
        limitPriceCents: 76,
        qty: 6,
      },
    ]);
    expect(hDemo.engine.state().demo.ledger.positions['T1']).toBeUndefined();
    expect(hDemo.engine.state().production.ledger.cashCents).toBe(50_000);
    expect(hDemo.engine.state().production.ledger.filledBuysToday).toBe(0);
    expect(hDemo.engine.commandLog().every((c) => c.target === 'DEMO')).toBe(true);

    const hStop = createHarness({
      script: {
        'T1-B-1': { fills: [{ qty: 6, priceCents: 80 }], outcome: 'TERMINAL' },
      },
    });
    await hStop.dispatch(makeBook({ yesBids: [[79, 10]], noBids: [[20, 10]], executedAtMs: BASE_TIME_MS }));
    await hStop.dispatch(makeTrade({ seq: 1, priceCents: 79, executedAtMs: BASE_TIME_MS }));
    await hStop.dispatch(makeTrade({ seq: 2, priceCents: 80, executedAtMs: BASE_TIME_MS + 100 }));
    const s = hStop.engine.state();
    s.production.ledger = reserveBuy(s.production.ledger, {
      orderId: 'T2-B-1',
      ticker: 'T2',
      gameId: 'G2',
      qty: 6,
      limitPriceCents: 80,
      reservationCents: 486,
      entryBook: { id: 'b2', executedAtMs: BASE_TIME_MS, yesBids: [[79, 10]], noBids: [[20, 10]] },
      nowMs: BASE_TIME_MS + 150,
    });
    const hStop2 = createHarness({ startMs: BASE_TIME_MS + 150, state: s });
    const stopRes = await hStop2.dispatch(makeOperator('STOP', BASE_TIME_MS + 200));
    expect(hStop2.engine.state().mode).toBe('STOPPING');
    expect(stopRes.commands).toEqual([
      { type: 'CANCEL_ORDER', commandId: 'cmd-2', target: 'PRODUCTION', orderId: 'T2-B-1', reason: 'STOP' },
    ]);

    const stopBook = await hStop2.dispatch(makeBook({ id: 'bk-s', seq: 2, yesBids: [[70, 10]], noBids: [[20, 10]], executedAtMs: BASE_TIME_MS + 300 }));
    expect(stopBook.commands).toEqual([]);
    expect(stopBook.audit.some((a) => a.kind === 'COMMAND_SUPPRESSED')).toBe(true);

    await hStop2.dispatch(makeBook({ ticker: 'T3', gameId: 'G3', yesBids: [[79, 10]], noBids: [[20, 10]], executedAtMs: BASE_TIME_MS + 400 }));
    await hStop2.dispatch(makeTrade({ ticker: 'T3', gameId: 'G3', seq: 1, priceCents: 79, executedAtMs: BASE_TIME_MS + 400 }));
    const stopBuy = await hStop2.dispatch(makeTrade({ ticker: 'T3', gameId: 'G3', seq: 2, priceCents: 80, executedAtMs: BASE_TIME_MS + 500 }));
    expect(stopBuy.commands).toEqual([]);
    expect(stopBuy.audit.some((a) => a.kind === 'ENTRY_SKIPPED' && a.reason === 'MODE_BLOCKS_BUYS')).toBe(true);
  });

  it('halts at a $25 loss but not $24, and the halt holds through restarts and deposits', async () => {
    // L = $76: loss = 50000 - 40000 - 7600 = 2400 < 2500, no halt
    const safeState = makeBaseState();
    safeState.production.ledger.cashCents = 40_000;
    const hSafe = createHarness({ state: safeState });
    const val76 = await hSafe.dispatch(makeValuation(7_600, BASE_TIME_MS));
    expect(hSafe.engine.state().riskHalted).toBe(false);
    expect(hSafe.engine.state().mode).toBe('LIVE');
    expect(val76.audit.some((a) => a.kind === 'LOSS_EVALUATED')).toBe(true);
    expect(hSafe.engine.snapshot().dailyLoss).toEqual({ lossCents: 2_400, haltAtCents: 2_500 });

    // L = $75: loss = 2500, halts
    const haltState = makeBaseState();
    const hSetup = createHarness({
      script: {
        'T1-B-1': { fills: [{ qty: 6, priceCents: 80 }], outcome: 'TERMINAL' },
        'T2-B-1': { fills: [{ qty: 6, priceCents: 80 }], outcome: 'TERMINAL' },
        'T2-S-1': { fills: [{ qty: 6, priceCents: 75 }], outcome: 'TERMINAL' },
      },
    });
    await hSetup.dispatch(makeBook({ ticker: 'T1', gameId: 'G1', yesBids: [[79, 10]], noBids: [[20, 10]], executedAtMs: BASE_TIME_MS }));
    await hSetup.dispatch(makeTrade({ ticker: 'T1', gameId: 'G1', seq: 1, priceCents: 79, executedAtMs: BASE_TIME_MS }));
    await hSetup.dispatch(makeTrade({ ticker: 'T1', gameId: 'G1', seq: 2, priceCents: 80, executedAtMs: BASE_TIME_MS + 50 }));

    await hSetup.dispatch(makeBook({ ticker: 'T2', gameId: 'G2', yesBids: [[79, 10]], noBids: [[20, 10]], executedAtMs: BASE_TIME_MS + 100 }));
    await hSetup.dispatch(makeTrade({ ticker: 'T2', gameId: 'G2', seq: 1, priceCents: 79, executedAtMs: BASE_TIME_MS + 100 }));
    await hSetup.dispatch(makeTrade({ ticker: 'T2', gameId: 'G2', seq: 2, priceCents: 80, executedAtMs: BASE_TIME_MS + 150 }));

    await hSetup.dispatch(makeBook({ ticker: 'T3', gameId: 'G3', yesBids: [[79, 10]], noBids: [[20, 10]], executedAtMs: BASE_TIME_MS + 200 }));
    await hSetup.dispatch(makeTrade({ ticker: 'T3', gameId: 'G3', seq: 1, priceCents: 79, executedAtMs: BASE_TIME_MS + 200 }));
    await hSetup.dispatch(makeTrade({ ticker: 'T3', gameId: 'G3', seq: 2, priceCents: 80, executedAtMs: BASE_TIME_MS + 250 }));

    // C = $400, as in the brief
    const seeded = hSetup.engine.state();
    seeded.production.ledger.cashCents = 40_000;
    const hHalt = createHarness({
      startMs: BASE_TIME_MS + 300,
      state: seeded,
      script: {
        'T2-S-1': { fills: [{ qty: 6, priceCents: 75 }], outcome: 'TERMINAL' },
      },
    });

    const val75 = await hHalt.dispatch(makeValuation(7_500, BASE_TIME_MS + 300));
    expect(hHalt.engine.state().riskHalted).toBe(true);
    expect(hHalt.engine.state().mode).toBe('EXIT_ONLY');
    expect(val75.audit.some((a) => a.kind === 'RISK_HALTED')).toBe(true);
    expect(val75.commands).toEqual([
      { type: 'CANCEL_ORDER', commandId: 'cmd-4', target: 'PRODUCTION', orderId: 'T3-B-1', reason: 'RISK_HALTED' },
    ]);
    await hHalt.dispatch(makeOutcome('T3-B-1', 'TERMINAL', BASE_TIME_MS + 350));

    const t1Hold = await hHalt.dispatch(makeBook({ ticker: 'T1', gameId: 'G1', seq: 2, yesBids: [[79, 10]], noBids: [[20, 10]], executedAtMs: BASE_TIME_MS + 400 }));
    expect(t1Hold.commands).toEqual([]);
    expect(hHalt.engine.state().production.ledger.positions['T1']?.ownedQty).toBe(6);

    const t2Sell = await hHalt.dispatch(makeBook({ ticker: 'T2', gameId: 'G2', seq: 2, yesBids: [[77, 10]], noBids: [[20, 10]], executedAtMs: BASE_TIME_MS + 500 }));
    expect(t2Sell.commands).toEqual([
      {
        type: 'PLACE_ORDER',
        commandId: 'cmd-5',
        target: 'PRODUCTION',
        orderId: 'T2-S-1',
        ticker: 'T2',
        gameId: 'G2',
        side: 'SELL',
        tif: 'IOC',
        limitPriceCents: 75,
        qty: 6,
      },
    ]);
    expect(hHalt.engine.state().production.ledger.positions['T2']).toBeUndefined();

    const hHalt2 = createHarness({ startMs: BASE_TIME_MS + 600, state: loadState(saveState(hHalt.engine.state()), BASE_TIME_MS + 600) });
    await hHalt2.dispatch(makeOperator('RESUME', BASE_TIME_MS + 600));
    expect(hHalt2.engine.state().riskHalted).toBe(true);
    expect(hHalt2.engine.state().recoveryHold).toBe(false);
    expect(hHalt2.engine.state().mode).toBe('EXIT_ONLY');
    const setLive = await hHalt2.dispatch(makeOperator('SET_MODE', BASE_TIME_MS + 650, 'LIVE'));
    expect(setLive.audit.some((a) => a.kind === 'OPERATOR_REJECTED' && a.reason === 'RISK_HALTED')).toBe(true);

    const haltedBuyState = makeBaseState(undefined, BASE_TIME_MS, { mode: 'LIVE', riskHalted: true });
    const hHaltedBuy = createHarness({ state: haltedBuyState });
    await hHaltedBuy.dispatch(makeBook({ ticker: 'T4', gameId: 'G4', yesBids: [[79, 10]], noBids: [[20, 10]], executedAtMs: BASE_TIME_MS }));
    await hHaltedBuy.dispatch(makeTrade({ ticker: 'T4', gameId: 'G4', seq: 1, priceCents: 79, executedAtMs: BASE_TIME_MS }));
    const skipped = await hHaltedBuy.dispatch(makeTrade({ ticker: 'T4', gameId: 'G4', seq: 2, priceCents: 80, executedAtMs: BASE_TIME_MS + 100 }));
    expect(skipped.commands).toEqual([]);
    expect(skipped.audit.some((a) => a.kind === 'ENTRY_SKIPPED' && a.reason === 'RISK_HALTED')).toBe(true);

    const allocState = makeBaseState();
    allocState.production.ledger.cashCents = 40_000;
    const hAlloc = createHarness({ state: allocState });
    await hAlloc.dispatch(makeAllocation(10_000, BASE_TIME_MS));
    expect(hAlloc.engine.state().production.ledger.cashCents).toBe(50_000);
    expect(hAlloc.engine.state().production.ledger.externalFlowsCents).toBe(10_000);
    await hAlloc.dispatch(makeValuation(7_500, BASE_TIME_MS + 100));
    expect(hAlloc.engine.state().riskHalted).toBe(true);
    expect(hAlloc.engine.state().mode).toBe('EXIT_ONLY');
    expect(hAlloc.engine.snapshot().dailyLoss.lossCents).toBe(2_500);

    for (const keptMode of ['OFF', 'DEMO', 'STOPPING'] as const) {
      const mState = makeBaseState(undefined, BASE_TIME_MS, { mode: keptMode });
      mState.production.ledger.cashCents = 40_000;
      const hm = createHarness({ state: mState });
      await hm.dispatch(makeValuation(7_500, BASE_TIME_MS));
      expect(hm.engine.state().riskHalted).toBe(true);
      expect(hm.engine.state().mode).toBe(keptMode);
      expect(hm.adapter.submitted).toEqual([]);
    }
  });

  it('a halted engine cannot regain write access through SET_MODE', async () => {
    for (const startMode of ['OFF', 'STOPPING'] as const) {
      const state = makeBaseState(undefined, BASE_TIME_MS, { mode: startMode, riskHalted: true });
      const h = createHarness({ state });

      for (const forbiddenTarget of ['EXIT_ONLY', 'LIVE', 'DEMO'] as const) {
        const res = await h.dispatch(makeOperator('SET_MODE', BASE_TIME_MS + 10, forbiddenTarget));
        expect(res.audit.some((a) => a.kind === 'OPERATOR_REJECTED' && a.reason === 'RISK_HALTED')).toBe(true);
        expect(h.engine.state().mode).toBe(startMode);
      }

      const noopRes = await h.dispatch(makeOperator('SET_MODE', BASE_TIME_MS + 20, startMode));
      expect(noopRes.audit.some((a) => a.kind === 'OPERATOR_REJECTED')).toBe(false);
      expect(h.engine.state().mode).toBe(startMode);
    }

    const hStop = createHarness({ state: makeBaseState(undefined, BASE_TIME_MS, { mode: 'STOPPING', riskHalted: true }) });
    const toOff = await hStop.dispatch(makeOperator('SET_MODE', BASE_TIME_MS + 30, 'OFF'));
    expect(toOff.audit.some((a) => a.kind === 'MODE_CHANGED')).toBe(true);
    expect(hStop.engine.state().mode).toBe('OFF');

    const toStopping = await hStop.dispatch(makeOperator('SET_MODE', BASE_TIME_MS + 40, 'STOPPING'));
    expect(toStopping.audit.some((a) => a.kind === 'OPERATOR_REJECTED' && a.reason === 'RISK_HALTED')).toBe(true);
    expect(hStop.engine.state().mode).toBe('OFF');
  });

  it('blocks live-to-demo abandonment and reconciles STOPPING to OFF when open orders finish', async () => {
    const h = createHarness({
      script: {
        'T1-B-1': { fills: [{ qty: 6, priceCents: 80 }], outcome: 'TERMINAL' },
      },
    });

    await h.dispatch(makeBook({ yesBids: [[79, 10]], noBids: [[20, 10]], executedAtMs: BASE_TIME_MS }));
    await h.dispatch(makeTrade({ seq: 1, priceCents: 79, executedAtMs: BASE_TIME_MS }));
    await h.dispatch(makeTrade({ seq: 2, priceCents: 80, executedAtMs: BASE_TIME_MS + 100 }));

    // rejected while holding live position
    const demoFromLive = await h.dispatch(makeOperator('SET_MODE', BASE_TIME_MS + 150, 'DEMO'));
    expect(demoFromLive.audit.some((a) => a.kind === 'OPERATOR_REJECTED' && a.reason === 'ACTIVE_PRODUCTION_STATE')).toBe(true);
    expect(h.engine.state().mode).toBe('LIVE');

    // also rejected from OFF while live holdings remain
    await h.dispatch(makeOperator('SET_MODE', BASE_TIME_MS + 200, 'OFF'));
    const demoFromOff = await h.dispatch(makeOperator('SET_MODE', BASE_TIME_MS + 250, 'DEMO'));
    expect(demoFromOff.audit.some((a) => a.kind === 'OPERATOR_REJECTED' && a.reason === 'ACTIVE_PRODUCTION_STATE')).toBe(true);
    expect(h.engine.state().mode).toBe('OFF');

    // STOP -> STOPPING -> TERMINAL outcome -> reconciled OFF
    const state = makeBaseState(undefined, BASE_TIME_MS, { mode: 'LIVE' });
    state.production.ledger = reserveBuy(state.production.ledger, {
      orderId: 'T2-B-1',
      ticker: 'T2',
      gameId: 'G2',
      qty: 6,
      limitPriceCents: 80,
      reservationCents: 486,
      entryBook: { id: 'b2', executedAtMs: BASE_TIME_MS, yesBids: [[79, 10]], noBids: [[20, 10]] },
      nowMs: BASE_TIME_MS,
    });
    const hStop = createHarness({ state });
    const stopCmd = await hStop.dispatch(makeOperator('STOP', BASE_TIME_MS + 100));
    expect(stopCmd.commands).toHaveLength(1);
    expect(hStop.engine.state().mode).toBe('STOPPING');

    const termRes = await hStop.dispatch(makeOutcome('T2-B-1', 'TERMINAL', BASE_TIME_MS + 200));
    expect(hStop.engine.state().mode).toBe('OFF');
    expect(
      termRes.audit.some(
        (a) =>
          a.kind === 'MODE_CHANGED' &&
          a.reason === 'RECONCILED' &&
          a.detail?.from === 'STOPPING' &&
          a.detail?.to === 'OFF',
      ),
    ).toBe(true);

    // after reconciliation with no live holdings or open orders, switching to DEMO is allowed
    await hStop.dispatch(makeOperator('SET_MODE', BASE_TIME_MS + 300, 'DEMO'));
    expect(hStop.engine.state().mode).toBe('DEMO');
  });
});
