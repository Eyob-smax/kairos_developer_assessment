// Pure strategy math: orderbook conversion, sizing, depth checks, admission limits, fixed stop, and daily loss.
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

export function normalizeBids(levels: readonly Level[]): Level[] {
  return levels
    .filter(([, qty]) => qty > 0)
    .map(([price, qty]): Level => [price, qty])
    .sort((a, b) => b[0] - a[0]);
}

// Converts NO bids into YES buying asks (ask = 100c - NO bid price).
export function yesAskLevels(book: Pick<BookSnapshot, 'noBids'>): Level[] {
  return normalizeBids(book.noBids).map(([price, qty]): Level => [100 - price, qty]);
}

export function bestYesBid(book: Pick<BookSnapshot, 'yesBids'>): Cents | null {
  const best = normalizeBids(book.yesBids)[0];
  return best ? best[0] : null;
}

export function freshness(executedAtMs: Ms, nowMs: Ms, maxAgeMs: Ms): Freshness {
  if (executedAtMs > nowMs) return 'FUTURE';
  if (nowMs - executedAtMs > maxAgeMs) return 'STALE';
  return 'FRESH';
}

// Walks YES bids best-first for q contracts; unfillable size contributes zero proceeds.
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

// Sums positive YES bid quantity within 2c of the best bid (exit liquidity guard).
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
  // on a tie the earlier limit is reported as binding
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

// Sizes max whole contracts within capital and ask limits, then requires full sell depth without shrinking.
export function planEntry(book: BookSnapshot, metrics: LedgerMetrics, config: Config): PlanResult {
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

  let eligibleAskDepth = 0;
  for (const [askPrice, qty] of asks) {
    if (askPrice <= config.entryTriggerPriceCents) {
      eligibleAskDepth += qty;
    }
  }
  const qty = Math.min(capitalQty, eligibleAskDepth);

  // never shrink qty just to fit the bid depth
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

// Atomic pre-reservation check: active contract, 100-buy quota, 20 slots, free cash, spend, and exposure caps.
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

// Fixed stop fires only when current proceeds B(q) are strictly below entry B_entry(q).
// both sides use the same q, so comparing totals equals comparing B(q) and avoids rounding
export function stopTriggered(currentYesBids: readonly Level[], entryYesBids: readonly Level[], ownedQty: number): boolean {
  return grossProceeds(currentYesBids, ownedQty) < grossProceeds(entryYesBids, ownedQty);
}

// Bounded IOC sell limit: 2c below fresh best YES bid, floored at 1c.
export function sellLimitPrice(yesBids: readonly Level[]): Cents | null {
  const best = normalizeBids(yesBids)[0];
  return best ? Math.max(1, best[0] - 2) : null;
}

// Computes max(0, E0 + externalFlows - cash - L) so external deposits cannot mask losses.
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

export function isLossHalt(lossCents: Cents | null, config: Config): boolean {
  return lossCents !== null && lossCents >= config.lossHaltCents;
}
