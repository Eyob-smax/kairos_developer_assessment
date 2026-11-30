// Per-ticker entry-signal state machine (SPEC §2 R-FRESH/R-ORDER, §3 R-SIG-*).
// Pure functions: never mutate inputs, never read the wall clock.
import type {
  Config,
  SignalContext,
  SignalDecision,
  SignalState,
  TradeEvent,
  TradeRejectReason,
} from './types.js';

export function initialSignalState(ticker: string): SignalState {
  return {
    ticker,
    lastSeq: null,
    lastExecutedAtMs: null,
    lastPriceCents: null,
    seenTradeIds: [],
    armedUntilMs: null,
    cooldownUntilMs: null,
  };
}

function validateTrade(
  state: SignalState,
  trade: TradeEvent,
  ctx: SignalContext,
  config: Config,
): TradeRejectReason | null {
  // R-FRESH-1: event timestamp beyond current clock is FUTURE.
  if (trade.executedAtMs > ctx.nowMs) return 'FUTURE';
  // R-ORDER-4: trade price must be an integer 1..99 (checked before DUPLICATE).
  if (!Number.isInteger(trade.priceCents) || trade.priceCents < 1 || trade.priceCents > 99) {
    return 'INVALID_PRICE';
  }
  // R-ORDER-1: previously accepted trade id is DUPLICATE.
  if (state.seenTradeIds.includes(trade.id)) return 'DUPLICATE';
  // R-ORDER-1: non-increasing seq or backwards executedAtMs is OUT_OF_ORDER.
  if (
    (state.lastSeq !== null && trade.seq <= state.lastSeq) ||
    (state.lastExecutedAtMs !== null && trade.executedAtMs < state.lastExecutedAtMs)
  ) {
    return 'OUT_OF_ORDER';
  }
  // R-FRESH-2: fresh iff nowMs - executedAtMs <= maxTradeAgeMs.
  if (ctx.nowMs - trade.executedAtMs > config.maxTradeAgeMs) return 'STALE';
  return null;
}

/**
 * Process one trade for `state.ticker`. Validates freshness/ordering first
 * (rejected trades return the input state unchanged, R-ORDER-2), then applies
 * arm / renew / expiry / crossing rules.
 */
export function onTrade(
  state: SignalState,
  trade: TradeEvent,
  ctx: SignalContext,
  config: Config,
): { state: SignalState; decision: SignalDecision } {
  const rejectReason = validateTrade(state, trade, ctx, config);
  if (rejectReason !== null) {
    // R-ORDER-2: rejected trades never arm, cross, or alter signal state.
    return { state, decision: { kind: 'REJECTED', reason: rejectReason } };
  }
  // R-SIG-5: disarm if armed window has expired (executedAtMs > armedUntilMs).
  const expired = state.armedUntilMs !== null && trade.executedAtMs > state.armedUntilMs;
  const armedUntilAfterExpiry = expired ? null : state.armedUntilMs;
  const currentlyArmed = armedUntilAfterExpiry !== null;

  const baseState: SignalState = {
    ...state,
    lastSeq: trade.seq,
    lastExecutedAtMs: trade.executedAtMs,
    lastPriceCents: trade.priceCents,
    seenTradeIds: [...state.seenTradeIds, trade.id],
    armedUntilMs: armedUntilAfterExpiry,
  };

  // R-SIG-2: eligible iff not active and trade is not inside cooldown.
  const inCooldown = state.cooldownUntilMs !== null && trade.executedAtMs < state.cooldownUntilMs;
  const eligible = !ctx.contractActive && !inCooldown;

  if (trade.priceCents <= config.entryArmMaxPriceCents) {
    if (!eligible) {
      // R-SIG-2: lows observed while ineligible do not arm.
      return {
        state: baseState,
        decision: { kind: 'NONE', note: 'INELIGIBLE_LOW' },
      };
    }
    // R-SIG-1, R-SIG-3: trade <= 79 arms (or renews if already armed & unexpired).
    const armedUntilMs = trade.executedAtMs + config.armWindowMs;
    return {
      state: { ...baseState, armedUntilMs },
      decision: { kind: 'ARMED', armedUntilMs, renewed: currentlyArmed },
    };
  }

  if (trade.priceCents >= config.entryTriggerPriceCents) {
    if (
      currentlyArmed &&
      eligible &&
      state.lastPriceCents !== null &&
      state.lastPriceCents < config.entryTriggerPriceCents
    ) {
      // R-SIG-4: crossing consumes the arm (one-shot).
      return {
        state: { ...baseState, armedUntilMs: null },
        decision: { kind: 'CROSSING' },
      };
    }
    if (expired) {
      return {
        state: baseState,
        decision: { kind: 'ARM_EXPIRED' },
      };
    }
    // R-SIG-6: >= 80 without an active arm (or ineligible/no prior < 80) produces nothing.
    return {
      state: baseState,
      decision: { kind: 'NONE', note: currentlyArmed ? 'NO_CROSS' : 'HIGH_WITHOUT_ARM' },
    };
  }

  return {
    state: baseState,
    decision: expired ? { kind: 'ARM_EXPIRED' } : { kind: 'NONE' },
  };
}

/** Start cooldown at `nowMs` and clear any arm (R-SIG-7, R-SIG-8). */
export function startCooldown(state: SignalState, nowMs: number, config: Config): SignalState {
  return {
    ...state,
    seenTradeIds: [...state.seenTradeIds],
    armedUntilMs: null,
    cooldownUntilMs: nowMs + config.cooldownMs,
  };
}
