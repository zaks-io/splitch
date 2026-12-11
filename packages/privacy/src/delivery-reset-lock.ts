/**
 * Writer-preferred privacy barrier per Durable Object. Delivery or Assignment
 * admission may overlap with other shared operations. A reset must drain the
 * admitted operations before it changes the durable privacy state.
 *
 * Shared operations can wait on a child, provided the child never returns into
 * this section. Keep child calls that can register here outside the barrier.
 * See docs/adr/0056-privacy-durable-objects-exclude-reset-from-delivery-not-delivery-from-itself.md.
 */
export class DeliveryResetLock {
  private writers = 0;
  private writerQueue: Promise<unknown> = Promise.resolve();
  private readonly readers = new Set<Promise<unknown>>();

  /** Runs concurrently with other shared sections; excluded by an exclusive one. */
  async shared<T>(run: () => Promise<T>): Promise<T> {
    // Re-read each pass: a second writer may have queued while awaiting the first.
    while (this.writers > 0) {
      await settled(this.writerQueue);
    }
    const running = run();
    this.readers.add(running);
    try {
      return await running;
    } finally {
      this.readers.delete(running);
    }
  }

  /** Runs alone: after every earlier writer, and after every admitted reader drains. */
  async exclusive<T>(run: () => Promise<T>): Promise<T> {
    // Claimed synchronously, before the first await, so a reader that checks
    // `writers` in this same turn already sees the writer and yields to it.
    this.writers += 1;
    const earlier = this.writerQueue;
    let release!: () => void;
    this.writerQueue = new Promise<void>((resolve) => {
      release = resolve;
    });
    try {
      await settled(earlier);
      while (this.readers.size > 0) {
        await Promise.allSettled([...this.readers]);
      }
      return await run();
    } finally {
      this.writers -= 1;
      release();
    }
  }
}

/** A failed section still releases the lock; the caller sees the rejection. */
function settled(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => undefined,
    () => undefined,
  );
}
