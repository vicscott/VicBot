import { routes } from "../../src/server";
import { startWorker, stopWorker as stopWorkerLoop } from "../../src/wake/worker";

/** The worker is started after the socket is listening, so its first tick finds a live server. */
function await_worker(): { start: () => void; stop: () => void } {
  return { start: () => startWorker(), stop: () => stopWorkerLoop() };
}

/**
 * The eval drives the real handlers over a real socket.
 *
 * Not a mock, and not an in-process function call: the numbers have to include JSON encoding, the
 * route wrapper and the transport, or "the answer took 40 ms" would be a claim about a function
 * rather than about what a chat client waits for.
 */
export interface LocalServer {
  url: string;
  stop(): void;
}

export function startLocalServer(options: { worker?: boolean } = {}): LocalServer {
  const table = routes(() => {}) as Record<string, unknown>;
  // The handlers take the server as a second argument (Bun's own signature) and use it to read the
  // caller address, which is what decides local trust. A one-argument call would look local to the
  // guard only by accident, so the real server object is handed through.
  let listening: { requestIP(req: Request): { address: string } | null } | null = null;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    // The same port the host pin was computed from; see run.ts.
    port: Number(process.env.VICBOT_PORT ?? 0),
    idleTimeout: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const entry = table[url.pathname];
      if (entry === undefined) return new Response("not found", { status: 404 });
      const handler =
        typeof entry === "function"
          ? req.method === "GET"
            ? (entry as (req: Request) => Promise<Response> | Response)
            : undefined
          : (entry as Record<string, unknown>)[req.method] as ((req: Request) => Promise<Response> | Response) | undefined;
      if (!handler) return new Response("method not allowed", { status: 405 });
      try {
        return await (handler as unknown as (request: Request, server: unknown) => Promise<Response> | Response)(req, listening);
      } catch (error) {
        return new Response(`handler failed: ${error instanceof Error ? error.message : String(error)}`, { status: 500 });
      }
    },
  });
  listening = server as unknown as { requestIP(req: Request): { address: string } | null };
  // A server without a worker answers L0 (nothing to run) and leaves L1/L3 queued forever. That was
  // how a follow-up came to be reported as "answered" while no run had started; the fixture and bench
  // modes therefore run the real worker, so a queued turn actually executes.
  let stopWorker: (() => void) | null = null;
  if (options.worker) {
    const worker = await_worker();
    worker.start();
    stopWorker = worker.stop;
  }
  return {
    url: `http://127.0.0.1:${server.port}`,
    stop: () => {
      stopWorker?.();
      server.stop(true);
    },
  };
}
