/**
 * Live SSE connections, keyed by the paired device that opened them. A revoked device must stop
 * receiving updates immediately; otherwise a stolen token could keep reading the event stream until
 * the client happened to reconnect.
 */
import type { BusMessage } from "./types";

type CloseStream = () => void;

const open = new Map<string, Set<CloseStream>>();

/** Track one open stream for a paired device. Returns the idempotent cleanup. */
export function trackStream(device: string, close: CloseStream): () => void {
  // The loopback actor is not a device row and cannot be revoked.
  if (device === "local") return () => {};
  const streams = open.get(device) ?? new Set<CloseStream>();
  streams.add(close);
  open.set(device, streams);
  return () => {
    streams.delete(close);
    if (streams.size === 0 && open.get(device) === streams) open.delete(device);
  };
}

/** Close every stream opened by this device. Returns the number closed. */
export function closeStreams(device: string): number {
  const streams = open.get(device);
  if (!streams) return 0;
  const count = streams.size;
  open.delete(device);
  for (const close of streams) {
    try {
      close();
    } catch {}
  }
  return count;
}

interface MessageSource {
  on(listener: (message: BusMessage) => void): () => void;
}

/**
 * Subscribe before reading the replay so a row written after the replay query is not lost in the
 * gap. Live messages wait until the replay finishes, then only rows the replay already covered are
 * skipped. Returns the subscription cleanup.
 */
export function replayThenFollow(
  source: MessageSource,
  cursor: number,
  replay: () => Iterable<BusMessage>,
  send: (message: BusMessage) => void,
): () => void {
  let live = false;
  let lastThread = cursor;
  const buffered: BusMessage[] = [];
  const off = source.on((message) => {
    if (live) send(message);
    else buffered.push(message);
  });
  try {
    for (const message of replay()) {
      if (message.type === "thread") lastThread = Math.max(lastThread, message.row.id);
      send(message);
    }
    live = true;
    for (const message of buffered.splice(0)) {
      if (message.type === "thread" && message.row.id <= lastThread) continue;
      send(message);
    }
  } catch (err) {
    off();
    throw err;
  }
  return off;
}
