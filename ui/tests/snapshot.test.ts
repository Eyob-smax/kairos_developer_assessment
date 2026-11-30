import { describe, expect, it } from 'vitest';
import replaySnapshot from '../public/snapshot.json';
import sampleSnapshot from './fixtures/snapshot.sample.json';
import { formatCents, formatUtcIso, parseSnapshot } from '../src/snapshot.js';

describe('formatCents (SPEC integer cents)', () => {
  it('formats zero, single-digit, multi-digit, $500, and negative cents (SPEC integer-cents)', () => {
    expect(formatCents(0)).toBe('$0.00');
    expect(formatCents(5)).toBe('$0.05');
    expect(formatCents(486)).toBe('$4.86');
    expect(formatCents(50000)).toBe('$500.00');
    expect(formatCents(-5)).toBe('-$0.05');
    expect(formatCents(-486)).toBe('-$4.86');
    expect(formatCents(-50000)).toBe('-$500.00');
  });
});

describe('formatUtcIso (SPEC §11)', () => {
  it('formats epoch ms as ISO-8601 UTC string (SPEC §11)', () => {
    expect(formatUtcIso(1796032262000)).toBe('2026-11-30T09:51:02.000Z');
  });
});

describe('parseSnapshot (SPEC §11, R-PERS-1, R-LOSS-1, R-EXIT-1, R-EXIT-2)', () => {
  it('accepts the dedicated test fixture snapshot.sample.json and fractional stopReferencePerContractCents (SPEC §11, R-PERS-1, R-EXIT-1)', () => {
    const result = parseSnapshot(sampleSnapshot);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.snapshot.schemaVersion).toBe(1);
      expect(result.snapshot.mode).toBe('LIVE');
      expect(result.snapshot.quota.filledBuysToday).toBe(6);
      expect(result.snapshot.positions).toHaveLength(2);
      expect(result.snapshot.positions[0]?.stopReferenceTotalCents).toBe(468);
      expect(result.snapshot.positions[0]?.stopReferencePerContractCents).toBe(78);
    }

    const fractional = structuredClone(sampleSnapshot);
    fractional.positions[0]!.stopReferencePerContractCents = 78.5;
    expect(parseSnapshot(fractional).ok).toBe(true);
  });

  it('accepts the replay-generated public/snapshot.json (SPEC §11)', () => {
    const result = parseSnapshot(replaySnapshot);
    expect(result.ok).toBe(true);
  });

  it('accepts null dailyLoss.lossCents and empty collections (R-LOSS-1, SPEC §11)', () => {
    const clone = structuredClone(sampleSnapshot) as Record<string, unknown>;
    clone.dailyLoss = { lossCents: null, haltAtCents: 2500 };
    clone.positions = [];
    clone.openOrders = [];
    clone.entryBlocks = [];
    clone.recentAudit = [];

    const result = parseSnapshot(clone);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.snapshot.dailyLoss.lossCents).toBeNull();
    }
  });

  it('rejects non-object inputs (SPEC §11)', () => {
    for (const bad of [null, undefined, 'snapshot', 123, []]) {
      const result = parseSnapshot(bad);
      expect(result.ok).toBe(false);
    }
  });

  it('rejects wrong or missing schemaVersion (R-PERS-1)', () => {
    for (const badVersion of [0, 2, '1', null, undefined]) {
      const clone = { ...structuredClone(sampleSnapshot), schemaVersion: badVersion };
      const result = parseSnapshot(clone);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error).toContain('schemaVersion');
      }
    }
  });

  it('rejects missing top-level and nested fields (SPEC §11)', () => {
    const topKeys = [
      'generatedAtMs',
      'mode',
      'riskHalted',
      'recoveryHold',
      'cash',
      'quota',
      'exposure',
      'dailyLoss',
      'positions',
      'openOrders',
      'entryBlocks',
      'recentAudit',
    ] as const;

    for (const key of topKeys) {
      const clone = structuredClone(sampleSnapshot) as Record<string, unknown>;
      delete clone[key];
      const result = parseSnapshot(clone);
      expect(result.ok).toBe(false);
    }

    const missingCashField = structuredClone(sampleSnapshot) as Record<string, unknown>;
    missingCashField.cash = { cashCents: 50000, reservedCents: 0 };
    const cashResult = parseSnapshot(missingCashField);
    expect(cashResult.ok).toBe(false);
    if (!cashResult.ok) {
      expect(cashResult.error).toContain('freeCashCents');
    }
  });

  it('rejects wrong primitive types, floating-point money, and invalid enum values (SPEC integer-cents, R-MODE-1)', () => {
    const floatCash = structuredClone(sampleSnapshot);
    floatCash.cash.cashCents = 491.94;
    expect(parseSnapshot(floatCash).ok).toBe(false);

    const badMode = { ...structuredClone(sampleSnapshot), mode: 'REAL' };
    expect(parseSnapshot(badMode).ok).toBe(false);

    const badFlag = { ...structuredClone(sampleSnapshot), riskHalted: 'false' };
    expect(parseSnapshot(badFlag).ok).toBe(false);

    const badPosition = structuredClone(sampleSnapshot);
    badPosition.positions[0]!.exitState = 'UNKNOWN_STATE';
    expect(parseSnapshot(badPosition).ok).toBe(false);

    const badOrder = structuredClone(sampleSnapshot);
    badOrder.openOrders[0]!.side = 'HOLD';
    expect(parseSnapshot(badOrder).ok).toBe(false);

    const badEntryBlock = structuredClone(sampleSnapshot);
    badEntryBlock.entryBlocks[0]!.atMs = '2026-11-30T00:00:00Z' as unknown as number;
    expect(parseSnapshot(badEntryBlock).ok).toBe(false);

    const badAudit = structuredClone(sampleSnapshot);
    badAudit.recentAudit[0]!.target = 'STAGING';
    expect(parseSnapshot(badAudit).ok).toBe(false);

    const floatStopTotal = structuredClone(sampleSnapshot);
    floatStopTotal.positions[0]!.stopReferenceTotalCents = 468.5;
    expect(parseSnapshot(floatStopTotal).ok).toBe(false);

    const negStopPerContract = structuredClone(sampleSnapshot);
    negStopPerContract.positions[0]!.stopReferencePerContractCents = -1;
    expect(parseSnapshot(negStopPerContract).ok).toBe(false);
  });
});
