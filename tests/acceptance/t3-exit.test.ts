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

describe('T3 fixed, latched exits', () => {
  it('holds at 79c, exits at 78c, stays latched through an 85c rebound and retries after 2 s', async () => {
    const h = await enterPositionAt80WithYesBid79({
      'T1-S-1': { fills: [{ qty: 2, priceCents: 76 }], outcome: 'TERMINAL' },
      'T1-S-2': { fills: [{ qty: 4, priceCents: 83 }], outcome: 'TERMINAL' },
    });

    expect(h.engine.snapshot().positions[0]?.stopReferenceTotalCents).toBe(474);
    expect(h.engine.snapshot().positions[0]?.stopReferencePerContractCents).toBe(79);

    // B(6) = 474, equal to B_entry, so no exit
    const eqRes = await h.dispatch(
      makeBook({ id: 'bk-eq', seq: 2, yesBids: [[79, 10]], noBids: [[20, 10]], executedAtMs: BASE_TIME_MS + 500 }),
    );
    expect(eqRes.commands).toEqual([]);
    expect(h.engine.state().production.ledger.positions['T1']?.exitLatched).toBe(false);

    // B(6) = 468 < 474: the stop latches and sells 6 at 76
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

    // 1 ms before the 2 s retry window opens
    const reboundEarly = await h.dispatch(
      makeBook({ id: 'bk-rebound-early', seq: 4, yesBids: [[85, 10]], noBids: [[15, 10]], executedAtMs: BASE_TIME_MS + 2_999 }),
    );
    expect(reboundEarly.commands).toEqual([]);
    expect(reboundEarly.audit.some((a) => a.kind === 'EXIT_BLOCKED' && a.reason === 'WAITING_RETRY')).toBe(true);
    expect(h.engine.state().production.ledger.positions['T1']?.exitLatched).toBe(true);

    // retry window open: priced from the fresh 85 bid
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

  it('prices from the fresh bid and blocks on no bids or a stale book, never overselling', async () => {
    const h75 = await enterPositionAt80WithYesBid79();
    const res75 = await h75.dispatch(
      makeBook({ id: 'bk-75', seq: 2, yesBids: [[75, 10]], noBids: [[20, 10]], executedAtMs: BASE_TIME_MS + 500 }),
    );
    expect(res75.commands).toHaveLength(1);
    expect(res75.commands[0]).toMatchObject({ type: 'PLACE_ORDER', side: 'SELL', qty: 6, limitPriceCents: 73 });

    const hNoBids = await enterPositionAt80WithYesBid79();
    const resNoBids = await hNoBids.dispatch(
      makeBook({ id: 'bk-empty', seq: 2, yesBids: [], noBids: [[20, 10]], executedAtMs: BASE_TIME_MS + 500 }),
    );
    expect(resNoBids.commands).toEqual([]);
    expect(resNoBids.audit.some((a) => a.kind === 'STOP_TRIGGERED')).toBe(true);
    expect(resNoBids.audit.some((a) => a.kind === 'EXIT_BLOCKED' && a.reason === 'EXIT_BLOCKED_NO_BIDS')).toBe(true);
    expect(hNoBids.engine.state().production.ledger.positions['T1']?.exitState).toBe('BLOCKED_NO_BIDS');
    expect(hNoBids.engine.state().production.ledger.positions['T1']?.exitLatched).toBe(true);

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

    const hOver = await enterPositionAt80WithYesBid79();
    await hOver.dispatch(
      makeBook({ id: 'bk-sell', seq: 2, yesBids: [[78, 10]], noBids: [[20, 10]], executedAtMs: BASE_TIME_MS + 500 }),
    );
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

    const ledgerBefore = hOver.engine.state().production.ledger;
    const directOver = applyFill(
      ledgerBefore,
      makeFill({ fillId: 'over-f2', orderId: 'T1-S-1', side: 'SELL', qty: 7, priceCents: 76 }),
      DEFAULT_CONFIG,
    );
    expect(directOver.result).toBe('OVERFILL');

    await hOver.dispatch(makeFill({ fillId: 'ok-f1', orderId: 'T1-S-1', side: 'SELL', qty: 4, priceCents: 76, executedAtMs: BASE_TIME_MS + 700 }));
    await hOver.dispatch(makeOutcome('T1-S-1', 'TERMINAL', BASE_TIME_MS + 800));
    const nextSell = await hOver.dispatch(
      makeBook({ id: 'bk-next', seq: 3, yesBids: [[77, 10]], noBids: [[20, 10]], executedAtMs: BASE_TIME_MS + 2_800 }),
    );
    expect(nextSell.commands).toHaveLength(1);
    expect(nextSell.commands[0]).toMatchObject({ type: 'PLACE_ORDER', side: 'SELL', qty: 2, limitPriceCents: 75 });
  });

  it('keeps the entry reference and latch across save/load', async () => {
    const h = await enterPositionAt80WithYesBid79({
      'T1-S-1': { fills: [{ qty: 2, priceCents: 76 }], outcome: 'TERMINAL' },
    });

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
    expect(h2.engine.snapshot().positions[0]?.stopReferenceTotalCents).toBe(316);
    expect(h2.engine.snapshot().positions[0]?.stopReferencePerContractCents).toBe(79);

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

  it('a stale or missing book never fires the stop', async () => {
    const h = await enterPositionAt80WithYesBid79();

    // a stale empty book is stored but must not latch the stop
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

    const hMissing = createHarness({
      script: {
        'T1-B-1': { fills: [{ qty: 4, priceCents: 80 }], outcome: 'UNKNOWN' },
      },
    });
    await hMissing.dispatch(makeBook({ id: 'bk-init', seq: 1, yesBids: [[79, 2], [78, 4]], noBids: [[20, 10]], executedAtMs: BASE_TIME_MS }));
    await hMissing.dispatch(makeTrade({ seq: 1, priceCents: 79, executedAtMs: BASE_TIME_MS }));
    await hMissing.dispatch(makeTrade({ seq: 2, priceCents: 80, executedAtMs: BASE_TIME_MS + 100 }));
    // (2*79 + 2*78) / 4 = 78.5
    expect(hMissing.engine.snapshot().positions[0]?.stopReferenceTotalCents).toBe(314);
    expect(hMissing.engine.snapshot().positions[0]?.stopReferencePerContractCents).toBe(78.5);

    const stateNoBook = hMissing.engine.state();
    delete stateNoBook.production.books['T1'];
    const hNoBook = createHarness({ startMs: BASE_TIME_MS + 200, state: stateNoBook });
    const recNoBook = await hNoBook.dispatch(makeOutcome('T1-B-1', 'TERMINAL', BASE_TIME_MS + 200));
    expect(recNoBook.commands).toEqual([]);
    expect(hNoBook.engine.state().production.ledger.positions['T1']?.exitLatched).toBe(false);
  });
});
