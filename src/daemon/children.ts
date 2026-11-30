/**
 * Child processes the daemon owns — harness runs, probes, verification commands, PDF extraction and
 * conformance checks. They are tracked so a stop kills them instead of leaving third-party code
 * running after the daemon exits.
 *
 * A tree child is spawned in its own process group on POSIX (Bun's `detached`) and killed with a
 * group signal. That matters because a harness or check may start grandchildren; killing only the
 * direct child can leave those processes reading the task's folder after the daemon has moved on.
 * Windows has no process-group equivalent here, so it uses `taskkill /T` best-effort; even a
 * synchronous invocation does not prove that the whole tree was found and terminated.
 */
export interface TreeChild {
  readonly pid?: number;
  /** Set by Bun once the direct child has exited; still `null` while it is running. */
  readonly exitCode: number | null;
  kill(signal?: number | NodeJS.Signals): void;
  exited: Promise<number | null>;
}

const children = new Set<TreeChild>();
const treeChildren = new WeakSet<object>();
/**
 * Grace timers for `terminateTree`, owned by the child they belong to. A pid can be reused after a
 * leader exits; ownership prevents the old child's exit callback from cancelling the new child's
 * timer. A direct child's exit cancels its own timer, and shutdown cancels everything left. Timers
 * are unrefed so a pending grace period never keeps the daemon alive.
 */
interface TerminationTimer {
  timer: ReturnType<typeof setTimeout>;
  child: TreeChild;
}
const terminationTimers = new Map<number, TerminationTimer>();

function cancelTreeTimer(pid?: number, owner?: TreeChild): void {
  if (pid === undefined) return;
  const entry = terminationTimers.get(pid);
  if (!entry) return;
  if (owner && entry.child !== owner) return;
  clearTimeout(entry.timer);
  terminationTimers.delete(pid);
}

export function trackChild<T extends TreeChild>(child: T): T {
  children.add(child);
  const done = (): void => {
    children.delete(child);
    cancelTreeTimer(child.pid, child);
  };
  void child.exited.then(done, done);
  return child;
}

/** True when the process group still has at least one member. POSIX only; Windows is best-effort. */
export function treeExists(pid: number): boolean {
  if (process.platform === "win32") return true;
  try {
    process.kill(-pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Send a signal to the owned child's whole process group, unless that direct child has already
 * exited. The exit check is not an atomic OS-level identity guarantee: it only closes the window
 * where the daemon knowingly signals a group after its leader is gone. Once a leader exits, its
 * pid/group id can be reused, so a numeric pid retained across an await is not a safe target.
 */
export function killTree(child: TreeChild, signal: NodeJS.Signals = "SIGTERM"): void {
  if (child.exitCode !== null) return;
  const pid = child.pid;
  if (!pid || !Number.isInteger(pid) || pid <= 1) return;
  if (process.platform === "win32") {
    const args = ["taskkill", "/PID", String(pid), "/T"];
    // A graceful taskkill asks console processes to close; /F is the escalation.
    if (signal === "SIGKILL") args.push("/F");
    try {
      // Synchronous with a bounded timeout so shutdown does not finish before taskkill is invoked
      // and cannot block indefinitely if taskkill hangs. This is still best-effort and has not been
      // exercised on a Windows host; a completed call only proves taskkill ran, not that every
      // descendant is gone.
      Bun.spawnSync(args, {
        stdin: "ignore",
        stdout: "ignore",
        stderr: "ignore",
        timeout: 2000,
        killSignal: "SIGKILL",
      });
    } catch {}
    return;
  }
  try {
    process.kill(-pid, signal);
  } catch {
    // A missing group is already gone. There is no bare-pid fallback.
  }
}

/**
 * Ask an owned tree to stop, then force it if the direct child is still running after the grace
 * period. The timer is cancelled when the child exits, so neither the first signal nor the
 * escalation can be sent after that child is gone.
 */
export function terminateTree(child: TreeChild, graceMs = 3000): void {
  const pid = child.pid;
  if (!pid || child.exitCode !== null) return;
  killTree(child, "SIGTERM");
  const previous = terminationTimers.get(pid);
  if (previous) {
    clearTimeout(previous.timer);
    terminationTimers.delete(pid);
  }
  const timer = setTimeout(() => {
    const entry = terminationTimers.get(pid);
    if (!entry || entry.timer !== timer) return;
    terminationTimers.delete(pid);
    if (child.exitCode !== null) return;
    if (process.platform !== "win32" && !treeExists(pid)) return;
    killTree(child, "SIGKILL");
  }, graceMs);
  terminationTimers.set(pid, { timer, child });
  (timer as unknown as { unref?: () => void }).unref?.();
}

/**
 * Spawn a child in its own process group and track it. The group is signaled on explicit
 * cancellation, timeout and shutdown, while the direct child is still running and its group id is
 * current. There is deliberately no group signal after a clean exit: the group id could have been
 * reused by then. A descendant that outlives a cleanly exited direct child can therefore escape;
 * runners that daemonize children are outside this guarantee.
 */
export function spawnTree<
  const In extends Bun.Spawn.Writable = "ignore",
  const Out extends Bun.Spawn.Readable = "pipe",
  const Err extends Bun.Spawn.Readable = "inherit",
>(cmd: string[], opts?: Bun.Spawn.SpawnOptions<In, Out, Err>): Bun.Subprocess<In, Out, Err> {
  const child = Bun.spawn(cmd, {
    ...(opts ?? {}),
    ...(process.platform === "win32" ? {} : { detached: true }),
  } as Bun.Spawn.SpawnOptions<In, Out, Err>);
  // A pid may have been reused after an earlier tree leader exited. Drop any stale grace timer
  // before this pid becomes a target again.
  cancelTreeTimer(child.pid);
  treeChildren.add(child);
  trackChild(child);
  return child;
}

/**
 * Read a child stream with a deadline and an optional hard byte cap. This is the companion to not
 * signaling a numeric pid after exit: a descendant that inherited stdout/stderr can otherwise hold
 * the pipe open forever. On timeout or overflow the reader is cancelled; the caller decides whether
 * its direct child is still alive and can be signaled. The cap is for structured responses; a
 * command's diagnostic stream should use `drainStream` so verbose success is not a broken pipe.
 */
async function cancelReader(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const bounded = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, 100);
  });
  try {
    await Promise.race([reader.cancel().catch(() => {}), bounded]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function readStreamText(
  stream: ReadableStream<Uint8Array>,
  ms: number,
  maxBytes = Number.POSITIVE_INFINITY,
): Promise<{ text: string; timedOut: boolean; truncated: boolean }> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), Math.max(1, ms));
  });
  const read = (async (): Promise<"done" | "limit"> => {
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) {
          text += decoder.decode();
          return "done";
        }
        bytes += chunk.value.byteLength;
        text += decoder.decode(chunk.value, { stream: true });
        if (bytes >= maxBytes) return "limit";
      }
    } catch {
      return "done";
    }
  })();
  const outcome = await Promise.race([read, timeout]);
  if (timer) clearTimeout(timer);
  if (outcome !== "done") await cancelReader(reader);
  return { text, timedOut: outcome === "timeout", truncated: outcome === "limit" };
}

export interface StreamDrain {
  /** The most recent text retained, capped independently of how much was read. */
  tail(): string;
  /** Called when the stream ends, errors, or its reader is cancelled. */
  done: Promise<void>;
  cancel(): Promise<void>;
}

/**
 * Drain a stream without retaining all of it. A command may legitimately emit hundreds of megabytes;
 * stopping at a fixed cap would break the pipe and turn a successful command into a failure. Reading
 * continues while `tail` keeps only a bounded diagnostic window.
 */
export function drainStream(stream: ReadableStream<Uint8Array>, maxTailChars = 16 * 1024): StreamDrain {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let tail = "";
  let resolveDone!: () => void;
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });
  void (async () => {
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) {
          tail = (tail + decoder.decode()).slice(-maxTailChars);
          break;
        }
        tail = (tail + decoder.decode(chunk.value, { stream: true })).slice(-maxTailChars);
      }
    } catch {
      // A cancelled reader is expected when the caller gives up.
    } finally {
      resolveDone();
    }
  })();
  return {
    tail: () => tail,
    done,
    async cancel() {
      await cancelReader(reader);
    },
  };
}

/**
 * Kill every child the daemon still owns. Shutdown signals the groups it still owns and cancels
 * pending grace timers; it must not leave a timer that could signal a reused group id later.
 */
export function killChildren(): void {
  for (const entry of terminationTimers.values()) clearTimeout(entry.timer);
  terminationTimers.clear();
  for (const child of [...children]) {
    try {
      if (treeChildren.has(child)) killTree(child, "SIGKILL");
      else child.kill("SIGKILL");
    } catch {}
  }
}

export async function settleChildren(ms: number): Promise<void> {
  const end = Date.now() + ms;
  while (children.size > 0 && Date.now() < end) await Bun.sleep(50);
}
