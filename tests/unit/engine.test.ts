import { describe, expect, it } from 'vitest';
import { reserveBuy } from '../../src/ledger.js';
import { BASE_TIME_MS, createHarness, makeAllocation, makeBaseState, makeBook, makeFill, makeOperator, makeOutcome, makeTrade, makeValuation } from '../helpers.js';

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
    await h.dispatch(makeBook({ id: 'bk-2', seq: 2, yesBids: [[79, 10]], noBids: [[20, 10]], executedAtMs: BASE_TIME_MS + 61_000 }));
    await h.dispatch(makeTrade({ seq: 3, priceCents: 79, executedAtMs: BASE_TIME_MS + 61_000 }));
    const admitted2 = await h.dispatch(makeTrade({ seq: 4, priceCents: 80, executedAtMs: BASE_TIME_MS + 61_100 }));
    expect(admitted2.commands).toHaveLength(1);
    expect(admitted2.commands[0]).toMatchObject({ orderId: 'T1-B-2', qty: 6 });
    expect(h.engine.snapshot().quota.filledBuysToday).toBe(1);
  });

  it('R-ORDER-3, R-ENTRY-1: rejects duplicate, out-of-order, and future books; defensive BOOK_FUTURE skip works if a future book is in state', async () => {
    const h = createHarness();
    await h.dispatch(makeBook({ id: 'bk-new', seq: 1, yesBids: [[79, 10]], noBids: [[20, 10]], executedAtMs: BASE_TIME_MS + 500 }));

    // Duplicate id
    const dup = await h.dispatch(
      makeBook({ id: 'bk-new', seq: 2, yesBids: [[70, 10]], noBids: [[30, 10]], executedAtMs: BASE_TIME_MS + 600 }),
    );
    expect(dup.audit.some((a) => a.kind === 'EVENT_REJECTED' && a.reason === 'DUPLICATE')).toBe(true);

    // Older executedAtMs
    const old = await h.dispatch(
      makeBook({ id: 'bk-old', seq: 2, yesBids: [[70, 10]], noBids: [[30, 10]], executedAtMs: BASE_TIME_MS + 499 }),
    );
    expect(old.audit.some((a) => a.kind === 'EVENT_REJECTED' && a.reason === 'OUT_OF_ORDER')).toBe(true);
    expect(h.engine.state().production.books['T1']?.id).toBe('bk-new');

    // Future book event on T2 is rejected FUTURE and not stored (so crossing skips BOOK_MISSING)
    const futBook = await h.dispatch(
      makeBook({
        id: 'bk-fut',
        ticker: 'T2',
        gameId: 'G2',
        seq: 1,
        yesBids: [[79, 10]],
        noBids: [[20, 10]],
        executedAtMs: BASE_TIME_MS + 10_000,
        receivedAtMs: BASE_TIME_MS + 1_000,
      }),
    );
    expect(futBook.audit.some((a) => a.kind === 'EVENT_REJECTED' && a.reason === 'FUTURE')).toBe(true);
    await h.dispatch(makeTrade({ ticker: 'T2', gameId: 'G2', seq: 1, priceCents: 79, executedAtMs: BASE_TIME_MS + 1_000 }));
    const futCross = await h.dispatch(
      makeTrade({ ticker: 'T2', gameId: 'G2', seq: 2, priceCents: 80, executedAtMs: BASE_TIME_MS + 1_100 }),
    );
    expect(futCross.commands).toEqual([]);
    expect(futCross.audit.some((a) => a.kind === 'ENTRY_SKIPPED' && a.reason === 'BOOK_MISSING')).toBe(true);

    // Defensive BOOK_FUTURE check if state already contains a future book
    const futState = h.engine.state();
    futState.production.books['T3'] = {
      id: 'bk-fut-3',
      ticker: 'T3',
      gameId: 'G3',
      executedAtMs: BASE_TIME_MS + 50_000,
      yesBids: [[79, 10]],
      noBids: [[20, 10]],
    };
    const hDef = createHarness({ startMs: BASE_TIME_MS + 2_000, state: futState });
    await hDef.dispatch(makeTrade({ ticker: 'T3', gameId: 'G3', seq: 1, priceCents: 79, executedAtMs: BASE_TIME_MS + 2_000 }));
    const defCross = await hDef.dispatch(
      makeTrade({ ticker: 'T3', gameId: 'G3', seq: 2, priceCents: 80, executedAtMs: BASE_TIME_MS + 2_100 }),
    );
    expect(defCross.audit.some((a) => a.kind === 'ENTRY_SKIPPED' && a.reason === 'BOOK_FUTURE')).toBe(true);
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
      makeBook({ id: 'bk-stop', seq: 2, yesBids: [[78, 10]], noBids: [[20, 10]], executedAtMs: BASE_TIME_MS + 500 }),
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

  it('R-LED-6: late SELL fill on a TERMINAL sell whose position has closed is ignored with TERMINAL_ORDER without crashing', async () => {
    const h = createHarness({
      script: {
        'T1-B-1': { fills: [{ qty: 6, priceCents: 80 }], outcome: 'TERMINAL' },
        'T1-S-1': { fills: [{ qty: 6, priceCents: 76 }], outcome: 'TERMINAL' },
      },
    });
    await h.dispatch(makeBook({ id: 'bk-1', seq: 1, yesBids: [[79, 10]], noBids: [[20, 10]], executedAtMs: BASE_TIME_MS }));
    await h.dispatch(makeTrade({ seq: 1, priceCents: 79, executedAtMs: BASE_TIME_MS }));
    await h.dispatch(makeTrade({ seq: 2, priceCents: 80, executedAtMs: BASE_TIME_MS + 100 }));
    await h.dispatch(makeBook({ id: 'bk-2', seq: 2, yesBids: [[78, 10]], noBids: [[20, 10]], executedAtMs: BASE_TIME_MS + 500 }));
    expect(h.engine.state().production.ledger.positions['T1']).toBeUndefined();

    const stateBefore = h.engine.state();
    const lateSell = await h.dispatch(
      makeFill({ fillId: 'late-sell', orderId: 'T1-S-1', side: 'SELL', qty: 6, priceCents: 76, executedAtMs: BASE_TIME_MS + 500, receivedAtMs: BASE_TIME_MS + 600 }),
    );
    expect(lateSell.audit.some((a) => a.kind === 'FILL_IGNORED' && a.reason === 'TERMINAL_ORDER' && a.ticker === 'T1')).toBe(true);
    expect(h.engine.state().production.ledger).toEqual(stateBefore.production.ledger);
  });

  it('R-ORDER-5, R-FRESH-1: FILL with executedAtMs > now is rejected FUTURE (FILL_IGNORED) and leaves state unchanged; executedAtMs === now succeeds', async () => {
    const h = createHarness();
    await h.dispatch(makeBook({ id: 'bk-1', yesBids: [[79, 10]], noBids: [[20, 10]], executedAtMs: BASE_TIME_MS }));
    await h.dispatch(makeTrade({ seq: 1, priceCents: 79, executedAtMs: BASE_TIME_MS }));
    await h.dispatch(makeTrade({ seq: 2, priceCents: 80, executedAtMs: BASE_TIME_MS + 100 }));

    const stateBefore = h.engine.state();
    // 1 ms in the future: executedAtMs = BASE_TIME_MS + 101, receivedAtMs = BASE_TIME_MS + 100
    const futFill = await h.dispatch(
      makeFill({
        fillId: 'fut-f1',
        orderId: 'T1-B-1',
        side: 'BUY',
        qty: 6,
        priceCents: 80,
        executedAtMs: BASE_TIME_MS + 101,
        receivedAtMs: BASE_TIME_MS + 100,
      }),
    );
    expect(futFill.audit.some((a) => a.kind === 'FILL_IGNORED' && a.reason === 'FUTURE' && a.ticker === 'T1')).toBe(true);
    expect(h.engine.state().production.ledger).toEqual(stateBefore.production.ledger);

    // Exact boundary executedAtMs === now is accepted
    const okFill = await h.dispatch(
      makeFill({
        fillId: 'fut-f1',
        orderId: 'T1-B-1',
        side: 'BUY',
        qty: 6,
        priceCents: 80,
        executedAtMs: BASE_TIME_MS + 100,
        receivedAtMs: BASE_TIME_MS + 100,
      }),
    );
    expect(okFill.audit.some((a) => a.kind === 'FILL_APPLIED')).toBe(true);
  });

  it('R-ORDER-3: FUTURE book never replaces stored book so subsequent fresh crash book still exits; non-adjacent duplicate id and seq<=lastSeq are rejected', async () => {
    const h = createHarness({
      script: {
        'T1-B-1': { fills: [{ qty: 6, priceCents: 80 }], outcome: 'TERMINAL' },
        'T1-S-1': { fills: [{ qty: 6, priceCents: 70 }], outcome: 'TERMINAL' },
      },
    });
    await h.dispatch(makeBook({ id: 'bk-1', seq: 1, yesBids: [[79, 10]], noBids: [[20, 10]], executedAtMs: BASE_TIME_MS }));
    await h.dispatch(makeTrade({ seq: 1, priceCents: 79, executedAtMs: BASE_TIME_MS }));
    await h.dispatch(makeTrade({ seq: 2, priceCents: 80, executedAtMs: BASE_TIME_MS + 100 }));

    // FUTURE book (now = BASE_TIME_MS + 200, executedAtMs = BASE_TIME_MS + 999_999)
    const futRes = await h.dispatch(
      makeBook({
        id: 'bk-fut',
        seq: 2,
        yesBids: [[85, 10]],
        noBids: [[15, 10]],
        executedAtMs: BASE_TIME_MS + 999_999,
        receivedAtMs: BASE_TIME_MS + 200,
      }),
    );
    expect(futRes.audit.some((a) => a.kind === 'EVENT_REJECTED' && a.reason === 'FUTURE')).toBe(true);
    expect(h.engine.state().production.books['T1']?.id).toBe('bk-1');

    // Subsequent genuine fresh crash book at +300 (seq 2) triggers stop and emits protective SELL
    const crashRes = await h.dispatch(
      makeBook({
        id: 'bk-crash',
        seq: 2,
        yesBids: [[72, 10]],
        noBids: [[28, 10]],
        executedAtMs: BASE_TIME_MS + 300,
        receivedAtMs: BASE_TIME_MS + 300,
      }),
    );
    expect(crashRes.commands).toEqual([
      expect.objectContaining({ type: 'PLACE_ORDER', orderId: 'T1-S-1', side: 'SELL', qty: 6, limitPriceCents: 70 }),
    ]);

    // Non-adjacent duplicate id (b1, b2, b1 at same executedAtMs) and seq <= lastSeq on T2
    await h.dispatch(makeBook({ id: 'b1', ticker: 'T2', gameId: 'G2', seq: 1, yesBids: [[79, 10]], noBids: [[20, 10]], executedAtMs: BASE_TIME_MS + 400 }));
    await h.dispatch(makeBook({ id: 'b2', ticker: 'T2', gameId: 'G2', seq: 2, yesBids: [[79, 10]], noBids: [[20, 10]], executedAtMs: BASE_TIME_MS + 400 }));
    const nonAdjDup = await h.dispatch(
      makeBook({ id: 'b1', ticker: 'T2', gameId: 'G2', seq: 3, yesBids: [[70, 10]], noBids: [[30, 10]], executedAtMs: BASE_TIME_MS + 400 }),
    );
    expect(nonAdjDup.audit.some((a) => a.kind === 'EVENT_REJECTED' && a.reason === 'DUPLICATE')).toBe(true);
    expect(h.engine.state().production.books['T2']?.id).toBe('b2');

    const badSeq = await h.dispatch(
      makeBook({ id: 'b3', ticker: 'T2', gameId: 'G2', seq: 2, yesBids: [[70, 10]], noBids: [[30, 10]], executedAtMs: BASE_TIME_MS + 500 }),
    );
    expect(badSeq.audit.some((a) => a.kind === 'EVENT_REJECTED' && a.reason === 'OUT_OF_ORDER')).toBe(true);
    expect(h.engine.state().production.books['T2']?.id).toBe('b2');
  });

  it('R-ORDER-3, R-ORDER-4: rejects books with out-of-range prices or bad qtys as INVALID_BOOK without replacing stored book, and rejects out-of-range trades as INVALID_PRICE', async () => {
    const h = createHarness();
    await h.dispatch(makeBook({ id: 'bk-ok', seq: 1, yesBids: [[79, 10]], noBids: [[20, 10]], executedAtMs: BASE_TIME_MS }));

    const badBooks = [
      { id: 'bk-no-100', seq: 2, yesBids: [[79, 10]] as const, noBids: [[100, 10]] as const },
      { id: 'bk-no-0', seq: 3, yesBids: [[79, 10]] as const, noBids: [[0, 10]] as const },
      { id: 'bk-yes-0', seq: 4, yesBids: [[0, 10]] as const, noBids: [[20, 10]] as const },
      { id: 'bk-yes-100', seq: 5, yesBids: [[100, 10]] as const, noBids: [[20, 10]] as const },
      { id: 'bk-neg-qty', seq: 6, yesBids: [[79, -1]] as const, noBids: [[20, 10]] as const },
      { id: 'bk-frac-qty', seq: 7, yesBids: [[79, 1.5]] as const, noBids: [[20, 10]] as const },
      { id: 'bk-frac-px', seq: 8, yesBids: [[79.5, 10]] as const, noBids: [[20, 10]] as const },
    ];

    for (const [i, b] of badBooks.entries()) {
      const res = await h.dispatch(
        makeBook({
          id: b.id,
          seq: b.seq,
          yesBids: [...b.yesBids],
          noBids: [...b.noBids],
          executedAtMs: BASE_TIME_MS + 100 + i * 10,
        }),
      );
      expect(res.audit.some((a) => a.kind === 'EVENT_REJECTED' && a.reason === 'INVALID_BOOK')).toBe(true);
      expect(h.engine.state().production.books['T1']?.id).toBe('bk-ok');
    }

    // Valid qty 0 with valid price 1..99 is accepted
    const zeroQtyOk = await h.dispatch(
      makeBook({ id: 'bk-zero-qty', seq: 2, yesBids: [[1, 0]], noBids: [[99, 0]], executedAtMs: BASE_TIME_MS + 300 }),
    );
    expect(zeroQtyOk.audit.some((a) => a.kind === 'EVENT_REJECTED')).toBe(false);
    expect(h.engine.state().production.books['T1']?.id).toBe('bk-zero-qty');

    // Out-of-range trades (0c and 100c) rejected with INVALID_PRICE
    const tr0 = await h.dispatch(makeTrade({ id: 'tr-0', seq: 1, priceCents: 0, executedAtMs: BASE_TIME_MS + 310 }));
    expect(tr0.audit.some((a) => a.kind === 'EVENT_REJECTED' && a.reason === 'INVALID_PRICE')).toBe(true);
    const tr100 = await h.dispatch(makeTrade({ id: 'tr-100', seq: 2, priceCents: 100, executedAtMs: BASE_TIME_MS + 320 }));
    expect(tr100.audit.some((a) => a.kind === 'EVENT_REJECTED' && a.reason === 'INVALID_PRICE')).toBe(true);
  });

  it('R-ORDER-5: duplicate ALLOCATION or VALUATION id is rejected DUPLICATE with no cash/flow change and no loss re-evaluation', async () => {
    const h = createHarness();
    const a1 = await h.dispatch(makeAllocation(1_000, BASE_TIME_MS, 'alloc-dup'));
    expect(a1.audit.some((a) => a.kind === 'LOSS_UNEVALUATED')).toBe(true);
    expect(h.engine.state().production.ledger.cashCents).toBe(51_000);
    expect(h.engine.state().production.ledger.externalFlowsCents).toBe(1_000);

    const a2 = await h.dispatch(makeAllocation(1_000, BASE_TIME_MS + 100, 'alloc-dup'));
    expect(a2.audit.some((a) => a.kind === 'EVENT_REJECTED' && a.reason === 'DUPLICATE')).toBe(true);
    expect(a2.audit.some((a) => a.kind === 'LOSS_UNEVALUATED' || a.kind === 'LOSS_EVALUATED')).toBe(false);
    expect(h.engine.state().production.ledger.cashCents).toBe(51_000);
    expect(h.engine.state().production.ledger.externalFlowsCents).toBe(1_000);

    const v1 = await h.dispatch(makeValuation(50_500, BASE_TIME_MS + 200, 'val-dup'));
    expect(v1.audit.some((a) => a.kind === 'LOSS_EVALUATED')).toBe(true);
    expect(h.engine.state().production.ledger.netLiquidationCents).toBe(50_500);

    const v2 = await h.dispatch(makeValuation(1_000, BASE_TIME_MS + 300, 'val-dup'));
    expect(v2.audit.some((a) => a.kind === 'EVENT_REJECTED' && a.reason === 'DUPLICATE')).toBe(true);
    expect(v2.audit.some((a) => a.kind === 'LOSS_EVALUATED')).toBe(false);
    expect(h.engine.state().production.ledger.netLiquidationCents).toBe(50_500);
    expect(h.engine.state().riskHalted).toBe(false);
  });

  it('R-MODE-8: failed CANCEL submission is audited COMMAND_FAILED and does not abort remaining cancels', async () => {
    const state = makeBaseState(undefined, BASE_TIME_MS, { mode: 'LIVE' });
    for (const [idx, ticker] of ['T1', 'T2', 'T3'].entries()) {
      state.production.ledger = reserveBuy(state.production.ledger, {
        orderId: `${ticker}-B-1`,
        ticker,
        gameId: `G${idx + 1}`,
        qty: 1,
        limitPriceCents: 80,
        reservationCents: 81,
        entryBook: { id: `b-${idx}`, executedAtMs: BASE_TIME_MS, yesBids: [[79, 10]], noBids: [[20, 10]] },
        nowMs: BASE_TIME_MS,
      });
    }

    const submitted: string[] = [];
    const h = createHarness({
      state,
      adapter: {
        async submit(cmd) {
          submitted.push(cmd.orderId);
          if (cmd.orderId === 'T1-B-1') {
            throw new Error('cancel transport failure');
          }
        },
      },
    });

    const stopRes = await h.dispatch(makeOperator('STOP', BASE_TIME_MS + 100));
    expect(h.engine.state().mode).toBe('STOPPING');
    expect(submitted).toEqual(['T1-B-1', 'T2-B-1', 'T3-B-1']);
    expect(stopRes.commands).toHaveLength(3);
    expect(
      stopRes.audit.some(
        (a) =>
          a.kind === 'COMMAND_FAILED' &&
          a.ticker === 'T1' &&
          typeof a.detail?.error === 'string' &&
          a.detail.error.includes('cancel transport failure'),
      ),
    ).toBe(true);
  });
});
