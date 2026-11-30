// Cash, reservations, orders, positions and daily counters (SPEC §5, §6).
// Pure functions: each returns a new LedgerState and never mutates its input.
// Guards/limits are NOT checked here (that is risk.ts); this module only books.
import type {
  AllocationEvent,
  ApplyFillOutput,
  ApplyOutcomeOutput,
  BookSnapshot,
  Cents,
  Config,
  FillEvent,
  LedgerMetrics,
  LedgerState,
  Ms,
  Order,
  OrderOutcomeEvent,
  Position,
} from './types.js';

export function initialLedger(config: Config, dayUtc: string): LedgerState {
  throw new Error('not implemented');
}

export function reservedCents(ledger: LedgerState): Cents {
  throw new Error('not implemented');
}

export function freeCashCents(ledger: LedgerState): Cents {
  throw new Error('not implemented');
}

/** R-LED-4. */
export function pendingEntrySlots(ledger: LedgerState): number {
  throw new Error('not implemented');
}

/** R-LED-10. */
export function isContractActive(ledger: LedgerState, ticker: string): boolean {
  throw new Error('not implemented');
}

export function activeContracts(ledger: LedgerState): number {
  throw new Error('not implemented');
}

/** R-LED-9; when gameId is given, only that game's positions and open buy reservations. */
export function exposureCents(ledger: LedgerState, gameId?: string): Cents {
  throw new Error('not implemented');
}

export function metrics(ledger: LedgerState, ticker: string, gameId: string): LedgerMetrics {
  throw new Error('not implemented');
}

export function openOrders(ledger: LedgerState, ticker?: string): Order[] {
  throw new Error('not implemented');
}

/** R-ENTRY-2/3: record a PENDING IOC BUY with its reservation and entry book. No limit checks. */
export function reserveBuy(
  ledger: LedgerState,
  input: {
    orderId: string;
    ticker: string;
    gameId: string;
    qty: number;
    limitPriceCents: Cents;
    reservationCents: Cents;
    entryBook: BookSnapshot;
    nowMs: Ms;
  },
): LedgerState {
  throw new Error('not implemented');
}

/** R-EXIT-4/6: record a PENDING IOC SELL; qty must not exceed owned qty (throws otherwise). */
export function recordSell(
  ledger: LedgerState,
  input: { orderId: string; ticker: string; qty: number; limitPriceCents: Cents; nowMs: Ms },
): LedgerState {
  throw new Error('not implemented');
}

/** R-LED-2/3/6/7/8/11. */
export function applyFill(ledger: LedgerState, fill: FillEvent, config: Config): ApplyFillOutput {
  throw new Error('not implemented');
}

/** R-LED-5, R-EXIT-6/7, R-LED-11. */
export function applyOutcome(ledger: LedgerState, outcome: OrderOutcomeEvent, nowMs: Ms, config: Config): ApplyOutcomeOutput {
  throw new Error('not implemented');
}

/** Mark that a CANCEL_ORDER was emitted for this order (keeps cancels idempotent). */
export function markCancelRequested(ledger: LedgerState, orderId: string): LedgerState {
  throw new Error('not implemented');
}

/** R-EXIT-3: latch (idempotent). */
export function latchExit(ledger: LedgerState, ticker: string, nowMs: Ms): LedgerState {
  throw new Error('not implemented');
}

export function setExitState(ledger: LedgerState, ticker: string, exitState: Position['exitState']): LedgerState {
  throw new Error('not implemented');
}

/** R-LED-12. */
export function applyAllocation(ledger: LedgerState, event: AllocationEvent): LedgerState {
  throw new Error('not implemented');
}

export function setNetLiquidation(ledger: LedgerState, netLiquidationCents: Cents): LedgerState {
  throw new Error('not implemented');
}
