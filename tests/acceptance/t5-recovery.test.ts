import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadState, loadStateFromFile, saveState, saveStateToFile } from '../../src/persistence.js';
import {
  BASE_TIME_MS,
  createHarness,
  makeBook,
  makeFill,
  makeOperator,
  makeOutcome,
  makeTrade,
} from '../helpers.js';

describe('T5 unknown outcomes and restart', () => {
  it('an UNKNOWN buy survives a restart without resending, and reconciles once', async () => {
    const h1 = createHarness({
      script: {
        'T1-B-1': { fills: [], outcome: 'UNKNOWN' },
      },
    });

    await h1.dispatch(makeBook({ ticker: 'T1', gameId: 'G1', yesBids: [[79, 10]], noBids: [[20, 10]], executedAtMs: BASE_TIME_MS }));
    await h1.dispatch(makeTrade({ ticker: 'T1', gameId: 'G1', seq: 1, priceCents: 79, executedAtMs: BASE_TIME_MS }));
    await h1.dispatch(makeTrade({ ticker: 'T1', gameId: 'G1', seq: 2, priceCents: 80, executedAtMs: BASE_TIME_MS + 100 }));

    expect(h1.engine.state().production.ledger.orders['T1-B-1']?.status).toBe('UNKNOWN');
    expect(h1.engine.snapshot().cash).toEqual({ cashCents: 50_000, reservedCents: 486, freeCashCents: 49_514 });
    expect(h1.engine.snapshot().quota).toEqual({ filledBuysToday: 0, pendingEntrySlots: 1, max: 100 });
    expect(h1.engine.snapshot().exposure.totalCents).toBe(486);

    const dir = mkdtempSync(join(tmpdir(), 'kairos-t5-'));
    try {
      const filePath = join(dir, 'state.json');
      saveStateToFile(filePath, h1.engine.state());
      const reloadAtMs = BASE_TIME_MS + 1_000;
      const loaded = loadStateFromFile(filePath, reloadAtMs);
      expect(loaded.recoveryHold).toBe(true);
      expect(loaded.audit.at(-1)?.kind).toBe('STATE_LOADED');
      expect(loaded.audit.at(-1)?.atMs).toBe(reloadAtMs);

      const h2 = createHarness({ startMs: BASE_TIME_MS + 1_000, state: loaded });
      expect(h2.adapter.submitted).toEqual([]);
      expect(h2.engine.snapshot().recoveryHold).toBe(true);
      expect(h2.engine.snapshot().cash).toEqual({ cashCents: 50_000, reservedCents: 486, freeCashCents: 49_514 });
      expect(h2.engine.snapshot().quota).toEqual({ filledBuysToday: 0, pendingEntrySlots: 1, max: 100 });
      expect(h2.engine.snapshot().exposure.totalCents).toBe(486);

      await h2.dispatch(makeBook({ ticker: 'T2', gameId: 'G2', yesBids: [[79, 10]], noBids: [[20, 10]], executedAtMs: BASE_TIME_MS + 1_000 }));
      await h2.dispatch(makeTrade({ ticker: 'T2', gameId: 'G2', seq: 1, priceCents: 79, executedAtMs: BASE_TIME_MS + 1_000 }));
      const holdSkip = await h2.dispatch(makeTrade({ ticker: 'T2', gameId: 'G2', seq: 2, priceCents: 80, executedAtMs: BASE_TIME_MS + 1_100 }));
      expect(holdSkip.commands).toEqual([]);
      expect(holdSkip.audit.some((a) => a.kind === 'ENTRY_SKIPPED' && a.reason === 'RECOVERY_HOLD')).toBe(true);

      await h2.dispatch(makeOperator('RESUME', BASE_TIME_MS + 1_200));
      expect(h2.engine.snapshot().recoveryHold).toBe(false);
      await h2.dispatch(makeBook({ ticker: 'T1', gameId: 'G1', seq: 2, yesBids: [[79, 10]], noBids: [[20, 10]], executedAtMs: BASE_TIME_MS + 1_200 }));
      await h2.dispatch(makeTrade({ ticker: 'T1', gameId: 'G1', seq: 3, priceCents: 79, executedAtMs: BASE_TIME_MS + 1_200 }));
      await h2.dispatch(makeTrade({ ticker: 'T1', gameId: 'G1', seq: 4, priceCents: 80, executedAtMs: BASE_TIME_MS + 1_300 }));
      expect(h2.adapter.submitted).toEqual([]);

      const fillRes = await h2.dispatch(
        makeFill({ fillId: 'rec-f1', orderId: 'T1-B-1', side: 'BUY', qty: 4, priceCents: 80, executedAtMs: BASE_TIME_MS + 1_400 }),
      );
      expect(fillRes.audit.some((a) => a.kind === 'FILL_APPLIED')).toBe(true);
      const termRes = await h2.dispatch(makeOutcome('T1-B-1', 'TERMINAL', BASE_TIME_MS + 1_500));
      expect(termRes.audit.some((a) => a.kind === 'OUTCOME_APPLIED')).toBe(true);

      const postRec = h2.engine.state();
      expect(postRec.production.ledger.positions['T1']?.ownedQty).toBe(4);
      expect(postRec.production.ledger.filledBuysToday).toBe(1);
      expect(h2.engine.snapshot().cash).toEqual({
        cashCents: 50_000 - (4 * 80 + 4),
        reservedCents: 0,
        freeCashCents: 50_000 - 324,
      });

      const beforeReplay = h2.engine.state();
      const dupFill = await h2.dispatch(
        makeFill({ fillId: 'rec-f1', orderId: 'T1-B-1', side: 'BUY', qty: 4, priceCents: 80, executedAtMs: BASE_TIME_MS + 1_600 }),
      );
      expect(dupFill.audit.some((a) => a.kind === 'FILL_IGNORED' && a.reason === 'DUPLICATE_FILL')).toBe(true);
      expect(h2.engine.state().production.ledger).toEqual(beforeReplay.production.ledger);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('an UNKNOWN sell blocks further sells, also after a restart', async () => {
    const h1 = createHarness({
      script: {
        'T1-B-1': { fills: [{ qty: 6, priceCents: 80 }], outcome: 'TERMINAL' },
        'T1-S-1': { fills: [], outcome: 'UNKNOWN' },
      },
    });

    await h1.dispatch(makeBook({ id: 'bk-1', yesBids: [[79, 10]], noBids: [[20, 10]], executedAtMs: BASE_TIME_MS }));
    await h1.dispatch(makeTrade({ seq: 1, priceCents: 79, executedAtMs: BASE_TIME_MS }));
    await h1.dispatch(makeTrade({ seq: 2, priceCents: 80, executedAtMs: BASE_TIME_MS + 100 }));

    const sell1 = await h1.dispatch(
      makeBook({ id: 'bk-stop', seq: 2, yesBids: [[78, 10]], noBids: [[20, 10]], executedAtMs: BASE_TIME_MS + 500 }),
    );
    expect(sell1.commands).toHaveLength(1);
    expect(h1.engine.state().production.ledger.orders['T1-S-1']?.status).toBe('UNKNOWN');
    expect(h1.engine.state().production.ledger.positions['T1']?.exitState).toBe('BLOCKED_UNKNOWN_ORDER');

    const blockedBook = await h1.dispatch(
      makeBook({ id: 'bk-2', seq: 3, yesBids: [[75, 10]], noBids: [[20, 10]], executedAtMs: BASE_TIME_MS + 3_000 }),
    );
    expect(blockedBook.commands).toEqual([]);
    expect(blockedBook.audit.some((a) => a.kind === 'EXIT_BLOCKED' && a.reason === 'EXIT_BLOCKED_UNKNOWN_ORDER')).toBe(true);

    const loaded = loadState(saveState(h1.engine.state()), BASE_TIME_MS + 3_500);
    const h2 = createHarness({
      startMs: BASE_TIME_MS + 3_500,
      state: loaded,
      script: {
        'T1-S-2': { fills: [{ qty: 6, priceCents: 74 }], outcome: 'TERMINAL' },
      },
    });
    await h2.dispatch(makeOperator('RESUME', BASE_TIME_MS + 3_500));
    const afterReloadBook = await h2.dispatch(
      makeBook({ id: 'bk-3', seq: 4, yesBids: [[74, 10]], noBids: [[20, 10]], executedAtMs: BASE_TIME_MS + 4_000 }),
    );
    expect(afterReloadBook.commands).toEqual([]);
    expect(afterReloadBook.audit.some((a) => a.kind === 'EXIT_BLOCKED' && a.reason === 'EXIT_BLOCKED_UNKNOWN_ORDER')).toBe(true);
    expect(h2.adapter.submitted).toEqual([]);

    await h2.dispatch(makeOutcome('T1-S-1', 'TERMINAL', BASE_TIME_MS + 4_100));
    const retrySell = await h2.dispatch(
      makeBook({ id: 'bk-4', seq: 5, yesBids: [[76, 10]], noBids: [[20, 10]], executedAtMs: BASE_TIME_MS + 6_100 }),
    );
    expect(retrySell.commands).toHaveLength(1);
    expect(retrySell.commands[0]).toMatchObject({ type: 'PLACE_ORDER', orderId: 'T1-S-2', side: 'SELL', qty: 6, limitPriceCents: 74 });
    expect(h2.engine.state().production.ledger.positions['T1']).toBeUndefined();
  });

  it('refuses to load a malformed state file', () => {
    expect(() => loadState('not-json', BASE_TIME_MS)).toThrow();
    expect(() => loadState(JSON.stringify({ schemaVersion: 2 }), BASE_TIME_MS)).toThrow(/schemaVersion/i);

    const h = createHarness();
    const valid = JSON.parse(saveState(h.engine.state())) as Record<string, unknown>;

    const badCash = structuredClone(valid) as { production: { ledger: { cashCents: unknown } } };
    badCash.production.ledger.cashCents = 500.5;
    expect(() => loadState(JSON.stringify(badCash), BASE_TIME_MS)).toThrow(/production\.ledger\.cashCents/);

    const badProcessedEvents = structuredClone(valid) as { demo: { ledger: { processedEventIds: unknown } } };
    badProcessedEvents.demo.ledger.processedEventIds = 'not-array';
    expect(() => loadState(JSON.stringify(badProcessedEvents), BASE_TIME_MS)).toThrow(/demo\.ledger\.processedEventIds/);

    const badOrders = structuredClone(valid) as { production: { ledger: { orders: unknown } } };
    badOrders.production.ledger.orders = { O1: { orderId: 'O1', qty: 'bad' } };
    expect(() => loadState(JSON.stringify(badOrders), BASE_TIME_MS)).toThrow(/production\.ledger\.orders\.O1/);

    const badPositions = structuredClone(valid) as { production: { ledger: { positions: unknown } } };
    badPositions.production.ledger.positions = { P1: { ticker: 'P1', ownedQty: 1.5 } };
    expect(() => loadState(JSON.stringify(badPositions), BASE_TIME_MS)).toThrow(/production\.ledger\.positions\.P1/);

    const badSignals = structuredClone(valid) as { production: { signals: unknown } };
    badSignals.production.signals = { T1: { ticker: 123 } };
    expect(() => loadState(JSON.stringify(badSignals), BASE_TIME_MS)).toThrow(/production\.signals\.T1/);

    const badBooks = structuredClone(valid) as { production: { books: unknown } };
    badBooks.production.books = { T1: { id: 'b1' } };
    expect(() => loadState(JSON.stringify(badBooks), BASE_TIME_MS)).toThrow(/production\.books\.T1/);
  });

  it('restart clears entry arming while keeping active cooldowns', async () => {
    const h1 = createHarness({
      script: {
        'T2-B-1': { fills: [{ qty: 6, priceCents: 80 }], outcome: 'TERMINAL' },
      },
    });

    // T1 is armed before restart; T2 is in cooldown from an ASK_ABOVE_CAP skip
    await h1.dispatch(makeBook({ id: 'b-t1-1', ticker: 'T1', gameId: 'G1', seq: 1, yesBids: [[79, 10]], noBids: [[20, 10]], executedAtMs: BASE_TIME_MS }));
    await h1.dispatch(makeTrade({ id: 't1-1', ticker: 'T1', gameId: 'G1', seq: 1, priceCents: 79, executedAtMs: BASE_TIME_MS }));
    expect(h1.engine.state().production.signals['T1']?.armedUntilMs).toBe(BASE_TIME_MS + 60_000);

    await h1.dispatch(makeBook({ id: 'b-t2-1', ticker: 'T2', gameId: 'G2', seq: 1, yesBids: [[79, 10]], noBids: [[19, 10]], executedAtMs: BASE_TIME_MS }));
    await h1.dispatch(makeTrade({ id: 't2-1', ticker: 'T2', gameId: 'G2', seq: 1, priceCents: 79, executedAtMs: BASE_TIME_MS }));
    await h1.dispatch(makeTrade({ id: 't2-2', ticker: 'T2', gameId: 'G2', seq: 2, priceCents: 80, executedAtMs: BASE_TIME_MS + 100 }));
    expect(h1.engine.state().production.signals['T2']?.cooldownUntilMs).toBe(BASE_TIME_MS + 60_100);

    const loaded = loadState(saveState(h1.engine.state()), BASE_TIME_MS + 500);
    expect(loaded.production.signals['T1']?.armedUntilMs).toBeNull();
    expect(loaded.production.signals['T2']?.cooldownUntilMs).toBe(BASE_TIME_MS + 60_100);

    const h2 = createHarness({
      startMs: BASE_TIME_MS + 500,
      state: loaded,
      script: {
        'T1-B-1': { fills: [{ qty: 6, priceCents: 80 }], outcome: 'TERMINAL' },
        'T2-B-1': { fills: [{ qty: 6, priceCents: 80 }], outcome: 'TERMINAL' },
      },
    });
    await h2.dispatch(makeOperator('RESUME', BASE_TIME_MS + 500));

    // T1 crossing without a fresh <=79c low after restart does not buy
    await h2.dispatch(makeBook({ id: 'b-t1-2', ticker: 'T1', gameId: 'G1', seq: 2, yesBids: [[79, 10]], noBids: [[20, 10]], executedAtMs: BASE_TIME_MS + 600 }));
    const t1NoBuy = await h2.dispatch(makeTrade({ id: 't1-2', ticker: 'T1', gameId: 'G1', seq: 2, priceCents: 80, executedAtMs: BASE_TIME_MS + 600 }));
    expect(t1NoBuy.commands).toEqual([]);

    // T2 low during persisted cooldown does not arm
    await h2.dispatch(makeBook({ id: 'b-t2-2', ticker: 'T2', gameId: 'G2', seq: 2, yesBids: [[79, 10]], noBids: [[20, 10]], executedAtMs: BASE_TIME_MS + 60_000 }));
    await h2.dispatch(makeTrade({ id: 't2-3', ticker: 'T2', gameId: 'G2', seq: 3, priceCents: 78, executedAtMs: BASE_TIME_MS + 60_000 }));
    const t2CooldownSkip = await h2.dispatch(makeTrade({ id: 't2-4', ticker: 'T2', gameId: 'G2', seq: 4, priceCents: 80, executedAtMs: BASE_TIME_MS + 60_050 }));
    expect(t2CooldownSkip.commands).toEqual([]);

    // T2 after cooldown with fresh low + crossing qualifies
    await h2.dispatch(makeBook({ id: 'b-t2-3', ticker: 'T2', gameId: 'G2', seq: 3, yesBids: [[79, 10]], noBids: [[20, 10]], executedAtMs: BASE_TIME_MS + 60_100 }));
    await h2.dispatch(makeTrade({ id: 't2-5', ticker: 'T2', gameId: 'G2', seq: 5, priceCents: 79, executedAtMs: BASE_TIME_MS + 60_100 }));
    const t2Buy = await h2.dispatch(makeTrade({ id: 't2-6', ticker: 'T2', gameId: 'G2', seq: 6, priceCents: 80, executedAtMs: BASE_TIME_MS + 60_200 }));
    expect(t2Buy.commands).toHaveLength(1);
    expect(t2Buy.commands[0]).toMatchObject({ orderId: 'T2-B-1', qty: 6 });
  });
});
