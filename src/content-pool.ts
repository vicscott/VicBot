/**
 * One FIFO gate per resource kind.
 *
 * The reading workflow limits browser, network and model-vision work separately, so a slow branch cannot
 * take slots from a different resource. `active` is the request's liveness check: work whose
 * request was cancelled, replaced or unbound must not start, and a queued item is rejected when
 * its turn comes instead of running.
 */
export class ContentPoolCancelledError extends Error {
  constructor(message = "content work cancelled before it started") {
    super(message);
    this.name = "ContentPoolCancelledError";
  }
}

export class ContentPool {
  private running = 0;
  private readonly waiting: Array<() => void> = [];

  constructor(readonly limit: number) {
    if (!Number.isInteger(limit) || limit < 1) throw new RangeError("ContentPool limit must be a positive integer");
  }

  /**
   * Runs `work` once a slot is free, in submission order.
   *
   * `active` is checked when the work is accepted and again immediately before it starts. The slot
   * is released even when `work` rejects.
   */
  run<T>(work: () => Promise<T>, active?: () => boolean): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const cancelled = () => active !== undefined && !active();
      const start = () => {
        try {
          if (cancelled()) {
            reject(new ContentPoolCancelledError());
            return;
          }
        } catch (error) {
          reject(error);
          return;
        }
        this.running++;
        void (async () => {
          try {
            resolve(await work());
          } catch (error) {
            reject(error);
          } finally {
            this.running--;
            this.pump();
          }
        })();
      };
      if (cancelled()) {
        reject(new ContentPoolCancelledError());
        return;
      }
      this.waiting.push(start);
      this.pump();
    });
  }

  private pump(): void {
    while (this.running < this.limit) {
      const start = this.waiting.shift();
      if (start === undefined) return;
      start();
    }
  }
}

/** Outbound reads: page fetches, metadata and bibliographic lookups. */
export const articleNetwork = new ContentPool(4);

/** The shared browser: capture and rendered reads share one rendering budget. */
export const articleBrowser = new ContentPool(1);

/** Limit concurrent model calls during image preparation. */
export const articleVision = new ContentPool(1);
