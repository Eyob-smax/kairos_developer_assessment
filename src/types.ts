// Shared domain types. See SPEC.md for the rules (R-* ids) these types serve.
// All money is integer cents, all quantities whole contracts, all times epoch ms (UTC).

export type Cents = number;
export type Ms = number;

/** [priceCents, qty] — the brief's book level shape. */
export type Level = readonly [price: Cents, qty: number];

// ---------------------------------------------------------------------------
// Input events (SPEC §9)
// ---------------------------------------------------------------------------

export interface TradeEvent {
  type: 'TRADE';
  id: string;
  ticker: string;
  gameId: string;
  seq: number;
  executedAtMs: Ms;
  receivedAtMs: Ms;
  priceCents: Cents;
}

export interface BookEvent {
  type: 'BOOK';
  id: string;
  ticker: string;
  gameId: string;
  /** Per-ticker book stream sequence (R-ORDER-3). */
  seq: number;
  executedAtMs: Ms;
  receivedAtMs: Ms;
  yesBids: Level[];
  noBids: Level[];
}

export type Side = 'BUY' | 'SELL';

export interface FillEvent {
  type: 'FILL';
  fillId: string;
  orderId: string;
  side: Side;
  qty: number;
  priceCents: Cents;
  feeCents: Cents;
  executedAtMs: Ms;
  receivedAtMs: Ms;
}

export type OutcomeStatus = 'TERMINAL' | 'UNKNOWN';

export interface OrderOutcomeEvent {
  type: 'ORDER_OUTCOME';
  orderId: string;
  status: OutcomeStatus;
  receivedAtMs: Ms;
}

export type Mode = 'LIVE' | 'EXIT_ONLY' | 'OFF' | 'DEMO' | 'STOPPING';
export const MODES: readonly Mode[] = ['LIVE', 'EXIT_ONLY', 'OFF', 'DEMO', 'STOPPING'];

export type OperatorActionKind = 'PAUSE' | 'STOP' | 'RESUME' | 'SET_MODE';

export interface OperatorEvent {
  type: 'OPERATOR';
  action: OperatorActionKind;
  /** Only for SET_MODE. */
  mode?: Mode;
  receivedAtMs: Ms;
}

/** Supplies L, the conservative net liquidation value (R-LOSS-1). */
export interface ValuationEvent {
  type: 'VALUATION';
  id: string;
  netLiquidationCents: Cents;
  receivedAtMs: Ms;
}

/** External net allocated flow F; also changes cash (R-LED-12). */
export interface AllocationEvent {
  type: 'ALLOCATION';
  id: string;
  amountCents: Cents;
  receivedAtMs: Ms;
}

export type EngineEvent =
  | TradeEvent
  | BookEvent
  | FillEvent
  | OrderOutcomeEvent
  | OperatorEvent
  | ValuationEvent
  | AllocationEvent;

// ---------------------------------------------------------------------------
// Output commands (SPEC §9)
// ---------------------------------------------------------------------------

export type CommandTarget = 'PRODUCTION' | 'DEMO';

export interface PlaceOrderCommand {
  type: 'PLACE_ORDER';
  commandId: string;
  target: CommandTarget;
  orderId: string;
  ticker: string;
  gameId: string;
  side: Side;
  tif: 'IOC';
  limitPriceCents: Cents;
  qty: number;
}

export interface CancelOrderCommand {
  type: 'CANCEL_ORDER';
  commandId: string;
  target: CommandTarget;
  orderId: string;
  reason: string;
}

export type Command = PlaceOrderCommand | CancelOrderCommand;

// ---------------------------------------------------------------------------
// Configuration (SPEC §1)
// ---------------------------------------------------------------------------

export interface Config {
  openingCashCents: Cents;
  openingEquityCents: Cents;
  maxBuyDebitCents: Cents;
  lossHaltCents: Cents;
  totalExposureCapCents: Cents;
  perGameExposureCapCents: Cents;
  maxContractSlots: number;
  maxFilledBuyOrdersPerDay: number;
  armWindowMs: Ms;
  cooldownMs: Ms;
  maxTradeAgeMs: Ms;
  maxBookAgeMs: Ms;
  feePerContractCents: Cents;
  entryArmMaxPriceCents: Cents;
  entryTriggerPriceCents: Cents;
  dailyGrossBuySpendCapCents: Cents;
  exitRetryDelayMs: Ms;
}

// ---------------------------------------------------------------------------
// Signal (SPEC §3) — src/signal.ts
// ---------------------------------------------------------------------------

export type TradeRejectReason = 'FUTURE' | 'STALE' | 'DUPLICATE' | 'OUT_OF_ORDER' | 'INVALID_PRICE';

export interface SignalState {
  ticker: string;
  lastSeq: number | null;
  lastExecutedAtMs: Ms | null;
  /** Price of the last accepted trade (used for "from below 80" detection). */
  lastPriceCents: Cents | null;
  /** Ids of accepted trades, for duplicate detection. */
  seenTradeIds: string[];
  /** Arm expiry (inclusive); null when not armed. */
  armedUntilMs: Ms | null;
  /** Trades executed before this are inside cooldown; null when none. */
  cooldownUntilMs: Ms | null;
}

export type SignalDecision =
  | { kind: 'REJECTED'; reason: TradeRejectReason }
  | { kind: 'ARMED'; armedUntilMs: Ms; renewed: boolean }
  | { kind: 'ARM_EXPIRED' }
  | { kind: 'CROSSING' }
  | { kind: 'NONE'; note?: 'INELIGIBLE_LOW' | 'HIGH_WITHOUT_ARM' | 'NO_CROSS' };

export interface SignalContext {
  nowMs: Ms;
  /** True when the ticker has an active intent/position (R-SIG-2). */
  contractActive: boolean;
}

// ---------------------------------------------------------------------------
// Risk / sizing (SPEC §4, §6, §7) — src/risk.ts
// ---------------------------------------------------------------------------

export type Freshness = 'FRESH' | 'STALE' | 'FUTURE';

export type SkipReason =
  | 'MODE_BLOCKS_BUYS'
  | 'RISK_HALTED'
  | 'RECOVERY_HOLD'
  | 'CONTRACT_ACTIVE'
  | 'BOOK_MISSING'
  | 'BOOK_STALE'
  | 'BOOK_FUTURE'
  | 'NO_ASK'
  | 'ASK_ABOVE_CAP'
  | 'INSUFFICIENT_CAPITAL'
  | 'NO_YES_BIDS'
  | 'INSUFFICIENT_SELL_DEPTH'
  | 'QUOTA_EXHAUSTED'
  | 'SLOTS_EXHAUSTED'
  | 'CASH'
  | 'DAILY_SPEND'
  | 'TOTAL_EXPOSURE'
  | 'GAME_EXPOSURE';

export type CapitalLimit = 'MAX_BUY_DEBIT' | 'FREE_CASH' | 'DAILY_SPEND' | 'TOTAL_EXPOSURE' | 'GAME_EXPOSURE';

/** Plain numbers the risk module needs; produced by ledger.metrics(). */
export interface LedgerMetrics {
  cashCents: Cents;
  reservedCents: Cents;
  freeCashCents: Cents;
  grossBuySpendTodayCents: Cents;
  pendingBuyReservationCents: Cents;
  totalExposureCents: Cents;
  /** Exposure of the gameId being evaluated, aggregated across its tickers. */
  gameExposureCents: Cents;
  filledBuysToday: number;
  pendingEntrySlots: number;
  activeContracts: number;
  /** Whether the ticker being evaluated is active. */
  contractActive: boolean;
}

export interface EntryPlan {
  qty: number;
  limitPriceCents: Cents;
  reservationCents: Cents;
  /** B_entry(qty) from the pre-submission book's YES bids. */
  bEntryCents: Cents;
  capitalQty: number;
  eligibleAskDepth: number;
  bindingLimit: CapitalLimit;
}

export type PlanResult =
  | { ok: true; plan: EntryPlan }
  | { ok: false; reason: SkipReason; detail: string };

export type AdmissionResult = { ok: true } | { ok: false; reason: SkipReason; detail: string };

// ---------------------------------------------------------------------------
// Ledger (SPEC §5, §6) — src/ledger.ts
// ---------------------------------------------------------------------------

export type OrderStatus = 'PENDING' | 'UNKNOWN' | 'TERMINAL';

export interface BookSnapshot {
  id: string;
  executedAtMs: Ms;
  yesBids: Level[];
  noBids: Level[];
}

export interface Order {
  orderId: string;
  ticker: string;
  gameId: string;
  side: Side;
  limitPriceCents: Cents;
  qty: number;
  status: OrderStatus;
  filledQty: number;
  /** Remaining reservation (BUY only; 0 for SELL). */
  reservationCents: Cents;
  /** True once a positive fill counted it toward filledBuysToday (BUY only). */
  countedTowardQuota: boolean;
  /** Set once a CANCEL_ORDER was emitted, to keep cancels idempotent. */
  cancelRequested: boolean;
  submittedAtMs: Ms;
  terminalAtMs: Ms | null;
  /** BUY only: the fresh pre-submission book (R-ENTRY-3). */
  entryBook: BookSnapshot | null;
}

export type ExitState =
  | 'NONE'
  | 'LATCHED'
  | 'SELL_PENDING'
  | 'BLOCKED_NO_BIDS'
  | 'BLOCKED_STALE_BOOK'
  | 'BLOCKED_UNKNOWN_ORDER'
  | 'WAITING_RETRY';

export interface Position {
  ticker: string;
  gameId: string;
  ownedQty: number;
  /** Remaining entry cost (R-LED-8). */
  entryCostCents: Cents;
  /** Remaining entry fees (R-LED-8). */
  entryFeesCents: Cents;
  entryOrderId: string;
  entryBook: BookSnapshot;
  exitLatched: boolean;
  exitLatchedAtMs: Ms | null;
  exitState: ExitState;
  /** Earliest time the next sell may be sent (R-EXIT-6); null = no constraint. */
  nextSellNotBeforeMs: Ms | null;
  realizedSellProceedsCents: Cents;
  sellFeesCents: Cents;
}

export interface LedgerState {
  dayUtc: string;
  openingCashCents: Cents;
  openingEquityCents: Cents;
  cashCents: Cents;
  externalFlowsCents: Cents;
  /** L; null when never supplied (R-LOSS-1). */
  netLiquidationCents: Cents | null;
  filledBuysToday: number;
  grossBuySpendTodayCents: Cents;
  orders: Record<string, Order>;
  positions: Record<string, Position>;
  processedFillIds: string[];
  /** Ids of applied ALLOCATION / VALUATION events, for idempotency (R-ORDER-5). */
  processedEventIds: string[];
}

export type FillResult =
  | 'APPLIED'
  | 'DUPLICATE_FILL'
  | 'UNKNOWN_ORDER'
  | 'OVERFILL'
  | 'SIDE_MISMATCH'
  | 'INVALID_FILL'
  | 'TERMINAL_ORDER'
  | 'PRICE_OUTSIDE_LIMIT'
  | 'FEE_MISMATCH';

export interface ApplyFillOutput {
  ledger: LedgerState;
  result: FillResult;
  /** True when this fill made the order count toward filledBuysToday. */
  quotaCounted: boolean;
  /** True when the position closed as a result (R-LED-11). */
  positionClosed: boolean;
}

export type OutcomeResult = 'APPLIED' | 'ALREADY_TERMINAL' | 'UNKNOWN_ORDER';

export interface ApplyOutcomeOutput {
  ledger: LedgerState;
  result: OutcomeResult;
  /** Reservation released by this outcome (0 if none). */
  releasedCents: Cents;
  /** True for a TERMINAL buy with zero total fill (R-SIG-8 cooldown trigger). */
  zeroFillBuy: boolean;
  positionClosed: boolean;
}

// ---------------------------------------------------------------------------
// Engine, audit, snapshot (SPEC §7, §8, §11)
// ---------------------------------------------------------------------------

export type AuditKind =
  | 'EVENT_REJECTED'
  | 'ARMED'
  | 'ARM_EXPIRED'
  | 'CROSSING'
  | 'ENTRY_SKIPPED'
  | 'ENTRY_ADMITTED'
  | 'COMMAND_EMITTED'
  | 'COMMAND_SUPPRESSED'
  | 'COMMAND_FAILED'
  | 'FILL_APPLIED'
  | 'FILL_IGNORED'
  | 'OUTCOME_APPLIED'
  | 'OUTCOME_IGNORED'
  | 'STOP_TRIGGERED'
  | 'EXIT_BLOCKED'
  | 'POSITION_CLOSED'
  | 'COOLDOWN_STARTED'
  | 'MODE_CHANGED'
  | 'OPERATOR_REJECTED'
  | 'RISK_HALTED'
  | 'LOSS_EVALUATED'
  | 'LOSS_UNEVALUATED'
  | 'STATE_LOADED'
  | 'RECOVERY_RESUMED';

export interface AuditEntry {
  seq: number;
  atMs: Ms;
  kind: AuditKind;
  target: CommandTarget;
  ticker?: string;
  reason?: string;
  detail?: Record<string, unknown>;
}

export interface EntryBlock {
  ticker: string;
  reason: SkipReason | 'EXIT_BLOCKED_NO_BIDS' | 'EXIT_BLOCKED_STALE_BOOK' | 'EXIT_BLOCKED_UNKNOWN_ORDER';
  detail: string;
  atMs: Ms;
}

export interface SnapshotPosition {
  ticker: string;
  gameId: string;
  ownedQty: number;
  entryCostCents: Cents;
  entryFeesCents: Cents;
  /** G_entry(ownedQty): entry-book gross proceeds for the owned qty (R-EXIT-2). */
  stopReferenceTotalCents: Cents;
  /** B_entry(q) = G_entry(q) / q, per contract; may be fractional (R-EXIT-1). */
  stopReferencePerContractCents: number;
  exitLatched: boolean;
  exitState: ExitState;
}

/** The replay-exported, read-only UI input (SPEC §11). */
export interface Snapshot {
  schemaVersion: 1;
  generatedAtMs: Ms;
  mode: Mode;
  riskHalted: boolean;
  recoveryHold: boolean;
  cash: { cashCents: Cents; reservedCents: Cents; freeCashCents: Cents };
  quota: { filledBuysToday: number; pendingEntrySlots: number; max: number };
  exposure: { totalCents: Cents; capCents: Cents };
  dailyLoss: { lossCents: Cents | null; haltAtCents: Cents };
  positions: SnapshotPosition[];
  openOrders: Array<Pick<Order, 'orderId' | 'ticker' | 'side' | 'qty' | 'filledQty' | 'status' | 'reservationCents' | 'limitPriceCents'>>;
  entryBlocks: EntryBlock[];
  recentAudit: AuditEntry[];
}
