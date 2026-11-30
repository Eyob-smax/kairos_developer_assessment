import type { Ms } from './types.js';

export interface Clock {
  nowMs(): Ms;
}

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

export function utcDay(ms: Ms): string {
  return new Date(ms).toISOString().slice(0, 10);
}
