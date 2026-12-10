export function relayStream(
  fetchStream: (signal: AbortSignal) => Promise<Response>,
  handlers: { open(): void; message(data: string): void; error(): void },
) {
  const controller = new AbortController();
  let readyState: number = EventSource.CONNECTING;
  const close = () => {
    readyState = EventSource.CLOSED;
    controller.abort();
  };
  void (async () => {
    try {
      const response = await fetchStream(controller.signal);
      if (!response.ok || !response.headers.get("content-type")?.startsWith("text/event-stream") || !response.body) {
        await response.body?.cancel();
        throw new Error("Relay stream unavailable");
      }
      if (controller.signal.aborted) return;
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      readyState = EventSource.OPEN;
      handlers.open();
      try {
        for (;;) {
          const chunk = await reader.read();
          if (chunk.done || controller.signal.aborted) break;
          buffer += decoder.decode(chunk.value, { stream: true });
          let split: number;
          while ((split = buffer.indexOf("\n\n")) !== -1) {
            const event = buffer.slice(0, split);
            buffer = buffer.slice(split + 2);
            if (event.startsWith("data: ")) handlers.message(event.slice(6));
            if (controller.signal.aborted) break;
          }
        }
      } finally {
        reader.releaseLock();
      }
    } catch {
    } finally {
      if (!controller.signal.aborted) {
        close();
        handlers.error();
      }
    }
  })();
  return { get readyState() { return readyState; }, close };
}
