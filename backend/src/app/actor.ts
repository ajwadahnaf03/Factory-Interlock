/**
 * Per-junction mailbox. Every mutation of a junction (telemetry, operator command, controller
 * response, timer tick, recovery) is a message processed strictly one at a time, in arrival order.
 * Messages for different junctions run independently.
 */
export class Actor {
  private tail: Promise<unknown> = Promise.resolve();
  private depth = 0;

  get queueDepth(): number {
    return this.depth;
  }

  submit<T>(fn: () => T | Promise<T>): Promise<T> {
    this.depth += 1;
    const run = this.tail.then(fn, fn).finally(() => {
      this.depth -= 1;
    });
    // Keep the chain alive even if this message fails.
    this.tail = run.catch(() => undefined);
    return run as Promise<T>;
  }
}
