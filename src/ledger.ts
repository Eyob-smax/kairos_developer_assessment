// Books cash, orders and positions. Limits are checked in risk.ts, not here.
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

function cloneBookSnapshot(book: BookSnapshot): BookSnapshot {
  return {
    id: book.id,
    executedAtMs: book.executedAtMs,
    yesBids: book.yesBids.map(([price, qty]) => [price, qty] as const),
    noBids: book.noBids.map(([price, qty]) => [price, qty] as const),
  };
}

function cloneOrder(order: Order): Order {
  return {
    ...order,
    entryBook: order.entryBook ? cloneBookSnapshot(order.entryBook) : null,
  };
}

function clonePosition(position: Position): Position {
  return {
    ...position,
    entryBook: cloneBookSnapshot(position.entryBook),
  };
}

function hasNonTerminalOrder(orders: Record<string, Order>, ticker: string): boolean {
  return Object.values(orders).some((order) => order.ticker === ticker && order.status !== 'TERMINAL');
}

export function initialLedger(config: Config, dayUtc: string): LedgerState {
  return {
    dayUtc,
    openingCashCents: config.openingCashCents,
    openingEquityCents: config.openingEquityCents,
    cashCents: config.openingCashCents,
    externalFlowsCents: 0,
    netLiquidationCents: null,
    filledBuysToday: 0,
    grossBuySpendTodayCents: 0,
    orders: {},
    positions: {},
    processedFillIds: [],
    processedEventIds: [],
  };
}

export function reservedCents(ledger: LedgerState): Cents {
  let total = 0;
  for (const order of Object.values(ledger.orders)) {
    if (order.side === 'BUY' && order.status !== 'TERMINAL') {
      total += order.reservationCents;
    }
  }
  return total;
}

export function freeCashCents(ledger: LedgerState): Cents {
  return ledger.cashCents - reservedCents(ledger);
}

// Unfilled non-terminal BUY orders still holding one of the 100 daily entry slots.
export function pendingEntrySlots(ledger: LedgerState): number {
  let count = 0;
  for (const order of Object.values(ledger.orders)) {
    if (order.side === 'BUY' && order.status !== 'TERMINAL' && order.filledQty === 0) {
      count += 1;
    }
  }
  return count;
}

export function isContractActive(ledger: LedgerState, ticker: string): boolean {
  if (hasNonTerminalOrder(ledger.orders, ticker)) {
    return true;
  }
  const pos = Object.hasOwn(ledger.positions, ticker) ? ledger.positions[ticker] : undefined;
  return pos !== undefined && pos.ownedQty > 0;
}

export function activeContracts(ledger: LedgerState): number {
  const activeTickers = new Set<string>();
  for (const order of Object.values(ledger.orders)) {
    if (order.status !== 'TERMINAL') {
      activeTickers.add(order.ticker);
    }
  }
  for (const pos of Object.values(ledger.positions)) {
    if (pos.ownedQty > 0) {
      activeTickers.add(pos.ticker);
    }
  }
  return activeTickers.size;
}

// Committed cost+fees on held positions plus remaining max reservations on non-terminal BUYs.
export function exposureCents(ledger: LedgerState, gameId?: string): Cents {
  let total = 0;
  for (const pos of Object.values(ledger.positions)) {
    if (gameId === undefined || pos.gameId === gameId) {
      total += pos.entryCostCents + pos.entryFeesCents;
    }
  }
  for (const order of Object.values(ledger.orders)) {
    if (order.side === 'BUY' && order.status !== 'TERMINAL' && (gameId === undefined || order.gameId === gameId)) {
      total += order.reservationCents;
    }
  }
  return total;
}

export function metrics(ledger: LedgerState, ticker: string, gameId: string): LedgerMetrics {
  const reserved = reservedCents(ledger);
  return {
    cashCents: ledger.cashCents,
    reservedCents: reserved,
    freeCashCents: ledger.cashCents - reserved,
    grossBuySpendTodayCents: ledger.grossBuySpendTodayCents,
    pendingBuyReservationCents: reserved,
    totalExposureCents: exposureCents(ledger),
    gameExposureCents: exposureCents(ledger, gameId),
    filledBuysToday: ledger.filledBuysToday,
    pendingEntrySlots: pendingEntrySlots(ledger),
    activeContracts: activeContracts(ledger),
    contractActive: isContractActive(ledger, ticker),
  };
}

export function openOrders(ledger: LedgerState, ticker?: string): Order[] {
  return Object.values(ledger.orders)
    .filter((order) => order.status !== 'TERMINAL' && (ticker === undefined || order.ticker === ticker))
    .sort((a, b) => a.submittedAtMs - b.submittedAtMs || (a.orderId < b.orderId ? -1 : a.orderId > b.orderId ? 1 : 0))
    .map(cloneOrder);
}

// No limit checks here; the engine runs checkAdmission first.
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
  if (Object.hasOwn(ledger.orders, input.orderId)) {
    throw new Error(`Order already exists: ${input.orderId}`);
  }
  const order: Order = {
    orderId: input.orderId,
    ticker: input.ticker,
    gameId: input.gameId,
    side: 'BUY',
    limitPriceCents: input.limitPriceCents,
    qty: input.qty,
    status: 'PENDING',
    filledQty: 0,
    reservationCents: input.reservationCents,
    countedTowardQuota: false,
    cancelRequested: false,
    submittedAtMs: input.nowMs,
    terminalAtMs: null,
    entryBook: cloneBookSnapshot(input.entryBook),
  };
  return {
    ...ledger,
    orders: {
      ...ledger.orders,
      [input.orderId]: order,
    },
  };
}

export function recordSell(
  ledger: LedgerState,
  input: { orderId: string; ticker: string; qty: number; limitPriceCents: Cents; nowMs: Ms },
): LedgerState {
  if (Object.hasOwn(ledger.orders, input.orderId)) {
    throw new Error(`Order already exists: ${input.orderId}`);
  }
  const pos = Object.hasOwn(ledger.positions, input.ticker) ? ledger.positions[input.ticker] : undefined;
  if (!pos) {
    throw new Error(`No position for ticker: ${input.ticker}`);
  }
  if (!Number.isInteger(input.qty) || input.qty < 1) {
    throw new Error(`Invalid sell qty: ${input.qty}`);
  }
  if (input.qty > pos.ownedQty) {
    throw new Error(`Sell qty ${input.qty} exceeds owned qty ${pos.ownedQty} for ${input.ticker}`);
  }
  if (hasNonTerminalOrder(ledger.orders, input.ticker)) {
    throw new Error(`Non-terminal order already exists for ${input.ticker}`);
  }

  const order: Order = {
    orderId: input.orderId,
    ticker: pos.ticker,
    gameId: pos.gameId,
    side: 'SELL',
    limitPriceCents: input.limitPriceCents,
    qty: input.qty,
    status: 'PENDING',
    filledQty: 0,
    reservationCents: 0,
    countedTowardQuota: false,
    cancelRequested: false,
    submittedAtMs: input.nowMs,
    terminalAtMs: null,
    entryBook: null,
  };

  return {
    ...ledger,
    orders: {
      ...ledger.orders,
      [input.orderId]: order,
    },
    positions: {
      ...ledger.positions,
      [input.ticker]: {
        ...clonePosition(pos),
        exitState: 'SELL_PENDING',
      },
    },
  };
}

function isValidFill(fill: FillEvent): boolean {
  return (
    Number.isInteger(fill.qty) &&
    fill.qty >= 1 &&
    Number.isInteger(fill.priceCents) &&
    fill.priceCents >= 1 &&
    fill.priceCents <= 99 &&
    Number.isInteger(fill.feeCents) &&
    fill.feeCents >= 0
  );
}

function rejectedFill(ledger: LedgerState, result: ApplyFillOutput['result']): ApplyFillOutput {
  return { ledger, result, quotaCounted: false, positionClosed: false };
}

// Debits actual cost+fee, releases the filled slice of reservation, and counts the buy order once.
function applyBuyFill(
  ledger: LedgerState,
  order: Order,
  fill: FillEvent,
  config: Config,
  nextOrders: Record<string, Order>,
  nextPositions: Record<string, Position>,
  nextProcessedFillIds: string[],
): ApplyFillOutput {
  const tradeCost = fill.qty * fill.priceCents;
  const totalDebit = tradeCost + fill.feeCents;
  const reservationRelease = Math.min(
    order.reservationCents,
    fill.qty * (order.limitPriceCents + config.feePerContractCents),
  );
  const quotaCounted = !order.countedTowardQuota;

  nextOrders[order.orderId] = {
    ...cloneOrder(order),
    filledQty: order.filledQty + fill.qty,
    reservationCents: order.reservationCents - reservationRelease,
    countedTowardQuota: true,
  };

  const existingPos = Object.hasOwn(nextPositions, order.ticker) ? nextPositions[order.ticker] : undefined;
  if (existingPos) {
    nextPositions[order.ticker] = {
      ...clonePosition(existingPos),
      ownedQty: existingPos.ownedQty + fill.qty,
      entryCostCents: existingPos.entryCostCents + tradeCost,
      entryFeesCents: existingPos.entryFeesCents + fill.feeCents,
    };
  } else {
    if (!order.entryBook) {
      throw new Error(`BUY order ${order.orderId} missing entryBook`);
    }
    nextPositions[order.ticker] = {
      ticker: order.ticker,
      gameId: order.gameId,
      ownedQty: fill.qty,
      entryCostCents: tradeCost,
      entryFeesCents: fill.feeCents,
      entryOrderId: order.orderId,
      entryBook: cloneBookSnapshot(order.entryBook),
      exitLatched: false,
      exitLatchedAtMs: null,
      exitState: 'NONE',
      nextSellNotBeforeMs: null,
      realizedSellProceedsCents: 0,
      sellFeesCents: 0,
    };
  }

  return {
    ledger: {
      ...ledger,
      cashCents: ledger.cashCents - totalDebit,
      filledBuysToday: ledger.filledBuysToday + (quotaCounted ? 1 : 0),
      grossBuySpendTodayCents: ledger.grossBuySpendTodayCents + totalDebit,
      orders: nextOrders,
      positions: nextPositions,
      processedFillIds: nextProcessedFillIds,
    },
    result: 'APPLIED',
    quotaCounted,
    positionClosed: false,
  };
}

// Credits net proceeds and removes proportional cost/fees without refunding daily buy count or spend.
function applySellFill(
  ledger: LedgerState,
  order: Order,
  fill: FillEvent,
  nextOrders: Record<string, Order>,
  nextPositions: Record<string, Position>,
  nextProcessedFillIds: string[],
): ApplyFillOutput {
  const pos = Object.hasOwn(nextPositions, order.ticker) ? nextPositions[order.ticker] : undefined;
  if (!pos || fill.qty > pos.ownedQty) {
    throw new Error(`Cannot book SELL fill for ${order.ticker}: owned=${pos?.ownedQty ?? 0}, fill=${fill.qty}`);
  }

  nextOrders[order.orderId] = {
    ...cloneOrder(order),
    filledQty: order.filledQty + fill.qty,
  };

  const proceeds = fill.qty * fill.priceCents;
  const ownedBefore = pos.ownedQty;
  const ownedAfter = ownedBefore - fill.qty;
  const removedCost =
    fill.qty === ownedBefore ? pos.entryCostCents : Math.floor((pos.entryCostCents * fill.qty) / ownedBefore);
  const removedFees =
    fill.qty === ownedBefore ? pos.entryFeesCents : Math.floor((pos.entryFeesCents * fill.qty) / ownedBefore);

  let positionClosed = false;
  if (ownedAfter === 0 && !hasNonTerminalOrder(nextOrders, order.ticker)) {
    delete nextPositions[order.ticker];
    positionClosed = true;
  } else {
    nextPositions[order.ticker] = {
      ...clonePosition(pos),
      ownedQty: ownedAfter,
      entryCostCents: pos.entryCostCents - removedCost,
      entryFeesCents: pos.entryFeesCents - removedFees,
      realizedSellProceedsCents: pos.realizedSellProceedsCents + proceeds,
      sellFeesCents: pos.sellFeesCents + fill.feeCents,
    };
  }

  return {
    ledger: {
      ...ledger,
      cashCents: ledger.cashCents + proceeds - fill.feeCents,
      orders: nextOrders,
      positions: nextPositions,
      processedFillIds: nextProcessedFillIds,
    },
    result: 'APPLIED',
    quotaCounted: false,
    positionClosed,
  };
}

// Validates fill invariants/idempotency and updates cash, reservations, and positions atomically.
export function applyFill(ledger: LedgerState, fill: FillEvent, config: Config): ApplyFillOutput {
  if (!isValidFill(fill)) {
    return rejectedFill(ledger, 'INVALID_FILL');
  }
  if (ledger.processedFillIds.includes(fill.fillId)) {
    return rejectedFill(ledger, 'DUPLICATE_FILL');
  }
  const order = Object.hasOwn(ledger.orders, fill.orderId) ? ledger.orders[fill.orderId] : undefined;
  if (!order) {
    return rejectedFill(ledger, 'UNKNOWN_ORDER');
  }
  if (fill.side !== order.side) {
    return rejectedFill(ledger, 'SIDE_MISMATCH');
  }
  // a terminal outcome is final; a late fill needs reconciling, not booking
  if (order.status === 'TERMINAL') {
    return rejectedFill(ledger, 'TERMINAL_ORDER');
  }
  if (order.filledQty + fill.qty > order.qty) {
    return rejectedFill(ledger, 'OVERFILL');
  }
  if (
    (order.side === 'BUY' && fill.priceCents > order.limitPriceCents) ||
    (order.side === 'SELL' && fill.priceCents < order.limitPriceCents)
  ) {
    return rejectedFill(ledger, 'PRICE_OUTSIDE_LIMIT');
  }
  if (fill.feeCents !== fill.qty * config.feePerContractCents) {
    return rejectedFill(ledger, 'FEE_MISMATCH');
  }

  const nextOrders: Record<string, Order> = { ...ledger.orders };
  const nextPositions: Record<string, Position> = { ...ledger.positions };
  const nextProcessedFillIds = [...ledger.processedFillIds, fill.fillId];

  if (fill.side === 'BUY') {
    return applyBuyFill(ledger, order, fill, config, nextOrders, nextPositions, nextProcessedFillIds);
  }
  return applySellFill(ledger, order, fill, nextOrders, nextPositions, nextProcessedFillIds);
}

// Applies TERMINAL (frees remaining buy reservation or starts 2s sell retry) or UNKNOWN (locks obligations).
export function applyOutcome(ledger: LedgerState, outcome: OrderOutcomeEvent, nowMs: Ms, config: Config): ApplyOutcomeOutput {
  const order = Object.hasOwn(ledger.orders, outcome.orderId) ? ledger.orders[outcome.orderId] : undefined;
  if (!order) {
    return { ledger, result: 'UNKNOWN_ORDER', releasedCents: 0, zeroFillBuy: false, positionClosed: false };
  }
  if (order.status === 'TERMINAL') {
    return { ledger, result: 'ALREADY_TERMINAL', releasedCents: 0, zeroFillBuy: false, positionClosed: false };
  }

  const nextOrders: Record<string, Order> = { ...ledger.orders };
  const nextPositions: Record<string, Position> = { ...ledger.positions };

  if (outcome.status === 'UNKNOWN') {
    nextOrders[order.orderId] = {
      ...cloneOrder(order),
      status: 'UNKNOWN',
    };
    if (order.side === 'SELL' && Object.hasOwn(nextPositions, order.ticker)) {
      const pos = nextPositions[order.ticker]!;
      nextPositions[order.ticker] = {
        ...clonePosition(pos),
        exitState: 'BLOCKED_UNKNOWN_ORDER',
      };
    }
    return {
      ledger: {
        ...ledger,
        orders: nextOrders,
        positions: nextPositions,
      },
      result: 'APPLIED',
      releasedCents: 0,
      zeroFillBuy: false,
      positionClosed: false,
    };
  }

  const releasedCents = order.reservationCents;
  nextOrders[order.orderId] = {
    ...cloneOrder(order),
    status: 'TERMINAL',
    terminalAtMs: nowMs,
    reservationCents: 0,
  };
  const zeroFillBuy = order.side === 'BUY' && order.filledQty === 0;
  let positionClosed = false;

  const pos = Object.hasOwn(nextPositions, order.ticker) ? nextPositions[order.ticker] : undefined;
  if (pos) {
    if (pos.ownedQty === 0 && !hasNonTerminalOrder(nextOrders, order.ticker)) {
      delete nextPositions[order.ticker];
      positionClosed = true;
    } else if (order.side === 'SELL' && pos.ownedQty > 0) {
      nextPositions[order.ticker] = {
        ...clonePosition(pos),
        nextSellNotBeforeMs: nowMs + config.exitRetryDelayMs,
        exitState: 'WAITING_RETRY',
      };
    }
  }

  return {
    ledger: {
      ...ledger,
      orders: nextOrders,
      positions: nextPositions,
    },
    result: 'APPLIED',
    releasedCents,
    zeroFillBuy,
    positionClosed,
  };
}

function updatePosition(
  ledger: LedgerState,
  ticker: string,
  updater: (pos: Position) => Position,
): LedgerState {
  const pos = Object.hasOwn(ledger.positions, ticker) ? ledger.positions[ticker] : undefined;
  if (!pos) {
    throw new Error(`Unknown position ticker: ${ticker}`);
  }
  return {
    ...ledger,
    positions: {
      ...ledger.positions,
      [ticker]: updater(clonePosition(pos)),
    },
  };
}

export function markCancelRequested(ledger: LedgerState, orderId: string): LedgerState {
  const order = Object.hasOwn(ledger.orders, orderId) ? ledger.orders[orderId] : undefined;
  if (!order) {
    throw new Error(`Unknown orderId: ${orderId}`);
  }
  return {
    ...ledger,
    orders: {
      ...ledger.orders,
      [orderId]: {
        ...cloneOrder(order),
        cancelRequested: true,
      },
    },
  };
}

export function latchExit(ledger: LedgerState, ticker: string, nowMs: Ms): LedgerState {
  return updatePosition(ledger, ticker, (pos) => ({
    ...pos,
    exitLatched: true,
    exitLatchedAtMs: pos.exitLatched ? pos.exitLatchedAtMs : nowMs,
    exitState: pos.exitState === 'NONE' ? 'LATCHED' : pos.exitState,
  }));
}

export function setExitState(ledger: LedgerState, ticker: string, exitState: Position['exitState']): LedgerState {
  return updatePosition(ledger, ticker, (pos) => ({
    ...pos,
    exitState,
  }));
}

export function applyAllocation(ledger: LedgerState, event: AllocationEvent): LedgerState {
  return {
    ...ledger,
    cashCents: ledger.cashCents + event.amountCents,
    externalFlowsCents: ledger.externalFlowsCents + event.amountCents,
  };
}

export function setNetLiquidation(ledger: LedgerState, netLiquidationCents: Cents): LedgerState {
  return {
    ...ledger,
    netLiquidationCents,
  };
}
