// Event-driven strategy orchestrator: serializes events, enforces modes/loss halts, and emits audited commands.
import type { ExchangeAdapter } from './adapter.js';
import { type Clock, utcDay } from './clock.js';
import { DEFAULT_CONFIG } from './config.js';
import {
  activeContracts,
  applyAllocation,
  applyFill,
  applyOutcome,
  exposureCents,
  freeCashCents,
  initialLedger,
  isContractActive,
  latchExit,
  markCancelRequested,
  metrics,
  openOrders,
  pendingEntrySlots,
  recordSell,
  reserveBuy,
  reservedCents,
  setExitState,
  setNetLiquidation,
} from './ledger.js';
import { checkAdmission, dailyLoss, freshness, grossProceeds, isLossHalt, planEntry, sellLimitPrice, stopTriggered } from './risk.js';
import { SerialQueue } from './serialQueue.js';
import { initialSignalState, onTrade, resetArm, startCooldown } from './signal.js';
import type {
  AllocationEvent,
  AuditEntry,
  AuditKind,
  BookEvent,
  BookSnapshot,
  CancelOrderCommand,
  Command,
  CommandTarget,
  Config,
  EngineEvent,
  EntryBlock,
  FillEvent,
  LedgerState,
  Level,
  Mode,
  Ms,
  OperatorEvent,
  OrderOutcomeEvent,
  PlaceOrderCommand,
  Side,
  SignalState,
  SkipReason,
  Snapshot,
  SnapshotPosition,
  TradeEvent,
  ValuationEvent,
} from './types.js';

export interface BookStreamState {
  lastSeq: number;
  lastExecutedAtMs: Ms;
  seenBookIds: string[];
}

export interface Venue {
  ledger: LedgerState;
  signals: Record<string, SignalState>;
  books: Record<string, BookSnapshot & { ticker: string; gameId: string }>;
  bookStreams: Record<string, BookStreamState>;
  entryBlocks: EntryBlock[];
}

export interface EngineState {
  schemaVersion: 1;
  mode: Mode;
  riskHalted: boolean;
  recoveryHold: boolean;
  production: Venue;
  demo: Venue;
  orderCounters: Record<string, number>;
  commandSeq: number;
  auditSeq: number;
  audit: AuditEntry[];
  commands: Command[];
}

export interface HandleResult {
  commands: Command[];
  audit: AuditEntry[];
}

export interface EngineOptions {
  config?: Config;
  clock: Clock;
  adapter: ExchangeAdapter;
  state?: EngineState;
}

function makeVenue(config: Config, dayUtc: string): Venue {
  return {
    ledger: initialLedger(config, dayUtc),
    signals: {},
    books: {},
    bookStreams: {},
    entryBlocks: [],
  };
}

function isValidBookLevel(level: Level): boolean {
  return (
    Array.isArray(level) &&
    level.length === 2 &&
    Number.isInteger(level[0]) &&
    level[0] >= 1 &&
    level[0] <= 99 &&
    Number.isInteger(level[1]) &&
    level[1] >= 0
  );
}

function isValidBookEvent(event: BookEvent): boolean {
  return (
    event.ticker.trim().length > 0 &&
    event.gameId.trim().length > 0 &&
    Number.isInteger(event.seq) &&
    Array.isArray(event.yesBids) &&
    Array.isArray(event.noBids) &&
    event.yesBids.every(isValidBookLevel) &&
    event.noBids.every(isValidBookLevel)
  );
}

function createInitialState(config: Config, nowMs: Ms): EngineState {
  const day = utcDay(nowMs);
  return {
    schemaVersion: 1,
    mode: 'LIVE',
    riskHalted: false,
    recoveryHold: false,
    production: makeVenue(config, day),
    demo: makeVenue(config, day),
    orderCounters: {},
    commandSeq: 0,
    auditSeq: 0,
    audit: [],
    commands: [],
  };
}

export class Engine {
  private readonly config: Config;
  private readonly clock: Clock;
  private readonly adapter: ExchangeAdapter;
  private readonly queue = new SerialQueue();
  private innerState: EngineState;

  constructor(opts: EngineOptions) {
    this.config = opts.config ?? DEFAULT_CONFIG;
    this.clock = opts.clock;
    this.adapter = opts.adapter;
    this.innerState = opts.state
      ? structuredClone(opts.state)
      : createInitialState(this.config, this.clock.nowMs());
  }

  state(): EngineState {
    return structuredClone(this.innerState);
  }

  commandLog(): Command[] {
    return structuredClone(this.innerState.commands);
  }

  auditLog(): AuditEntry[] {
    return structuredClone(this.innerState.audit);
  }

  // Builds a read-only JSON summary for the UI without exposing mutating controls.
  snapshot(): Snapshot {
    const now = this.clock.nowMs();
    const { target, venue } = this.activeVenue();
    const ledger = venue.ledger;
    const reserved = reservedCents(ledger);
    const filledSellOrders = Object.values(ledger.orders).filter(
      (order) => order.side === 'SELL' && order.filledQty > 0,
    ).length;
    const completedRoundTrips = this.innerState.audit.filter(
      (entry) => entry.target === target && entry.kind === 'POSITION_CLOSED',
    ).length;
    const positions: SnapshotPosition[] = Object.values(ledger.positions)
      .sort((a, b) => (a.ticker < b.ticker ? -1 : a.ticker > b.ticker ? 1 : 0))
      .map((pos) => {
        const stopReferenceTotalCents = grossProceeds(pos.entryBook.yesBids, pos.ownedQty);
        // the stop compares integer totals; the per-contract value is for display
        const stopReferencePerContractCents = pos.ownedQty > 0 ? stopReferenceTotalCents / pos.ownedQty : 0;
        return {
          ticker: pos.ticker,
          gameId: pos.gameId,
          ownedQty: pos.ownedQty,
          entryCostCents: pos.entryCostCents,
          entryFeesCents: pos.entryFeesCents,
          stopReferenceTotalCents,
          stopReferencePerContractCents,
          exitLatched: pos.exitLatched,
          exitState: pos.exitState,
        };
      });

    return {
      schemaVersion: 1,
      generatedAtMs: now,
      dayUtc: ledger.dayUtc,
      mode: this.innerState.mode,
      riskHalted: this.innerState.riskHalted,
      recoveryHold: this.innerState.recoveryHold,
      cash: {
        cashCents: ledger.cashCents,
        reservedCents: reserved,
        freeCashCents: freeCashCents(ledger),
      },
      baseline: {
        openingCashCents: ledger.openingCashCents,
        openingEquityCents: ledger.openingEquityCents,
        maxBuyDebitCents: this.config.maxBuyDebitCents,
        dailyGrossBuySpendCapCents: this.config.dailyGrossBuySpendCapCents,
        grossBuySpendTodayCents: ledger.grossBuySpendTodayCents,
        perGameExposureCapCents: this.config.perGameExposureCapCents,
      },
      quota: {
        filledBuysToday: ledger.filledBuysToday,
        pendingEntrySlots: pendingEntrySlots(ledger),
        max: this.config.maxFilledBuyOrdersPerDay,
      },
      slots: {
        activeContracts: activeContracts(ledger),
        max: this.config.maxContractSlots,
      },
      exits: {
        filledSellOrders,
        completedRoundTrips,
      },
      exposure: {
        totalCents: exposureCents(ledger),
        capCents: this.config.totalExposureCapCents,
      },
      dailyLoss: {
        lossCents: dailyLoss(ledger),
        haltAtCents: this.config.lossHaltCents,
      },
      positions,
      openOrders: openOrders(ledger).map((o) => ({
        orderId: o.orderId,
        ticker: o.ticker,
        side: o.side,
        qty: o.qty,
        filledQty: o.filledQty,
        status: o.status,
        reservationCents: o.reservationCents,
        limitPriceCents: o.limitPriceCents,
      })),
      entryBlocks: venue.entryBlocks.slice(-20).map((b) => ({ ...b })),
      recentAudit: this.innerState.audit.slice(-50).map((a) => structuredClone(a)),
    };
  }

  // The whole event, adapter submit included, runs in one queue so two concurrent crossings cannot both pass admission.
  handle(event: EngineEvent): Promise<HandleResult> {
    return this.queue.run(async () => {
      const now = this.clock.nowMs();
      const commandsThisCall: Command[] = [];
      const auditThisCall: AuditEntry[] = [];

      switch (event.type) {
        case 'TRADE':
          await this.handleTrade(event, now, commandsThisCall, auditThisCall);
          break;
        case 'BOOK':
          await this.handleBook(event, now, commandsThisCall, auditThisCall);
          break;
        case 'FILL':
          await this.handleFill(event, now, commandsThisCall, auditThisCall);
          break;
        case 'ORDER_OUTCOME':
          await this.handleOutcome(event, now, commandsThisCall, auditThisCall);
          break;
        case 'OPERATOR':
          await this.handleOperator(event, now, commandsThisCall, auditThisCall);
          break;
        case 'VALUATION':
          await this.handleValuation(event, now, commandsThisCall, auditThisCall);
          break;
        case 'ALLOCATION':
          await this.handleAllocation(event, now, commandsThisCall, auditThisCall);
          break;
      }

      return { commands: commandsThisCall, audit: auditThisCall };
    });
  }

  private activeVenue(): { target: CommandTarget; venue: Venue } {
    if (this.innerState.mode === 'DEMO') {
      return { target: 'DEMO', venue: this.innerState.demo };
    }
    return { target: 'PRODUCTION', venue: this.innerState.production };
  }

  private venueForOrder(orderId: string): { target: CommandTarget; venue: Venue } | null {
    if (Object.hasOwn(this.innerState.production.ledger.orders, orderId)) {
      return { target: 'PRODUCTION', venue: this.innerState.production };
    }
    if (Object.hasOwn(this.innerState.demo.ledger.orders, orderId)) {
      return { target: 'DEMO', venue: this.innerState.demo };
    }
    return null;
  }

  private nextCommandId(): string {
    this.innerState.commandSeq += 1;
    return `cmd-${this.innerState.commandSeq}`;
  }

  private nextOrderId(target: CommandTarget, ticker: string, side: Side, ledger: LedgerState): string {
    const prefix = target === 'DEMO' ? 'DEMO-' : '';
    const key = `${prefix}${ticker}-${side === 'BUY' ? 'B' : 'S'}`;
    let n = (this.innerState.orderCounters[key] ?? 0) + 1;
    while (Object.hasOwn(ledger.orders, `${key}-${n}`)) {
      n += 1;
    }
    this.innerState.orderCounters[key] = n;
    return `${key}-${n}`;
  }

  private recordAudit(
    atMs: Ms,
    kind: AuditKind,
    target: CommandTarget,
    auditThisCall: AuditEntry[],
    extra: { ticker?: string; reason?: string; detail?: Record<string, unknown> } = {},
  ): void {
    this.innerState.auditSeq += 1;
    const entry: AuditEntry = {
      seq: this.innerState.auditSeq,
      atMs,
      kind,
      target,
      ...(extra.ticker !== undefined ? { ticker: extra.ticker } : {}),
      ...(extra.reason !== undefined ? { reason: extra.reason } : {}),
      ...(extra.detail !== undefined ? { detail: extra.detail } : {}),
    };
    this.innerState.audit.push(entry);
    auditThisCall.push(entry);
  }

  private assertCommandAllowed(cmd: Command): void {
    const mode = this.innerState.mode;
    if (cmd.target === 'DEMO') {
      if (mode !== 'DEMO') {
        throw new Error(`Forbidden DEMO command ${cmd.type} in mode ${mode}`);
      }
      return;
    }
    if (mode === 'OFF' || mode === 'DEMO') {
      throw new Error(`Forbidden PRODUCTION command ${cmd.type} in mode ${mode}`);
    }
    if (mode === 'STOPPING' && cmd.type !== 'CANCEL_ORDER') {
      throw new Error(`Forbidden non-cancel PRODUCTION command ${cmd.type} in STOPPING`);
    }
    if (cmd.type === 'PLACE_ORDER' && cmd.side === 'BUY' && mode !== 'LIVE') {
      throw new Error(`Forbidden PRODUCTION BUY in mode ${mode}`);
    }
    if (cmd.type === 'PLACE_ORDER' && cmd.side === 'SELL' && mode !== 'LIVE' && mode !== 'EXIT_ONLY') {
      throw new Error(`Forbidden PRODUCTION SELL in mode ${mode}`);
    }
  }

  private emit(cmd: Command, now: Ms, commandsThisCall: Command[], auditThisCall: AuditEntry[]): void {
    this.assertCommandAllowed(cmd);
    this.innerState.commands.push(cmd);
    commandsThisCall.push(cmd);
    this.recordAudit(now, 'COMMAND_EMITTED', cmd.target, auditThisCall, {
      ticker: cmd.type === 'PLACE_ORDER' ? cmd.ticker : undefined,
      reason: cmd.type === 'CANCEL_ORDER' ? cmd.reason : undefined,
      detail: { commandId: cmd.commandId, type: cmd.type, orderId: cmd.orderId },
    });
  }

  private getOrCreateSignal(venue: Venue, ticker: string): SignalState {
    const existing = Object.hasOwn(venue.signals, ticker) ? venue.signals[ticker] : undefined;
    if (existing) {
      return existing;
    }
    const created = initialSignalState(ticker);
    venue.signals[ticker] = created;
    return created;
  }

  private resetVenueArming(venue: Venue): void {
    for (const ticker of Object.keys(venue.signals)) {
      const current = venue.signals[ticker];
      if (current) {
        venue.signals[ticker] = resetArm(current);
      }
    }
  }

  private startTickerCooldown(
    venue: Venue,
    ticker: string,
    target: CommandTarget,
    now: Ms,
    reason: string,
    auditThisCall: AuditEntry[],
  ): void {
    const current = this.getOrCreateSignal(venue, ticker);
    venue.signals[ticker] = startCooldown(current, now, this.config);
    this.recordAudit(now, 'COOLDOWN_STARTED', target, auditThisCall, {
      ticker,
      reason,
      detail: { cooldownUntilMs: now + this.config.cooldownMs },
    });
  }

  private skipEntry(
    venue: Venue,
    target: CommandTarget,
    ticker: string,
    reason: SkipReason,
    detail: string,
    now: Ms,
    auditThisCall: AuditEntry[],
  ): void {
    venue.entryBlocks.push({ ticker, reason, detail, atMs: now });
    this.recordAudit(now, 'ENTRY_SKIPPED', target, auditThisCall, {
      ticker,
      reason,
      detail: { detail },
    });
    this.startTickerCooldown(venue, ticker, target, now, reason, auditThisCall);
  }

  private recordExitBlock(
    venue: Venue,
    target: CommandTarget,
    ticker: string,
    reason: 'EXIT_BLOCKED_NO_BIDS' | 'EXIT_BLOCKED_STALE_BOOK' | 'EXIT_BLOCKED_UNKNOWN_ORDER',
    detail: string,
    now: Ms,
    auditThisCall: AuditEntry[],
  ): void {
    venue.entryBlocks.push({ ticker, reason, detail, atMs: now });
    this.recordAudit(now, 'EXIT_BLOCKED', target, auditThisCall, {
      ticker,
      reason,
      detail: { detail },
    });
  }

  // Advances signal state on TRADE; if a crossing fires, runs all entry guards before submitting an IOC buy.
  private async handleTrade(
    event: TradeEvent,
    now: Ms,
    commandsThisCall: Command[],
    auditThisCall: AuditEntry[],
  ): Promise<void> {
    const { target, venue } = this.activeVenue();
    const signal = this.getOrCreateSignal(venue, event.ticker);
    const active = isContractActive(venue.ledger, event.ticker);
    const { state: nextSignal, decision } = onTrade(signal, event, { nowMs: now, contractActive: active }, this.config);
    venue.signals[event.ticker] = nextSignal;

    switch (decision.kind) {
      case 'REJECTED':
        this.recordAudit(now, 'EVENT_REJECTED', target, auditThisCall, {
          ticker: event.ticker,
          reason: decision.reason,
          detail: { tradeId: event.id, seq: event.seq, executedAtMs: event.executedAtMs },
        });
        return;
      case 'ARMED':
        this.recordAudit(now, 'ARMED', target, auditThisCall, {
          ticker: event.ticker,
          detail: { armedUntilMs: decision.armedUntilMs, renewed: decision.renewed, priceCents: event.priceCents },
        });
        return;
      case 'ARM_EXPIRED':
        this.recordAudit(now, 'ARM_EXPIRED', target, auditThisCall, {
          ticker: event.ticker,
          detail: { priceCents: event.priceCents },
        });
        return;
      case 'NONE':
        return;
      case 'CROSSING':
        this.recordAudit(now, 'CROSSING', target, auditThisCall, {
          ticker: event.ticker,
          detail: { priceCents: event.priceCents },
        });
        break;
    }

    const modeAllowsBuy = target === 'DEMO' ? this.innerState.mode === 'DEMO' : this.innerState.mode === 'LIVE';
    if (!modeAllowsBuy) {
      this.skipEntry(venue, target, event.ticker, 'MODE_BLOCKS_BUYS', `mode ${this.innerState.mode} blocks buys`, now, auditThisCall);
      return;
    }
    if (this.innerState.riskHalted) {
      this.skipEntry(venue, target, event.ticker, 'RISK_HALTED', 'risk halt active', now, auditThisCall);
      return;
    }
    if (this.innerState.recoveryHold) {
      this.skipEntry(venue, target, event.ticker, 'RECOVERY_HOLD', 'recovery hold active', now, auditThisCall);
      return;
    }
    if (isContractActive(venue.ledger, event.ticker)) {
      this.skipEntry(venue, target, event.ticker, 'CONTRACT_ACTIVE', 'contract already active', now, auditThisCall);
      return;
    }
    if (!event.gameId.trim()) {
      this.skipEntry(venue, target, event.ticker, 'MISSING_GAME_ID', 'trade missing gameId', now, auditThisCall);
      return;
    }

    const book = Object.hasOwn(venue.books, event.ticker) ? venue.books[event.ticker] : undefined;
    if (!book) {
      this.skipEntry(venue, target, event.ticker, 'BOOK_MISSING', 'no book for ticker', now, auditThisCall);
      return;
    }
    const bookFresh = freshness(book.executedAtMs, now, this.config.maxBookAgeMs);
    if (bookFresh === 'STALE') {
      this.skipEntry(venue, target, event.ticker, 'BOOK_STALE', `book age ${now - book.executedAtMs}ms > ${this.config.maxBookAgeMs}ms`, now, auditThisCall);
      return;
    }
    if (bookFresh === 'FUTURE') {
      this.skipEntry(venue, target, event.ticker, 'BOOK_FUTURE', `book executedAtMs ${book.executedAtMs} > now ${now}`, now, auditThisCall);
      return;
    }
    if (book.ticker !== event.ticker || book.gameId !== event.gameId) {
      this.skipEntry(
        venue,
        target,
        event.ticker,
        'BOOK_IDENTITY_MISMATCH',
        `book ${book.ticker}/${book.gameId} does not match trade ${event.ticker}/${event.gameId}`,
        now,
        auditThisCall,
      );
      return;
    }

    const currentMetrics = metrics(venue.ledger, event.ticker, event.gameId);
    const planRes = planEntry(book, currentMetrics, this.config);
    if (!planRes.ok) {
      this.skipEntry(venue, target, event.ticker, planRes.reason, planRes.detail, now, auditThisCall);
      return;
    }

    const admitRes = checkAdmission(currentMetrics, planRes.plan.reservationCents, this.config);
    if (!admitRes.ok) {
      this.skipEntry(venue, target, event.ticker, admitRes.reason, admitRes.detail, now, auditThisCall);
      return;
    }

    const orderId = this.nextOrderId(target, event.ticker, 'BUY', venue.ledger);
    venue.ledger = reserveBuy(venue.ledger, {
      orderId,
      ticker: event.ticker,
      gameId: event.gameId,
      qty: planRes.plan.qty,
      limitPriceCents: planRes.plan.limitPriceCents,
      reservationCents: planRes.plan.reservationCents,
      entryBook: book,
      nowMs: now,
    });
    this.recordAudit(now, 'ENTRY_ADMITTED', target, auditThisCall, {
      ticker: event.ticker,
      detail: {
        orderId,
        qty: planRes.plan.qty,
        limitPriceCents: planRes.plan.limitPriceCents,
        reservationCents: planRes.plan.reservationCents,
        bEntryCents: planRes.plan.bEntryCents,
      },
    });

    const cmd: PlaceOrderCommand = {
      type: 'PLACE_ORDER',
      commandId: this.nextCommandId(),
      target,
      orderId,
      ticker: event.ticker,
      gameId: event.gameId,
      side: 'BUY',
      tif: 'IOC',
      limitPriceCents: planRes.plan.limitPriceCents,
      qty: planRes.plan.qty,
    };
    await this.submitPlaceOrder(venue, target, cmd, now, commandsThisCall, auditThisCall);
  }

  private async submitPlaceOrder(
    venue: Venue,
    target: CommandTarget,
    cmd: PlaceOrderCommand,
    now: Ms,
    commandsThisCall: Command[],
    auditThisCall: AuditEntry[],
  ): Promise<void> {
    this.emit(cmd, now, commandsThisCall, auditThisCall);

    try {
      await this.adapter.submit(cmd);
    } catch (err) {
      const out = applyOutcome(
        venue.ledger,
        { type: 'ORDER_OUTCOME', orderId: cmd.orderId, status: 'TERMINAL', receivedAtMs: now },
        now,
        this.config,
      );
      venue.ledger = out.ledger;
      this.recordAudit(now, 'OUTCOME_APPLIED', target, auditThisCall, {
        ticker: cmd.ticker,
        reason: 'ADAPTER_REJECTED',
        detail: {
          orderId: cmd.orderId,
          status: 'TERMINAL',
          releasedCents: out.releasedCents,
          error: err instanceof Error ? err.message : String(err),
        },
      });
      if (out.zeroFillBuy) {
        this.startTickerCooldown(venue, cmd.ticker, target, now, 'ADAPTER_REJECTED', auditThisCall);
      }
    }
  }

  // Validates book sequence/identity, checks the fixed stop on fresh books, and triggers exits if latched.
  private async handleBook(
    event: BookEvent,
    now: Ms,
    commandsThisCall: Command[],
    auditThisCall: AuditEntry[],
  ): Promise<void> {
    const { target, venue } = this.activeVenue();
    const stream = Object.hasOwn(venue.bookStreams, event.ticker) ? venue.bookStreams[event.ticker] : undefined;

    // a rejected book must never replace the stored one
    if (event.executedAtMs > now) {
      this.recordAudit(now, 'EVENT_REJECTED', target, auditThisCall, {
        ticker: event.ticker,
        reason: 'FUTURE',
        detail: { bookId: event.id, seq: event.seq, executedAtMs: event.executedAtMs, nowMs: now },
      });
      return;
    }
    if (stream?.seenBookIds.includes(event.id)) {
      this.recordAudit(now, 'EVENT_REJECTED', target, auditThisCall, {
        ticker: event.ticker,
        reason: 'DUPLICATE',
        detail: { bookId: event.id },
      });
      return;
    }
    if (stream && (event.seq <= stream.lastSeq || event.executedAtMs < stream.lastExecutedAtMs)) {
      this.recordAudit(now, 'EVENT_REJECTED', target, auditThisCall, {
        ticker: event.ticker,
        reason: 'OUT_OF_ORDER',
        detail: {
          bookId: event.id,
          seq: event.seq,
          lastSeq: stream.lastSeq,
          executedAtMs: event.executedAtMs,
          latestExecutedAtMs: stream.lastExecutedAtMs,
        },
      });
      return;
    }
    if (!isValidBookEvent(event)) {
      this.recordAudit(now, 'EVENT_REJECTED', target, auditThisCall, {
        ticker: event.ticker,
        reason: 'INVALID_BOOK',
        detail: { bookId: event.id, seq: event.seq },
      });
      return;
    }
    const activePos = Object.hasOwn(venue.ledger.positions, event.ticker)
      ? venue.ledger.positions[event.ticker]
      : undefined;
    const mismatchedOrder = openOrders(venue.ledger, event.ticker).find((o) => o.gameId !== event.gameId);
    if ((activePos && activePos.gameId !== event.gameId) || mismatchedOrder) {
      this.recordAudit(now, 'EVENT_REJECTED', target, auditThisCall, {
        ticker: event.ticker,
        reason: 'IDENTITY_MISMATCH',
        detail: {
          bookId: event.id,
          bookGameId: event.gameId,
          expectedGameId: activePos?.gameId ?? mismatchedOrder?.gameId,
        },
      });
      return;
    }

    venue.bookStreams[event.ticker] = {
      lastSeq: event.seq,
      lastExecutedAtMs: event.executedAtMs,
      seenBookIds: stream ? [...stream.seenBookIds, event.id] : [event.id],
    };
    venue.books[event.ticker] = {
      id: event.id,
      ticker: event.ticker,
      gameId: event.gameId,
      executedAtMs: event.executedAtMs,
      yesBids: event.yesBids.map(([p, q]) => [p, q] as const),
      noBids: event.noBids.map(([p, q]) => [p, q] as const),
    };

    const pos = Object.hasOwn(venue.ledger.positions, event.ticker)
      ? venue.ledger.positions[event.ticker]
      : undefined;
    if (!pos || pos.ownedQty <= 0) {
      return;
    }

    // a stale book is not a zero mark, so it never fires the stop
    if (!pos.exitLatched && freshness(event.executedAtMs, now, this.config.maxBookAgeMs) === 'FRESH') {
      if (stopTriggered(event.yesBids, pos.entryBook.yesBids, pos.ownedQty)) {
        const gCurrent = grossProceeds(event.yesBids, pos.ownedQty);
        const gEntry = grossProceeds(pos.entryBook.yesBids, pos.ownedQty);
        venue.ledger = latchExit(venue.ledger, event.ticker, now);
        this.recordAudit(now, 'STOP_TRIGGERED', target, auditThisCall, {
          ticker: event.ticker,
          detail: {
            ownedQty: pos.ownedQty,
            bCurrentCents: gCurrent,
            bEntryCents: gEntry,
            bCurrentPerContractCents: gCurrent / pos.ownedQty,
            bEntryPerContractCents: gEntry / pos.ownedQty,
          },
        });
      }
    }

    const updatedPos = venue.ledger.positions[event.ticker];
    if (updatedPos && updatedPos.exitLatched && updatedPos.ownedQty > 0) {
      await this.tryExit(event.ticker, target, venue, now, commandsThisCall, auditThisCall);
    }
  }

  // Submits a bounded IOC sell for a latched position unless blocked by mode, UNKNOWN order, 2s retry, or book.
  private async tryExit(
    ticker: string,
    target: CommandTarget,
    venue: Venue,
    now: Ms,
    commandsThisCall: Command[],
    auditThisCall: AuditEntry[],
  ): Promise<void> {
    const pos = Object.hasOwn(venue.ledger.positions, ticker) ? venue.ledger.positions[ticker] : undefined;
    if (!pos || pos.ownedQty <= 0 || !pos.exitLatched) {
      return;
    }

    const modeAllowsSell =
      target === 'DEMO'
        ? this.innerState.mode === 'DEMO'
        : this.innerState.mode === 'LIVE' || this.innerState.mode === 'EXIT_ONLY';
    if (!modeAllowsSell) {
      this.recordAudit(now, 'COMMAND_SUPPRESSED', target, auditThisCall, {
        ticker,
        reason: 'MODE_FORBIDS_SELL',
        detail: { mode: this.innerState.mode },
      });
      return;
    }

    const activeOrders = openOrders(venue.ledger, ticker);
    if (activeOrders.some((o) => o.status === 'UNKNOWN')) {
      venue.ledger = setExitState(venue.ledger, ticker, 'BLOCKED_UNKNOWN_ORDER');
      this.recordExitBlock(venue, target, ticker, 'EXIT_BLOCKED_UNKNOWN_ORDER', 'ticker has UNKNOWN order', now, auditThisCall);
      return;
    }
    if (activeOrders.length > 0) {
      return;
    }

    if (pos.nextSellNotBeforeMs !== null && now < pos.nextSellNotBeforeMs) {
      venue.ledger = setExitState(venue.ledger, ticker, 'WAITING_RETRY');
      this.recordAudit(now, 'EXIT_BLOCKED', target, auditThisCall, {
        ticker,
        reason: 'WAITING_RETRY',
        detail: { nextSellNotBeforeMs: pos.nextSellNotBeforeMs, nowMs: now },
      });
      return;
    }

    const book = Object.hasOwn(venue.books, ticker) ? venue.books[ticker] : undefined;
    if (!book || freshness(book.executedAtMs, now, this.config.maxBookAgeMs) !== 'FRESH') {
      venue.ledger = setExitState(venue.ledger, ticker, 'BLOCKED_STALE_BOOK');
      this.recordExitBlock(
        venue,
        target,
        ticker,
        'EXIT_BLOCKED_STALE_BOOK',
        book ? `book age ${now - book.executedAtMs}ms not fresh` : 'no book for ticker',
        now,
        auditThisCall,
      );
      return;
    }

    const limitPriceCents = sellLimitPrice(book.yesBids);
    if (limitPriceCents === null) {
      venue.ledger = setExitState(venue.ledger, ticker, 'BLOCKED_NO_BIDS');
      this.recordExitBlock(venue, target, ticker, 'EXIT_BLOCKED_NO_BIDS', 'no valid YES bids', now, auditThisCall);
      return;
    }

    const orderId = this.nextOrderId(target, ticker, 'SELL', venue.ledger);
    venue.ledger = recordSell(venue.ledger, {
      orderId,
      ticker,
      qty: pos.ownedQty,
      limitPriceCents,
      nowMs: now,
    });

    const cmd: PlaceOrderCommand = {
      type: 'PLACE_ORDER',
      commandId: this.nextCommandId(),
      target,
      orderId,
      ticker,
      gameId: pos.gameId,
      side: 'SELL',
      tif: 'IOC',
      limitPriceCents,
      qty: pos.ownedQty,
    };
    await this.submitPlaceOrder(venue, target, cmd, now, commandsThisCall, auditThisCall);
  }

  // Routes a fill to its owning venue (PRODUCTION or DEMO), starts cooldown on close, and re-checks loss.
  private async handleFill(
    event: FillEvent,
    now: Ms,
    commandsThisCall: Command[],
    auditThisCall: AuditEntry[],
  ): Promise<void> {
    const owner = this.venueForOrder(event.orderId);
    if (event.executedAtMs > now) {
      const active = owner ?? this.activeVenue();
      const order = owner ? owner.venue.ledger.orders[event.orderId] : undefined;
      this.recordAudit(now, 'FILL_IGNORED', active.target, auditThisCall, {
        ticker: order?.ticker,
        reason: 'FUTURE',
        detail: { fillId: event.fillId, orderId: event.orderId, executedAtMs: event.executedAtMs },
      });
      return;
    }
    if (!owner) {
      const active = this.activeVenue();
      const res = applyFill(active.venue.ledger, event, this.config);
      this.recordAudit(now, 'FILL_IGNORED', active.target, auditThisCall, {
        reason: res.result,
        detail: { fillId: event.fillId, orderId: event.orderId },
      });
      return;
    }

    const { target, venue } = owner;
    const out = applyFill(venue.ledger, event, this.config);
    venue.ledger = out.ledger;

    if (out.result !== 'APPLIED') {
      const order = venue.ledger.orders[event.orderId];
      this.recordAudit(now, 'FILL_IGNORED', target, auditThisCall, {
        ticker: order?.ticker,
        reason: out.result,
        detail: { fillId: event.fillId, orderId: event.orderId },
      });
      return;
    }

    const order = Object.hasOwn(venue.ledger.orders, event.orderId) ? venue.ledger.orders[event.orderId] : undefined;
    if (!order) {
      throw new Error(`Order missing after APPLIED fill: ${event.orderId}`);
    }
    this.recordAudit(now, 'FILL_APPLIED', target, auditThisCall, {
      ticker: order.ticker,
      detail: {
        fillId: event.fillId,
        orderId: event.orderId,
        side: event.side,
        qty: event.qty,
        priceCents: event.priceCents,
        feeCents: event.feeCents,
        quotaCounted: out.quotaCounted,
        positionClosed: out.positionClosed,
      },
    });

    if (out.positionClosed) {
      this.recordAudit(now, 'POSITION_CLOSED', target, auditThisCall, {
        ticker: order.ticker,
        detail: { orderId: event.orderId },
      });
      this.startTickerCooldown(venue, order.ticker, target, now, 'POSITION_CLOSED', auditThisCall);
    }

    if (target === 'PRODUCTION') {
      await this.evaluateLossRule(now, commandsThisCall, auditThisCall);
    }
  }

  // Reconciles TERMINAL/UNKNOWN outcomes, fires pending latched exits, and moves STOPPING -> OFF when clear.
  private async handleOutcome(
    event: OrderOutcomeEvent,
    now: Ms,
    commandsThisCall: Command[],
    auditThisCall: AuditEntry[],
  ): Promise<void> {
    const owner = this.venueForOrder(event.orderId);
    if (!owner) {
      const active = this.activeVenue();
      const res = applyOutcome(active.venue.ledger, event, now, this.config);
      this.recordAudit(now, 'OUTCOME_IGNORED', active.target, auditThisCall, {
        reason: res.result,
        detail: { orderId: event.orderId, status: event.status },
      });
      return;
    }

    const { target, venue } = owner;
    const out = applyOutcome(venue.ledger, event, now, this.config);
    venue.ledger = out.ledger;

    if (out.result !== 'APPLIED') {
      const order = venue.ledger.orders[event.orderId];
      this.recordAudit(now, 'OUTCOME_IGNORED', target, auditThisCall, {
        ticker: order?.ticker,
        reason: out.result,
        detail: { orderId: event.orderId, status: event.status },
      });
      return;
    }

    const order = Object.hasOwn(venue.ledger.orders, event.orderId) ? venue.ledger.orders[event.orderId] : undefined;
    if (!order) {
      throw new Error(`Order missing after APPLIED outcome: ${event.orderId}`);
    }
    this.recordAudit(now, 'OUTCOME_APPLIED', target, auditThisCall, {
      ticker: order.ticker,
      detail: {
        orderId: event.orderId,
        status: event.status,
        releasedCents: out.releasedCents,
        zeroFillBuy: out.zeroFillBuy,
        positionClosed: out.positionClosed,
      },
    });

    if (out.zeroFillBuy) {
      this.startTickerCooldown(venue, order.ticker, target, now, 'ZERO_FILL_BUY', auditThisCall);
    }

    if (out.positionClosed) {
      this.recordAudit(now, 'POSITION_CLOSED', target, auditThisCall, {
        ticker: order.ticker,
        detail: { orderId: event.orderId },
      });
      this.startTickerCooldown(venue, order.ticker, target, now, 'POSITION_CLOSED', auditThisCall);
    }

    if (event.status === 'TERMINAL') {
      const pos = venue.ledger.positions[order.ticker];
      if (pos && pos.ownedQty > 0 && pos.exitLatched) {
        await this.tryExit(order.ticker, target, venue, now, commandsThisCall, auditThisCall);
      }
      if (
        target === 'PRODUCTION' &&
        this.innerState.mode === 'STOPPING' &&
        openOrders(venue.ledger).length === 0
      ) {
        this.innerState.mode = 'OFF';
        this.resetVenueArming(venue);
        this.recordAudit(now, 'MODE_CHANGED', 'PRODUCTION', auditThisCall, {
          reason: 'RECONCILED',
          detail: { from: 'STOPPING', to: 'OFF' },
        });
      }
    }
  }

  private async cancelProductionOrders(
    filter: (side: Side) => boolean,
    reason: string,
    now: Ms,
    commandsThisCall: Command[],
    auditThisCall: AuditEntry[],
  ): Promise<void> {
    const prod = this.innerState.production;
    for (const order of openOrders(prod.ledger)) {
      if (!filter(order.side) || order.cancelRequested) {
        continue;
      }
      prod.ledger = markCancelRequested(prod.ledger, order.orderId);
      const cmd: CancelOrderCommand = {
        type: 'CANCEL_ORDER',
        commandId: this.nextCommandId(),
        target: 'PRODUCTION',
        orderId: order.orderId,
        reason,
      };
      this.emit(cmd, now, commandsThisCall, auditThisCall);
      try {
        await this.adapter.submit(cmd);
      } catch (err) {
        this.recordAudit(now, 'COMMAND_FAILED', 'PRODUCTION', auditThisCall, {
          ticker: order.ticker,
          reason: 'ADAPTER_REJECTED',
          detail: {
            commandId: cmd.commandId,
            type: cmd.type,
            orderId: order.orderId,
            error: err instanceof Error ? err.message : String(err),
          },
        });
      }
    }
  }

  private async enterExitOnly(
    reason: string,
    now: Ms,
    commandsThisCall: Command[],
    auditThisCall: AuditEntry[],
  ): Promise<void> {
    const prev = this.innerState.mode;
    this.innerState.mode = 'EXIT_ONLY';
    this.resetVenueArming(this.innerState.production);
    if (prev !== 'EXIT_ONLY') {
      this.recordAudit(now, 'MODE_CHANGED', 'PRODUCTION', auditThisCall, {
        reason,
        detail: { from: prev, to: 'EXIT_ONLY' },
      });
    }
    await this.cancelProductionOrders((side) => side === 'BUY', reason, now, commandsThisCall, auditThisCall);
  }

  private async enterStopping(
    reason: string,
    now: Ms,
    commandsThisCall: Command[],
    auditThisCall: AuditEntry[],
  ): Promise<void> {
    const prev = this.innerState.mode;
    this.innerState.mode = 'STOPPING';
    this.resetVenueArming(this.innerState.production);
    if (prev !== 'STOPPING') {
      this.recordAudit(now, 'MODE_CHANGED', 'PRODUCTION', auditThisCall, {
        reason,
        detail: { from: prev, to: 'STOPPING' },
      });
    }
    await this.cancelProductionOrders(() => true, reason, now, commandsThisCall, auditThisCall);
  }

  // Enforces mode transitions (PAUSE -> EXIT_ONLY, STOP -> STOPPING, RESUME, and guarded SET_MODE).
  private async handleOperator(
    event: OperatorEvent,
    now: Ms,
    commandsThisCall: Command[],
    auditThisCall: AuditEntry[],
  ): Promise<void> {
    const mode = this.innerState.mode;

    switch (event.action) {
      case 'PAUSE':
        if (mode === 'LIVE' || mode === 'EXIT_ONLY') {
          await this.enterExitOnly('PAUSE', now, commandsThisCall, auditThisCall);
        }
        return;

      case 'STOP':
        if (mode === 'LIVE' || mode === 'EXIT_ONLY') {
          await this.enterStopping('STOP', now, commandsThisCall, auditThisCall);
        }
        return;

      case 'RESUME': {
        const hadRecoveryHold = this.innerState.recoveryHold;
        this.innerState.recoveryHold = false;
        this.recordAudit(now, 'RECOVERY_RESUMED', mode === 'DEMO' ? 'DEMO' : 'PRODUCTION', auditThisCall, {
          detail: { hadRecoveryHold, riskHalted: this.innerState.riskHalted },
        });
        if (mode === 'EXIT_ONLY' && !this.innerState.riskHalted) {
          this.innerState.mode = 'LIVE';
          this.recordAudit(now, 'MODE_CHANGED', 'PRODUCTION', auditThisCall, {
            reason: 'RESUME',
            detail: { from: 'EXIT_ONLY', to: 'LIVE' },
          });
        }
        return;
      }

      case 'SET_MODE': {
        const nextMode = event.mode;
        if (!nextMode) {
          this.recordAudit(now, 'OPERATOR_REJECTED', 'PRODUCTION', auditThisCall, {
            reason: 'MISSING_MODE',
          });
          return;
        }
        if (mode === 'DEMO' && nextMode !== 'OFF') {
          this.recordAudit(now, 'OPERATOR_REJECTED', 'PRODUCTION', auditThisCall, {
            reason: 'DEMO_ISOLATION',
            detail: { from: mode, to: nextMode },
          });
          return;
        }
        if (nextMode === mode) {
          return;
        }
        if (this.innerState.riskHalted && nextMode !== 'OFF') {
          this.recordAudit(now, 'OPERATOR_REJECTED', 'PRODUCTION', auditThisCall, {
            reason: 'RISK_HALTED',
            detail: { from: mode, to: nextMode },
          });
          return;
        }
        if (
          nextMode === 'DEMO' &&
          (openOrders(this.innerState.production.ledger).length > 0 ||
            Object.keys(this.innerState.production.ledger.positions).length > 0)
        ) {
          this.recordAudit(now, 'OPERATOR_REJECTED', 'PRODUCTION', auditThisCall, {
            reason: 'ACTIVE_PRODUCTION_STATE',
            detail: { from: mode, to: nextMode },
          });
          return;
        }
        if (nextMode === 'EXIT_ONLY') {
          await this.enterExitOnly('SET_MODE', now, commandsThisCall, auditThisCall);
          return;
        }
        if (nextMode === 'STOPPING') {
          await this.enterStopping('SET_MODE', now, commandsThisCall, auditThisCall);
          return;
        }
        if (nextMode === 'OFF') {
          this.resetVenueArming(mode === 'DEMO' ? this.innerState.demo : this.innerState.production);
        }
        this.innerState.mode = nextMode;
        this.recordAudit(now, 'MODE_CHANGED', 'PRODUCTION', auditThisCall, {
          reason: 'SET_MODE',
          detail: { from: mode, to: nextMode },
        });
      }
    }
  }

  private async applyProductionLossEvent(
    event: ValuationEvent | AllocationEvent,
    now: Ms,
    commandsThisCall: Command[],
    auditThisCall: AuditEntry[],
    apply: (ledger: LedgerState) => LedgerState,
  ): Promise<void> {
    const prod = this.innerState.production;
    if (prod.ledger.processedEventIds.includes(event.id)) {
      this.recordAudit(now, 'EVENT_REJECTED', 'PRODUCTION', auditThisCall, {
        reason: 'DUPLICATE',
        detail: { eventType: event.type, id: event.id },
      });
      return;
    }
    const nextLedger = apply(prod.ledger);
    prod.ledger = {
      ...nextLedger,
      processedEventIds: [...nextLedger.processedEventIds, event.id],
    };
    await this.evaluateLossRule(now, commandsThisCall, auditThisCall);
  }

  private async handleValuation(
    event: ValuationEvent,
    now: Ms,
    commandsThisCall: Command[],
    auditThisCall: AuditEntry[],
  ): Promise<void> {
    await this.applyProductionLossEvent(event, now, commandsThisCall, auditThisCall, (ledger) =>
      setNetLiquidation(ledger, event.netLiquidationCents),
    );
  }

  private async handleAllocation(
    event: AllocationEvent,
    now: Ms,
    commandsThisCall: Command[],
    auditThisCall: AuditEntry[],
  ): Promise<void> {
    await this.applyProductionLossEvent(event, now, commandsThisCall, auditThisCall, (ledger) =>
      applyAllocation(ledger, event),
    );
  }

  // Checks daily loss against 5% of E0; latches RISK_HALTED and drops LIVE/EXIT_ONLY buys without force-selling.
  private async evaluateLossRule(
    now: Ms,
    commandsThisCall: Command[],
    auditThisCall: AuditEntry[],
  ): Promise<void> {
    const loss = dailyLoss(this.innerState.production.ledger);
    if (loss === null) {
      this.recordAudit(now, 'LOSS_UNEVALUATED', 'PRODUCTION', auditThisCall);
      return;
    }

    this.recordAudit(now, 'LOSS_EVALUATED', 'PRODUCTION', auditThisCall, {
      detail: { lossCents: loss, haltAtCents: this.config.lossHaltCents },
    });

    if (isLossHalt(loss, this.config)) {
      if (!this.innerState.riskHalted) {
        this.innerState.riskHalted = true;
        this.resetVenueArming(this.innerState.production);
        this.resetVenueArming(this.innerState.demo);
        this.recordAudit(now, 'RISK_HALTED', 'PRODUCTION', auditThisCall, {
          reason: 'LOSS_LIMIT_REACHED',
          detail: { lossCents: loss, haltAtCents: this.config.lossHaltCents },
        });
      }
      if (this.innerState.mode === 'LIVE' || this.innerState.mode === 'EXIT_ONLY') {
        await this.enterExitOnly('RISK_HALTED', now, commandsThisCall, auditThisCall);
      }
    }
  }
}
