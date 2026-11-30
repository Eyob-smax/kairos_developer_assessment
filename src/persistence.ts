// Full engine state serialization, validation, and atomic persistence (SPEC §8 R-PERS-1..3).
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { EngineState, Venue } from './engine.js';
import { MODES } from './types.js';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function assertVenue(raw: unknown, name: string): asserts raw is Venue {
  if (!isRecord(raw)) {
    throw new Error(`Invalid EngineState: missing ${name} venue`);
  }
  if (!isRecord(raw.ledger) || !isRecord(raw.signals) || !isRecord(raw.books) || !Array.isArray(raw.entryBlocks)) {
    throw new Error(`Invalid EngineState: malformed ${name} venue`);
  }
}

/** R-PERS-1: serialize full EngineState as pretty JSON. */
export function saveState(state: EngineState): string {
  return `${JSON.stringify(state, null, 2)}\n`;
}

/** R-PERS-1, R-PERS-2: validate schemaVersion, restore state, force recoveryHold, and audit STATE_LOADED. */
export function loadState(json: string): EngineState {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch (err) {
    throw new Error(`Invalid EngineState JSON: ${err instanceof Error ? err.message : String(err)}`);
  }

  if (!isRecord(parsed)) {
    throw new Error('Invalid EngineState: expected JSON object');
  }
  if (parsed.schemaVersion !== 1) {
    throw new Error(`Unsupported EngineState schemaVersion: ${String(parsed.schemaVersion)}`);
  }
  if (typeof parsed.mode !== 'string' || !MODES.includes(parsed.mode as EngineState['mode'])) {
    throw new Error(`Invalid EngineState mode: ${String(parsed.mode)}`);
  }
  if (typeof parsed.riskHalted !== 'boolean' || typeof parsed.recoveryHold !== 'boolean') {
    throw new Error('Invalid EngineState: riskHalted and recoveryHold must be booleans');
  }
  if (
    !Number.isSafeInteger(parsed.commandSeq) ||
    !Number.isSafeInteger(parsed.auditSeq) ||
    !isRecord(parsed.orderCounters) ||
    !Array.isArray(parsed.audit) ||
    !Array.isArray(parsed.commands)
  ) {
    throw new Error('Invalid EngineState: malformed counters or logs');
  }

  assertVenue(parsed.production, 'production');
  assertVenue(parsed.demo, 'demo');

  const restored = structuredClone(parsed) as unknown as EngineState;
  const previousAuditSeq = restored.auditSeq;
  const nextSeq = previousAuditSeq + 1;
  // Use last recorded audit timestamp for deterministic replay (never Date.now()).
  const lastAtMs = restored.audit.length > 0 ? restored.audit[restored.audit.length - 1]!.atMs : 0;

  restored.recoveryHold = true;
  restored.auditSeq = nextSeq;
  restored.audit.push({
    seq: nextSeq,
    atMs: lastAtMs,
    kind: 'STATE_LOADED',
    target: restored.mode === 'DEMO' ? 'DEMO' : 'PRODUCTION',
    detail: { previousAuditSeq },
  });

  return restored;
}

/** R-PERS-1: atomic write via temp file in the same directory + rename. */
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
      // Ignore cleanup errors if temp file was never created.
    }
    throw err;
  }
}

export function loadStateFromFile(filePath: string): EngineState {
  return loadState(readFileSync(filePath, 'utf8'));
}
