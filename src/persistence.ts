// Atomic JSON state persistence with strict schema validation and safe restart recovery.
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { EngineState, Venue } from './engine.js';
import { resetArm } from './signal.js';
import { MODES, type ExitState, type Ms, type OrderStatus, type Side } from './types.js';

const SIDES = new Set<Side>(['BUY', 'SELL']);
const ORDER_STATUSES = new Set<OrderStatus>(['PENDING', 'UNKNOWN', 'TERMINAL']);
const EXIT_STATES = new Set<ExitState>([
  'NONE',
  'LATCHED',
  'SELL_PENDING',
  'BLOCKED_NO_BIDS',
  'BLOCKED_STALE_BOOK',
  'BLOCKED_UNKNOWN_ORDER',
  'WAITING_RETRY',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function assertRecord(value: unknown, path: string): Record<string, unknown> {
  if (!isRecord(value)) {
    throw new Error(`Invalid EngineState at ${path}: expected object`);
  }
  return value;
}

function assertInt(value: unknown, path: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    throw new Error(`Invalid EngineState at ${path}: expected integer`);
  }
  return value;
}

function assertNullableInt(value: unknown, path: string): void {
  if (value !== null) {
    assertInt(value, path);
  }
}

function assertString(value: unknown, path: string): string {
  if (typeof value !== 'string') {
    throw new Error(`Invalid EngineState at ${path}: expected string`);
  }
  return value;
}

function assertBool(value: unknown, path: string): boolean {
  if (typeof value !== 'boolean') {
    throw new Error(`Invalid EngineState at ${path}: expected boolean`);
  }
  return value;
}

function assertEnum<T extends string>(value: unknown, allowed: Set<T>, path: string): void {
  if (typeof value !== 'string' || !allowed.has(value as T)) {
    throw new Error(`Invalid EngineState at ${path}: unexpected value ${JSON.stringify(value)}`);
  }
}

function assertStringArray(value: unknown, path: string): void {
  if (!Array.isArray(value)) {
    throw new Error(`Invalid EngineState at ${path}: expected array`);
  }
  for (let i = 0; i < value.length; i += 1) {
    assertString(value[i], `${path}[${i}]`);
  }
}

function assertLevels(value: unknown, path: string): void {
  if (!Array.isArray(value)) {
    throw new Error(`Invalid EngineState at ${path}: expected array`);
  }
  for (let i = 0; i < value.length; i += 1) {
    const level = value[i];
    if (!Array.isArray(level) || level.length !== 2) {
      throw new Error(`Invalid EngineState at ${path}[${i}]: expected [price, qty] pair`);
    }
    assertInt(level[0], `${path}[${i}][0]`);
    assertInt(level[1], `${path}[${i}][1]`);
  }
}

function assertBookSnapshot(value: unknown, path: string): Record<string, unknown> {
  const rec = assertRecord(value, path);
  assertString(rec.id, `${path}.id`);
  assertInt(rec.executedAtMs, `${path}.executedAtMs`);
  assertLevels(rec.yesBids, `${path}.yesBids`);
  assertLevels(rec.noBids, `${path}.noBids`);
  return rec;
}

function assertOrder(value: unknown, path: string): void {
  const rec = assertRecord(value, path);
  assertString(rec.orderId, `${path}.orderId`);
  assertString(rec.ticker, `${path}.ticker`);
  assertString(rec.gameId, `${path}.gameId`);
  assertEnum(rec.side, SIDES, `${path}.side`);
  assertInt(rec.limitPriceCents, `${path}.limitPriceCents`);
  assertInt(rec.qty, `${path}.qty`);
  assertEnum(rec.status, ORDER_STATUSES, `${path}.status`);
  assertInt(rec.filledQty, `${path}.filledQty`);
  assertInt(rec.reservationCents, `${path}.reservationCents`);
  assertBool(rec.countedTowardQuota, `${path}.countedTowardQuota`);
  assertBool(rec.cancelRequested, `${path}.cancelRequested`);
  assertInt(rec.submittedAtMs, `${path}.submittedAtMs`);
  assertNullableInt(rec.terminalAtMs, `${path}.terminalAtMs`);
  if (rec.entryBook !== null) {
    assertBookSnapshot(rec.entryBook, `${path}.entryBook`);
  }
}

function assertPosition(value: unknown, path: string): void {
  const rec = assertRecord(value, path);
  assertString(rec.ticker, `${path}.ticker`);
  assertString(rec.gameId, `${path}.gameId`);
  assertInt(rec.ownedQty, `${path}.ownedQty`);
  assertInt(rec.entryCostCents, `${path}.entryCostCents`);
  assertInt(rec.entryFeesCents, `${path}.entryFeesCents`);
  assertString(rec.entryOrderId, `${path}.entryOrderId`);
  assertBookSnapshot(rec.entryBook, `${path}.entryBook`);
  assertBool(rec.exitLatched, `${path}.exitLatched`);
  assertNullableInt(rec.exitLatchedAtMs, `${path}.exitLatchedAtMs`);
  assertEnum(rec.exitState, EXIT_STATES, `${path}.exitState`);
  assertNullableInt(rec.nextSellNotBeforeMs, `${path}.nextSellNotBeforeMs`);
  assertInt(rec.realizedSellProceedsCents, `${path}.realizedSellProceedsCents`);
  assertInt(rec.sellFeesCents, `${path}.sellFeesCents`);
}

function assertRecordEntries(
  value: unknown,
  path: string,
  checkEntry: (entry: unknown, entryPath: string) => void,
): void {
  const rec = assertRecord(value, path);
  for (const key of Object.keys(rec)) {
    checkEntry(rec[key], `${path}.${key}`);
  }
}

function assertLedger(value: unknown, path: string): void {
  const rec = assertRecord(value, path);
  assertString(rec.dayUtc, `${path}.dayUtc`);
  assertInt(rec.openingCashCents, `${path}.openingCashCents`);
  assertInt(rec.openingEquityCents, `${path}.openingEquityCents`);
  assertInt(rec.cashCents, `${path}.cashCents`);
  assertInt(rec.externalFlowsCents, `${path}.externalFlowsCents`);
  assertNullableInt(rec.netLiquidationCents, `${path}.netLiquidationCents`);
  assertInt(rec.filledBuysToday, `${path}.filledBuysToday`);
  assertInt(rec.grossBuySpendTodayCents, `${path}.grossBuySpendTodayCents`);
  assertRecordEntries(rec.orders, `${path}.orders`, assertOrder);
  assertRecordEntries(rec.positions, `${path}.positions`, assertPosition);
  assertStringArray(rec.processedFillIds, `${path}.processedFillIds`);
  assertStringArray(rec.processedEventIds, `${path}.processedEventIds`);
}

function assertSignalState(value: unknown, path: string): void {
  const rec = assertRecord(value, path);
  assertString(rec.ticker, `${path}.ticker`);
  assertNullableInt(rec.lastSeq, `${path}.lastSeq`);
  assertNullableInt(rec.lastExecutedAtMs, `${path}.lastExecutedAtMs`);
  assertNullableInt(rec.lastPriceCents, `${path}.lastPriceCents`);
  assertStringArray(rec.seenTradeIds, `${path}.seenTradeIds`);
  assertNullableInt(rec.armedUntilMs, `${path}.armedUntilMs`);
  assertNullableInt(rec.cooldownUntilMs, `${path}.cooldownUntilMs`);
}

function assertBookRecord(value: unknown, path: string): void {
  const rec = assertBookSnapshot(value, path);
  assertString(rec.ticker, `${path}.ticker`);
  assertString(rec.gameId, `${path}.gameId`);
}

function assertBookStream(value: unknown, path: string): void {
  const rec = assertRecord(value, path);
  assertInt(rec.lastSeq, `${path}.lastSeq`);
  assertInt(rec.lastExecutedAtMs, `${path}.lastExecutedAtMs`);
  assertStringArray(rec.seenBookIds, `${path}.seenBookIds`);
}

function assertEntryBlock(value: unknown, path: string): void {
  const rec = assertRecord(value, path);
  assertString(rec.ticker, `${path}.ticker`);
  assertString(rec.reason, `${path}.reason`);
  assertString(rec.detail, `${path}.detail`);
  assertInt(rec.atMs, `${path}.atMs`);
}

function assertVenue(raw: unknown, name: string): asserts raw is Venue {
  const rec = assertRecord(raw, name);
  assertLedger(rec.ledger, `${name}.ledger`);
  assertRecordEntries(rec.signals, `${name}.signals`, assertSignalState);
  assertRecordEntries(rec.books, `${name}.books`, assertBookRecord);
  assertRecordEntries(rec.bookStreams, `${name}.bookStreams`, assertBookStream);
  if (!Array.isArray(rec.entryBlocks)) {
    throw new Error(`Invalid EngineState at ${name}.entryBlocks: expected array`);
  }
  for (let i = 0; i < rec.entryBlocks.length; i += 1) {
    assertEntryBlock(rec.entryBlocks[i], `${name}.entryBlocks[${i}]`);
  }
}

export function saveState(state: EngineState): string {
  return `${JSON.stringify(state, null, 2)}\n`;
}

// Validates saved JSON, clears pre-restart entry arming, sets recoveryHold=true, and logs STATE_LOADED.
export function loadState(json: string, nowMs: Ms): EngineState {
  assertInt(nowMs, 'nowMs');

  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch (err) {
    throw new Error(`Invalid EngineState JSON: ${err instanceof Error ? err.message : String(err)}`);
  }

  const root = assertRecord(parsed, 'EngineState');
  if (root.schemaVersion !== 1) {
    throw new Error(`Unsupported EngineState schemaVersion: ${String(root.schemaVersion)}`);
  }
  if (typeof root.mode !== 'string' || !MODES.includes(root.mode as EngineState['mode'])) {
    throw new Error(`Invalid EngineState at mode: ${String(root.mode)}`);
  }
  assertBool(root.riskHalted, 'riskHalted');
  assertBool(root.recoveryHold, 'recoveryHold');
  assertInt(root.commandSeq, 'commandSeq');
  assertInt(root.auditSeq, 'auditSeq');
  assertRecordEntries(root.orderCounters, 'orderCounters', assertInt);

  if (!Array.isArray(root.audit)) {
    throw new Error('Invalid EngineState at audit: expected array');
  }
  for (let i = 0; i < root.audit.length; i += 1) {
    const entry = assertRecord(root.audit[i], `audit[${i}]`);
    assertInt(entry.seq, `audit[${i}].seq`);
    assertInt(entry.atMs, `audit[${i}].atMs`);
    assertString(entry.kind, `audit[${i}].kind`);
    assertString(entry.target, `audit[${i}].target`);
  }
  if (!Array.isArray(root.commands)) {
    throw new Error('Invalid EngineState at commands: expected array');
  }
  for (let i = 0; i < root.commands.length; i += 1) {
    const cmd = assertRecord(root.commands[i], `commands[${i}]`);
    assertString(cmd.type, `commands[${i}].type`);
    assertString(cmd.commandId, `commands[${i}].commandId`);
    assertString(cmd.target, `commands[${i}].target`);
    assertString(cmd.orderId, `commands[${i}].orderId`);
  }

  assertVenue(root.production, 'production');
  assertVenue(root.demo, 'demo');

  const restored = structuredClone(root) as unknown as EngineState;
  const previousAuditSeq = restored.auditSeq;
  const nextSeq = previousAuditSeq + 1;

  for (const venue of [restored.production, restored.demo]) {
    for (const ticker of Object.keys(venue.signals)) {
      const sig = venue.signals[ticker];
      if (sig) {
        venue.signals[ticker] = resetArm(sig);
      }
    }
  }

  restored.recoveryHold = true;
  restored.auditSeq = nextSeq;
  restored.audit.push({
    seq: nextSeq,
    atMs: nowMs,
    kind: 'STATE_LOADED',
    target: restored.mode === 'DEMO' ? 'DEMO' : 'PRODUCTION',
    detail: { previousAuditSeq },
  });

  return restored;
}

// Writes to a temp file then renames atomically so crashes never leave a half-written state file.
export function saveStateToFile(filePath: string, state: EngineState): void {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.tmp-${process.pid}`;
  try {
    writeFileSync(tmpPath, saveState(state), 'utf8');
    renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // the temp file may never have been created
    }
    throw err;
  }
}

export function loadStateFromFile(filePath: string, nowMs: Ms): EngineState {
  return loadState(readFileSync(filePath, 'utf8'), nowMs);
}
