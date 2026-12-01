import type {
  AuditEntry,
  AuditKind,
  Cents,
  CommandTarget,
  EntryBlock,
  ExitState,
  Mode,
  Ms,
  OrderStatus,
  Side,
  Snapshot,
  SnapshotPosition,
} from '../../src/types.js';

export type ParseSnapshotResult =
  | { ok: true; snapshot: Snapshot }
  | { ok: false; error: string };

type OpenOrderSummary = Snapshot['openOrders'][number];

const MODES = new Set<Mode>(['LIVE', 'EXIT_ONLY', 'OFF', 'DEMO', 'STOPPING']);
const EXIT_STATES = new Set<ExitState>([
  'NONE',
  'LATCHED',
  'SELL_PENDING',
  'BLOCKED_NO_BIDS',
  'BLOCKED_STALE_BOOK',
  'BLOCKED_UNKNOWN_ORDER',
  'WAITING_RETRY',
]);
const SIDES = new Set<Side>(['BUY', 'SELL']);
const ORDER_STATUSES = new Set<OrderStatus>(['PENDING', 'UNKNOWN', 'TERMINAL']);
const TARGETS = new Set<CommandTarget>(['PRODUCTION', 'DEMO']);
const ENTRY_BLOCK_REASONS = new Set<EntryBlock['reason']>([
  'MODE_BLOCKS_BUYS',
  'RISK_HALTED',
  'RECOVERY_HOLD',
  'CONTRACT_ACTIVE',
  'BOOK_MISSING',
  'BOOK_STALE',
  'BOOK_FUTURE',
  'MISSING_GAME_ID',
  'BOOK_IDENTITY_MISMATCH',
  'NO_ASK',
  'ASK_ABOVE_CAP',
  'INSUFFICIENT_CAPITAL',
  'NO_YES_BIDS',
  'INSUFFICIENT_SELL_DEPTH',
  'QUOTA_EXHAUSTED',
  'SLOTS_EXHAUSTED',
  'CASH',
  'DAILY_SPEND',
  'TOTAL_EXPOSURE',
  'GAME_EXPOSURE',
  'EXIT_BLOCKED_NO_BIDS',
  'EXIT_BLOCKED_STALE_BOOK',
  'EXIT_BLOCKED_UNKNOWN_ORDER',
]);
const AUDIT_KINDS = new Set<AuditKind>([
  'EVENT_REJECTED',
  'ARMED',
  'ARM_EXPIRED',
  'CROSSING',
  'ENTRY_SKIPPED',
  'ENTRY_ADMITTED',
  'COMMAND_EMITTED',
  'COMMAND_SUPPRESSED',
  'COMMAND_FAILED',
  'FILL_APPLIED',
  'FILL_IGNORED',
  'OUTCOME_APPLIED',
  'OUTCOME_IGNORED',
  'STOP_TRIGGERED',
  'EXIT_BLOCKED',
  'POSITION_CLOSED',
  'COOLDOWN_STARTED',
  'MODE_CHANGED',
  'OPERATOR_REJECTED',
  'RISK_HALTED',
  'LOSS_EVALUATED',
  'LOSS_UNEVALUATED',
  'STATE_LOADED',
  'RECOVERY_RESUMED',
]);

export function formatCents(cents: Cents): string {
  const sign = cents < 0 ? '-' : '';
  const abs = Math.abs(Math.trunc(cents));
  const dollars = Math.floor(abs / 100);
  const rem = abs % 100;
  return `${sign}$${dollars}.${String(rem).padStart(2, '0')}`;
}

export function formatPerContractCents(cents: number): string {
  return formatCents(Math.round(cents));
}

export function formatUtcIso(ms: Ms): string {
  return new Date(ms).toISOString();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function fail(error: string): ParseSnapshotResult {
  return { ok: false, error };
}

function expectInt(obj: Record<string, unknown>, key: string, path: string): number | string {
  const value = obj[key];
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    return `Missing or invalid field: ${path}.${key} (expected integer)`;
  }
  return value;
}

function expectNonNegativeNumber(obj: Record<string, unknown>, key: string, path: string): number | string {
  const value = obj[key];
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return `Missing or invalid field: ${path}.${key} (expected non-negative number)`;
  }
  return value;
}

function expectString(obj: Record<string, unknown>, key: string, path: string): string | { err: string } {
  const value = obj[key];
  if (typeof value !== 'string') {
    return { err: `Missing or invalid field: ${path}.${key} (expected string)` };
  }
  return value;
}

function expectBool(obj: Record<string, unknown>, key: string, path: string): boolean | string {
  const value = obj[key];
  if (typeof value !== 'boolean') {
    return `Missing or invalid field: ${path}.${key} (expected boolean)`;
  }
  return value;
}

function expectEnum<T extends string>(
  value: unknown,
  allowed: Set<T>,
  path: string,
): T | { err: string } {
  if (typeof value !== 'string' || !allowed.has(value as T)) {
    return { err: `Invalid value at ${path}: ${JSON.stringify(value)}` };
  }
  return value as T;
}

function parsePosition(item: unknown, index: number): SnapshotPosition | string {
  const path = `positions[${index}]`;
  if (!isRecord(item)) return `Expected object at ${path}`;

  const ticker = expectString(item, 'ticker', path);
  if (typeof ticker !== 'string') return ticker.err;
  const gameId = expectString(item, 'gameId', path);
  if (typeof gameId !== 'string') return gameId.err;
  const ownedQty = expectInt(item, 'ownedQty', path);
  if (typeof ownedQty === 'string') return ownedQty;
  const entryCostCents = expectInt(item, 'entryCostCents', path);
  if (typeof entryCostCents === 'string') return entryCostCents;
  const entryFeesCents = expectInt(item, 'entryFeesCents', path);
  if (typeof entryFeesCents === 'string') return entryFeesCents;
  const stopReferenceTotalCents = expectInt(item, 'stopReferenceTotalCents', path);
  if (typeof stopReferenceTotalCents === 'string') return stopReferenceTotalCents;
  const stopReferencePerContractCents = expectNonNegativeNumber(item, 'stopReferencePerContractCents', path);
  if (typeof stopReferencePerContractCents === 'string') return stopReferencePerContractCents;
  const exitLatched = expectBool(item, 'exitLatched', path);
  if (typeof exitLatched === 'string') return exitLatched;
  const exitState = expectEnum(item.exitState, EXIT_STATES, `${path}.exitState`);
  if (typeof exitState !== 'string') return exitState.err;

  return {
    ticker,
    gameId,
    ownedQty,
    entryCostCents,
    entryFeesCents,
    stopReferenceTotalCents,
    stopReferencePerContractCents,
    exitLatched,
    exitState,
  };
}

function parseOpenOrder(item: unknown, index: number): OpenOrderSummary | string {
  const path = `openOrders[${index}]`;
  if (!isRecord(item)) return `Expected object at ${path}`;

  const orderId = expectString(item, 'orderId', path);
  if (typeof orderId !== 'string') return orderId.err;
  const ticker = expectString(item, 'ticker', path);
  if (typeof ticker !== 'string') return ticker.err;
  const side = expectEnum(item.side, SIDES, `${path}.side`);
  if (typeof side !== 'string') return side.err;
  const qty = expectInt(item, 'qty', path);
  if (typeof qty === 'string') return qty;
  const filledQty = expectInt(item, 'filledQty', path);
  if (typeof filledQty === 'string') return filledQty;
  const status = expectEnum(item.status, ORDER_STATUSES, `${path}.status`);
  if (typeof status !== 'string') return status.err;
  const reservationCents = expectInt(item, 'reservationCents', path);
  if (typeof reservationCents === 'string') return reservationCents;
  const limitPriceCents = expectInt(item, 'limitPriceCents', path);
  if (typeof limitPriceCents === 'string') return limitPriceCents;

  return { orderId, ticker, side, qty, filledQty, status, reservationCents, limitPriceCents };
}

function parseEntryBlock(item: unknown, index: number): EntryBlock | string {
  const path = `entryBlocks[${index}]`;
  if (!isRecord(item)) return `Expected object at ${path}`;

  const ticker = expectString(item, 'ticker', path);
  if (typeof ticker !== 'string') return ticker.err;
  const reason = expectEnum(item.reason, ENTRY_BLOCK_REASONS, `${path}.reason`);
  if (typeof reason !== 'string') return reason.err;
  const detail = expectString(item, 'detail', path);
  if (typeof detail !== 'string') return detail.err;
  const atMs = expectInt(item, 'atMs', path);
  if (typeof atMs === 'string') return atMs;

  return { ticker, reason, detail, atMs };
}

function parseAuditEntry(item: unknown, index: number): AuditEntry | string {
  const path = `recentAudit[${index}]`;
  if (!isRecord(item)) return `Expected object at ${path}`;

  const seq = expectInt(item, 'seq', path);
  if (typeof seq === 'string') return seq;
  const atMs = expectInt(item, 'atMs', path);
  if (typeof atMs === 'string') return atMs;
  const kind = expectEnum(item.kind, AUDIT_KINDS, `${path}.kind`);
  if (typeof kind !== 'string') return kind.err;
  const target = expectEnum(item.target, TARGETS, `${path}.target`);
  if (typeof target !== 'string') return target.err;

  if (item.ticker !== undefined && typeof item.ticker !== 'string') {
    return `Invalid field: ${path}.ticker (expected string)`;
  }
  if (item.reason !== undefined && typeof item.reason !== 'string') {
    return `Invalid field: ${path}.reason (expected string)`;
  }
  if (item.detail !== undefined && !isRecord(item.detail)) {
    return `Invalid field: ${path}.detail (expected object)`;
  }

  return {
    seq,
    atMs,
    kind,
    target,
    ...(item.ticker !== undefined ? { ticker: item.ticker } : {}),
    ...(item.reason !== undefined ? { reason: item.reason } : {}),
    ...(item.detail !== undefined ? { detail: item.detail } : {}),
  };
}

function parseArray<T>(
  raw: unknown,
  path: string,
  parseItem: (item: unknown, index: number) => T | string,
): T[] | string {
  if (!Array.isArray(raw)) return `Missing or invalid field: ${path} (expected array)`;
  const out: T[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const parsed = parseItem(raw[i], i);
    if (typeof parsed === 'string') return parsed;
    out.push(parsed);
  }
  return out;
}

function parseOptionalBaseline(
  raw: unknown,
): NonNullable<Snapshot['baseline']> | undefined | string {
  if (raw === undefined) return undefined;
  if (!isRecord(raw)) return 'Missing or invalid field: snapshot.baseline (expected object)';
  const openingCashCents = expectInt(raw, 'openingCashCents', 'baseline');
  if (typeof openingCashCents === 'string') return openingCashCents;
  const openingEquityCents = expectInt(raw, 'openingEquityCents', 'baseline');
  if (typeof openingEquityCents === 'string') return openingEquityCents;
  const maxBuyDebitCents = expectInt(raw, 'maxBuyDebitCents', 'baseline');
  if (typeof maxBuyDebitCents === 'string') return maxBuyDebitCents;
  const dailyGrossBuySpendCapCents = expectInt(raw, 'dailyGrossBuySpendCapCents', 'baseline');
  if (typeof dailyGrossBuySpendCapCents === 'string') return dailyGrossBuySpendCapCents;
  const grossBuySpendTodayCents = expectInt(raw, 'grossBuySpendTodayCents', 'baseline');
  if (typeof grossBuySpendTodayCents === 'string') return grossBuySpendTodayCents;
  const perGameExposureCapCents = expectInt(raw, 'perGameExposureCapCents', 'baseline');
  if (typeof perGameExposureCapCents === 'string') return perGameExposureCapCents;

  return {
    openingCashCents,
    openingEquityCents,
    maxBuyDebitCents,
    dailyGrossBuySpendCapCents,
    grossBuySpendTodayCents,
    perGameExposureCapCents,
  };
}

function parseOptionalSlots(raw: unknown): NonNullable<Snapshot['slots']> | undefined | string {
  if (raw === undefined) return undefined;
  if (!isRecord(raw)) return 'Missing or invalid field: snapshot.slots (expected object)';
  const activeContracts = expectInt(raw, 'activeContracts', 'slots');
  if (typeof activeContracts === 'string') return activeContracts;
  const max = expectInt(raw, 'max', 'slots');
  if (typeof max === 'string') return max;
  return { activeContracts, max };
}

function parseOptionalExits(raw: unknown): NonNullable<Snapshot['exits']> | undefined | string {
  if (raw === undefined) return undefined;
  if (!isRecord(raw)) return 'Missing or invalid field: snapshot.exits (expected object)';
  const filledSellOrders = expectInt(raw, 'filledSellOrders', 'exits');
  if (typeof filledSellOrders === 'string') return filledSellOrders;
  const completedRoundTrips = expectInt(raw, 'completedRoundTrips', 'exits');
  if (typeof completedRoundTrips === 'string') return completedRoundTrips;
  return { filledSellOrders, completedRoundTrips };
}

export function parseSnapshot(input: unknown): ParseSnapshotResult {
  if (!isRecord(input)) {
    return fail('Expected snapshot to be a JSON object');
  }
  if (input.schemaVersion !== 1) {
    return fail(`Unsupported schemaVersion: expected 1, got ${JSON.stringify(input.schemaVersion)}`);
  }

  const generatedAtMs = expectInt(input, 'generatedAtMs', 'snapshot');
  if (typeof generatedAtMs === 'string') return fail(generatedAtMs);

  let dayUtc: string | undefined;
  if (input.dayUtc !== undefined) {
    if (typeof input.dayUtc !== 'string' || input.dayUtc.trim().length === 0) {
      return fail('Invalid field: snapshot.dayUtc (expected non-empty string)');
    }
    dayUtc = input.dayUtc;
  }

  const mode = expectEnum(input.mode, MODES, 'snapshot.mode');
  if (typeof mode !== 'string') return fail(mode.err);

  const riskHalted = expectBool(input, 'riskHalted', 'snapshot');
  if (typeof riskHalted === 'string') return fail(riskHalted);

  const recoveryHold = expectBool(input, 'recoveryHold', 'snapshot');
  if (typeof recoveryHold === 'string') return fail(recoveryHold);

  if (!isRecord(input.cash)) return fail('Missing or invalid field: snapshot.cash (expected object)');
  const cashCents = expectInt(input.cash, 'cashCents', 'cash');
  if (typeof cashCents === 'string') return fail(cashCents);
  const reservedCents = expectInt(input.cash, 'reservedCents', 'cash');
  if (typeof reservedCents === 'string') return fail(reservedCents);
  const freeCashCents = expectInt(input.cash, 'freeCashCents', 'cash');
  if (typeof freeCashCents === 'string') return fail(freeCashCents);

  const baseline = parseOptionalBaseline(input.baseline);
  if (typeof baseline === 'string') return fail(baseline);

  if (!isRecord(input.quota)) return fail('Missing or invalid field: snapshot.quota (expected object)');
  const filledBuysToday = expectInt(input.quota, 'filledBuysToday', 'quota');
  if (typeof filledBuysToday === 'string') return fail(filledBuysToday);
  const pendingEntrySlots = expectInt(input.quota, 'pendingEntrySlots', 'quota');
  if (typeof pendingEntrySlots === 'string') return fail(pendingEntrySlots);
  const max = expectInt(input.quota, 'max', 'quota');
  if (typeof max === 'string') return fail(max);

  const slots = parseOptionalSlots(input.slots);
  if (typeof slots === 'string') return fail(slots);

  const exits = parseOptionalExits(input.exits);
  if (typeof exits === 'string') return fail(exits);

  if (!isRecord(input.exposure)) {
    return fail('Missing or invalid field: snapshot.exposure (expected object)');
  }
  const totalCents = expectInt(input.exposure, 'totalCents', 'exposure');
  if (typeof totalCents === 'string') return fail(totalCents);
  const capCents = expectInt(input.exposure, 'capCents', 'exposure');
  if (typeof capCents === 'string') return fail(capCents);

  if (!isRecord(input.dailyLoss)) {
    return fail('Missing or invalid field: snapshot.dailyLoss (expected object)');
  }
  const rawLoss = input.dailyLoss.lossCents;
  if (rawLoss !== null && (typeof rawLoss !== 'number' || !Number.isSafeInteger(rawLoss))) {
    return fail('Missing or invalid field: dailyLoss.lossCents (expected integer or null)');
  }
  const haltAtCents = expectInt(input.dailyLoss, 'haltAtCents', 'dailyLoss');
  if (typeof haltAtCents === 'string') return fail(haltAtCents);

  const positions = parseArray(input.positions, 'positions', parsePosition);
  if (typeof positions === 'string') return fail(positions);

  const openOrders = parseArray(input.openOrders, 'openOrders', parseOpenOrder);
  if (typeof openOrders === 'string') return fail(openOrders);

  const entryBlocks = parseArray(input.entryBlocks, 'entryBlocks', parseEntryBlock);
  if (typeof entryBlocks === 'string') return fail(entryBlocks);

  const recentAudit = parseArray(input.recentAudit, 'recentAudit', parseAuditEntry);
  if (typeof recentAudit === 'string') return fail(recentAudit);

  return {
    ok: true,
    snapshot: {
      schemaVersion: 1,
      generatedAtMs,
      ...(dayUtc !== undefined ? { dayUtc } : {}),
      mode,
      riskHalted,
      recoveryHold,
      cash: { cashCents, reservedCents, freeCashCents },
      ...(baseline !== undefined ? { baseline } : {}),
      quota: { filledBuysToday, pendingEntrySlots, max },
      ...(slots !== undefined ? { slots } : {}),
      ...(exits !== undefined ? { exits } : {}),
      exposure: { totalCents, capCents },
      dailyLoss: { lossCents: rawLoss, haltAtCents },
      positions,
      openOrders,
      entryBlocks,
      recentAudit,
    },
  };
}
