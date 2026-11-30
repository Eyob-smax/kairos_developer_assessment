// Pure pricing, sizing, depth, admission, stop and loss math (SPEC §4, §6, §7).
// Never mutates inputs, never reads the wall clock.
import type {
  AdmissionResult,
  BookSnapshot,
  Cents,
  Config,
  Freshness,
  LedgerMetrics,
  Level,
  Ms,
  PlanResult,
} from './types.js';

/** Sort descending by price, drop qty <= 0 levels (input order is arbitrary). */
export function normalizeBids(levels: readonly Level[]): Level[] {
  throw new Error('not implemented');
}

/** R-BOOK-1: YES buying asks derived from NO bids, ascending by price. */
export function yesAskLevels(book: Pick<BookSnapshot, 'noBids'>): Level[] {
  throw new Error('not implemented');
}

export function bestYesBid(book: Pick<BookSnapshot, 'yesBids'>): Cents | null {
  throw new Error('not implemented');
}

/** R-FRESH-1..3. */
export function freshness(executedAtMs: Ms, nowMs: Ms, maxAgeMs: Ms): Freshness {
  throw new Error('not implemented');
}

/** R-EXIT-1: gross proceeds selling `qty` into YES bids best-first; unfillable part is 0. */
export function grossProceeds(yesBids: readonly Level[], qty: number): Cents {
  throw new Error('not implemented');
}

/** R-ENTRY-1 step 7: total YES bid qty at price >= max(1, bestYesBid - 2); 0 if no bids. */
export function qualifyingSellDepth(yesBids: readonly Level[]): number {
  throw new Error('not implemented');
}

/**
 * R-ENTRY-1 steps 4–7 on a book already verified fresh (steps 1–3 are the engine's).
 * Returns the plan or the first failing skip reason.
 */
export function planEntry(book: BookSnapshot, metrics: LedgerMetrics, config: Config): PlanResult {
  throw new Error('not implemented');
}

/** R-ADMIT-1: atomic re-check against current metrics, in the documented order. */
export function checkAdmission(metrics: LedgerMetrics, reservationCents: Cents, config: Config): AdmissionResult {
  throw new Error('not implemented');
}

/** R-EXIT-2: B(q) < B_entry(q); equality does not trigger. */
export function stopTriggered(currentYesBids: readonly Level[], entryYesBids: readonly Level[], ownedQty: number): boolean {
  throw new Error('not implemented');
}

/** R-EXIT-4: max(1, bestYesBid - 2), or null when there are no bids (R-EXIT-5). */
export function sellLimitPrice(yesBids: readonly Level[]): Cents | null {
  throw new Error('not implemented');
}

/** R-LOSS-1: max(0, E0 + F - C - L); null when L is unknown. */
export function dailyLoss(input: {
  openingEquityCents: Cents;
  externalFlowsCents: Cents;
  cashCents: Cents;
  netLiquidationCents: Cents | null;
}): Cents | null {
  throw new Error('not implemented');
}

/** R-LOSS-2: loss >= lossHaltCents. */
export function isLossHalt(lossCents: Cents | null, config: Config): boolean {
  throw new Error('not implemented');
}
