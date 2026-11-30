import { describe, expect, it } from 'vitest';
import { ScriptedExchangeAdapter } from '../../src/adapter.js';
import { ManualClock } from '../../src/clock.js';
import type { CancelOrderCommand, PlaceOrderCommand } from '../../src/types.js';

function makePlaceCmd(orderId: string, side: 'BUY' | 'SELL' = 'BUY', qty = 6): PlaceOrderCommand {
  return {
    type: 'PLACE_ORDER',
    commandId: `cmd-${orderId}`,
    target: 'PRODUCTION',
    orderId,
    ticker: 'T1',
    gameId: 'G1',
    side,
    tif: 'IOC',
    limitPriceCents: side === 'BUY' ? 80 : 75,
    qty,
  };
}

describe('ScriptedExchangeAdapter (SPEC §10)', () => {
  it('R-LED-2 / SPEC §10: submit yields once, records command, and queues scripted fills (fee = qty * 1c) then outcome', async () => {
    const clock = new ManualClock(1_000_000);
    const adapter = new ScriptedExchangeAdapter(
      {
        'T1-B-1': {
          fills: [
            { qty: 2, priceCents: 79 },
            { qty: 4, priceCents: 80 },
          ],
          outcome: 'TERMINAL',
        },
      },
      clock,
    );

    const cmd = makePlaceCmd('T1-B-1', 'BUY', 6);
    const promise = adapter.submit(cmd);
    // submit yields once before queueing
    expect(adapter.drain()).toEqual([]);

    await promise;
    expect(adapter.submitted).toEqual([cmd]);
    expect(adapter.drain()).toEqual([
      {
        type: 'FILL',
        fillId: 'T1-B-1-f1',
        orderId: 'T1-B-1',
        side: 'BUY',
        qty: 2,
        priceCents: 79,
        feeCents: 2,
        executedAtMs: 1_000_000,
        receivedAtMs: 1_000_000,
      },
      {
        type: 'FILL',
        fillId: 'T1-B-1-f2',
        orderId: 'T1-B-1',
        side: 'BUY',
        qty: 4,
        priceCents: 80,
        feeCents: 4,
        executedAtMs: 1_000_000,
        receivedAtMs: 1_000_000,
      },
      {
        type: 'ORDER_OUTCOME',
        orderId: 'T1-B-1',
        status: 'TERMINAL',
        receivedAtMs: 1_000_000,
      },
    ]);
    // Second drain is empty
    expect(adapter.drain()).toEqual([]);
  });

  it('SPEC §10: supports UNKNOWN outcome, outcome=null, unscripted pending orders, rejection, and CANCEL_ORDER', async () => {
    const clock = new ManualClock(2_000_000);
    const adapter = new ScriptedExchangeAdapter(
      {
        'T1-B-1': { fills: [{ qty: 3, priceCents: 80 }], outcome: 'UNKNOWN' },
        'T1-B-2': { fills: [], outcome: null },
        'T1-B-3': { fills: [{ qty: 1, priceCents: 80 }], outcome: 'TERMINAL', reject: true },
      },
      clock,
    );

    await adapter.submit(makePlaceCmd('T1-B-1'));
    expect(adapter.drain()).toEqual([
      {
        type: 'FILL',
        fillId: 'T1-B-1-f1',
        orderId: 'T1-B-1',
        side: 'BUY',
        qty: 3,
        priceCents: 80,
        feeCents: 3,
        executedAtMs: 2_000_000,
        receivedAtMs: 2_000_000,
      },
      {
        type: 'ORDER_OUTCOME',
        orderId: 'T1-B-1',
        status: 'UNKNOWN',
        receivedAtMs: 2_000_000,
      },
    ]);

    // outcome null & unscripted leave order PENDING with no queued events
    await adapter.submit(makePlaceCmd('T1-B-2'));
    await adapter.submit(makePlaceCmd('T1-B-99'));
    expect(adapter.drain()).toEqual([]);

    // reject throws and queues nothing
    await expect(adapter.submit(makePlaceCmd('T1-B-3'))).rejects.toThrow();
    expect(adapter.drain()).toEqual([]);

    // CANCEL_ORDER is only recorded
    const cancel: CancelOrderCommand = {
      type: 'CANCEL_ORDER',
      commandId: 'cmd-cancel',
      target: 'PRODUCTION',
      orderId: 'T1-B-1',
      reason: 'PAUSE',
    };
    await adapter.submit(cancel);
    expect(adapter.drain()).toEqual([]);
    expect(adapter.submitted).toHaveLength(5);
    expect(adapter.submitted[4]).toEqual(cancel);
  });
});
