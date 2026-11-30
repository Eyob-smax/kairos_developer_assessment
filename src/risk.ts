// Pure pricing, sizing, depth, admission, stop and loss math (SPEC §4, §6, §7).
// Never mutates inputs, never reads the wall clock.
import type {
  AdmissionResult,
  BookSnapshot,
  CapitalLimit,
  Cents,
  Config,
  Freshness,
  LedgerMetrics,
  Level,
  Ms,
  PlanResult,
  SkipReason,
} from './types.js';

/** Sort descending by price, drop qty <= 0 levels (input order is arbitrary). */
export function normalizeBids(levels: readonly Level[]): Level[] {
  return levels
    .filter(([, qty]) => qty > 0)
    .map(([price, qty]): Level => [price, qty])
    .sort((a, b) => b[0] - a[0]);
}

/** R-BOOK-1: YES buying asks derived from NO bids, ascending by price. */
export function yesAskLevels(book: Pick<BookSnapshot, 'noBids'>): Level[] {
  return normalizeBids(book.noBids).map(([price, qty]): Level => [100 - price, qty]);
}

export function bestYesBid(book: Pick<BookSnapshot, 'yesBids'>): Cents | null {
  const best = normalizeBids(book.yesBids)[0];
  return best ? best[0] : null;
}

/** R-FRESH-1..3. */
export function freshness(executedAtMs: Ms, nowMs: Ms, maxAgeMs: Ms): Freshness {
  if (executedAtMs > nowMs) return 'FUTURE';
  if (nowMs - executedAtMs > maxAgeMs) return 'STALE';
  return 'FRESH';
}

/** R-EXIT-1: gross proceeds selling `qty` into YES bids best-first; unfillable part is 0. */
export function grossProceeds(yesBids: readonly Level[], qty: number): Cents {
  if (qty <= 0) return 0;
  let remaining = qty;
  let total = 0;
  for (const [price, levelQty] of normalizeBids(yesBids)) {
    if (remaining <= 0) break;
    const take = Math.min(remaining, levelQty);
    total += price * take;
    remaining -= take;
  }
  return total;
}

/** R-ENTRY-1 step 7: total YES bid qty at price >= max(1, bestYesBid - 2); 0 if no bids. */
export function qualifyingSellDepth(yesBids: readonly Level[]): number {
  const normalized = normalizeBids(yesBids);
  const threshold = sellLimitPrice(normalized);
  if (threshold === null) return 0;
  let total = 0;
  for (const [price, qty] of normalized) {
    if (price >= threshold) total += qty;
  }
  return total;
}

function findBindingBudget(
  metrics: LedgerMetrics,
  config: Config,
): { bindingLimit: CapitalLimit; budgetCents: Cents } {
  // Ordered per R-ENTRY-1 step 5; strict < preserves first minimum on ties.
  const [first, ...rest]: [
    readonly [CapitalLimit, Cents],
    ...Array<readonly [CapitalLimit, Cents]>,
  ] = [
    ['MAX_BUY_DEBIT', config.maxBuyDebitCents],
    ['FREE_CASH', metrics.freeCashCents],
    [
      'DAILY_SPEND',
      config.dailyGrossBuySpendCapCents -
        metrics.grossBuySpendTodayCents -
        metrics.pendingBuyReservationCents,
    ],
    ['TOTAL_EXPOSURE', config.totalExposureCapCents - metrics.totalExposureCents],
    ['GAME_EXPOSURE', config.perGameExposureCapCents - metrics.gameExposureCents],
  ];
  let [bindingLimit, budgetCents] = first;
  for (const [limit, budget] of rest) {
    if (budget < budgetCents) {
      bindingLimit = limit;
      budgetCents = budget;
    }
  }
  return { bindingLimit, budgetCents };
}

/**
 * R-ENTRY-1 steps 4–7 on a book already verified fresh (steps 1–3 are the engine's).
 * Returns the plan or the first failing skip reason.
 */
export function planEntry(book: BookSnapshot, metrics: LedgerMetrics, config: Config): PlanResult {
  // R-ENTRY-1 step 4, R-BOOK-1
  const asks = yesAskLevels(book);
  const bestAskLevel = asks[0];
  if (!bestAskLevel) {
    return { ok: false, reason: 'NO_ASK', detail: 'no valid NO bids' };
  }
  if (bestAskLevel[0] > config.entryTriggerPriceCents) {
    return {
      ok: false,
      reason: 'ASK_ABOVE_CAP',
      detail: `best YES ask ${bestAskLevel[0]}c > cap ${config.entryTriggerPriceCents}c`,
    };
  }

  // R-ENTRY-1 step 5
  const perContract = config.entryTriggerPriceCents + config.feePerContractCents;
  const { bindingLimit, budgetCents } = findBindingBudget(metrics, config);
  const capitalQty = Math.max(0, Math.floor(budgetCents / perContract));
  if (capitalQty === 0) {
    return {
      ok: false,
      reason: 'INSUFFICIENT_CAPITAL',
      detail: `${bindingLimit} remaining ${budgetCents}c < perContract ${perContract}c`,
    };
  }

  // R-ENTRY-1 step 6
  let eligibleAskDepth = 0;
  for (const [askPrice, qty] of asks) {
    if (askPrice <= config.entryTriggerPriceCents) {
      eligibleAskDepth += qty;
    }
  }
  const qty = Math.min(capitalQty, eligibleAskDepth);

  // R-ENTRY-1 step 7 (never shrink qty to pass sell depth)
  const yesBids = normalizeBids(book.yesBids);
  if (yesBids.length === 0) {
    return { ok: false, reason: 'NO_YES_BIDS', detail: 'no valid YES bids' };
  }
  const sellDepth = qualifyingSellDepth(yesBids);
  if (sellDepth < qty) {
    return {
      ok: false,
      reason: 'INSUFFICIENT_SELL_DEPTH',
      detail: `qualifying YES bid depth ${sellDepth} < planned qty ${qty}`,
    };
  }

  // R-ENTRY-2, R-ENTRY-3
  return {
    ok: true,
    plan: {
      qty,
      limitPriceCents: config.entryTriggerPriceCents,
      reservationCents: qty * perContract,
      bEntryCents: grossProceeds(yesBids, qty),
      capitalQty,
      eligibleAskDepth,
      bindingLimit,
    },
  };
}

/** R-ADMIT-1: atomic re-check against current metrics, in the documented order. */
export function checkAdmission(metrics: LedgerMetrics, reservationCents: Cents, config: Config): AdmissionResult {
  if (metrics.contractActive) {
    return { ok: false, reason: 'CONTRACT_ACTIVE', detail: 'contract already active' };
  }

  const checks: ReadonlyArray<readonly [SkipReason, number, number]> = [
    [
      'QUOTA_EXHAUSTED',
      metrics.filledBuysToday + metrics.pendingEntrySlots + 1,
      config.maxFilledBuyOrdersPerDay,
    ],
    ['SLOTS_EXHAUSTED', metrics.activeContracts + 1, config.maxContractSlots],
    ['CASH', reservationCents, metrics.freeCashCents],
    [
      'DAILY_SPEND',
      metrics.grossBuySpendTodayCents + metrics.pendingBuyReservationCents + reservationCents,
      config.dailyGrossBuySpendCapCents,
    ],
    ['TOTAL_EXPOSURE', metrics.totalExposureCents + reservationCents, config.totalExposureCapCents],
    ['GAME_EXPOSURE', metrics.gameExposureCents + reservationCents, config.perGameExposureCapCents],
  ];

  for (const [reason, projected, limit] of checks) {
    if (projected > limit) {
      return { ok: false, reason, detail: `${projected} > ${limit}` };
    }
  }
  return { ok: true };
}

/** R-EXIT-2: B(q) < B_entry(q); equality does not trigger. */
export function stopTriggered(currentYesBids: readonly Level[], entryYesBids: readonly Level[], ownedQty: number): boolean {
  return grossProceeds(currentYesBids, ownedQty) < grossProceeds(entryYesBids, ownedQty);
}

/** R-EXIT-4: max(1, bestYesBid - 2), or null when there are no bids (R-EXIT-5). */
export function sellLimitPrice(yesBids: readonly Level[]): Cents | null {
  const best = normalizeBids(yesBids)[0];
  return best ? Math.max(1, best[0] - 2) : null;
}

/** R-LOSS-1: max(0, E0 + F - C - L); null when L is unknown. */
export function dailyLoss(input: {
  openingEquityCents: Cents;
  externalFlowsCents: Cents;
  cashCents: Cents;
  netLiquidationCents: Cents | null;
}): Cents | null {
  if (input.netLiquidationCents === null) return null;
  return Math.max(
    0,
    input.openingEquityCents +
      input.externalFlowsCents -
      input.cashCents -
      input.netLiquidationCents,
  );
}

/** R-LOSS-2: loss >= lossHaltCents. */
export function isLossHalt(lossCents: Cents | null, config: Config): boolean {
  return lossCents !== null && lossCents >= config.lossHaltCents;
}
