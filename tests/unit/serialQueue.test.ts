import { describe, expect, it } from 'vitest';
import { SerialQueue } from '../../src/serialQueue.js';

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('SerialQueue', () => {
  it('R-ADMIT-1: runs interleaved un-awaited async tasks strictly one at a time in FIFO order', async () => {
    const queue = new SerialQueue();
    const trace: string[] = [];
    let activeCount = 0;
    let maxConcurrent = 0;

    const d1 = deferred<void>();
    const d2 = deferred<void>();
    const d3 = deferred<void>();

    const p1 = queue.run(async () => {
      activeCount += 1;
      maxConcurrent = Math.max(maxConcurrent, activeCount);
      trace.push('start-1');
      await d1.promise;
      trace.push('end-1');
      activeCount -= 1;
      return 1;
    });

    const p2 = queue.run(async () => {
      activeCount += 1;
      maxConcurrent = Math.max(maxConcurrent, activeCount);
      trace.push('start-2');
      await d2.promise;
      trace.push('end-2');
      activeCount -= 1;
      return 2;
    });

    const p3 = queue.run(async () => {
      activeCount += 1;
      maxConcurrent = Math.max(maxConcurrent, activeCount);
      trace.push('start-3');
      await d3.promise;
      trace.push('end-3');
      activeCount -= 1;
      return 3;
    });

    // Yield to let task 1 start
    await Promise.resolve();
    expect(trace).toEqual(['start-1']);

    // Release in reverse order: task 2 and 3 still cannot start before task 1 finishes
    d3.resolve();
    d2.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(trace).toEqual(['start-1']);

    d1.resolve();
    const results = await Promise.all([p1, p2, p3]);
    expect(results).toEqual([1, 2, 3]);
    expect(maxConcurrent).toBe(1);
    expect(trace).toEqual(['start-1', 'end-1', 'start-2', 'end-2', 'start-3', 'end-3']);
  });

  it('R-ADMIT-1: a rejecting or throwing task does not break subsequent queued tasks', async () => {
    const queue = new SerialQueue();
    const trace: string[] = [];

    const p1 = queue.run(async () => {
      trace.push('t1');
      throw new Error('boom-async');
    });
    const p2 = queue.run(() => {
      trace.push('t2');
      throw new Error('boom-sync');
    });
    const p3 = queue.run(async () => {
      trace.push('t3');
      return 'ok';
    });

    await expect(p1).rejects.toThrow('boom-async');
    await expect(p2).rejects.toThrow('boom-sync');
    await expect(p3).resolves.toBe('ok');
    expect(trace).toEqual(['t1', 't2', 't3']);
  });
});
