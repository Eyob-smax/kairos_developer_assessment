// Per-ticker entry-signal state machine (SPEC §2 R-FRESH/R-ORDER, §3 R-SIG-*).
// Pure functions: never mutate inputs, never read the wall clock.
import type { Config, SignalContext, SignalDecision, SignalState, TradeEvent } from './types.js';

export function initialSignalState(ticker: string): SignalState {
  throw new Error('not implemented');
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
  throw new Error('not implemented');
}

/** Start cooldown at `nowMs` and clear any arm (R-SIG-7, R-SIG-8). */
export function startCooldown(state: SignalState, nowMs: number, config: Config): SignalState {
  throw new Error('not implemented');
}
