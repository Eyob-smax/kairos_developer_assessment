import { describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG } from '../../src/config.js';
import { initialSignalState, onTrade, resetArm, startCooldown } from '../../src/signal.js';
import type { SignalContext, TradeEvent } from '../../src/types.js';

const T0 = 1_700_000_000_000;
const TICKER = 'KXGAME-YES';
const GAME_ID = 'GAME-1';

function makeTrade(overrides: Partial<TradeEvent> = {}): TradeEvent {
  const executedAtMs = overrides.executedAtMs ?? T0;
  return {
    type: 'TRADE',
    id: overrides.id ?? `tr-${overrides.seq ?? 1}`,
    ticker: overrides.ticker ?? TICKER,
    gameId: overrides.gameId ?? GAME_ID,
    seq: overrides.seq ?? 1,
    executedAtMs,
    receivedAtMs: overrides.receivedAtMs ?? executedAtMs,
    priceCents: overrides.priceCents ?? 79,
  };
}

function makeCtx(overrides: Partial<SignalContext> = {}): SignalContext {
  return {
    nowMs: overrides.nowMs ?? T0,
    contractActive: overrides.contractActive ?? false,
  };
}

describe('signal', () => {
  it('starts unarmed', () => {
    const state = initialSignalState(TICKER);
    expect(state).toEqual({
      ticker: TICKER,
      lastSeq: null,
      lastExecutedAtMs: null,
      lastPriceCents: null,
      seenTradeIds: [],
      armedUntilMs: null,
      cooldownUntilMs: null,
    });
  });

  it('arms on a 79c trade', () => {
    const s0 = initialSignalState(TICKER);
    const snapshot = structuredClone(s0);
    const { state: s1, decision } = onTrade(s0, makeTrade({ seq: 1, priceCents: 79, executedAtMs: T0 }), makeCtx(), DEFAULT_CONFIG);

    expect(s0).toEqual(snapshot);
    expect(decision).toEqual({ kind: 'ARMED', armedUntilMs: T0 + 60_000, renewed: false });
    expect(s1).toEqual({
      ticker: TICKER,
      lastSeq: 1,
      lastExecutedAtMs: T0,
      lastPriceCents: 79,
      seenTradeIds: ['tr-1'],
      armedUntilMs: T0 + 60_000,
      cooldownUntilMs: null,
    });
  });

  it('crosses from below 80c and consumes the arm', () => {
    const s0 = initialSignalState(TICKER);
    const { state: s1 } = onTrade(s0, makeTrade({ seq: 1, priceCents: 79, executedAtMs: T0 }), makeCtx(), DEFAULT_CONFIG);
    const { state: s2, decision: d2 } = onTrade(
      s1,
      makeTrade({ seq: 2, priceCents: 80, executedAtMs: T0 + 1_000 }),
      makeCtx({ nowMs: T0 + 1_000 }),
      DEFAULT_CONFIG,
    );
    expect(d2).toEqual({ kind: 'CROSSING' });
    expect(s2.armedUntilMs).toBeNull();
    expect(s2.lastPriceCents).toBe(80);
    expect(s2.seenTradeIds).toEqual(['tr-1', 'tr-2']);

    const { state: a1 } = onTrade(s0, makeTrade({ seq: 1, priceCents: 78, executedAtMs: T0 }), makeCtx(), DEFAULT_CONFIG);
    const { state: a2, decision: ad2 } = onTrade(
      a1,
      makeTrade({ seq: 2, priceCents: 81, executedAtMs: T0 + 500 }),
      makeCtx({ nowMs: T0 + 500 }),
      DEFAULT_CONFIG,
    );
    expect(ad2).toEqual({ kind: 'CROSSING' });
    expect(a2.armedUntilMs).toBeNull();
    expect(a2.lastPriceCents).toBe(81);
  });

  it('crosses at the expiry instant but not 1 ms later', () => {
    const s0 = initialSignalState(TICKER);
    const { state: armed } = onTrade(s0, makeTrade({ seq: 1, priceCents: 79, executedAtMs: T0 }), makeCtx(), DEFAULT_CONFIG);
    const expiry = T0 + 60_000;

    // the expiry instant itself counts
    const { state: atExpiry, decision: dAtExpiry } = onTrade(
      armed,
      makeTrade({ seq: 2, priceCents: 80, executedAtMs: expiry }),
      makeCtx({ nowMs: expiry }),
      DEFAULT_CONFIG,
    );
    expect(dAtExpiry).toEqual({ kind: 'CROSSING' });
    expect(atExpiry.armedUntilMs).toBeNull();

    // 1 ms after expiry
    const { state: afterExpiry, decision: dAfterExpiry } = onTrade(
      armed,
      makeTrade({ seq: 2, priceCents: 80, executedAtMs: expiry + 1 }),
      makeCtx({ nowMs: expiry + 1 }),
      DEFAULT_CONFIG,
    );
    expect(dAfterExpiry).toEqual({ kind: 'ARM_EXPIRED' });
    expect(afterExpiry.armedUntilMs).toBeNull();

    const { decision: dLater } = onTrade(
      afterExpiry,
      makeTrade({ seq: 3, priceCents: 82, executedAtMs: expiry + 500 }),
      makeCtx({ nowMs: expiry + 500 }),
      DEFAULT_CONFIG,
    );
    expect(dLater).toEqual({ kind: 'NONE', note: 'HIGH_WITHOUT_ARM' });
  });

  it('a newer low renews the window', () => {
    const s0 = initialSignalState(TICKER);
    const { state: s1 } = onTrade(s0, makeTrade({ seq: 1, priceCents: 79, executedAtMs: T0 }), makeCtx(), DEFAULT_CONFIG);

    // a newer low at +30 s moves expiry to +90 s
    const { state: s2, decision: d2 } = onTrade(
      s1,
      makeTrade({ seq: 2, priceCents: 75, executedAtMs: T0 + 30_000 }),
      makeCtx({ nowMs: T0 + 30_000 }),
      DEFAULT_CONFIG,
    );
    expect(d2).toEqual({ kind: 'ARMED', armedUntilMs: T0 + 90_000, renewed: true });
    expect(s2.armedUntilMs).toBe(T0 + 90_000);

    // +70 s is past the first window but inside the renewed one
    const { decision: d3 } = onTrade(
      s2,
      makeTrade({ seq: 3, priceCents: 80, executedAtMs: T0 + 70_000 }),
      makeCtx({ nowMs: T0 + 70_000 }),
      DEFAULT_CONFIG,
    );
    expect(d3).toEqual({ kind: 'CROSSING' });

    const { state: sAfterExp, decision: dReArm } = onTrade(
      s1,
      makeTrade({ seq: 2, priceCents: 77, executedAtMs: T0 + 60_001 }),
      makeCtx({ nowMs: T0 + 60_001 }),
      DEFAULT_CONFIG,
    );
    expect(dReArm).toEqual({ kind: 'ARMED', armedUntilMs: T0 + 60_001 + 60_000, renewed: false });
    expect(sAfterExp.armedUntilMs).toBe(T0 + 120_001);
  });

  it('ignores high trades with no arm', () => {
    const s0 = initialSignalState(TICKER);
    const { state: s1, decision: d1 } = onTrade(s0, makeTrade({ seq: 1, priceCents: 85, executedAtMs: T0 }), makeCtx(), DEFAULT_CONFIG);
    expect(d1).toEqual({ kind: 'NONE', note: 'HIGH_WITHOUT_ARM' });
    expect(s1.armedUntilMs).toBeNull();
    expect(s1.lastPriceCents).toBe(85);

    const { state: s2, decision: d2 } = onTrade(
      s1,
      makeTrade({ seq: 2, priceCents: 80, executedAtMs: T0 + 100 }),
      makeCtx({ nowMs: T0 + 100 }),
      DEFAULT_CONFIG,
    );
    expect(d2).toEqual({ kind: 'NONE', note: 'HIGH_WITHOUT_ARM' });
    expect(s2.lastPriceCents).toBe(80);

    const { state: s3 } = onTrade(
      s2,
      makeTrade({ seq: 3, priceCents: 79, executedAtMs: T0 + 200 }),
      makeCtx({ nowMs: T0 + 200 }),
      DEFAULT_CONFIG,
    );
    const { state: s4, decision: d4 } = onTrade(
      s3,
      makeTrade({ seq: 4, priceCents: 80, executedAtMs: T0 + 300 }),
      makeCtx({ nowMs: T0 + 300 }),
      DEFAULT_CONFIG,
    );
    expect(d4).toEqual({ kind: 'CROSSING' });

    const { decision: d5 } = onTrade(
      s4,
      makeTrade({ seq: 5, priceCents: 82, executedAtMs: T0 + 400 }),
      makeCtx({ nowMs: T0 + 400 }),
      DEFAULT_CONFIG,
    );
    expect(d5).toEqual({ kind: 'NONE', note: 'HIGH_WITHOUT_ARM' });
  });

  it('rejects future, duplicate, out-of-order and stale trades without changing state', () => {
    const s0 = initialSignalState(TICKER);
    const { state: s1 } = onTrade(
      s0,
      makeTrade({ id: 't-10', seq: 10, priceCents: 79, executedAtMs: T0 + 5_000 }),
      makeCtx({ nowMs: T0 + 5_000 }),
      DEFAULT_CONFIG,
    );
    const s1Snapshot = structuredClone(s1);

    const fut = onTrade(
      s1,
      makeTrade({ id: 't-10', seq: 5, priceCents: 80, executedAtMs: T0 + 5_001 }),
      makeCtx({ nowMs: T0 + 5_000 }),
      DEFAULT_CONFIG,
    );
    expect(fut.decision).toEqual({ kind: 'REJECTED', reason: 'FUTURE' });
    expect(fut.state).toEqual(s1Snapshot);
    expect(s1).toEqual(s1Snapshot);

    const dup = onTrade(
      s1,
      makeTrade({ id: 't-10', seq: 5, priceCents: 80, executedAtMs: T0 }),
      makeCtx({ nowMs: T0 + 10_000 }),
      DEFAULT_CONFIG,
    );
    expect(dup.decision).toEqual({ kind: 'REJECTED', reason: 'DUPLICATE' });
    expect(dup.state).toEqual(s1Snapshot);

    const eqSeq = onTrade(
      s1,
      makeTrade({ id: 't-10b', seq: 10, priceCents: 80, executedAtMs: T0 + 5_000 }),
      makeCtx({ nowMs: T0 + 5_000 }),
      DEFAULT_CONFIG,
    );
    expect(eqSeq.decision).toEqual({ kind: 'REJECTED', reason: 'OUT_OF_ORDER' });
    expect(eqSeq.state).toEqual(s1Snapshot);

    const lowSeq = onTrade(
      s1,
      makeTrade({ id: 't-9', seq: 9, priceCents: 80, executedAtMs: T0 + 5_000 }),
      makeCtx({ nowMs: T0 + 5_000 }),
      DEFAULT_CONFIG,
    );
    expect(lowSeq.decision).toEqual({ kind: 'REJECTED', reason: 'OUT_OF_ORDER' });
    expect(lowSeq.state).toEqual(s1Snapshot);

    const earlierTs = onTrade(
      s1,
      makeTrade({ id: 't-11', seq: 11, priceCents: 80, executedAtMs: T0 + 4_999 }),
      makeCtx({ nowMs: T0 + 10_000 }),
      DEFAULT_CONFIG,
    );
    expect(earlierTs.decision).toEqual({ kind: 'REJECTED', reason: 'OUT_OF_ORDER' });
    expect(earlierTs.state).toEqual(s1Snapshot);

    // 2001 ms old
    const stale = onTrade(
      s1,
      makeTrade({ id: 't-12', seq: 12, priceCents: 80, executedAtMs: T0 + 5_000 }),
      makeCtx({ nowMs: T0 + 7_001 }),
      DEFAULT_CONFIG,
    );
    expect(stale.decision).toEqual({ kind: 'REJECTED', reason: 'STALE' });
    expect(stale.state).toEqual(s1Snapshot);

    // exactly 2000 ms old
    const freshBoundary = onTrade(
      s1,
      makeTrade({ id: 't-13', seq: 13, priceCents: 80, executedAtMs: T0 + 5_000 }),
      makeCtx({ nowMs: T0 + 7_000 }),
      DEFAULT_CONFIG,
    );
    expect(freshBoundary.decision).toEqual({ kind: 'CROSSING' });
  });

  it('rejects prices outside 1-99c', () => {
    const s0 = initialSignalState(TICKER);
    const { state: sArmed } = onTrade(
      s0,
      makeTrade({ id: 't-1', seq: 1, priceCents: 1, executedAtMs: T0 }),
      makeCtx({ nowMs: T0 }),
      DEFAULT_CONFIG,
    );
    expect(sArmed.armedUntilMs).toBe(T0 + 60_000);
    const snap = structuredClone(sArmed);

    const zeroUnarmed = onTrade(
      s0,
      makeTrade({ id: 't-0', seq: 1, priceCents: 0, executedAtMs: T0 }),
      makeCtx({ nowMs: T0 }),
      DEFAULT_CONFIG,
    );
    expect(zeroUnarmed.decision).toEqual({ kind: 'REJECTED', reason: 'INVALID_PRICE' });
    expect(zeroUnarmed.state).toEqual(s0);

    const hundredArmed = onTrade(
      sArmed,
      makeTrade({ id: 't-100', seq: 2, priceCents: 100, executedAtMs: T0 + 100 }),
      makeCtx({ nowMs: T0 + 100 }),
      DEFAULT_CONFIG,
    );
    expect(hundredArmed.decision).toEqual({ kind: 'REJECTED', reason: 'INVALID_PRICE' });
    expect(hundredArmed.state).toEqual(snap);

    const frac = onTrade(
      sArmed,
      makeTrade({ id: 't-frac', seq: 2, priceCents: 79.5, executedAtMs: T0 + 100 }),
      makeCtx({ nowMs: T0 + 100 }),
      DEFAULT_CONFIG,
    );
    expect(frac.decision).toEqual({ kind: 'REJECTED', reason: 'INVALID_PRICE' });
    expect(frac.state).toEqual(snap);

    const invalidOverDup = onTrade(
      sArmed,
      makeTrade({ id: 't-1', seq: 1, priceCents: 0, executedAtMs: T0 }),
      makeCtx({ nowMs: T0 }),
      DEFAULT_CONFIG,
    );
    expect(invalidOverDup.decision).toEqual({ kind: 'REJECTED', reason: 'INVALID_PRICE' });
    expect(invalidOverDup.state).toEqual(snap);

    const ninetyNine = onTrade(
      sArmed,
      makeTrade({ id: 't-99', seq: 2, priceCents: 99, executedAtMs: T0 + 100 }),
      makeCtx({ nowMs: T0 + 100 }),
      DEFAULT_CONFIG,
    );
    expect(ninetyNine.decision).toEqual({ kind: 'CROSSING' });
  });

  it('does not arm while the contract is active', () => {
    const s0 = initialSignalState(TICKER);
    const { state: s1, decision: d1 } = onTrade(
      s0,
      makeTrade({ seq: 1, priceCents: 75, executedAtMs: T0 }),
      makeCtx({ nowMs: T0, contractActive: true }),
      DEFAULT_CONFIG,
    );
    expect(d1).toEqual({ kind: 'NONE', note: 'INELIGIBLE_LOW' });
    expect(s1.armedUntilMs).toBeNull();
    expect(s1.lastPriceCents).toBe(75);
    expect(s1.lastSeq).toBe(1);
    expect(s1.seenTradeIds).toEqual(['tr-1']);

    const { state: s2, decision: d2 } = onTrade(
      s1,
      makeTrade({ seq: 2, priceCents: 80, executedAtMs: T0 + 1_000 }),
      makeCtx({ nowMs: T0 + 1_000, contractActive: false }),
      DEFAULT_CONFIG,
    );
    expect(d2).toEqual({ kind: 'NONE', note: 'HIGH_WITHOUT_ARM' });

    const { state: s3, decision: d3 } = onTrade(
      s2,
      makeTrade({ seq: 3, priceCents: 79, executedAtMs: T0 + 2_000 }),
      makeCtx({ nowMs: T0 + 2_000, contractActive: false }),
      DEFAULT_CONFIG,
    );
    expect(d3).toEqual({ kind: 'ARMED', armedUntilMs: T0 + 62_000, renewed: false });

    const { decision: d4 } = onTrade(
      s3,
      makeTrade({ seq: 4, priceCents: 80, executedAtMs: T0 + 3_000 }),
      makeCtx({ nowMs: T0 + 3_000, contractActive: false }),
      DEFAULT_CONFIG,
    );
    expect(d4).toEqual({ kind: 'CROSSING' });
  });

  it('cooldown blocks arming and needs a fresh low afterwards', () => {
    const s0 = initialSignalState(TICKER);
    const { state: armed } = onTrade(s0, makeTrade({ seq: 1, priceCents: 79, executedAtMs: T0 }), makeCtx(), DEFAULT_CONFIG);
    const armedSnap = structuredClone(armed);

    const cooled = startCooldown(armed, T0 + 1_000, DEFAULT_CONFIG);
    expect(armed).toEqual(armedSnap);
    expect(cooled.armedUntilMs).toBeNull();
    expect(cooled.cooldownUntilMs).toBe(T0 + 61_000);
    expect(cooled.seenTradeIds).not.toBe(armed.seenTradeIds);

    // 1 ms before cooldown ends
    const { state: c1, decision: cd1 } = onTrade(
      cooled,
      makeTrade({ seq: 2, priceCents: 75, executedAtMs: T0 + 60_999 }),
      makeCtx({ nowMs: T0 + 60_999 }),
      DEFAULT_CONFIG,
    );
    expect(cd1).toEqual({ kind: 'NONE', note: 'INELIGIBLE_LOW' });
    expect(c1.armedUntilMs).toBeNull();
    expect(c1.lastPriceCents).toBe(75);

    const { state: c2, decision: cd2 } = onTrade(
      c1,
      makeTrade({ seq: 3, priceCents: 82, executedAtMs: T0 + 60_999 }),
      makeCtx({ nowMs: T0 + 60_999 }),
      DEFAULT_CONFIG,
    );
    expect(cd2).toEqual({ kind: 'NONE', note: 'HIGH_WITHOUT_ARM' });
    expect(c2.lastPriceCents).toBe(82);

    const { state: c3, decision: cd3 } = onTrade(
      c2,
      makeTrade({ seq: 4, priceCents: 80, executedAtMs: T0 + 61_000 }),
      makeCtx({ nowMs: T0 + 61_000 }),
      DEFAULT_CONFIG,
    );
    expect(cd3).toEqual({ kind: 'NONE', note: 'HIGH_WITHOUT_ARM' });

    // at cooldown end a fresh low arms again
    const { state: c4, decision: cd4 } = onTrade(
      c3,
      makeTrade({ seq: 5, priceCents: 79, executedAtMs: T0 + 61_000 }),
      makeCtx({ nowMs: T0 + 61_000 }),
      DEFAULT_CONFIG,
    );
    expect(cd4).toEqual({ kind: 'ARMED', armedUntilMs: T0 + 121_000, renewed: false });

    const { state: c5, decision: cd5 } = onTrade(
      c4,
      makeTrade({ seq: 6, priceCents: 80, executedAtMs: T0 + 61_500 }),
      makeCtx({ nowMs: T0 + 61_500 }),
      DEFAULT_CONFIG,
    );
    expect(cd5).toEqual({ kind: 'CROSSING' });
    expect(c5.armedUntilMs).toBeNull();
  });

  it('a low inside cooldown cannot set up a crossing after it', () => {
    const s0 = initialSignalState(TICKER);
    const cooled = startCooldown(s0, T0, DEFAULT_CONFIG);

    const { state: c1, decision: d1 } = onTrade(
      cooled,
      makeTrade({ seq: 1, priceCents: 75, executedAtMs: T0 + 30_000 }),
      makeCtx({ nowMs: T0 + 30_000 }),
      DEFAULT_CONFIG,
    );
    expect(d1).toEqual({ kind: 'NONE', note: 'INELIGIBLE_LOW' });
    expect(c1.lastPriceCents).toBe(75);

    const { decision: d2 } = onTrade(
      c1,
      makeTrade({ seq: 2, priceCents: 80, executedAtMs: T0 + 60_000 }),
      makeCtx({ nowMs: T0 + 60_000 }),
      DEFAULT_CONFIG,
    );
    expect(d2).toEqual({ kind: 'NONE', note: 'HIGH_WITHOUT_ARM' });

    const { state: armed } = onTrade(s0, makeTrade({ seq: 1, priceCents: 79, executedAtMs: T0 }), makeCtx(), DEFAULT_CONFIG);
    const { decision: blockedCross } = onTrade(
      armed,
      makeTrade({ seq: 2, priceCents: 80, executedAtMs: T0 + 1_000 }),
      makeCtx({ nowMs: T0 + 1_000, contractActive: true }),
      DEFAULT_CONFIG,
    );
    expect(blockedCross).toEqual({ kind: 'NONE', note: 'NO_CROSS' });
  });

  it('resetArm clears armedUntilMs while keeping cooldown and stream state', () => {
    const s0 = initialSignalState(TICKER);
    const { state: armed } = onTrade(s0, makeTrade({ seq: 1, priceCents: 79, executedAtMs: T0 }), makeCtx(), DEFAULT_CONFIG);
    const withCooldown = { ...armed, cooldownUntilMs: T0 + 30_000 };
    const snap = structuredClone(withCooldown);

    const reset = resetArm(withCooldown);
    expect(withCooldown).toEqual(snap);
    expect(reset.armedUntilMs).toBeNull();
    expect(reset.cooldownUntilMs).toBe(T0 + 30_000);
    expect(reset.lastSeq).toBe(1);
    expect(reset.lastPriceCents).toBe(79);
    expect(reset.seenTradeIds).toEqual(['tr-1']);
    expect(reset.seenTradeIds).not.toBe(withCooldown.seenTradeIds);

    const { decision: noCross } = onTrade(
      reset,
      makeTrade({ seq: 2, priceCents: 80, executedAtMs: T0 + 35_000 }),
      makeCtx({ nowMs: T0 + 35_000 }),
      DEFAULT_CONFIG,
    );
    expect(noCross).toEqual({ kind: 'NONE', note: 'HIGH_WITHOUT_ARM' });
  });
});
