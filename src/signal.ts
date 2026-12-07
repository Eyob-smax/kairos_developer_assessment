// Per-ticker entry state machine: validates trade stream, arms <=79c, and consumes one crossing >=80c.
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

// Enforces chronological seq/timestamp order, deduplication, 1-99c price grid, and 2s freshness.
function validateTrade(
  state: SignalState,
  trade: TradeEvent,
  ctx: SignalContext,
  config: Config,
): TradeRejectReason | null {
  if (trade.executedAtMs > ctx.nowMs) return 'FUTURE';
  if (!Number.isInteger(trade.priceCents) || trade.priceCents < 1 || trade.priceCents > 99) {
    return 'INVALID_PRICE';
  }
  if (state.seenTradeIds.includes(trade.id)) return 'DUPLICATE';
  if (
    (state.lastSeq !== null && trade.seq <= state.lastSeq) ||
    (state.lastExecutedAtMs !== null && trade.executedAtMs < state.lastExecutedAtMs)
  ) {
    return 'OUT_OF_ORDER';
  }
  if (ctx.nowMs - trade.executedAtMs > config.maxTradeAgeMs) return 'STALE';
  return null;
}

// Evaluates one trade: arms/renews on <=79c, or consumes the arm once on an upward crossing >=80c.
export function onTrade(
  state: SignalState,
  trade: TradeEvent,
  ctx: SignalContext,
  config: Config,
): { state: SignalState; decision: SignalDecision } {
  const rejectReason = validateTrade(state, trade, ctx, config);
  if (rejectReason !== null) {
    return { state, decision: { kind: 'REJECTED', reason: rejectReason } };
  }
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

  const inCooldown = state.cooldownUntilMs !== null && trade.executedAtMs < state.cooldownUntilMs;
  const eligible = !ctx.contractActive && !inCooldown;

  if (trade.priceCents <= config.entryArmMaxPriceCents) {
    if (!eligible) {
      return {
        state: baseState,
        decision: { kind: 'NONE', note: 'INELIGIBLE_LOW' },
      };
    }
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
      // one-shot: the arm is consumed whatever happens to the order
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

// Clears any active arm and blocks re-arming for 60s after a skip, zero fill, or closed position.
export function startCooldown(state: SignalState, nowMs: number, config: Config): SignalState {
  return {
    ...state,
    seenTradeIds: [...state.seenTradeIds],
    armedUntilMs: null,
    cooldownUntilMs: nowMs + config.cooldownMs,
  };
}

// Clears entry arming on pause/restart/halt while preserving cooldowns and stream history.
export function resetArm(state: SignalState): SignalState {
  return {
    ...state,
    seenTradeIds: [...state.seenTradeIds],
    armedUntilMs: null,
  };
}
