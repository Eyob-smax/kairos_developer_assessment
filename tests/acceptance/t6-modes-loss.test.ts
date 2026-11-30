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

describe('T6: modes, operator actions, write isolation, and permanent loss halt', () => {
  it('R-MODE-3, R-MODE-7: PAUSE from all five modes and repeated PAUSE in EXIT_ONLY emits no duplicate cancels', async () => {
    const modes: Mode[] = ['LIVE', 'EXIT_ONLY', 'OFF', 'DEMO', 'STOPPING'];

    for (const startMode of modes) {
      const state = makeBaseState(undefined, BASE_TIME_MS, { mode: startMode });
      // Seed an open production BUY order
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
        // Repeated PAUSE in EXIT_ONLY emits no duplicate cancels
        const res2 = await h.dispatch(makeOperator('PAUSE', BASE_TIME_MS + 200));
        expect(h.engine.state().mode).toBe('EXIT_ONLY');
        expect(res2.commands).toEqual([]);
      } else if (startMode === 'EXIT_ONLY') {
        expect(h.engine.state().mode).toBe('EXIT_ONLY');
        // Uncancelled open BUY gets cancelled once; second PAUSE emits nothing
        expect(res1.commands).toHaveLength(1);
        expect(res1.commands[0]?.type).toBe('CANCEL_ORDER');
        const res2 = await h.dispatch(makeOperator('PAUSE', BASE_TIME_MS + 200));
        expect(res2.commands).toEqual([]);
      } else {
        // OFF, DEMO, STOPPING unchanged and emit zero cancels
        expect(h.engine.state().mode).toBe(startMode);
        expect(res1.commands).toEqual([]);
      }
    }
  });

  it('R-MODE-1, R-MODE-2, R-MODE-4, R-MODE-6: OFF and DEMO emit zero PRODUCTION commands; STOPPING emits only CANCEL_ORDER for existing orders', async () => {
    // OFF: no production commands (even with latched position or STOP/PAUSE)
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

    // Book that triggers stop -> latched, but sell is suppressed in OFF
    const offStopBook = await hOff.dispatch(makeBook({ id: 'bk-stop', seq: 2, yesBids: [[77, 10]], noBids: [[20, 10]], executedAtMs: BASE_TIME_MS + 300 }));
    expect(offStopBook.commands).toEqual([]);
    expect(offStopBook.audit.some((a) => a.kind === 'COMMAND_SUPPRESSED')).toBe(true);
    await hOff.dispatch(makeOperator('PAUSE', BASE_TIME_MS + 400));
    await hOff.dispatch(makeOperator('STOP', BASE_TIME_MS + 500));
    expect(hOff.engine.commandLog()).toHaveLength(offCmdsBefore);

    // DEMO: isolated ledger + DEMO- prefixed ids, zero PRODUCTION commands, DEMO->LIVE rejected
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
    // Production ledger untouched, zero PRODUCTION commands ever emitted
    expect(hDemo.engine.state().production.ledger.cashCents).toBe(50_000);
    expect(hDemo.engine.state().production.ledger.filledBuysToday).toBe(0);
    expect(hDemo.engine.commandLog().every((c) => c.target === 'DEMO')).toBe(true);

    // STOPPING: emits CANCEL_ORDER for existing open production orders only, never buys or sells
    const hStop = createHarness({
      script: {
        'T1-B-1': { fills: [{ qty: 6, priceCents: 80 }], outcome: 'TERMINAL' },
      },
    });
    await hStop.dispatch(makeBook({ yesBids: [[79, 10]], noBids: [[20, 10]], executedAtMs: BASE_TIME_MS }));
    await hStop.dispatch(makeTrade({ seq: 1, priceCents: 79, executedAtMs: BASE_TIME_MS }));
    await hStop.dispatch(makeTrade({ seq: 2, priceCents: 80, executedAtMs: BASE_TIME_MS + 100 }));
    // Seed an open pending order on T2 so STOP has an existing order to cancel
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

    // In STOPPING, latched stop does not sell and new crossing does not buy
    const stopBook = await hStop2.dispatch(makeBook({ id: 'bk-s', seq: 2, yesBids: [[70, 10]], noBids: [[20, 10]], executedAtMs: BASE_TIME_MS + 300 }));
    expect(stopBook.commands).toEqual([]);
    expect(stopBook.audit.some((a) => a.kind === 'COMMAND_SUPPRESSED')).toBe(true);

    await hStop2.dispatch(makeBook({ ticker: 'T3', gameId: 'G3', yesBids: [[79, 10]], noBids: [[20, 10]], executedAtMs: BASE_TIME_MS + 400 }));
    await hStop2.dispatch(makeTrade({ ticker: 'T3', gameId: 'G3', seq: 1, priceCents: 79, executedAtMs: BASE_TIME_MS + 400 }));
    const stopBuy = await hStop2.dispatch(makeTrade({ ticker: 'T3', gameId: 'G3', seq: 2, priceCents: 80, executedAtMs: BASE_TIME_MS + 500 }));
    expect(stopBuy.commands).toEqual([]);
    expect(stopBuy.audit.some((a) => a.kind === 'ENTRY_SKIPPED' && a.reason === 'MODE_BLOCKS_BUYS')).toBe(true);
  });

  it('R-LOSS-1..3, R-MODE-5, R-MODE-6: E0=$500, F=$0, C=$400: L=$75 halts (equality) & L=$76 does not; blocks buys, keeps latched exits selling, ignores untriggered positions, survives save/load/RESUME, and $100 ALLOCATION does not hide loss', async () => {
    // 1) L = $76 (7600c) -> loss = 50000 - 40000 - 7600 = 2400 < 2500 -> NO halt
    const safeState = makeBaseState();
    safeState.production.ledger.cashCents = 40_000;
    const hSafe = createHarness({ state: safeState });
    const val76 = await hSafe.dispatch(makeValuation(7_600, BASE_TIME_MS));
    expect(hSafe.engine.state().riskHalted).toBe(false);
    expect(hSafe.engine.state().mode).toBe('LIVE');
    expect(val76.audit.some((a) => a.kind === 'LOSS_EVALUATED')).toBe(true);
    expect(hSafe.engine.snapshot().dailyLoss).toEqual({ lossCents: 2_400, haltAtCents: 2_500 });

    // 2) L = $75 (7500c) -> loss = 2500 >= 2500 -> HALT (LIVE -> EXIT_ONLY)
    // Include one untriggered position (T1), one latched position (T2), and one open BUY (T3)
    const haltState = makeBaseState();
    // Build T1 (untriggered) and T2 (latched) via realistic ledger reserve/fill/outcome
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

    // Open unscripted PENDING buy on T3
    await hSetup.dispatch(makeBook({ ticker: 'T3', gameId: 'G3', yesBids: [[79, 10]], noBids: [[20, 10]], executedAtMs: BASE_TIME_MS + 200 }));
    await hSetup.dispatch(makeTrade({ ticker: 'T3', gameId: 'G3', seq: 1, priceCents: 79, executedAtMs: BASE_TIME_MS + 200 }));
    await hSetup.dispatch(makeTrade({ ticker: 'T3', gameId: 'G3', seq: 2, priceCents: 80, executedAtMs: BASE_TIME_MS + 250 }));

    // Adjust cash to $400 (40000c) for exact brief check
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
    // Open BUY on T3 cancelled when entering EXIT_ONLY
    expect(val75.commands).toEqual([
      { type: 'CANCEL_ORDER', commandId: 'cmd-4', target: 'PRODUCTION', orderId: 'T3-B-1', reason: 'RISK_HALTED' },
    ]);
    await hHalt.dispatch(makeOutcome('T3-B-1', 'TERMINAL', BASE_TIME_MS + 350));

    // Untriggered position T1 at fresh YES 79 book is NOT sold
    const t1Hold = await hHalt.dispatch(makeBook({ ticker: 'T1', gameId: 'G1', seq: 2, yesBids: [[79, 10]], noBids: [[20, 10]], executedAtMs: BASE_TIME_MS + 400 }));
    expect(t1Hold.commands).toEqual([]);
    expect(hHalt.engine.state().production.ledger.positions['T1']?.ownedQty).toBe(6);

    // Latched stop on T2 DOES sell in EXIT_ONLY despite riskHalted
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

    // Save -> Load -> RESUME: riskHalted survives, EXIT_ONLY stays EXIT_ONLY, SET_MODE LIVE rejected
    const hHalt2 = createHarness({ startMs: BASE_TIME_MS + 600, state: loadState(saveState(hHalt.engine.state()), BASE_TIME_MS + 600) });
    await hHalt2.dispatch(makeOperator('RESUME', BASE_TIME_MS + 600));
    expect(hHalt2.engine.state().riskHalted).toBe(true);
    expect(hHalt2.engine.state().recoveryHold).toBe(false);
    expect(hHalt2.engine.state().mode).toBe('EXIT_ONLY');
    const setLive = await hHalt2.dispatch(makeOperator('SET_MODE', BASE_TIME_MS + 650, 'LIVE'));
    expect(setLive.audit.some((a) => a.kind === 'OPERATOR_REJECTED' && a.reason === 'RISK_HALTED')).toBe(true);

    // Even if mode were EXIT_ONLY or forced check, RISK_HALTED blocks new buys (test direct riskHalted flag while LIVE)
    const haltedBuyState = makeBaseState(undefined, BASE_TIME_MS, { mode: 'LIVE', riskHalted: true });
    const hHaltedBuy = createHarness({ state: haltedBuyState });
    await hHaltedBuy.dispatch(makeBook({ ticker: 'T4', gameId: 'G4', yesBids: [[79, 10]], noBids: [[20, 10]], executedAtMs: BASE_TIME_MS }));
    await hHaltedBuy.dispatch(makeTrade({ ticker: 'T4', gameId: 'G4', seq: 1, priceCents: 79, executedAtMs: BASE_TIME_MS }));
    const skipped = await hHaltedBuy.dispatch(makeTrade({ ticker: 'T4', gameId: 'G4', seq: 2, priceCents: 80, executedAtMs: BASE_TIME_MS + 100 }));
    expect(skipped.commands).toEqual([]);
    expect(skipped.audit.some((a) => a.kind === 'ENTRY_SKIPPED' && a.reason === 'RISK_HALTED')).toBe(true);

    // 3) $100 ALLOCATION (+10000c) with matching cash increase (C = 40000 -> 50000) does not hide loss (still halts at L=$75)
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

    // 4) OFF, DEMO, STOPPING keep their mode when loss halts and gain no write permission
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

  it('R-MODE-6a: while riskHalted, SET_MODE from OFF or STOPPING to EXIT_ONLY/LIVE/STOPPING is rejected RISK_HALTED; OFF and same-mode no-op are allowed', async () => {
    for (const startMode of ['OFF', 'STOPPING'] as const) {
      const state = makeBaseState(undefined, BASE_TIME_MS, { mode: startMode, riskHalted: true });
      const h = createHarness({ state });

      for (const forbiddenTarget of ['EXIT_ONLY', 'LIVE', 'DEMO'] as const) {
        const res = await h.dispatch(makeOperator('SET_MODE', BASE_TIME_MS + 10, forbiddenTarget));
        expect(res.audit.some((a) => a.kind === 'OPERATOR_REJECTED' && a.reason === 'RISK_HALTED')).toBe(true);
        expect(h.engine.state().mode).toBe(startMode);
      }

      // Same-mode SET_MODE is a no-op (not rejected)
      const noopRes = await h.dispatch(makeOperator('SET_MODE', BASE_TIME_MS + 20, startMode));
      expect(noopRes.audit.some((a) => a.kind === 'OPERATOR_REJECTED')).toBe(false);
      expect(h.engine.state().mode).toBe(startMode);
    }

    // From STOPPING (halted), SET_MODE OFF is allowed; from OFF (halted), SET_MODE STOPPING is rejected
    const hStop = createHarness({ state: makeBaseState(undefined, BASE_TIME_MS, { mode: 'STOPPING', riskHalted: true }) });
    const toOff = await hStop.dispatch(makeOperator('SET_MODE', BASE_TIME_MS + 30, 'OFF'));
    expect(toOff.audit.some((a) => a.kind === 'MODE_CHANGED')).toBe(true);
    expect(hStop.engine.state().mode).toBe('OFF');

    const toStopping = await hStop.dispatch(makeOperator('SET_MODE', BASE_TIME_MS + 40, 'STOPPING'));
    expect(toStopping.audit.some((a) => a.kind === 'OPERATOR_REJECTED' && a.reason === 'RISK_HALTED')).toBe(true);
    expect(hStop.engine.state().mode).toBe('OFF');
  });
});
