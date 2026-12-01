import { describe, expect, it } from 'vitest';
import replaySnapshot from '../public/snapshot.json';
import sampleSnapshot from './fixtures/snapshot.sample.json';
import { formatCents, formatUtcIso, parseSnapshot } from '../src/snapshot.js';

describe('formatCents', () => {
  it('formats cents as dollars', () => {
    expect(formatCents(0)).toBe('$0.00');
    expect(formatCents(5)).toBe('$0.05');
    expect(formatCents(486)).toBe('$4.86');
    expect(formatCents(50000)).toBe('$500.00');
    expect(formatCents(-5)).toBe('-$0.05');
    expect(formatCents(-486)).toBe('-$4.86');
    expect(formatCents(-50000)).toBe('-$500.00');
  });
});

describe('formatUtcIso', () => {
  it('formats as ISO UTC', () => {
    expect(formatUtcIso(1796032262000)).toBe('2026-11-30T09:51:02.000Z');
  });
});

describe('parseSnapshot', () => {
  it('accepts the sample fixture', () => {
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

  it('accepts the replay output', () => {
    const result = parseSnapshot(replaySnapshot);
    expect(result.ok).toBe(true);
  });

  it('accepts a null loss and empty lists', () => {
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

    const withNewBlockReasons = structuredClone(sampleSnapshot);
    withNewBlockReasons.entryBlocks = [
      { ticker: 'T1', reason: 'MISSING_GAME_ID', detail: 'trade missing gameId', atMs: 1796032240000 },
      { ticker: 'T2', reason: 'BOOK_IDENTITY_MISMATCH', detail: 'mismatch', atMs: 1796032241000 },
    ];
    expect(parseSnapshot(withNewBlockReasons).ok).toBe(true);

    const withExpandedFields = {
      ...structuredClone(sampleSnapshot),
      dayUtc: '2026-11-30',
      baseline: {
        openingCashCents: 50_000,
        openingEquityCents: 50_000,
        maxBuyDebitCents: 500,
        dailyGrossBuySpendCapCents: 50_000,
        grossBuySpendTodayCents: 1_292,
        perGameExposureCapCents: 1_000,
      },
      slots: { activeContracts: 3, max: 20 },
      exits: { filledSellOrders: 2, completedRoundTrips: 1 },
    };
    expect(parseSnapshot(withExpandedFields).ok).toBe(true);
    expect(
      parseSnapshot({ ...withExpandedFields, slots: { activeContracts: 1, max: 'bad' } }).ok,
    ).toBe(false);
  });

  it('rejects non-objects', () => {
    for (const bad of [null, undefined, 'snapshot', 123, []]) {
      const result = parseSnapshot(bad);
      expect(result.ok).toBe(false);
    }
  });

  it('rejects a wrong schema version', () => {
    for (const badVersion of [0, 2, '1', null, undefined]) {
      const clone = { ...structuredClone(sampleSnapshot), schemaVersion: badVersion };
      const result = parseSnapshot(clone);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error).toContain('schemaVersion');
      }
    }
  });

  it('rejects missing fields', () => {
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

  it('rejects wrong types and invalid enum values', () => {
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
