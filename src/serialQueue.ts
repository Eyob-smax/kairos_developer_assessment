// In-process async FIFO mutex so concurrent events cannot race past admission checks.
export class SerialQueue {
  private tail: Promise<void> = Promise.resolve();

  run<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.tail.then(() => fn());
    // keep the chain alive after a failed task
    this.tail = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }
}
