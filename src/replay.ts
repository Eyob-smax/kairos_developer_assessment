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
import type {
  AuditEntry,
  Cents,
  Command,
  Config,
  EngineEvent,
  Mode,
  Ms,
  Order,
  Position,
  Snapshot,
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
    production: { ledger: prodLedger, signals: {}, books: {}, entryBlocks: [] },
    demo: { ledger: initialLedger(config, day), signals: {}, books: {}, entryBlocks: [] },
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

export function loadFixtureFile(fixturePath: string): ReplayFixture {
  const raw = readFileSync(fixturePath, 'utf8');
  return JSON.parse(raw) as ReplayFixture;
}

export async function runReplay(fixture: ReplayFixture, opts: ReplayOptions = {}): Promise<ReplayOutput> {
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
      const loaded = loadState(saved);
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
