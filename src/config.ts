// Authoritative synthetic profile ($500 bankroll, 1% sizing, 5% halt, 60s windows, 1c mock fee).
import type { Config } from './types.js';

const pct = (base: number, percent: number): number => Math.floor((base * percent) / 100);

// Derives integer-cent caps from opening cash D and opening equity E0.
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
    // The brief gives no number for daily gross spend; D is my assumption.
    dailyGrossBuySpendCapCents: openingCashCents,
    exitRetryDelayMs: 2_000,
  };
}

export const DEFAULT_CONFIG: Config = makeConfig();
