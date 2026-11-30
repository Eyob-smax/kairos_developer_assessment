import { ScriptedExchangeAdapter, type AdapterScript, type ExchangeAdapter } from '../src/adapter.js';
import { ManualClock, utcDay } from '../src/clock.js';
import { DEFAULT_CONFIG } from '../src/config.js';
import { Engine, type EngineState, type HandleResult, type Venue } from '../src/engine.js';
import { initialLedger } from '../src/ledger.js';
import type {
  AllocationEvent,
  BookEvent,
  Cents,
  Command,
  Config,
  EngineEvent,
  FillEvent,
  Level,
  Ms,
  OperatorActionKind,
  OperatorEvent,
  OrderOutcomeEvent,
  Side,
  TradeEvent,
  ValuationEvent,
  Mode,
  AuditEntry,
} from '../src/types.js';

export const BASE_TIME_MS = Date.UTC(2026, 10, 30, 14, 0, 0, 0);

export interface TestHarness {
  config: Config;
  clock: ManualClock;
  adapter: ScriptedExchangeAdapter;
  engine: Engine;
  dispatch: (event: EngineEvent) => Promise<HandleResult>;
  drainAndProcess: () => Promise<HandleResult>;
}

export function makeEmptyVenue(config: Config, startMs: Ms): Venue {
  return {
    ledger: initialLedger(config, utcDay(startMs)),
    signals: {},
    books: {},
    bookStreams: {},
    entryBlocks: [],
  };
}

export function makeBaseState(
  config: Config = DEFAULT_CONFIG,
  startMs: Ms = BASE_TIME_MS,
  overrides: Partial<EngineState> = {},
): EngineState {
  return {
    schemaVersion: 1,
    mode: 'LIVE',
    riskHalted: false,
    recoveryHold: false,
    production: makeEmptyVenue(config, startMs),
    demo: makeEmptyVenue(config, startMs),
    orderCounters: {},
    commandSeq: 0,
    auditSeq: 0,
    audit: [],
    commands: [],
    ...overrides,
  };
}

export function createHarness(opts: {
  config?: Config;
  startMs?: Ms;
  script?: AdapterScript;
  adapter?: ExchangeAdapter;
  state?: EngineState;
} = {}): TestHarness {
  const config = opts.config ?? DEFAULT_CONFIG;
  const startMs = opts.startMs ?? BASE_TIME_MS;
  const clock = new ManualClock(startMs);
  const adapter =
    opts.adapter instanceof ScriptedExchangeAdapter
      ? opts.adapter
      : new ScriptedExchangeAdapter(opts.script ?? {}, clock);
  const engine = new Engine({
    config,
    clock,
    adapter: opts.adapter ?? adapter,
    state: opts.state,
  });

  const drainAndProcess = async (): Promise<HandleResult> => {
    const commands: Command[] = [];
    const audit: AuditEntry[] = [];
    if (!(opts.adapter && !(opts.adapter instanceof ScriptedExchangeAdapter))) {
      let queued = adapter.drain();
      while (queued.length > 0) {
        for (const ev of queued) {
          if (ev.receivedAtMs > clock.nowMs()) {
            clock.set(ev.receivedAtMs);
          }
          const res = await engine.handle(ev);
          commands.push(...res.commands);
          audit.push(...res.audit);
        }
        queued = adapter.drain();
      }
    }
    return { commands, audit };
  };

  const dispatch = async (event: EngineEvent): Promise<HandleResult> => {
    if (event.receivedAtMs > clock.nowMs()) {
      clock.set(event.receivedAtMs);
    }
    const first = await engine.handle(event);
    const follow = await drainAndProcess();
    return {
      commands: [...first.commands, ...follow.commands],
      audit: [...first.audit, ...follow.audit],
    };
  };

  return { config, clock, adapter, engine, dispatch, drainAndProcess };
}

export function makeTrade(
  overrides: Partial<TradeEvent> & { seq: number; priceCents: Cents },
): TradeEvent {
  const executedAtMs = overrides.executedAtMs ?? BASE_TIME_MS;
  return {
    type: 'TRADE',
    id: overrides.id ?? `${overrides.ticker ?? 'T1'}-tr-${overrides.seq}`,
    ticker: overrides.ticker ?? 'T1',
    gameId: overrides.gameId ?? 'G1',
    seq: overrides.seq,
    executedAtMs,
    receivedAtMs: overrides.receivedAtMs ?? executedAtMs,
    priceCents: overrides.priceCents,
  };
}

export function makeBook(
  overrides: Partial<BookEvent> & { yesBids: Level[]; noBids: Level[] },
): BookEvent {
  const executedAtMs = overrides.executedAtMs ?? BASE_TIME_MS;
  return {
    type: 'BOOK',
    id: overrides.id ?? `${overrides.ticker ?? 'T1'}-bk-${executedAtMs}`,
    ticker: overrides.ticker ?? 'T1',
    gameId: overrides.gameId ?? 'G1',
    seq: overrides.seq ?? 1,
    executedAtMs,
    receivedAtMs: overrides.receivedAtMs ?? executedAtMs,
    yesBids: overrides.yesBids,
    noBids: overrides.noBids,
  };
}

export function makeFill(
  overrides: Partial<FillEvent> & { fillId: string; orderId: string; side: Side; qty: number; priceCents: Cents },
): FillEvent {
  const executedAtMs = overrides.executedAtMs ?? BASE_TIME_MS;
  return {
    type: 'FILL',
    fillId: overrides.fillId,
    orderId: overrides.orderId,
    side: overrides.side,
    qty: overrides.qty,
    priceCents: overrides.priceCents,
    feeCents: overrides.feeCents ?? overrides.qty * 1,
    executedAtMs,
    receivedAtMs: overrides.receivedAtMs ?? executedAtMs,
  };
}

export function makeOutcome(
  orderId: string,
  status: 'TERMINAL' | 'UNKNOWN',
  receivedAtMs: Ms = BASE_TIME_MS,
): OrderOutcomeEvent {
  return {
    type: 'ORDER_OUTCOME',
    orderId,
    status,
    receivedAtMs,
  };
}

export function makeOperator(
  action: OperatorActionKind,
  receivedAtMs: Ms = BASE_TIME_MS,
  mode?: Mode,
): OperatorEvent {
  return {
    type: 'OPERATOR',
    action,
    ...(mode !== undefined ? { mode } : {}),
    receivedAtMs,
  };
}

export function makeValuation(
  netLiquidationCents: Cents,
  receivedAtMs: Ms = BASE_TIME_MS,
  id = `val-${receivedAtMs}`,
): ValuationEvent {
  return {
    type: 'VALUATION',
    id,
    netLiquidationCents,
    receivedAtMs,
  };
}

export function makeAllocation(
  amountCents: Cents,
  receivedAtMs: Ms = BASE_TIME_MS,
  id = `alloc-${receivedAtMs}`,
): AllocationEvent {
  return {
    type: 'ALLOCATION',
    id,
    amountCents,
    receivedAtMs,
  };
}

export function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}
