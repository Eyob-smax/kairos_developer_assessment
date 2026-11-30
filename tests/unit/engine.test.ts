import { describe, expect, it } from 'vitest';
import { BASE_TIME_MS, createHarness, makeBook, makeFill, makeOutcome, makeTrade } from '../helpers.js';

describe('Engine edge cases (SPEC §2, §4, §6, §11)', () => {
  it('R-SIG-8, R-LED-5: adapter rejection on BUY releases reservation via TERMINAL zero-fill and starts cooldown', async () => {
    const h = createHarness({
      script: {
        'T1-B-1': { fills: [], outcome: null, reject: true },
        'T1-B-2': { fills: [{ qty: 6, priceCents: 80 }], outcome: 'TERMINAL' },
      },
    });

    await h.dispatch(makeBook({ yesBids: [[79, 10]], noBids: [[20, 10]], executedAtMs: BASE_TIME_MS }));
    await h.dispatch(makeTrade({ seq: 1, priceCents: 79, executedAtMs: BASE_TIME_MS }));
    const rejected = await h.dispatch(makeTrade({ seq: 2, priceCents: 80, executedAtMs: BASE_TIME_MS + 100 }));

    expect(rejected.audit.some((a) => a.kind === 'OUTCOME_APPLIED' && a.reason === 'ADAPTER_REJECTED')).toBe(true);
    expect(rejected.audit.some((a) => a.kind === 'COOLDOWN_STARTED' && a.reason === 'ADAPTER_REJECTED')).toBe(true);
    expect(h.engine.snapshot().cash).toEqual({ cashCents: 50_000, reservedCents: 0, freeCashCents: 50_000 });
    expect(h.engine.snapshot().quota).toEqual({ filledBuysToday: 0, pendingEntrySlots: 0, max: 100 });

    // Low during cooldown does not arm; after cooldown (BASE_TIME_MS + 100 + 60000), new low & crossing succeeds
    await h.dispatch(makeBook({ id: 'bk-2', yesBids: [[79, 10]], noBids: [[20, 10]], executedAtMs: BASE_TIME_MS + 61_000 }));
    await h.dispatch(makeTrade({ seq: 3, priceCents: 79, executedAtMs: BASE_TIME_MS + 61_000 }));
    const admitted2 = await h.dispatch(makeTrade({ seq: 4, priceCents: 80, executedAtMs: BASE_TIME_MS + 61_100 }));
    expect(admitted2.commands).toHaveLength(1);
    expect(admitted2.commands[0]).toMatchObject({ orderId: 'T1-B-2', qty: 6 });
    expect(h.engine.snapshot().quota.filledBuysToday).toBe(1);
  });

  it('R-ORDER-3, R-ENTRY-1: ignores duplicate book id and older book executedAtMs; skips BOOK_FUTURE on future book', async () => {
    const h = createHarness();
    await h.dispatch(makeBook({ id: 'bk-new', yesBids: [[79, 10]], noBids: [[20, 10]], executedAtMs: BASE_TIME_MS + 500 }));

    // Duplicate id
    const dup = await h.dispatch(
      makeBook({ id: 'bk-new', yesBids: [[70, 10]], noBids: [[30, 10]], executedAtMs: BASE_TIME_MS + 600 }),
    );
    expect(dup.audit.some((a) => a.kind === 'EVENT_REJECTED' && a.reason === 'DUPLICATE')).toBe(true);

    // Older executedAtMs
    const old = await h.dispatch(
      makeBook({ id: 'bk-old', yesBids: [[70, 10]], noBids: [[30, 10]], executedAtMs: BASE_TIME_MS + 499 }),
    );
    expect(old.audit.some((a) => a.kind === 'EVENT_REJECTED' && a.reason === 'OUT_OF_ORDER')).toBe(true);
    expect(h.engine.state().production.books['T1']?.id).toBe('bk-new');

    // Future book on T2 causes BOOK_FUTURE skip on crossing
    await h.dispatch(
      makeBook({
        id: 'bk-fut',
        ticker: 'T2',
        gameId: 'G2',
        yesBids: [[79, 10]],
        noBids: [[20, 10]],
        executedAtMs: BASE_TIME_MS + 10_000,
        receivedAtMs: BASE_TIME_MS + 1_000,
      }),
    );
    await h.dispatch(makeTrade({ ticker: 'T2', gameId: 'G2', seq: 1, priceCents: 79, executedAtMs: BASE_TIME_MS + 1_000 }));
    const futCross = await h.dispatch(
      makeTrade({ ticker: 'T2', gameId: 'G2', seq: 2, priceCents: 80, executedAtMs: BASE_TIME_MS + 1_100 }),
    );
    expect(futCross.commands).toEqual([]);
    expect(futCross.audit.some((a) => a.kind === 'ENTRY_SKIPPED' && a.reason === 'BOOK_FUTURE')).toBe(true);
  });

  it('R-EXIT-8: reconciling an UNKNOWN partially-filled BUY to TERMINAL on a latched position immediately triggers exit', async () => {
    const h = createHarness({
      script: {
        'T1-B-1': { fills: [{ qty: 4, priceCents: 80 }], outcome: 'UNKNOWN' },
        'T1-S-1': { fills: [{ qty: 4, priceCents: 76 }], outcome: 'TERMINAL' },
      },
    });

    await h.dispatch(makeBook({ id: 'bk-1', yesBids: [[79, 10]], noBids: [[20, 10]], executedAtMs: BASE_TIME_MS }));
    await h.dispatch(makeTrade({ seq: 1, priceCents: 79, executedAtMs: BASE_TIME_MS }));
    await h.dispatch(makeTrade({ seq: 2, priceCents: 80, executedAtMs: BASE_TIME_MS + 100 }));

    // Stop triggers on 78 book, latches exit, but sell is blocked while T1-B-1 is UNKNOWN
    const stopRes = await h.dispatch(
      makeBook({ id: 'bk-stop', yesBids: [[78, 10]], noBids: [[20, 10]], executedAtMs: BASE_TIME_MS + 500 }),
    );
    expect(stopRes.commands).toEqual([]);
    expect(stopRes.audit.some((a) => a.kind === 'EXIT_BLOCKED' && a.reason === 'EXIT_BLOCKED_UNKNOWN_ORDER')).toBe(true);

    // Reconcile T1-B-1 -> TERMINAL immediately invokes tryExit and sells 4 @ 76
    const recRes = await h.dispatch(makeOutcome('T1-B-1', 'TERMINAL', BASE_TIME_MS + 600));
    expect(recRes.commands).toEqual([
      expect.objectContaining({ type: 'PLACE_ORDER', orderId: 'T1-S-1', side: 'SELL', qty: 4, limitPriceCents: 76 }),
    ]);
    expect(h.engine.state().production.ledger.positions['T1']).toBeUndefined();
  });

  it('SPEC §11: snapshot caps entryBlocks at 20 and recentAudit at 50; state/commandLog/auditLog return deep copies', async () => {
    const h = createHarness();
    for (let i = 1; i <= 25; i += 1) {
      const t = BASE_TIME_MS + i * 100;
      const ticker = `TK-${i}`;
      await h.dispatch(makeBook({ ticker, gameId: `G-${i}`, yesBids: [[79, 10]], noBids: [[15, 10]], executedAtMs: t }));
      await h.dispatch(makeTrade({ ticker, gameId: `G-${i}`, seq: 1, priceCents: 79, executedAtMs: t }));
      await h.dispatch(makeTrade({ ticker, gameId: `G-${i}`, seq: 2, priceCents: 80, executedAtMs: t + 10 }));
    }

    const snap = h.engine.snapshot();
    expect(snap.entryBlocks).toHaveLength(20);
    expect(snap.entryBlocks[0]?.ticker).toBe('TK-6');
    expect(snap.entryBlocks[19]?.ticker).toBe('TK-25');
    expect(snap.recentAudit).toHaveLength(50);

    // Mutating returned state does not affect engine internals
    const st = h.engine.state();
    st.mode = 'OFF';
    expect(h.engine.state().mode).toBe('LIVE');

    // Unused fill helper check for unknown orderId audit
    const unkFill = await h.dispatch(makeFill({ fillId: 'xf1', orderId: 'MISSING', side: 'BUY', qty: 1, priceCents: 80, executedAtMs: BASE_TIME_MS + 5_000 }));
    expect(unkFill.audit.some((a) => a.kind === 'FILL_IGNORED' && a.reason === 'UNKNOWN_ORDER')).toBe(true);
  });
});
