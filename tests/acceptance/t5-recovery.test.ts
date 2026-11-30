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

describe('T5: UNKNOWN submission, save/load, recoveryHold, reconciliation, and UNKNOWN exit blocking', () => {
  it('R-PERS-1..3, R-LED-5..6, R-MODE-5: UNKNOWN buy survives save/load with obligations retained, no resend, RECOVERY_HOLD blocks other ticker, and reconciliation releases reservation once', async () => {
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

    // Save -> Load -> new Engine (also exercise atomic file save/load)
    const dir = mkdtempSync(join(tmpdir(), 'kairos-t5-'));
    try {
      const filePath = join(dir, 'state.json');
      saveStateToFile(filePath, h1.engine.state());
      const loaded = loadStateFromFile(filePath);
      expect(loaded.recoveryHold).toBe(true);
      expect(loaded.audit.at(-1)?.kind).toBe('STATE_LOADED');

      const h2 = createHarness({ startMs: BASE_TIME_MS + 1_000, state: loaded });
      // No order resent on load
      expect(h2.adapter.submitted).toEqual([]);
      expect(h2.engine.snapshot().recoveryHold).toBe(true);
      expect(h2.engine.snapshot().cash).toEqual({ cashCents: 50_000, reservedCents: 486, freeCashCents: 49_514 });
      expect(h2.engine.snapshot().quota).toEqual({ filledBuysToday: 0, pendingEntrySlots: 1, max: 100 });
      expect(h2.engine.snapshot().exposure.totalCents).toBe(486);

      // Crossing on a different ticker right after load is skipped RECOVERY_HOLD (no silent resume)
      await h2.dispatch(makeBook({ ticker: 'T2', gameId: 'G2', yesBids: [[79, 10]], noBids: [[20, 10]], executedAtMs: BASE_TIME_MS + 1_000 }));
      await h2.dispatch(makeTrade({ ticker: 'T2', gameId: 'G2', seq: 1, priceCents: 79, executedAtMs: BASE_TIME_MS + 1_000 }));
      const holdSkip = await h2.dispatch(makeTrade({ ticker: 'T2', gameId: 'G2', seq: 2, priceCents: 80, executedAtMs: BASE_TIME_MS + 1_100 }));
      expect(holdSkip.commands).toEqual([]);
      expect(holdSkip.audit.some((a) => a.kind === 'ENTRY_SKIPPED' && a.reason === 'RECOVERY_HOLD')).toBe(true);

      // Even after RESUME, no re-entry on T1 while T1-B-1 is UNKNOWN
      await h2.dispatch(makeOperator('RESUME', BASE_TIME_MS + 1_200));
      expect(h2.engine.snapshot().recoveryHold).toBe(false);
      await h2.dispatch(makeBook({ ticker: 'T1', gameId: 'G1', yesBids: [[79, 10]], noBids: [[20, 10]], executedAtMs: BASE_TIME_MS + 1_200 }));
      await h2.dispatch(makeTrade({ ticker: 'T1', gameId: 'G1', seq: 3, priceCents: 79, executedAtMs: BASE_TIME_MS + 1_200 }));
      await h2.dispatch(makeTrade({ ticker: 'T1', gameId: 'G1', seq: 4, priceCents: 80, executedAtMs: BASE_TIME_MS + 1_300 }));
      expect(h2.adapter.submitted).toEqual([]);

      // Reconcile T1-B-1: partial FILL (4 @ 80) + TERMINAL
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

      // Replaying the same FILL changes nothing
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

  it('R-EXIT-7, R-PERS-1: UNKNOWN exit blocks duplicate sells across book events and across save/load until reconciled', async () => {
    const h1 = createHarness({
      script: {
        'T1-B-1': { fills: [{ qty: 6, priceCents: 80 }], outcome: 'TERMINAL' },
        'T1-S-1': { fills: [], outcome: 'UNKNOWN' },
      },
    });

    await h1.dispatch(makeBook({ id: 'bk-1', yesBids: [[79, 10]], noBids: [[20, 10]], executedAtMs: BASE_TIME_MS }));
    await h1.dispatch(makeTrade({ seq: 1, priceCents: 79, executedAtMs: BASE_TIME_MS }));
    await h1.dispatch(makeTrade({ seq: 2, priceCents: 80, executedAtMs: BASE_TIME_MS + 100 }));

    // Trigger stop -> emits T1-S-1, scripted UNKNOWN
    const sell1 = await h1.dispatch(
      makeBook({ id: 'bk-stop', yesBids: [[78, 10]], noBids: [[20, 10]], executedAtMs: BASE_TIME_MS + 500 }),
    );
    expect(sell1.commands).toHaveLength(1);
    expect(h1.engine.state().production.ledger.orders['T1-S-1']?.status).toBe('UNKNOWN');
    expect(h1.engine.state().production.ledger.positions['T1']?.exitState).toBe('BLOCKED_UNKNOWN_ORDER');

    // Another book event -> blocked, no duplicate sell
    const blockedBook = await h1.dispatch(
      makeBook({ id: 'bk-2', yesBids: [[75, 10]], noBids: [[20, 10]], executedAtMs: BASE_TIME_MS + 3_000 }),
    );
    expect(blockedBook.commands).toEqual([]);
    expect(blockedBook.audit.some((a) => a.kind === 'EXIT_BLOCKED' && a.reason === 'EXIT_BLOCKED_UNKNOWN_ORDER')).toBe(true);

    // Save -> Load -> RESUME -> another book event -> still blocked, no duplicate sell
    const loaded = loadState(saveState(h1.engine.state()));
    const h2 = createHarness({
      startMs: BASE_TIME_MS + 3_500,
      state: loaded,
      script: {
        'T1-S-2': { fills: [{ qty: 6, priceCents: 74 }], outcome: 'TERMINAL' },
      },
    });
    await h2.dispatch(makeOperator('RESUME', BASE_TIME_MS + 3_500));
    const afterReloadBook = await h2.dispatch(
      makeBook({ id: 'bk-3', yesBids: [[74, 10]], noBids: [[20, 10]], executedAtMs: BASE_TIME_MS + 4_000 }),
    );
    expect(afterReloadBook.commands).toEqual([]);
    expect(afterReloadBook.audit.some((a) => a.kind === 'EXIT_BLOCKED' && a.reason === 'EXIT_BLOCKED_UNKNOWN_ORDER')).toBe(true);
    expect(h2.adapter.submitted).toEqual([]);

    // Reconcile T1-S-1 with zero fill + TERMINAL -> enters WAITING_RETRY, then 2s later T1-S-2 sells
    await h2.dispatch(makeOutcome('T1-S-1', 'TERMINAL', BASE_TIME_MS + 4_100));
    const retrySell = await h2.dispatch(
      makeBook({ id: 'bk-4', yesBids: [[76, 10]], noBids: [[20, 10]], executedAtMs: BASE_TIME_MS + 6_100 }),
    );
    expect(retrySell.commands).toHaveLength(1);
    expect(retrySell.commands[0]).toMatchObject({ type: 'PLACE_ORDER', orderId: 'T1-S-2', side: 'SELL', qty: 6, limitPriceCents: 74 });
    expect(h2.engine.state().production.ledger.positions['T1']).toBeUndefined();
  });

  it('R-PERS-1: loadState rejects invalid JSON or unsupported schemaVersion', () => {
    expect(() => loadState('not-json')).toThrow();
    expect(() => loadState(JSON.stringify({ schemaVersion: 2 }))).toThrow(/schemaVersion/i);
  });
});
