// Deterministic fixture replay engine & thin CLI (SPEC §11).
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ScriptedExchangeAdapter, type AdapterScript } from './adapter.js';
import { ManualClock, utcDay } from './clock.js';
import { makeConfig } from './config.js';
import { Engine, type EngineState } from './engine.js';
import { initialLedger } from './ledger.js';
import { loadState, saveState } from './persistence.js';
import {
  MODES,
  type AuditEntry,
  type Cents,
  type Command,
  type Config,
  type EngineEvent,
  type Mode,
  type Ms,
  type Order,
  type Position,
  type Snapshot,
} from './types.js';

export interface ReplaySeed {
  openingCashCents?: Cents;
  openingEquityCents?: Cents;
  cashCents?: Cents;
  externalFlowsCents?: Cents;
  netLiquidationCents?: Cents | null;
  filledBuysToday?: number;
  grossBuySpendTodayCents?: Cents;
  riskHalted?: boolean;
  recoveryHold?: boolean;
  orders?: Record<string, Order>;
  positions?: Record<string, Position>;
  processedFillIds?: string[];
}

export type ReplayEvent =
  | EngineEvent
  | { type: 'SAVE_AND_RELOAD'; receivedAtMs?: Ms };

export interface ReplayFixture {
  name: string;
  description: string;
  startMs: Ms;
  initialMode?: Mode;
  seed?: ReplaySeed;
  script: AdapterScript;
  events: ReplayEvent[];
}

export interface ReplayOptions {
  outDir?: string;
  ui?: boolean;
  uiSnapshotPath?: string;
}

export interface ReplayTrace {
  fixture: {
    name: string;
    description: string;
    startMs: Ms;
    initialMode: Mode;
  };
  commands: Command[];
  audit: AuditEntry[];
}

export interface ReplayOutput {
  outDir: string;
  snapshot: Snapshot;
  trace: ReplayTrace;
  state: EngineState;
}

function buildSeededState(fixture: ReplayFixture, config: Config): EngineState | undefined {
  const { seed, initialMode, startMs } = fixture;
  if (!seed && !initialMode) {
    return undefined;
  }

  const day = utcDay(startMs);
  const prodLedger = initialLedger(config, day);
  if (seed) {
    if (seed.cashCents !== undefined) prodLedger.cashCents = seed.cashCents;
    if (seed.externalFlowsCents !== undefined) prodLedger.externalFlowsCents = seed.externalFlowsCents;
    if (seed.netLiquidationCents !== undefined) prodLedger.netLiquidationCents = seed.netLiquidationCents;
    if (seed.filledBuysToday !== undefined) prodLedger.filledBuysToday = seed.filledBuysToday;
    if (seed.grossBuySpendTodayCents !== undefined) {
      prodLedger.grossBuySpendTodayCents = seed.grossBuySpendTodayCents;
    }
    if (seed.orders !== undefined) prodLedger.orders = structuredClone(seed.orders);
    if (seed.positions !== undefined) prodLedger.positions = structuredClone(seed.positions);
    if (seed.processedFillIds !== undefined) prodLedger.processedFillIds = [...seed.processedFillIds];
  }

  return {
    schemaVersion: 1,
    mode: initialMode ?? 'LIVE',
    riskHalted: seed?.riskHalted ?? false,
    recoveryHold: seed?.recoveryHold ?? false,
    production: { ledger: prodLedger, signals: {}, books: {}, bookStreams: {}, entryBlocks: [] },
    demo: { ledger: initialLedger(config, day), signals: {}, books: {}, bookStreams: {}, entryBlocks: [] },
    orderCounters: {},
    commandSeq: 0,
    auditSeq: 0,
    audit: [],
    commands: [],
  };
}

function writeJsonFile(filePath: string, data: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
}

const KNOWN_EVENT_TYPES = new Set([
  'TRADE',
  'BOOK',
  'FILL',
  'ORDER_OUTCOME',
  'OPERATOR',
  'VALUATION',
  'ALLOCATION',
  'SAVE_AND_RELOAD',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** R-PERS-2 / SPEC §11: validate replay fixture shape and sorted event timestamps. */
function validateFixture(raw: unknown): ReplayFixture {
  if (!isRecord(raw)) {
    throw new Error('Invalid ReplayFixture: expected JSON object');
  }
  if (typeof raw.name !== 'string' || raw.name.length === 0) {
    throw new Error('Invalid ReplayFixture: name must be a non-empty string');
  }
  if (typeof raw.description !== 'string') {
    throw new Error('Invalid ReplayFixture: description must be a string');
  }
  if (typeof raw.startMs !== 'number' || !Number.isSafeInteger(raw.startMs)) {
    throw new Error('Invalid ReplayFixture: startMs must be an integer');
  }
  if (raw.initialMode !== undefined && (typeof raw.initialMode !== 'string' || !MODES.includes(raw.initialMode as Mode))) {
    throw new Error(`Invalid ReplayFixture: unknown initialMode ${String(raw.initialMode)}`);
  }
  if (raw.seed !== undefined && !isRecord(raw.seed)) {
    throw new Error('Invalid ReplayFixture: seed must be an object');
  }
  if (raw.script !== undefined && !isRecord(raw.script)) {
    throw new Error('Invalid ReplayFixture: script must be an object');
  }
  if (!Array.isArray(raw.events)) {
    throw new Error('Invalid ReplayFixture: events must be an array');
  }

  let prevMs = raw.startMs;
  for (let i = 0; i < raw.events.length; i += 1) {
    const ev = raw.events[i];
    if (!isRecord(ev)) {
      throw new Error(`Invalid ReplayFixture at events[${i}]: expected object`);
    }
    if (typeof ev.type !== 'string' || !KNOWN_EVENT_TYPES.has(ev.type)) {
      throw new Error(`Invalid ReplayFixture at events[${i}].type: unknown event type ${String(ev.type)}`);
    }
    if (ev.type === 'SAVE_AND_RELOAD' && ev.receivedAtMs === undefined) {
      continue;
    }
    if (typeof ev.receivedAtMs !== 'number' || !Number.isSafeInteger(ev.receivedAtMs)) {
      throw new Error(`Invalid ReplayFixture at events[${i}].receivedAtMs: expected integer`);
    }
    if (ev.receivedAtMs < prevMs) {
      throw new Error(
        `Invalid ReplayFixture at events[${i}].receivedAtMs: events must be sorted (${ev.receivedAtMs} < ${prevMs})`,
      );
    }
    prevMs = ev.receivedAtMs;
  }

  return raw as unknown as ReplayFixture;
}

export function loadFixtureFile(fixturePath: string): ReplayFixture {
  const raw = readFileSync(fixturePath, 'utf8');
  return validateFixture(JSON.parse(raw) as unknown);
}

export async function runReplay(fixtureInput: ReplayFixture, opts: ReplayOptions = {}): Promise<ReplayOutput> {
  const fixture = validateFixture(fixtureInput);
  const config = makeConfig(
    fixture.seed?.openingCashCents ?? 50_000,
    fixture.seed?.openingEquityCents ?? 50_000,
  );
  const clock = new ManualClock(fixture.startMs);
  const adapter = new ScriptedExchangeAdapter(fixture.script ?? {}, clock);
  let engine = new Engine({
    config,
    clock,
    adapter,
    state: buildSeededState(fixture, config),
  });

  const drainAdapter = async (): Promise<void> => {
    let queued = adapter.drain();
    while (queued.length > 0) {
      for (const ev of queued) {
        clock.set(ev.receivedAtMs);
        await engine.handle(ev);
      }
      queued = adapter.drain();
    }
  };

  for (const event of fixture.events) {
    if (event.type === 'SAVE_AND_RELOAD') {
      if (event.receivedAtMs !== undefined) {
        clock.set(event.receivedAtMs);
      }
      const saved = saveState(engine.state());
      const loaded = loadState(saved, clock.nowMs());
      engine = new Engine({ config, clock, adapter, state: loaded });
      continue;
    }

    clock.set(event.receivedAtMs);
    await engine.handle(event);
    await drainAdapter();
  }

  const outDir = opts.outDir ?? join('out', fixture.name);
  const snapshot = engine.snapshot();
  const state = engine.state();
  const trace: ReplayTrace = {
    fixture: {
      name: fixture.name,
      description: fixture.description,
      startMs: fixture.startMs,
      initialMode: fixture.initialMode ?? 'LIVE',
    },
    commands: engine.commandLog(),
    audit: engine.auditLog(),
  };

  writeJsonFile(join(outDir, 'snapshot.json'), snapshot);
  writeJsonFile(join(outDir, 'trace.json'), trace);
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, 'state.json'), saveState(state), 'utf8');

  if (opts.ui) {
    writeJsonFile(opts.uiSnapshotPath ?? join('ui', 'public', 'snapshot.json'), snapshot);
  }

  return { outDir, snapshot, trace, state };
}

function parseCliArgs(argv: string[]): { fixturePath: string; outDir?: string; ui: boolean } {
  let fixturePath: string | undefined;
  let outDir: string | undefined;
  let ui = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--ui') {
      ui = true;
    } else if (arg === '--out') {
      const next = argv[i + 1];
      if (!next) throw new Error('--out requires a directory path');
      outDir = next;
      i += 1;
    } else if (arg.startsWith('--')) {
      throw new Error(`Unknown flag: ${arg}`);
    } else if (!fixturePath) {
      fixturePath = arg;
    } else {
      throw new Error(`Unexpected extra argument: ${arg}`);
    }
  }

  if (!fixturePath) {
    throw new Error('Usage: npm run replay -- <fixture.json> [--out <dir>] [--ui]');
  }
  return { fixturePath, outDir, ui };
}

async function main(): Promise<void> {
  const { fixturePath, outDir, ui } = parseCliArgs(process.argv.slice(2));
  const fixture = loadFixtureFile(fixturePath);
  const result = await runReplay(fixture, { outDir, ui });
  console.log(
    `Replayed "${fixture.name}" -> ${result.outDir} (${result.trace.commands.length} commands, ${result.trace.audit.length} audit entries)`,
  );
}

const isMain =
  typeof process.argv[1] === 'string' &&
  realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url));

if (isMain) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}
