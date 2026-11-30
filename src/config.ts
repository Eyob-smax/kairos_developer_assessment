import type { Config } from './types.js';

const pct = (base: number, percent: number): number => Math.floor((base * percent) / 100);

/** Builds the authoritative mock profile (SPEC §1) from D and E0. */
export function makeConfig(openingCashCents = 50_000, openingEquityCents = 50_000): Config {
  return {
    openingCashCents,
    openingEquityCents,
    maxBuyDebitCents: pct(openingCashCents, 1),
    lossHaltCents: pct(openingEquityCents, 5),
    totalExposureCapCents: pct(openingEquityCents, 20),
    perGameExposureCapCents: pct(openingEquityCents, 2),
    maxContractSlots: 20,
    maxFilledBuyOrdersPerDay: 100,
    armWindowMs: 60_000,
    cooldownMs: 60_000,
    maxTradeAgeMs: 2_000,
    maxBookAgeMs: 2_000,
    feePerContractCents: 1,
    entryArmMaxPriceCents: 79,
    entryTriggerPriceCents: 80,
    // [ASSUMPTION] SPEC §1: gross daily buy spend capped at D.
    dailyGrossBuySpendCapCents: openingCashCents,
    exitRetryDelayMs: 2_000,
  };
}

export const DEFAULT_CONFIG: Config = makeConfig();
