// FIFO async critical section for serialized admission and order dispatch (R-ADMIT-1).

/** Executes async tasks strictly one at a time in FIFO order. */
export class SerialQueue {
  private tail: Promise<void> = Promise.resolve();

  run<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.tail.then(() => fn());
    // Swallow rejection on the internal chain so later tasks still execute.
    this.tail = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }
}
