// Local scripted exchange adapter (SPEC §10).
// No network calls, no credentials, no timers or real sleeps.
import type { Clock } from './clock.js';
import type { Cents, Command, EngineEvent, OutcomeStatus } from './types.js';

export interface ExchangeAdapter {
  submit(cmd: Command): Promise<void>;
}

export interface ScriptedFill {
  qty: number;
  priceCents: Cents;
}

export interface OrderScript {
  fills: ScriptedFill[];
  outcome: OutcomeStatus | null;
  reject?: boolean;
}

export type AdapterScript = Record<string, OrderScript>;

export class ScriptedExchangeAdapter implements ExchangeAdapter {
  readonly submitted: Command[] = [];
  private queue: EngineEvent[] = [];

  constructor(
    private readonly script: AdapterScript,
    private readonly clock: Clock,
  ) {}

  async submit(cmd: Command): Promise<void> {
    this.submitted.push(cmd);
    // Yield once asynchronously without real timers (SPEC §10).
    await Promise.resolve();

    if (cmd.type === 'CANCEL_ORDER') {
      return;
    }

    const entry = Object.hasOwn(this.script, cmd.orderId) ? this.script[cmd.orderId] : undefined;
    if (!entry) {
      return;
    }
    if (entry.reject) {
      throw new Error(`Scripted adapter rejected order ${cmd.orderId}`);
    }

    const now = this.clock.nowMs();
    for (let i = 0; i < entry.fills.length; i += 1) {
      const fill = entry.fills[i]!;
      this.queue.push({
        type: 'FILL',
        fillId: `${cmd.orderId}-f${i + 1}`,
        orderId: cmd.orderId,
        side: cmd.side,
        qty: fill.qty,
        priceCents: fill.priceCents,
        feeCents: fill.qty * 1,
        executedAtMs: now,
        receivedAtMs: now,
      });
    }

    if (entry.outcome !== null) {
      this.queue.push({
        type: 'ORDER_OUTCOME',
        orderId: cmd.orderId,
        status: entry.outcome,
        receivedAtMs: now,
      });
    }
  }

  drain(): EngineEvent[] {
    const drained = this.queue;
    this.queue = [];
    return drained;
  }
}
