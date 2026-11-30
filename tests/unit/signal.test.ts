import { describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG } from '../../src/config.js';
import { initialSignalState, onTrade, startCooldown } from '../../src/signal.js';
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

describe('signal state machine (SPEC §2, §3)', () => {
  it('R-SIG-1..8: initialSignalState creates an empty unarmed state for the ticker', () => {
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

  it('R-SIG-1: arms on accepted trade at 79 without mutating input state', () => {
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

  it('R-SIG-4: crosses on 79 -> 80 and 78 -> 81 and consumes the arm', () => {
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

    // 78 -> 81 also crosses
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

  it('R-SIG-4, R-SIG-5: crossing exactly at armedUntilMs qualifies; 1 ms after expires and disarms', () => {
    const s0 = initialSignalState(TICKER);
    const { state: armed } = onTrade(s0, makeTrade({ seq: 1, priceCents: 79, executedAtMs: T0 }), makeCtx(), DEFAULT_CONFIG);
    const expiry = T0 + 60_000;

    // Exactly at expiry qualifies
    const { state: atExpiry, decision: dAtExpiry } = onTrade(
      armed,
      makeTrade({ seq: 2, priceCents: 80, executedAtMs: expiry }),
      makeCtx({ nowMs: expiry }),
      DEFAULT_CONFIG,
    );
    expect(dAtExpiry).toEqual({ kind: 'CROSSING' });
    expect(atExpiry.armedUntilMs).toBeNull();

    // 1 ms after expiry does not qualify -> ARM_EXPIRED
    const { state: afterExpiry, decision: dAfterExpiry } = onTrade(
      armed,
      makeTrade({ seq: 2, priceCents: 80, executedAtMs: expiry + 1 }),
      makeCtx({ nowMs: expiry + 1 }),
      DEFAULT_CONFIG,
    );
    expect(dAfterExpiry).toEqual({ kind: 'ARM_EXPIRED' });
    expect(afterExpiry.armedUntilMs).toBeNull();

    // Subsequent >= 80 trade after expiry produces HIGH_WITHOUT_ARM
    const { decision: dLater } = onTrade(
      afterExpiry,
      makeTrade({ seq: 3, priceCents: 82, executedAtMs: expiry + 500 }),
      makeCtx({ nowMs: expiry + 500 }),
      DEFAULT_CONFIG,
    );
    expect(dLater).toEqual({ kind: 'NONE', note: 'HIGH_WITHOUT_ARM' });
  });

  it('R-SIG-3, R-SIG-5: newer low while armed renews window (renewed: true); expiring low re-arms (renewed: false)', () => {
    const s0 = initialSignalState(TICKER);
    const { state: s1 } = onTrade(s0, makeTrade({ seq: 1, priceCents: 79, executedAtMs: T0 }), makeCtx(), DEFAULT_CONFIG);

    // Newer low at T0 + 30_000 (within 60_000 window) renews to T0 + 90_000
    const { state: s2, decision: d2 } = onTrade(
      s1,
      makeTrade({ seq: 2, priceCents: 75, executedAtMs: T0 + 30_000 }),
      makeCtx({ nowMs: T0 + 30_000 }),
      DEFAULT_CONFIG,
    );
    expect(d2).toEqual({ kind: 'ARMED', armedUntilMs: T0 + 90_000, renewed: true });
    expect(s2.armedUntilMs).toBe(T0 + 90_000);

    // Crossing at T0 + 70_000 (past original T0 + 60_000, within renewed T0 + 90_000) succeeds
    const { decision: d3 } = onTrade(
      s2,
      makeTrade({ seq: 3, priceCents: 80, executedAtMs: T0 + 70_000 }),
      makeCtx({ nowMs: T0 + 70_000 }),
      DEFAULT_CONFIG,
    );
    expect(d3).toEqual({ kind: 'CROSSING' });

    // Expiring trade <= 79 after T0 + 60_000 re-arms with renewed: false
    const { state: sAfterExp, decision: dReArm } = onTrade(
      s1,
      makeTrade({ seq: 2, priceCents: 77, executedAtMs: T0 + 60_001 }),
      makeCtx({ nowMs: T0 + 60_001 }),
      DEFAULT_CONFIG,
    );
    expect(dReArm).toEqual({ kind: 'ARMED', armedUntilMs: T0 + 60_001 + 60_000, renewed: false });
    expect(sAfterExp.armedUntilMs).toBe(T0 + 120_001);
  });

  it('R-SIG-4, R-SIG-6: already-high startup and >=80 without arm produce HIGH_WITHOUT_ARM', () => {
    const s0 = initialSignalState(TICKER);
    // First-ever trade 85 -> HIGH_WITHOUT_ARM
    const { state: s1, decision: d1 } = onTrade(s0, makeTrade({ seq: 1, priceCents: 85, executedAtMs: T0 }), makeCtx(), DEFAULT_CONFIG);
    expect(d1).toEqual({ kind: 'NONE', note: 'HIGH_WITHOUT_ARM' });
    expect(s1.armedUntilMs).toBeNull();
    expect(s1.lastPriceCents).toBe(85);

    // >=80 with prior >=80 and no arm -> HIGH_WITHOUT_ARM
    const { state: s2, decision: d2 } = onTrade(
      s1,
      makeTrade({ seq: 2, priceCents: 80, executedAtMs: T0 + 100 }),
      makeCtx({ nowMs: T0 + 100 }),
      DEFAULT_CONFIG,
    );
    expect(d2).toEqual({ kind: 'NONE', note: 'HIGH_WITHOUT_ARM' });
    expect(s2.lastPriceCents).toBe(80);

    // Crossing consumes arm: a second >=80 does not cross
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

  it('R-FRESH-1, R-FRESH-2, R-ORDER-1, R-ORDER-2: validates FUTURE -> DUPLICATE -> OUT_OF_ORDER -> STALE and leaves state unchanged on reject', () => {
    const s0 = initialSignalState(TICKER);
    const { state: s1 } = onTrade(
      s0,
      makeTrade({ id: 't-10', seq: 10, priceCents: 79, executedAtMs: T0 + 5_000 }),
      makeCtx({ nowMs: T0 + 5_000 }),
      DEFAULT_CONFIG,
    );
    const s1Snapshot = structuredClone(s1);

    // FUTURE: 1 ms above nowMs
    const fut = onTrade(
      s1,
      makeTrade({ id: 't-10', seq: 5, priceCents: 80, executedAtMs: T0 + 5_001 }),
      makeCtx({ nowMs: T0 + 5_000 }),
      DEFAULT_CONFIG,
    );
    expect(fut.decision).toEqual({ kind: 'REJECTED', reason: 'FUTURE' });
    expect(fut.state).toEqual(s1Snapshot);
    expect(s1).toEqual(s1Snapshot);

    // DUPLICATE: takes precedence over OUT_OF_ORDER and STALE
    const dup = onTrade(
      s1,
      makeTrade({ id: 't-10', seq: 5, priceCents: 80, executedAtMs: T0 }),
      makeCtx({ nowMs: T0 + 10_000 }),
      DEFAULT_CONFIG,
    );
    expect(dup.decision).toEqual({ kind: 'REJECTED', reason: 'DUPLICATE' });
    expect(dup.state).toEqual(s1Snapshot);

    // OUT_OF_ORDER: seq === lastSeq (new id)
    const eqSeq = onTrade(
      s1,
      makeTrade({ id: 't-10b', seq: 10, priceCents: 80, executedAtMs: T0 + 5_000 }),
      makeCtx({ nowMs: T0 + 5_000 }),
      DEFAULT_CONFIG,
    );
    expect(eqSeq.decision).toEqual({ kind: 'REJECTED', reason: 'OUT_OF_ORDER' });
    expect(eqSeq.state).toEqual(s1Snapshot);

    // OUT_OF_ORDER: seq < lastSeq
    const lowSeq = onTrade(
      s1,
      makeTrade({ id: 't-9', seq: 9, priceCents: 80, executedAtMs: T0 + 5_000 }),
      makeCtx({ nowMs: T0 + 5_000 }),
      DEFAULT_CONFIG,
    );
    expect(lowSeq.decision).toEqual({ kind: 'REJECTED', reason: 'OUT_OF_ORDER' });
    expect(lowSeq.state).toEqual(s1Snapshot);

    // OUT_OF_ORDER: executedAtMs < lastExecutedAtMs (takes precedence over STALE)
    const earlierTs = onTrade(
      s1,
      makeTrade({ id: 't-11', seq: 11, priceCents: 80, executedAtMs: T0 + 4_999 }),
      makeCtx({ nowMs: T0 + 10_000 }),
      DEFAULT_CONFIG,
    );
    expect(earlierTs.decision).toEqual({ kind: 'REJECTED', reason: 'OUT_OF_ORDER' });
    expect(earlierTs.state).toEqual(s1Snapshot);

    // STALE boundary: 2001 ms old rejected
    const stale = onTrade(
      s1,
      makeTrade({ id: 't-12', seq: 12, priceCents: 80, executedAtMs: T0 + 5_000 }),
      makeCtx({ nowMs: T0 + 7_001 }),
      DEFAULT_CONFIG,
    );
    expect(stale.decision).toEqual({ kind: 'REJECTED', reason: 'STALE' });
    expect(stale.state).toEqual(s1Snapshot);

    // STALE boundary: exactly 2000 ms old with same executedAtMs and higher seq accepted
    const freshBoundary = onTrade(
      s1,
      makeTrade({ id: 't-13', seq: 13, priceCents: 80, executedAtMs: T0 + 5_000 }),
      makeCtx({ nowMs: T0 + 7_000 }),
      DEFAULT_CONFIG,
    );
    expect(freshBoundary.decision).toEqual({ kind: 'CROSSING' });
  });

  it('R-ORDER-4, R-ORDER-2: rejects prices outside integer 1..99 with INVALID_PRICE before DUPLICATE, leaving state unchanged; 1 and 99 are valid', () => {
    const s0 = initialSignalState(TICKER);
    const { state: sArmed } = onTrade(
      s0,
      makeTrade({ id: 't-1', seq: 1, priceCents: 1, executedAtMs: T0 }),
      makeCtx({ nowMs: T0 }),
      DEFAULT_CONFIG,
    );
    expect(sArmed.armedUntilMs).toBe(T0 + 60_000);
    const snap = structuredClone(sArmed);

    // 0c trade does not arm (even on fresh state) and returns INVALID_PRICE
    const zeroUnarmed = onTrade(
      s0,
      makeTrade({ id: 't-0', seq: 1, priceCents: 0, executedAtMs: T0 }),
      makeCtx({ nowMs: T0 }),
      DEFAULT_CONFIG,
    );
    expect(zeroUnarmed.decision).toEqual({ kind: 'REJECTED', reason: 'INVALID_PRICE' });
    expect(zeroUnarmed.state).toEqual(s0);

    // 100c trade while armed does not cross and returns INVALID_PRICE
    const hundredArmed = onTrade(
      sArmed,
      makeTrade({ id: 't-100', seq: 2, priceCents: 100, executedAtMs: T0 + 100 }),
      makeCtx({ nowMs: T0 + 100 }),
      DEFAULT_CONFIG,
    );
    expect(hundredArmed.decision).toEqual({ kind: 'REJECTED', reason: 'INVALID_PRICE' });
    expect(hundredArmed.state).toEqual(snap);

    // Non-integer price -> INVALID_PRICE
    const frac = onTrade(
      sArmed,
      makeTrade({ id: 't-frac', seq: 2, priceCents: 79.5, executedAtMs: T0 + 100 }),
      makeCtx({ nowMs: T0 + 100 }),
      DEFAULT_CONFIG,
    );
    expect(frac.decision).toEqual({ kind: 'REJECTED', reason: 'INVALID_PRICE' });
    expect(frac.state).toEqual(snap);

    // INVALID_PRICE takes precedence over DUPLICATE (reusing id 't-1')
    const invalidOverDup = onTrade(
      sArmed,
      makeTrade({ id: 't-1', seq: 1, priceCents: 0, executedAtMs: T0 }),
      makeCtx({ nowMs: T0 }),
      DEFAULT_CONFIG,
    );
    expect(invalidOverDup.decision).toEqual({ kind: 'REJECTED', reason: 'INVALID_PRICE' });
    expect(invalidOverDup.state).toEqual(snap);

    // 99c crosses validly when armed
    const ninetyNine = onTrade(
      sArmed,
      makeTrade({ id: 't-99', seq: 2, priceCents: 99, executedAtMs: T0 + 100 }),
      makeCtx({ nowMs: T0 + 100 }),
      DEFAULT_CONFIG,
    );
    expect(ninetyNine.decision).toEqual({ kind: 'CROSSING' });
  });

  it('R-SIG-2, R-SIG-7: lows while contractActive are ignored for arming but update lastPriceCents', () => {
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

    // Once contract becomes inactive, an 80 trade cannot cross because the earlier low never armed
    const { state: s2, decision: d2 } = onTrade(
      s1,
      makeTrade({ seq: 2, priceCents: 80, executedAtMs: T0 + 1_000 }),
      makeCtx({ nowMs: T0 + 1_000, contractActive: false }),
      DEFAULT_CONFIG,
    );
    expect(d2).toEqual({ kind: 'NONE', note: 'HIGH_WITHOUT_ARM' });

    // A new low while eligible arms, then 80 crosses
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

  it('R-SIG-2, R-SIG-7, R-SIG-8: startCooldown clears arm, blocks arming until cooldownUntilMs, updates lastPriceCents, and requires a fresh low after cooldown', () => {
    const s0 = initialSignalState(TICKER);
    const { state: armed } = onTrade(s0, makeTrade({ seq: 1, priceCents: 79, executedAtMs: T0 }), makeCtx(), DEFAULT_CONFIG);
    const armedSnap = structuredClone(armed);

    const cooled = startCooldown(armed, T0 + 1_000, DEFAULT_CONFIG);
    expect(armed).toEqual(armedSnap);
    expect(cooled.armedUntilMs).toBeNull();
    expect(cooled.cooldownUntilMs).toBe(T0 + 61_000);
    // Seen trade ids array is copied, not shared
    expect(cooled.seenTradeIds).not.toBe(armed.seenTradeIds);

    // 1 ms before cooldown ends: low does not arm, but updates lastPriceCents
    const { state: c1, decision: cd1 } = onTrade(
      cooled,
      makeTrade({ seq: 2, priceCents: 75, executedAtMs: T0 + 60_999 }),
      makeCtx({ nowMs: T0 + 60_999 }),
      DEFAULT_CONFIG,
    );
    expect(cd1).toEqual({ kind: 'NONE', note: 'INELIGIBLE_LOW' });
    expect(c1.armedUntilMs).toBeNull();
    expect(c1.lastPriceCents).toBe(75);

    // High trade during cooldown updates lastPriceCents to 82
    const { state: c2, decision: cd2 } = onTrade(
      c1,
      makeTrade({ seq: 3, priceCents: 82, executedAtMs: T0 + 60_999 }),
      makeCtx({ nowMs: T0 + 60_999 }),
      DEFAULT_CONFIG,
    );
    expect(cd2).toEqual({ kind: 'NONE', note: 'HIGH_WITHOUT_ARM' });
    expect(c2.lastPriceCents).toBe(82);

    // At exact cooldownUntilMs: >=80 does not cross (no arm, prior price 82)
    const { state: c3, decision: cd3 } = onTrade(
      c2,
      makeTrade({ seq: 4, priceCents: 80, executedAtMs: T0 + 61_000 }),
      makeCtx({ nowMs: T0 + 61_000 }),
      DEFAULT_CONFIG,
    );
    expect(cd3).toEqual({ kind: 'NONE', note: 'HIGH_WITHOUT_ARM' });

    // At exact cooldownUntilMs (seq 5): fresh <=79 low arms
    const { state: c4, decision: cd4 } = onTrade(
      c3,
      makeTrade({ seq: 5, priceCents: 79, executedAtMs: T0 + 61_000 }),
      makeCtx({ nowMs: T0 + 61_000 }),
      DEFAULT_CONFIG,
    );
    expect(cd4).toEqual({ kind: 'ARMED', armedUntilMs: T0 + 121_000, renewed: false });

    // Subsequent crossing succeeds
    const { state: c5, decision: cd5 } = onTrade(
      c4,
      makeTrade({ seq: 6, priceCents: 80, executedAtMs: T0 + 61_500 }),
      makeCtx({ nowMs: T0 + 61_500 }),
      DEFAULT_CONFIG,
    );
    expect(cd5).toEqual({ kind: 'CROSSING' });
    expect(c5.armedUntilMs).toBeNull();
  });

  it('R-SIG-2, R-SIG-7: low during cooldown followed by >=80 after cooldown still does not cross; contractActive blocks crossing', () => {
    const s0 = initialSignalState(TICKER);
    const cooled = startCooldown(s0, T0, DEFAULT_CONFIG);

    // Low during cooldown updates lastPriceCents to 75, does not arm
    const { state: c1, decision: d1 } = onTrade(
      cooled,
      makeTrade({ seq: 1, priceCents: 75, executedAtMs: T0 + 30_000 }),
      makeCtx({ nowMs: T0 + 30_000 }),
      DEFAULT_CONFIG,
    );
    expect(d1).toEqual({ kind: 'NONE', note: 'INELIGIBLE_LOW' });
    expect(c1.lastPriceCents).toBe(75);

    // At cooldown end, 80 arrives without a fresh post-cooldown low -> no cross
    const { decision: d2 } = onTrade(
      c1,
      makeTrade({ seq: 2, priceCents: 80, executedAtMs: T0 + 60_000 }),
      makeCtx({ nowMs: T0 + 60_000 }),
      DEFAULT_CONFIG,
    );
    expect(d2).toEqual({ kind: 'NONE', note: 'HIGH_WITHOUT_ARM' });

    // If armed while inactive, then contractActive becomes true, >=80 returns NO_CROSS
    const { state: armed } = onTrade(s0, makeTrade({ seq: 1, priceCents: 79, executedAtMs: T0 }), makeCtx(), DEFAULT_CONFIG);
    const { decision: blockedCross } = onTrade(
      armed,
      makeTrade({ seq: 2, priceCents: 80, executedAtMs: T0 + 1_000 }),
      makeCtx({ nowMs: T0 + 1_000, contractActive: true }),
      DEFAULT_CONFIG,
    );
    expect(blockedCross).toEqual({ kind: 'NONE', note: 'NO_CROSS' });
  });
});
