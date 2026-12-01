// Money is integer cents, quantities whole contracts, times epoch ms (UTC).

export type Cents = number;
export type Ms = number;

export type Level = readonly [price: Cents, qty: number];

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
  mode?: Mode;
  receivedAtMs: Ms;
}

// supplies L for the loss rule
export interface ValuationEvent {
  type: 'VALUATION';
  id: string;
  netLiquidationCents: Cents;
  receivedAtMs: Ms;
}

// external flow F; also adds to cash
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

export type TradeRejectReason = 'FUTURE' | 'STALE' | 'DUPLICATE' | 'OUT_OF_ORDER' | 'INVALID_PRICE';

export interface SignalState {
  ticker: string;
  lastSeq: number | null;
  lastExecutedAtMs: Ms | null;
  lastPriceCents: Cents | null;
  seenTradeIds: string[];
  // inclusive; null when not armed
  armedUntilMs: Ms | null;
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
  contractActive: boolean;
}

export type Freshness = 'FRESH' | 'STALE' | 'FUTURE';

export type SkipReason =
  | 'MODE_BLOCKS_BUYS'
  | 'RISK_HALTED'
  | 'RECOVERY_HOLD'
  | 'CONTRACT_ACTIVE'
  | 'BOOK_MISSING'
  | 'BOOK_STALE'
  | 'BOOK_FUTURE'
  | 'MISSING_GAME_ID'
  | 'BOOK_IDENTITY_MISMATCH'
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

export interface LedgerMetrics {
  cashCents: Cents;
  reservedCents: Cents;
  freeCashCents: Cents;
  grossBuySpendTodayCents: Cents;
  pendingBuyReservationCents: Cents;
  totalExposureCents: Cents;
  gameExposureCents: Cents;
  filledBuysToday: number;
  pendingEntrySlots: number;
  activeContracts: number;
  contractActive: boolean;
}

export interface EntryPlan {
  qty: number;
  limitPriceCents: Cents;
  reservationCents: Cents;
  bEntryCents: Cents;
  capitalQty: number;
  eligibleAskDepth: number;
  bindingLimit: CapitalLimit;
}

export type PlanResult =
  | { ok: true; plan: EntryPlan }
  | { ok: false; reason: SkipReason; detail: string };

export type AdmissionResult = { ok: true } | { ok: false; reason: SkipReason; detail: string };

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
  // BUY only
  reservationCents: Cents;
  countedTowardQuota: boolean;
  cancelRequested: boolean;
  submittedAtMs: Ms;
  terminalAtMs: Ms | null;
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
  entryCostCents: Cents;
  entryFeesCents: Cents;
  entryOrderId: string;
  entryBook: BookSnapshot;
  exitLatched: boolean;
  exitLatchedAtMs: Ms | null;
  exitState: ExitState;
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
  // L; null until a VALUATION arrives
  netLiquidationCents: Cents | null;
  filledBuysToday: number;
  grossBuySpendTodayCents: Cents;
  orders: Record<string, Order>;
  positions: Record<string, Position>;
  processedFillIds: string[];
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
  quotaCounted: boolean;
  positionClosed: boolean;
}

export type OutcomeResult = 'APPLIED' | 'ALREADY_TERMINAL' | 'UNKNOWN_ORDER';

export interface ApplyOutcomeOutput {
  ledger: LedgerState;
  result: OutcomeResult;
  releasedCents: Cents;
  zeroFillBuy: boolean;
  positionClosed: boolean;
}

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
  stopReferenceTotalCents: Cents;
  // may be fractional
  stopReferencePerContractCents: number;
  exitLatched: boolean;
  exitState: ExitState;
}

export interface Snapshot {
  schemaVersion: 1;
  generatedAtMs: Ms;
  dayUtc?: string;
  mode: Mode;
  riskHalted: boolean;
  recoveryHold: boolean;
  cash: { cashCents: Cents; reservedCents: Cents; freeCashCents: Cents };
  baseline?: {
    openingCashCents: Cents;
    openingEquityCents: Cents;
    maxBuyDebitCents: Cents;
    dailyGrossBuySpendCapCents: Cents;
    grossBuySpendTodayCents: Cents;
    perGameExposureCapCents: Cents;
  };
  quota: { filledBuysToday: number; pendingEntrySlots: number; max: number };
  slots?: { activeContracts: number; max: number };
  exits?: { filledSellOrders: number; completedRoundTrips: number };
  exposure: { totalCents: Cents; capCents: Cents };
  dailyLoss: { lossCents: Cents | null; haltAtCents: Cents };
  positions: SnapshotPosition[];
  openOrders: Array<Pick<Order, 'orderId' | 'ticker' | 'side' | 'qty' | 'filledQty' | 'status' | 'reservationCents' | 'limitPriceCents'>>;
  entryBlocks: EntryBlock[];
  recentAudit: AuditEntry[];
}
