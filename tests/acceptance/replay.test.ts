import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadFixtureFile, runReplay, type ReplayFixture } from '../../src/replay.js';
import type { Snapshot } from '../../src/types.js';
import { parseSnapshot } from '../../ui/src/snapshot.js';

describe('replay: fixtures/session.json deterministic execution (SPEC §11)', () => {
  it('R-SIG-1..8, R-ENTRY-1..3, R-EXIT-1..6, R-MODE-3: runs fixtures/session.json deterministically and verifies snapshot.json and trace.json', async () => {
    const fixture = loadFixtureFile('fixtures/session.json');
    const dir1 = mkdtempSync(join(tmpdir(), 'kairos-replay-1-'));
    const dir2 = mkdtempSync(join(tmpdir(), 'kairos-replay-2-'));

    try {
      await runReplay(fixture, { outDir: dir1 });
      await runReplay(fixture, { outDir: dir2 });

      const snap1Raw = readFileSync(join(dir1, 'snapshot.json'), 'utf8');
      const snap2Raw = readFileSync(join(dir2, 'snapshot.json'), 'utf8');
      const trace1Raw = readFileSync(join(dir1, 'trace.json'), 'utf8');
      const trace2Raw = readFileSync(join(dir2, 'trace.json'), 'utf8');
      const state1Raw = readFileSync(join(dir1, 'state.json'), 'utf8');
      const state2Raw = readFileSync(join(dir2, 'state.json'), 'utf8');

      // Deterministic: running twice produces byte-for-byte identical outputs
      expect(snap1Raw).toBe(snap2Raw);
      expect(trace1Raw).toBe(trace2Raw);
      expect(state1Raw).toBe(state2Raw);

      const snapshot = JSON.parse(snap1Raw) as Snapshot;
      const trace = JSON.parse(trace1Raw) as {
        fixture: { name: string };
        commands: Array<{ type: string; orderId: string; side?: string; qty?: number; limitPriceCents?: number }>;
        audit: Array<{ kind: string; ticker?: string; reason?: string }>;
      };

      expect(snapshot.schemaVersion).toBe(1);
      expect(snapshot.mode).toBe('EXIT_ONLY');
      expect(snapshot.riskHalted).toBe(false);
      expect(snapshot.recoveryHold).toBe(false);
      expect(snapshot.quota).toEqual({ filledBuysToday: 2, pendingEntrySlots: 0, max: 100 });
      expect(snapshot.entryBlocks).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ ticker: 'KXNBA-GSW-YES', reason: 'ASK_ABOVE_CAP' }),
        ]),
      );

      // Verify key command sequence: LAL buy 6 @ 80, LAL sell 4 @ 75, LAL sell 2 @ 83, MIA buy 6 @ 80
      expect(trace.commands).toEqual([
        expect.objectContaining({ type: 'PLACE_ORDER', orderId: 'KXNBA-LAL-YES-B-1', side: 'BUY', qty: 6, limitPriceCents: 80 }),
        expect.objectContaining({ type: 'PLACE_ORDER', orderId: 'KXNBA-LAL-YES-S-1', side: 'SELL', qty: 4, limitPriceCents: 75 }),
        expect.objectContaining({ type: 'PLACE_ORDER', orderId: 'KXNBA-LAL-YES-S-2', side: 'SELL', qty: 2, limitPriceCents: 83 }),
        expect.objectContaining({ type: 'PLACE_ORDER', orderId: 'KXNBA-MIA-YES-B-1', side: 'BUY', qty: 6, limitPriceCents: 80 }),
      ]);

      // Verify key audit events
      expect(trace.audit.some((a) => a.kind === 'EVENT_REJECTED' && a.ticker === 'KXNBA-LAL-YES' && a.reason === 'STALE')).toBe(true);
      expect(trace.audit.some((a) => a.kind === 'ARMED' && a.ticker === 'KXNBA-LAL-YES')).toBe(true);
      expect(trace.audit.some((a) => a.kind === 'STOP_TRIGGERED' && a.ticker === 'KXNBA-LAL-YES')).toBe(true);
      expect(trace.audit.some((a) => a.kind === 'EXIT_BLOCKED' && a.ticker === 'KXNBA-LAL-YES' && a.reason === 'WAITING_RETRY')).toBe(true);
      expect(trace.audit.some((a) => a.kind === 'POSITION_CLOSED' && a.ticker === 'KXNBA-LAL-YES')).toBe(true);
      expect(trace.audit.some((a) => a.kind === 'ENTRY_SKIPPED' && a.ticker === 'KXNBA-GSW-YES' && a.reason === 'ASK_ABOVE_CAP')).toBe(true);
      expect(trace.audit.some((a) => a.kind === 'MODE_CHANGED' && a.reason === 'PAUSE')).toBe(true);

      // Snapshot conforms to UI's strict runtime validator
      expect(parseSnapshot(snapshot)).toEqual({ ok: true, snapshot });
    } finally {
      rmSync(dir1, { recursive: true, force: true });
      rmSync(dir2, { recursive: true, force: true });
    }
  });

  it('R-PERS-1, R-PERS-2: SAVE_AND_RELOAD pseudo-event round-trips through saveState/loadState, sets recoveryHold, and resumes on RESUME', async () => {
    const t0 = 1_796_032_300_000;
    const fixture: ReplayFixture = {
      name: 'reload-check',
      description: 'Tests SAVE_AND_RELOAD pseudo-event and seed',
      startMs: t0,
      seed: { filledBuysToday: 10 },
      script: {
        'T1-B-1': { fills: [{ qty: 6, priceCents: 80 }], outcome: 'TERMINAL' },
      },
      events: [
        { type: 'SAVE_AND_RELOAD' },
        { type: 'BOOK', id: 'b1', ticker: 'T1', gameId: 'G1', seq: 1, executedAtMs: t0, receivedAtMs: t0, yesBids: [[79, 10]], noBids: [[20, 10]] },
        { type: 'TRADE', id: 't1', ticker: 'T1', gameId: 'G1', seq: 1, executedAtMs: t0, receivedAtMs: t0, priceCents: 79 },
        { type: 'TRADE', id: 't2', ticker: 'T1', gameId: 'G1', seq: 2, executedAtMs: t0 + 100, receivedAtMs: t0 + 100, priceCents: 80 },
        { type: 'OPERATOR', action: 'RESUME', receivedAtMs: t0 + 62_000 },
        { type: 'BOOK', id: 'b2', ticker: 'T1', gameId: 'G1', seq: 2, executedAtMs: t0 + 62_000, receivedAtMs: t0 + 62_000, yesBids: [[79, 10]], noBids: [[20, 10]] },
        { type: 'TRADE', id: 't3', ticker: 'T1', gameId: 'G1', seq: 3, executedAtMs: t0 + 62_000, receivedAtMs: t0 + 62_000, priceCents: 79 },
        { type: 'TRADE', id: 't4', ticker: 'T1', gameId: 'G1', seq: 4, executedAtMs: t0 + 62_100, receivedAtMs: t0 + 62_100, priceCents: 80 },
      ],
    };

    const dir = mkdtempSync(join(tmpdir(), 'kairos-reload-'));
    try {
      const out = await runReplay(fixture, { outDir: dir });
      expect(out.trace.audit.some((a) => a.kind === 'STATE_LOADED')).toBe(true);
      expect(out.trace.audit.some((a) => a.kind === 'ENTRY_SKIPPED' && a.reason === 'RECOVERY_HOLD')).toBe(true);
      expect(out.trace.audit.some((a) => a.kind === 'RECOVERY_RESUMED')).toBe(true);
      expect(out.trace.commands).toHaveLength(1);
      expect(out.trace.commands[0]).toMatchObject({ orderId: 'T1-B-1', qty: 6 });
      expect(out.snapshot.quota.filledBuysToday).toBe(11);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('R-PERS-2 / SPEC §11: runReplay validates fixture shape (events array, known type, numeric receivedAtMs, sorted order)', async () => {
    const t0 = 1_796_032_300_000;
    await expect(
      runReplay({ name: 'bad', description: 'bad', startMs: t0, script: {}, events: 'nope' as unknown as [] }),
    ).rejects.toThrow(/events/);

    await expect(
      runReplay({
        name: 'bad-type',
        description: 'bad',
        startMs: t0,
        script: {},
        events: [{ type: 'UNKNOWN_EVENT', receivedAtMs: t0 } as unknown as ReplayFixture['events'][number]],
      }),
    ).rejects.toThrow(/type/);

    await expect(
      runReplay({
        name: 'bad-ts',
        description: 'bad',
        startMs: t0,
        script: {},
        events: [{ type: 'OPERATOR', action: 'PAUSE', receivedAtMs: 'later' as unknown as number }],
      }),
    ).rejects.toThrow(/receivedAtMs/);

    await expect(
      runReplay({
        name: 'unsorted',
        description: 'bad',
        startMs: t0,
        script: {},
        events: [
          { type: 'OPERATOR', action: 'PAUSE', receivedAtMs: t0 + 200 },
          { type: 'OPERATOR', action: 'RESUME', receivedAtMs: t0 + 100 },
        ],
      }),
    ).rejects.toThrow(/sorted|order|receivedAtMs/i);
  });
});
