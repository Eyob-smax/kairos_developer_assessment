import { describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG } from '../../src/config.js';
import { ManualClock, utcDay } from '../../src/clock.js';

describe('authoritative mock profile (SPEC §1)', () => {
  it('derives limits from D = E0 = $500', () => {
    expect(DEFAULT_CONFIG.maxBuyDebitCents).toBe(500);
    expect(DEFAULT_CONFIG.lossHaltCents).toBe(2500);
    expect(DEFAULT_CONFIG.totalExposureCapCents).toBe(10_000);
    expect(DEFAULT_CONFIG.perGameExposureCapCents).toBe(1000);
    expect(DEFAULT_CONFIG.maxFilledBuyOrdersPerDay).toBe(100);
    expect(DEFAULT_CONFIG.maxContractSlots).toBe(20);
  });
});

describe('ManualClock', () => {
  it('advances deterministically and refuses to go backwards', () => {
    const clock = new ManualClock(1_000);
    clock.advance(500);
    expect(clock.nowMs()).toBe(1_500);
    expect(() => clock.set(1_000)).toThrow();
  });

  it('keys days by UTC', () => {
    expect(utcDay(Date.UTC(2026, 10, 30, 23, 59, 59, 999))).toBe('2026-11-30');
    expect(utcDay(Date.UTC(2026, 11, 1, 0, 0, 0, 0))).toBe('2026-12-01');
  });
});
