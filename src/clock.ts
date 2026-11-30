import type { Ms } from './types.js';

/** Injected time source. Engine logic never reads Date.now() directly. */
export interface Clock {
  nowMs(): Ms;
}

/** Deterministic clock for tests and replay; no real sleeps. */
export class ManualClock implements Clock {
  constructor(private current: Ms) {}

  nowMs(): Ms {
    return this.current;
  }

  set(ms: Ms): void {
    if (ms < this.current) throw new Error(`ManualClock cannot go backwards: ${ms} < ${this.current}`);
    this.current = ms;
  }

  advance(ms: Ms): void {
    this.set(this.current + ms);
  }
}

/** UTC calendar day key, e.g. "2026-11-30". */
export function utcDay(ms: Ms): string {
  return new Date(ms).toISOString().slice(0, 10);
}
