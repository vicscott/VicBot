import { describe, expect, test } from "bun:test";
import { ContentPool, ContentPoolCancelledError, articleBrowser, articleNetwork, articleVision } from "../src/content-pool";

/** A promise a test opens by hand, so work starts and finishes exactly when the test says. */
function gate<T>(): { promise: Promise<T>; open: (value: T) => void } {
  let open!: (value: T) => void;
  const promise = new Promise<T>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

describe("ContentPool", () => {
  test("returns the value produced by work", async () => {
    const pool = new ContentPool(2);
    expect(await pool.run(async () => "brief")).toBe("brief");
  });

  test("keeps only the limit running", async () => {
    const pool = new ContentPool(2);
    const gates = [gate<void>(), gate<void>(), gate<void>(), gate<void>(), gate<void>()];
    let inFlight = 0;
    let peak = 0;
    const tasks = gates.map((entry) =>
      pool.run(async () => {
        inFlight++;
        peak = Math.max(peak, inFlight);
        await entry.promise;
        inFlight--;
      }),
    );

    expect(inFlight).toBe(2);

    for (const entry of gates) entry.open();
    await Promise.all(tasks);

    expect(peak).toBe(2);
    expect(inFlight).toBe(0);
  });

  test("starts queued work in submission order", async () => {
    const pool = new ContentPool(1);
    const order: string[] = [];
    const gates = [gate<string>(), gate<string>(), gate<string>()];
    const tasks = gates.map((entry, index) =>
      pool.run(async () => {
        order.push(`task-${index}`);
        await entry.promise;
        return index;
      }),
    );

    expect(order).toEqual(["task-0"]);

    gates[0]!.open("go");
    await tasks[0]!;
    expect(order).toEqual(["task-0", "task-1"]);

    gates[1]!.open("go");
    await tasks[1]!;
    gates[2]!.open("go");
    expect(await tasks[2]!).toBe(2);
    expect(order).toEqual(["task-0", "task-1", "task-2"]);
  });

  test("rejects an inactive request before the work starts", async () => {
    const pool = new ContentPool(1);
    const busy = gate<void>();
    const running = pool.run(async () => {
      await busy.promise;
    });
    let calls = 0;

    const refused = pool.run(async () => {
      calls++;
      return "unused";
    }, () => false);

    // The pool is full, so this can only reject now if the liveness check happens at submission.
    await expect(refused).rejects.toBeInstanceOf(ContentPoolCancelledError);
    expect(calls).toBe(0);

    busy.open();
    await running;
  });

  test("rejects a queued request that went inactive, and keeps the queue moving", async () => {
    const pool = new ContentPool(1);
    const busy = gate<void>();
    const started: string[] = [];
    let live = true;
    let cancelledRan = false;

    const first = pool.run(async () => {
      started.push("first");
      await busy.promise;
    });
    const cancelled = pool.run(async () => {
      cancelledRan = true;
      return "not delivered";
    }, () => live);
    const outcome = cancelled.then(
      () => null,
      (error: unknown) => error,
    );
    const last = pool.run(async () => {
      started.push("last");
      return "last";
    });

    live = false;
    busy.open();
    await first;

    const error = await outcome;
    expect(error).toBeInstanceOf(ContentPoolCancelledError);
    expect((error as Error).name).toBe("ContentPoolCancelledError");
    expect(cancelledRan).toBe(false);
    expect(await last).toBe("last");
    expect(started).toEqual(["first", "last"]);
  });

  test("releases the slot when work rejects", async () => {
    const pool = new ContentPool(1);
    const failing = pool.run(async () => {
      throw new Error("branch failed");
    });
    const next = pool.run(async () => "delivered");

    await expect(failing).rejects.toThrow("branch failed");
    expect(await next).toBe("delivered");
  });

  test("releases the slot when work throws before returning a promise", async () => {
    const pool = new ContentPool(1);
    const failing = pool.run(() => {
      throw new Error("sync failure");
    });
    const next = pool.run(async () => "after sync failure");

    await expect(failing).rejects.toThrow("sync failure");
    expect(await next).toBe("after sync failure");
  });

  test("rejects a limit that cannot bound anything", () => {
    expect(() => new ContentPool(0)).toThrow(RangeError);
    expect(() => new ContentPool(2.5)).toThrow(RangeError);
  });
});

describe("content pools", () => {
  test("caps network, browser and model-vision work separately", () => {
    expect(articleNetwork.limit).toBe(4);
    expect(articleBrowser.limit).toBe(1);
    expect(articleVision.limit).toBe(1);
    expect(new Set([articleNetwork, articleBrowser, articleVision]).size).toBe(3);
  });

  test("runs browser work one capture at a time", async () => {
    const busy = gate<void>();
    let secondStarted = false;

    const capture = articleBrowser.run(async () => {
      await busy.promise;
    });
    const next = articleBrowser.run(async () => {
      secondStarted = true;
    });

    await Promise.resolve();
    expect(secondStarted).toBe(false);

    busy.open();
    await capture;
    await next;
    expect(secondStarted).toBe(true);
  });
});
