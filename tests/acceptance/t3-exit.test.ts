import { describe, expect, it } from 'vitest';
import type { AdapterScript } from '../../src/adapter.js';
import { DEFAULT_CONFIG } from '../../src/config.js';
import { Engine } from '../../src/engine.js';
import { applyFill } from '../../src/ledger.js';
import { loadState, saveState } from '../../src/persistence.js';
import { BASE_TIME_MS, createHarness, makeBook, makeFill, makeOperator, makeOutcome, makeTrade } from '../helpers.js';

async function enterPositionAt80WithYesBid79(script: AdapterScript = {}) {
  const h = createHarness({
    script: {
      'T1-B-1': { fills: [{ qty: 6, priceCents: 80 }], outcome: 'TERMINAL' },
      ...script,
    },
  });
  await h.dispatch(makeBook({ yesBids: [[79, 10]], noBids: [[20, 10]], executedAtMs: BASE_TIME_MS }));
  await h.dispatch(makeTrade({ seq: 1, priceCents: 79, executedAtMs: BASE_TIME_MS }));
  await h.dispatch(makeTrade({ seq: 2, priceCents: 80, executedAtMs: BASE_TIME_MS + 100 }));
  return h;
}

describe('T3: fixed stop, latching, retry timing, limit pricing, and oversell protection', () => {
  it('R-EXIT-1..4, R-EXIT-6, R-EXIT-8: equality at 79 does not exit; 78 latches and sells qty=6 @ 76; partial sale + TERMINAL stays latched through 85 rebound, waits 2s, then sells remaining @ 83', async () => {
    const h = await enterPositionAt80WithYesBid79({
      'T1-S-1': { fills: [{ qty: 2, priceCents: 76 }], outcome: 'TERMINAL' },
      'T1-S-2': { fills: [{ qty: 4, priceCents: 83 }], outcome: 'TERMINAL' },
    });

    // B_entry(6): total 474, per contract 79
    expect(h.engine.snapshot().positions[0]?.stopReferenceTotalCents).toBe(474);
    expect(h.engine.snapshot().positions[0]?.stopReferencePerContractCents).toBe(79);

    // Fresh YES 79 book: B(6) = 474 === B_entry(6) -> no exit
    const eqRes = await h.dispatch(
      makeBook({ id: 'bk-eq', seq: 2, yesBids: [[79, 10]], noBids: [[20, 10]], executedAtMs: BASE_TIME_MS + 500 }),
    );
    expect(eqRes.commands).toEqual([]);
    expect(h.engine.state().production.ledger.positions['T1']?.exitLatched).toBe(false);

    // Fresh YES 78 book: B(6) = 468 < 474 -> stop latches, IOC SELL qty=6 @ 76 (78 - 2)
    // Script fills 2 @ 76 + TERMINAL at t + 1000
    const stopRes = await h.dispatch(
      makeBook({ id: 'bk-stop', seq: 3, yesBids: [[78, 10]], noBids: [[20, 10]], executedAtMs: BASE_TIME_MS + 1_000 }),
    );
    expect(stopRes.commands).toEqual([
      {
        type: 'PLACE_ORDER',
        commandId: 'cmd-2',
        target: 'PRODUCTION',
        orderId: 'T1-S-1',
        ticker: 'T1',
        gameId: 'G1',
        side: 'SELL',
        tif: 'IOC',
        limitPriceCents: 76,
        qty: 6,
      },
    ]);
    expect(stopRes.audit.some((a) => a.kind === 'STOP_TRIGGERED' && a.ticker === 'T1')).toBe(true);
    const stopAudit = stopRes.audit.find((a) => a.kind === 'STOP_TRIGGERED' && a.ticker === 'T1');
    expect(stopAudit?.detail).toMatchObject({
      ownedQty: 6,
      bCurrentCents: 468,
      bEntryCents: 474,
      bCurrentPerContractCents: 78,
      bEntryPerContractCents: 79,
    });
    expect(stopRes.audit.some((a) => a.kind === 'EXIT_BLOCKED' && a.reason === 'WAITING_RETRY')).toBe(true);

    const afterPartial = h.engine.state().production.ledger.positions['T1'];
    expect(afterPartial?.ownedQty).toBe(4);
    expect(afterPartial?.exitLatched).toBe(true);
    expect(afterPartial?.exitState).toBe('WAITING_RETRY');
    expect(afterPartial?.nextSellNotBeforeMs).toBe(BASE_TIME_MS + 3_000);

    // Rebound to 85 within 2s (t + 2999 = 1 ms before retry allowed) -> stays latched, WAITING_RETRY, no sell
    const reboundEarly = await h.dispatch(
      makeBook({ id: 'bk-rebound-early', seq: 4, yesBids: [[85, 10]], noBids: [[15, 10]], executedAtMs: BASE_TIME_MS + 2_999 }),
    );
    expect(reboundEarly.commands).toEqual([]);
    expect(reboundEarly.audit.some((a) => a.kind === 'EXIT_BLOCKED' && a.reason === 'WAITING_RETRY')).toBe(true);
    expect(h.engine.state().production.ledger.positions['T1']?.exitLatched).toBe(true);

    // >= 2s later (exactly t + 3000): next sell priced from fresh bid (85 - 2 = 83) for remaining qty 4 only
    const retryRes = await h.dispatch(
      makeBook({ id: 'bk-rebound-retry', seq: 5, yesBids: [[85, 10]], noBids: [[15, 10]], executedAtMs: BASE_TIME_MS + 3_000 }),
    );
    expect(retryRes.commands).toEqual([
      {
        type: 'PLACE_ORDER',
        commandId: 'cmd-3',
        target: 'PRODUCTION',
        orderId: 'T1-S-2',
        ticker: 'T1',
        gameId: 'G1',
        side: 'SELL',
        tif: 'IOC',
        limitPriceCents: 83,
        qty: 4,
      },
    ]);
    expect(h.engine.state().production.ledger.positions['T1']).toBeUndefined();
    expect(retryRes.audit.some((a) => a.kind === 'POSITION_CLOSED' && a.ticker === 'T1')).toBe(true);
  });

  it('R-EXIT-4, R-EXIT-5: 75 best bid => limit 73; no bids => blocked not sold; stale book => blocked; never oversell', async () => {
    // 75 best bid -> limit 73
    const h75 = await enterPositionAt80WithYesBid79();
    const res75 = await h75.dispatch(
      makeBook({ id: 'bk-75', seq: 2, yesBids: [[75, 10]], noBids: [[20, 10]], executedAtMs: BASE_TIME_MS + 500 }),
    );
    expect(res75.commands).toHaveLength(1);
    expect(res75.commands[0]).toMatchObject({ type: 'PLACE_ORDER', side: 'SELL', qty: 6, limitPriceCents: 73 });

    // No YES bids -> stop latches (B(6)=0 < 474), blocked EXIT_BLOCKED_NO_BIDS, not sold
    const hNoBids = await enterPositionAt80WithYesBid79();
    const resNoBids = await hNoBids.dispatch(
      makeBook({ id: 'bk-empty', seq: 2, yesBids: [], noBids: [[20, 10]], executedAtMs: BASE_TIME_MS + 500 }),
    );
    expect(resNoBids.commands).toEqual([]);
    expect(resNoBids.audit.some((a) => a.kind === 'STOP_TRIGGERED')).toBe(true);
    expect(resNoBids.audit.some((a) => a.kind === 'EXIT_BLOCKED' && a.reason === 'EXIT_BLOCKED_NO_BIDS')).toBe(true);
    expect(hNoBids.engine.state().production.ledger.positions['T1']?.exitState).toBe('BLOCKED_NO_BIDS');
    expect(hNoBids.engine.state().production.ledger.positions['T1']?.exitLatched).toBe(true);

    // Stale book: while latched, receiving a stale book (age 2001ms) blocks EXIT_BLOCKED_STALE_BOOK
    const resStale = await hNoBids.dispatch(
      makeBook({
        id: 'bk-stale',
        seq: 3,
        yesBids: [[75, 10]],
        noBids: [[20, 10]],
        executedAtMs: BASE_TIME_MS + 600,
        receivedAtMs: BASE_TIME_MS + 2_601,
      }),
    );
    expect(resStale.commands).toEqual([]);
    expect(resStale.audit.some((a) => a.kind === 'EXIT_BLOCKED' && a.reason === 'EXIT_BLOCKED_STALE_BOOK')).toBe(true);
    expect(hNoBids.engine.state().production.ledger.positions['T1']?.exitState).toBe('BLOCKED_STALE_BOOK');

    // Never oversell: fill beyond order qty is rejected (OVERFILL) and changes nothing;
    // also sell qty never exceeds owned
    const hOver = await enterPositionAt80WithYesBid79();
    // Trigger sell of 6 (stays PENDING because no script for T1-S-1)
    await hOver.dispatch(
      makeBook({ id: 'bk-sell', seq: 2, yesBids: [[78, 10]], noBids: [[20, 10]], executedAtMs: BASE_TIME_MS + 500 }),
    );
    // Attempt an overfill of 7 on order qty 6
    const overRes = await hOver.dispatch(
      makeFill({
        fillId: 'over-f1',
        orderId: 'T1-S-1',
        side: 'SELL',
        qty: 7,
        priceCents: 76,
        executedAtMs: BASE_TIME_MS + 600,
      }),
    );
    expect(overRes.audit.some((a) => a.kind === 'FILL_IGNORED' && a.reason === 'OVERFILL')).toBe(true);
    expect(hOver.engine.state().production.ledger.positions['T1']?.ownedQty).toBe(6);

    // Also direct ledger guard check: applyFill rejects overfill synchronously without mutation
    const ledgerBefore = hOver.engine.state().production.ledger;
    const directOver = applyFill(
      ledgerBefore,
      makeFill({ fillId: 'over-f2', orderId: 'T1-S-1', side: 'SELL', qty: 7, priceCents: 76 }),
      DEFAULT_CONFIG,
    );
    expect(directOver.result).toBe('OVERFILL');

    // Reconcile partial sell 4 then terminal -> next sell qty is strictly remaining owned 2
    await hOver.dispatch(makeFill({ fillId: 'ok-f1', orderId: 'T1-S-1', side: 'SELL', qty: 4, priceCents: 76, executedAtMs: BASE_TIME_MS + 700 }));
    await hOver.dispatch(makeOutcome('T1-S-1', 'TERMINAL', BASE_TIME_MS + 800));
    const nextSell = await hOver.dispatch(
      makeBook({ id: 'bk-next', seq: 3, yesBids: [[77, 10]], noBids: [[20, 10]], executedAtMs: BASE_TIME_MS + 2_800 }),
    );
    expect(nextSell.commands).toHaveLength(1);
    expect(nextSell.commands[0]).toMatchObject({ type: 'PLACE_ORDER', side: 'SELL', qty: 2, limitPriceCents: 75 });
  });

  it('R-EXIT-3, R-PERS-1, R-PERS-2: original entryBook, exitLatched, and B_entry are retained after save/load', async () => {
    const h = await enterPositionAt80WithYesBid79({
      'T1-S-1': { fills: [{ qty: 2, priceCents: 76 }], outcome: 'TERMINAL' },
    });

    // Latch stop with YES 78 -> partial sell of 2, leaving 4 owned and latched
    await h.dispatch(
      makeBook({ id: 'bk-latch', seq: 2, yesBids: [[78, 10]], noBids: [[20, 10]], executedAtMs: BASE_TIME_MS + 500 }),
    );

    const saved = saveState(h.engine.state());
    const loaded = loadState(saved, BASE_TIME_MS + 2_600);
    const h2 = createHarness({
      startMs: BASE_TIME_MS + 2_600,
      state: loaded,
      script: {
        'T1-S-2': { fills: [{ qty: 4, priceCents: 84 }], outcome: 'TERMINAL' },
      },
    });
    expect(h2.engine).toBeInstanceOf(Engine);

    const posAfterLoad = h2.engine.state().production.ledger.positions['T1'];
    expect(posAfterLoad?.exitLatched).toBe(true);
    expect(posAfterLoad?.entryBook.yesBids).toEqual([[79, 10]]);
    // B_entry(4): total 316, per contract 79
    expect(h2.engine.snapshot().positions[0]?.stopReferenceTotalCents).toBe(316);
    expect(h2.engine.snapshot().positions[0]?.stopReferencePerContractCents).toBe(79);

    // Even after a rebound book at 86 (after RESUME & retry delay), latched exit still sells remaining 4 @ 84
    await h2.dispatch(makeOperator('RESUME', BASE_TIME_MS + 2_600));
    const sellAfterReload = await h2.dispatch(
      makeBook({ id: 'bk-rebound', seq: 3, yesBids: [[86, 10]], noBids: [[14, 10]], executedAtMs: BASE_TIME_MS + 2_600 }),
    );
    expect(sellAfterReload.commands).toEqual([
      {
        type: 'PLACE_ORDER',
        commandId: 'cmd-3',
        target: 'PRODUCTION',
        orderId: 'T1-S-2',
        ticker: 'T1',
        gameId: 'G1',
        side: 'SELL',
        tif: 'IOC',
        limitPriceCents: 84,
        qty: 4,
      },
    ]);
    expect(h2.engine.state().production.ledger.positions['T1']).toBeUndefined();
  });

  it('R-EXIT-1, R-EXIT-2: stale or missing book on an unlatched position never triggers or latches stop (empty stale book stays unlatched); fractional stop reference per contract is exact', async () => {
    const h = await enterPositionAt80WithYesBid79();

    // Empty stale book (age 2001ms) on unlatched position: stored as newer book, but MUST NOT trigger or latch stop
    const staleEmpty = await h.dispatch(
      makeBook({
        id: 'bk-stale-empty',
        seq: 2,
        yesBids: [],
        noBids: [[20, 10]],
        executedAtMs: BASE_TIME_MS + 100,
        receivedAtMs: BASE_TIME_MS + 2_101,
      }),
    );
    expect(staleEmpty.commands).toEqual([]);
    expect(staleEmpty.audit.some((a) => a.kind === 'STOP_TRIGGERED')).toBe(false);
    expect(staleEmpty.audit.some((a) => a.kind === 'EXIT_BLOCKED')).toBe(false);
    const posAfterStale = h.engine.state().production.ledger.positions['T1'];
    expect(posAfterStale?.exitLatched).toBe(false);
    expect(posAfterStale?.exitState).toBe('NONE');

    // Missing book on unlatched position (even during reconciliation) never latches or sells
    const hMissing = createHarness({
      script: {
        'T1-B-1': { fills: [{ qty: 4, priceCents: 80 }], outcome: 'UNKNOWN' },
      },
    });
    await hMissing.dispatch(makeBook({ id: 'bk-init', seq: 1, yesBids: [[79, 2], [78, 4]], noBids: [[20, 10]], executedAtMs: BASE_TIME_MS }));
    await hMissing.dispatch(makeTrade({ seq: 1, priceCents: 79, executedAtMs: BASE_TIME_MS }));
    await hMissing.dispatch(makeTrade({ seq: 2, priceCents: 80, executedAtMs: BASE_TIME_MS + 100 }));
    // Fractional per-contract stop reference for q=4 into [[79, 2], [78, 4]] -> (2*79 + 2*78)/4 = 314 / 4 = 78.5
    expect(hMissing.engine.snapshot().positions[0]?.stopReferenceTotalCents).toBe(314);
    expect(hMissing.engine.snapshot().positions[0]?.stopReferencePerContractCents).toBe(78.5);

    // Clear stored book and reconcile UNKNOWN -> TERMINAL: unlatched position does not trigger stop
    const stateNoBook = hMissing.engine.state();
    delete stateNoBook.production.books['T1'];
    const hNoBook = createHarness({ startMs: BASE_TIME_MS + 200, state: stateNoBook });
    const recNoBook = await hNoBook.dispatch(makeOutcome('T1-B-1', 'TERMINAL', BASE_TIME_MS + 200));
    expect(recNoBook.commands).toEqual([]);
    expect(hNoBook.engine.state().production.ledger.positions['T1']?.exitLatched).toBe(false);
  });
});
